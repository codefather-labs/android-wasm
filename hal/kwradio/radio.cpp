// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.radio-service.kwradio: combined Android 16 AIDL V4 Radio HAL
// (IRadioConfig/default + slot1 for IRadioModem, IRadioSim, IRadioNetwork,
// IRadioData, IRadioMessaging, IRadioVoice) driven by mock state from the page
// over vsock port 7077 (HW-R1, journal#687, #688).
#include <aidl/android/hardware/radio/AccessNetwork.h>
#include <aidl/android/hardware/radio/RadioError.h>
#include <aidl/android/hardware/radio/RadioIndicationType.h>
#include <aidl/android/hardware/radio/RadioResponseInfo.h>
#include <aidl/android/hardware/radio/RadioResponseType.h>
#include <aidl/android/hardware/radio/RadioTechnology.h>
#include <aidl/android/hardware/radio/config/BnRadioConfig.h>
#include <aidl/android/hardware/radio/config/IRadioConfigIndication.h>
#include <aidl/android/hardware/radio/config/IRadioConfigResponse.h>
#include <aidl/android/hardware/radio/data/BnRadioData.h>
#include <aidl/android/hardware/radio/data/IRadioDataIndication.h>
#include <aidl/android/hardware/radio/data/IRadioDataResponse.h>
#include <aidl/android/hardware/radio/messaging/BnRadioMessaging.h>
#include <aidl/android/hardware/radio/messaging/IRadioMessagingIndication.h>
#include <aidl/android/hardware/radio/messaging/IRadioMessagingResponse.h>
#include <aidl/android/hardware/radio/modem/BnRadioModem.h>
#include <aidl/android/hardware/radio/modem/IRadioModemIndication.h>
#include <aidl/android/hardware/radio/modem/IRadioModemResponse.h>
#include <aidl/android/hardware/radio/network/BnRadioNetwork.h>
#include <aidl/android/hardware/radio/network/IRadioNetworkIndication.h>
#include <aidl/android/hardware/radio/network/IRadioNetworkResponse.h>
#include <aidl/android/hardware/radio/sim/BnRadioSim.h>
#include <aidl/android/hardware/radio/sim/IRadioSimIndication.h>
#include <aidl/android/hardware/radio/sim/IRadioSimResponse.h>
#include <aidl/android/hardware/radio/voice/BnRadioVoice.h>
#include <aidl/android/hardware/radio/voice/IRadioVoiceIndication.h>
#include <aidl/android/hardware/radio/voice/IRadioVoiceResponse.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <linux/vm_sockets.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace r = aidl::android::hardware::radio;
namespace rcfg = aidl::android::hardware::radio::config;
namespace rmod = aidl::android::hardware::radio::modem;
namespace rsim = aidl::android::hardware::radio::sim;
namespace rnet = aidl::android::hardware::radio::network;
namespace rdat = aidl::android::hardware::radio::data;
namespace rmsg = aidl::android::hardware::radio::messaging;
namespace rvoc = aidl::android::hardware::radio::voice;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwradio", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwradio", __VA_ARGS__)

static constexpr unsigned kVsockPort = 7077;

static r::RadioResponseInfo okInfo(int32_t serial, r::RadioError err = r::RadioError::NONE) {
	r::RadioResponseInfo i{};
	i.type = r::RadioResponseType::SOLICITED;
	i.serial = serial;
	i.error = err;
	return i;
}

static std::string toHex(const std::vector<uint8_t>& b) {
	static const char* kH = "0123456789ABCDEF";
	std::string s;
	s.reserve(b.size() * 2);
	for (uint8_t v : b) { s.push_back(kH[v >> 4]); s.push_back(kH[v & 0xF]); }
	return s;
}

static std::vector<uint8_t> bcdSwapped(const std::string& digits, size_t padBytes) {
	std::vector<uint8_t> out(padBytes, 0xFF);
	for (size_t i = 0; i < digits.size() && (i / 2) < padBytes; i++) {
		uint8_t d = (digits[i] >= '0' && digits[i] <= '9') ? uint8_t(digits[i] - '0') : 0xF;
		if ((i & 1) == 0) out[i / 2] = (out[i / 2] & 0xF0) | d;
		else out[i / 2] = (out[i / 2] & 0x0F) | uint8_t(d << 4);
	}
	return out;
}

// Encode a 3GPP GSM 03.40 SMS-DELIVER PDU (SMSC len=0 + header + OA + PID + DCS + SCTS + UDL + UD).
static std::vector<uint8_t> encodeSmsDeliverPdu(const std::string& from, const std::string& text) {
	std::vector<uint8_t> pdu;
	pdu.push_back(0x00); // SMSC length = 0 (use default)
	pdu.push_back(0x04); // SMS-DELIVER (MTI=00, MMS=1)

	bool intl = (!from.empty() && from[0] == '+');
	std::string digits;
	for (char c : from) if (std::isdigit(static_cast<unsigned char>(c))) digits.push_back(c);
	if (digits.empty()) digits = "15550199";
	pdu.push_back(static_cast<uint8_t>(digits.size()));
	pdu.push_back(intl ? 0x91 : 0x81);
	size_t oaBytes = (digits.size() + 1) / 2;
	auto oa = bcdSwapped(digits, oaBytes);
	pdu.insert(pdu.end(), oa.begin(), oa.end());

	pdu.push_back(0x00); // TP-PID
	// Use 7-bit GSM default alphabet when pure ASCII <= 160 chars, else UCS-2 (0x08).
	bool ascii = text.size() <= 160 && std::all_of(text.begin(), text.end(), [](unsigned char c) { return c >= 0x20 && c < 0x7F; });
	pdu.push_back(ascii ? 0x00 : 0x08); // TP-DCS

	// TP-SCTS (7 bytes, swapped BCD: YY MM DD HH MM SS TZ)
	time_t now = time(nullptr);
	struct tm tm{};
	gmtime_r(&now, &tm);
	auto bcd2 = [](int v) -> uint8_t { return uint8_t(((v % 10) << 4) | ((v / 10) % 10)); };
	pdu.push_back(bcd2(tm.tm_year % 100));
	pdu.push_back(bcd2(tm.tm_mon + 1));
	pdu.push_back(bcd2(tm.tm_mday));
	pdu.push_back(bcd2(tm.tm_hour));
	pdu.push_back(bcd2(tm.tm_min));
	pdu.push_back(bcd2(tm.tm_sec));
	pdu.push_back(0x00);

	if (ascii) {
		// Pack 7-bit septets into octets.
		pdu.push_back(static_cast<uint8_t>(text.size()));
		uint32_t bitbuf = 0;
		int bits = 0;
		for (unsigned char c : text) {
			bitbuf |= (uint32_t(c & 0x7F) << bits);
			bits += 7;
			while (bits >= 8) {
				pdu.push_back(static_cast<uint8_t>(bitbuf & 0xFF));
				bitbuf >>= 8;
				bits -= 8;
			}
		}
		if (bits > 0) pdu.push_back(static_cast<uint8_t>(bitbuf & 0xFF));
	} else {
		// Simple UTF-8 -> UTF-16BE (BMP) truncated to 70 code units.
		std::vector<uint8_t> u16;
		for (size_t i = 0; i < text.size() && u16.size() < 140; ) {
			uint32_t cp = 0;
			unsigned char c = text[i];
			if (c < 0x80) { cp = c; i += 1; }
			else if ((c & 0xE0) == 0xC0 && i + 1 < text.size()) { cp = ((c & 0x1F) << 6) | (text[i+1] & 0x3F); i += 2; }
			else if ((c & 0xF0) == 0xE0 && i + 2 < text.size()) { cp = ((c & 0x0F) << 12) | ((text[i+1] & 0x3F) << 6) | (text[i+2] & 0x3F); i += 3; }
			else { cp = '?'; i += 1; }
			u16.push_back(static_cast<uint8_t>((cp >> 8) & 0xFF));
			u16.push_back(static_cast<uint8_t>(cp & 0xFF));
		}
		pdu.push_back(static_cast<uint8_t>(u16.size()));
		pdu.insert(pdu.end(), u16.begin(), u16.end());
	}
	return pdu;
}

// --- Shared mock radio state ---
struct MockCall {
	int32_t index = 1;
	int32_t state = rvoc::Call::STATE_INCOMING;
	bool isMT = true;
	std::string number;
};

struct RadioState {
	std::mutex mu;
	bool radioOn = true;
	bool simPresent = true;
	std::string iccid = "8901260000000000001";
	std::string mcc = "310";
	std::string mnc = "260";
	std::string imsi = "310260000000001";
	std::string number = "+15550100";
	std::string opLong = "Android-Wasm";
	std::string opShort = "AW";
	int32_t rsrpDbm = -85; // negative dBm; RIL LteSignalStrength.rsrp = -rsrpDbm (85)
	bool dataAllowed = true;
	int32_t nextCallIdx = 1;
	std::vector<MockCall> calls;
	int32_t nextSmsRef = 1;

	// Indications for pushing unsolicited events
	std::shared_ptr<rcfg::IRadioConfigIndication> cfgInd;
	std::shared_ptr<rmod::IRadioModemIndication> modInd;
	std::shared_ptr<rsim::IRadioSimIndication> simInd;
	std::shared_ptr<rnet::IRadioNetworkIndication> netInd;
	std::shared_ptr<rdat::IRadioDataIndication> datInd;
	std::shared_ptr<rmsg::IRadioMessagingIndication> msgInd;
	std::shared_ptr<rvoc::IRadioVoiceIndication> vocInd;

	// Active vsock fd for reporting outgoing SMS back to the page
	int vsockFd = -1;

	void sendHostLineLocked(const std::string& line) {
		if (vsockFd >= 0) {
			std::string s = line + "\n";
			(void)write(vsockFd, s.data(), s.size());
		}
	}

	rnet::SignalStrength makeSignalLocked() const {
		rnet::SignalStrength ss{};
		ss.gsm.signalStrength = 99;
		ss.gsm.bitErrorRate = 99;
		ss.gsm.timingAdvance = INT32_MAX;
		int posRsrp = std::clamp(-rsrpDbm, 44, 140);
		ss.lte.signalStrength = std::clamp((140 - posRsrp) / 3, 1, 31);
		ss.lte.rsrp = posRsrp;
		ss.lte.rsrq = 10;
		ss.lte.rssnr = 150;
		ss.lte.cqi = 12;
		ss.lte.timingAdvance = 1;
		ss.lte.cqiTableIndex = INT32_MAX;
		ss.nr.ssRsrp = INT32_MAX;
		ss.nr.ssRsrq = INT32_MAX;
		ss.nr.ssSinr = INT32_MAX;
		ss.nr.csiRsrp = INT32_MAX;
		ss.nr.csiRsrq = INT32_MAX;
		ss.nr.csiSinr = INT32_MAX;
		ss.nr.csiCqiTableIndex = INT32_MAX;
		ss.tdscdma.signalStrength = INT32_MAX;
		ss.tdscdma.bitErrorRate = INT32_MAX;
		ss.tdscdma.rscp = INT32_MAX;
		ss.wcdma.signalStrength = 99;
		ss.wcdma.bitErrorRate = 99;
		ss.wcdma.rscp = INT32_MAX;
		ss.wcdma.ecno = INT32_MAX;
		ss.cdma.dbm = INT32_MAX;
		ss.cdma.ecio = INT32_MAX;
		ss.evdo.dbm = INT32_MAX;
		ss.evdo.ecio = INT32_MAX;
		ss.evdo.signalNoiseRatio = INT32_MAX;
		return ss;
	}

	rnet::CellIdentity makeCellIdentityLocked() const {
		rnet::CellIdentityLte lte{};
		lte.mcc = mcc;
		lte.mnc = mnc;
		lte.ci = 123456;
		lte.pci = 42;
		lte.tac = 1001;
		lte.earfcn = 1300;
		lte.bandwidth = 20000;
		lte.operatorNames.alphaLong = opLong;
		lte.operatorNames.alphaShort = opShort;
		lte.operatorNames.operatorNumeric = mcc + mnc;
		lte.operatorNames.status = rnet::OperatorInfo::STATUS_CURRENT;
		lte.bands = {rnet::EutranBands::BAND_3};
		return rnet::CellIdentity::make<rnet::CellIdentity::Tag::lte>(lte);
	}

	rnet::RegStateResult makeRegStateLocked(bool isData) const {
		rnet::RegStateResult res{};
		if (radioOn && simPresent) {
			res.regState = rnet::RegState::REG_HOME;
			res.rat = r::RadioTechnology::LTE;
			res.cellIdentity = makeCellIdentityLocked();
			res.registeredPlmn = mcc + mnc;
			rnet::EutranRegistrationInfo eutran{};
			eutran.lteVopsInfo.isVopsSupported = true;
			eutran.lteVopsInfo.isEmcBearerSupported = false;
			eutran.nrIndicators.isEndcAvailable = false;
			eutran.nrIndicators.isDcNrRestricted = false;
			eutran.nrIndicators.isNrAvailable = false;
			res.accessTechnologySpecificInfo =
				rnet::AccessTechnologySpecificInfo::make<rnet::AccessTechnologySpecificInfo::Tag::eutranInfo>(eutran);
		} else {
			res.regState = rnet::RegState::NOT_REG_MT_NOT_SEARCHING_OP;
			res.rat = r::RadioTechnology::UNKNOWN;
		}
		return res;
	}

	rsim::CardStatus makeCardStatusLocked() const {
		rsim::CardStatus cs{};
		cs.cardState = simPresent ? rsim::CardStatus::STATE_PRESENT : rsim::CardStatus::STATE_ABSENT;
		cs.universalPinState = rsim::PinState::DISABLED;
		cs.gsmUmtsSubscriptionAppIndex = simPresent ? 0 : -1;
		cs.cdmaSubscriptionAppIndex = -1;
		cs.imsSubscriptionAppIndex = -1;
		cs.slotMap.physicalSlotId = 0;
		cs.slotMap.portId = 0;
		if (simPresent) {
			cs.atr = "3B9F95801FC78031E073FE211B66D001686B00009000";
			cs.iccid = iccid;
			rsim::AppStatus app{};
			app.appType = rsim::AppStatus::APP_TYPE_USIM;
			app.appState = rsim::AppStatus::APP_STATE_READY;
			app.aidPtr = "A0000000871002FF49FFFF89040B00FF";
			app.appLabelPtr = opLong;
			app.pin1Replaced = true;
			app.pin1 = rsim::PinState::DISABLED;
			app.pin2 = rsim::PinState::DISABLED;
			cs.applications.push_back(app);
		}
		return cs;
	}

	rcfg::SimSlotStatus makeSlotStatusLocked() const {
		rcfg::SimSlotStatus st{};
		st.cardState = simPresent ? rsim::CardStatus::STATE_PRESENT : rsim::CardStatus::STATE_ABSENT;
		st.atr = simPresent ? "3B9F95801FC78031E073FE211B66D001686B00009000" : "";
		rcfg::SimPortInfo pi{};
		pi.iccId = simPresent ? iccid : "";
		pi.logicalSlotId = 0;
		pi.portActive = true;
		st.portInfo.push_back(pi);
		return st;
	}
};

static RadioState g;

// ==================== IRadioConfig/default ====================
class KwRadioConfig : public rcfg::IRadioConfigDefault {
	std::shared_ptr<rcfg::IRadioConfigResponse> mResp;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rcfg::IRadioConfigResponse>& resp,
									   const std::shared_ptr<rcfg::IRadioConfigIndication>& ind) override {
		std::lock_guard<std::mutex> lk(g.mu);
		mResp = resp;
		g.cfgInd = ind;
		LOGI("IRadioConfig::setResponseFunctions");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getHalDeviceCapabilities(int32_t serial) override {
		if (mResp) mResp->getHalDeviceCapabilitiesResponse(okInfo(serial), false);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getNumOfLiveModems(int32_t serial) override {
		if (mResp) mResp->getNumOfLiveModemsResponse(okInfo(serial), 1);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getPhoneCapability(int32_t serial) override {
		rcfg::PhoneCapability cap{};
		cap.maxActiveData = 1;
		cap.maxActiveInternetData = 1;
		cap.isInternetLingeringSupported = false;
		cap.logicalModemIds = {0};
		cap.maxActiveVoice = 1;
		if (mResp) mResp->getPhoneCapabilityResponse(okInfo(serial), cap);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSimSlotsStatus(int32_t serial) override {
		std::vector<rcfg::SimSlotStatus> list;
		{ std::lock_guard<std::mutex> lk(g.mu); list.push_back(g.makeSlotStatusLocked()); }
		if (mResp) mResp->getSimSlotsStatusResponse(okInfo(serial), list);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setNumOfLiveModems(int32_t serial, int8_t) override {
		if (mResp) mResp->setNumOfLiveModemsResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setPreferredDataModem(int32_t serial, int8_t) override {
		if (mResp) mResp->setPreferredDataModemResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setSimSlotsMapping(int32_t serial, const std::vector<rcfg::SlotPortMapping>&) override {
		if (mResp) mResp->setSimSlotsMappingResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSimultaneousCallingSupport(int32_t serial) override {
		if (mResp) mResp->getSimultaneousCallingSupportResponse(okInfo(serial), {0});
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSimTypeInfo(int32_t serial) override {
		rcfg::SimTypeInfo ti{};
		ti.currentSimType = rcfg::SimType::PHYSICAL;
		ti.supportedSimTypes = static_cast<int32_t>(rcfg::SimType::PHYSICAL);
		if (mResp) mResp->getSimTypeInfoResponse(okInfo(serial), {ti});
		return ScopedAStatus::ok();
	}
	ScopedAStatus setSimType(int32_t serial, const std::vector<rcfg::SimType>&) override {
		if (mResp) mResp->setSimTypeResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioModem/slot1 ====================
class KwRadioModem : public rmod::IRadioModemDefault {
	std::shared_ptr<rmod::IRadioModemResponse> mResp;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rmod::IRadioModemResponse>& resp,
									   const std::shared_ptr<rmod::IRadioModemIndication>& ind) override {
		rmod::RadioState st;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			mResp = resp;
			g.modInd = ind;
			st = g.radioOn ? rmod::RadioState::ON : rmod::RadioState::OFF;
		}
		LOGI("IRadioModem::setResponseFunctions");
		if (ind) {
			ind->rilConnected(r::RadioIndicationType::UNSOLICITED);
			ind->radioStateChanged(r::RadioIndicationType::UNSOLICITED, st);
		}
		return ScopedAStatus::ok();
	}
	ScopedAStatus setRadioPower(int32_t serial, bool powerOn, bool, bool) override {
		std::shared_ptr<rmod::IRadioModemIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.radioOn = powerOn;
			ind = g.modInd;
		}
		if (mResp) mResp->setRadioPowerResponse(okInfo(serial));
		if (ind) ind->radioStateChanged(r::RadioIndicationType::UNSOLICITED, powerOn ? rmod::RadioState::ON : rmod::RadioState::OFF);
		return ScopedAStatus::ok();
	}
	ScopedAStatus enableModem(int32_t serial, bool) override {
		if (mResp) mResp->enableModemResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getModemStackStatus(int32_t serial) override {
		if (mResp) mResp->getModemStackStatusResponse(okInfo(serial), true);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getBasebandVersion(int32_t serial) override {
		if (mResp) mResp->getBasebandVersionResponse(okInfo(serial), "kwradio-1.0");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getDeviceIdentity(int32_t serial) override {
		if (mResp) mResp->getDeviceIdentityResponse(okInfo(serial), "359123456789012", "01", "", "");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getImei(int32_t serial) override {
		rmod::ImeiInfo ii{};
		ii.type = rmod::ImeiInfo::ImeiType::PRIMARY;
		ii.imei = "359123456789012";
		ii.svn = "01";
		if (mResp) mResp->getImeiResponse(okInfo(serial), ii);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getRadioCapability(int32_t serial) override {
		rmod::RadioCapability rc{};
		rc.session = 1;
		rc.phase = rmod::RadioCapability::PHASE_CONFIGURED;
		rc.raf = (1 << 14) | (1 << 19) | (1 << 3); // LTE | NR | UMTS
		rc.logicalModemUuid = "com.android.kwradio.modem0";
		rc.status = rmod::RadioCapability::STATUS_SUCCESS;
		if (mResp) mResp->getRadioCapabilityResponse(okInfo(serial), rc);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setRadioCapability(int32_t serial, const rmod::RadioCapability& rc) override {
		if (mResp) mResp->setRadioCapabilityResponse(okInfo(serial), rc);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getHardwareConfig(int32_t serial) override {
		if (mResp) mResp->getHardwareConfigResponse(okInfo(serial), {});
		return ScopedAStatus::ok();
	}
	ScopedAStatus getModemActivityInfo(int32_t serial) override {
		rmod::ActivityStatsInfo st{};
		if (mResp) mResp->getModemActivityInfoResponse(okInfo(serial), st);
		return ScopedAStatus::ok();
	}
	ScopedAStatus sendDeviceState(int32_t serial, rmod::DeviceStateType, bool) override {
		if (mResp) mResp->sendDeviceStateResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus requestShutdown(int32_t serial) override {
		if (mResp) mResp->requestShutdownResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus nvResetConfig(int32_t serial, rmod::ResetNvType) override {
		if (mResp) mResp->nvResetConfigResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioSim/slot1 ====================
class KwRadioSim : public rsim::IRadioSimDefault {
	std::shared_ptr<rsim::IRadioSimResponse> mResp;

	rsim::IccIoResult handleIccIoLocked(const rsim::IccIo& io) {
		rsim::IccIoResult res{};
		res.sw1 = 0x90;
		res.sw2 = 0x00;
		if (!g.simPresent) { res.sw1 = 0x6A; res.sw2 = 0x82; return res; }
		const int ef = io.fileId;
		const int cmd = io.command;
		// GET_RESPONSE (0xC0): return minimal FCP / transparent file header with file size.
		auto fcpTransparent = [](uint16_t size) -> std::string {
			// Minimal 3GPP TS 102.221 FCP template (tag 0x62) with file size (0x80) and file descriptor (0x82: transparent).
			std::vector<uint8_t> f = {0x62, 0x0B, 0x82, 0x02, 0x41, 0x21, 0x80, 0x02, uint8_t(size >> 8), uint8_t(size & 0xFF), 0x8A, 0x01, 0x05};
			return toHex(f);
		};
		auto fcpLinear = [](uint8_t recLen, uint8_t numRec) -> std::string {
			uint16_t total = uint16_t(recLen) * numRec;
			std::vector<uint8_t> f = {0x62, 0x0E, 0x82, 0x05, 0x42, 0x21, 0x00, recLen, numRec, 0x80, 0x02, uint8_t(total >> 8), uint8_t(total & 0xFF), 0x8A, 0x01, 0x05};
			return toHex(f);
		};
		if (ef == 0x2FE2) { // EF_ICCID (10 bytes, transparent)
			if (cmd == 0xC0) res.simResponse = fcpTransparent(10);
			else res.simResponse = toHex(bcdSwapped(g.iccid, 10));
		} else if (ef == 0x6FAD) { // EF_AD (4 bytes: UE op mode 0x00, 0x00, 0x00, MNC len)
			if (cmd == 0xC0) res.simResponse = fcpTransparent(4);
			else res.simResponse = toHex({0x00, 0x00, 0x00, static_cast<uint8_t>(g.mnc.size())});
		} else if (ef == 0x6F46) { // EF_SPN (17 bytes: display cond + 16-byte name padded with 0xFF)
			if (cmd == 0xC0) res.simResponse = fcpTransparent(17);
			else {
				std::vector<uint8_t> b(17, 0xFF);
				b[0] = 0x00;
				size_t n = std::min<size_t>(16, g.opLong.size());
				memcpy(b.data() + 1, g.opLong.data(), n);
				res.simResponse = toHex(b);
			}
		} else if (ef == 0x6F40) { // EF_MSISDN (linear fixed, 28 bytes)
			if (cmd == 0xC0) res.simResponse = fcpLinear(28, 1);
			else {
				std::vector<uint8_t> b(28, 0xFF);
				bool intl = (!g.number.empty() && g.number[0] == '+');
				std::string d;
				for (char c : g.number) if (std::isdigit(static_cast<unsigned char>(c))) d.push_back(c);
				size_t bcdLen = std::min<size_t>(10, (d.size() + 1) / 2);
				b[14] = static_cast<uint8_t>(bcdLen + 1); // len of TON/NPI + number
				b[15] = intl ? 0x91 : 0x81;
				auto bcd = bcdSwapped(d, bcdLen);
				memcpy(b.data() + 16, bcd.data(), bcdLen);
				res.simResponse = toHex(b);
			}
		} else if (ef == 0x6F07) { // EF_IMSI (9 bytes)
			if (cmd == 0xC0) res.simResponse = fcpTransparent(9);
			else {
				std::string s = "9" + g.imsi; // parity nibble + 15 digits
				auto bcd = bcdSwapped(s, 8);
				std::vector<uint8_t> b = {0x08};
				b.insert(b.end(), bcd.begin(), bcd.end());
				res.simResponse = toHex(b);
			}
		} else {
			res.sw1 = 0x6A;
			res.sw2 = 0x82; // file not found
		}
		return res;
	}

public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rsim::IRadioSimResponse>& resp,
									   const std::shared_ptr<rsim::IRadioSimIndication>& ind) override {
		{
			std::lock_guard<std::mutex> lk(g.mu);
			mResp = resp;
			g.simInd = ind;
		}
		LOGI("IRadioSim::setResponseFunctions");
		if (ind) ind->simStatusChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getIccCardStatus(int32_t serial) override {
		rsim::CardStatus cs;
		{ std::lock_guard<std::mutex> lk(g.mu); cs = g.makeCardStatusLocked(); }
		if (mResp) mResp->getIccCardStatusResponse(okInfo(serial), cs);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getImsiForApp(int32_t serial, const std::string&) override {
		std::string imsi;
		bool present;
		{ std::lock_guard<std::mutex> lk(g.mu); present = g.simPresent; imsi = g.imsi; }
		if (mResp) mResp->getImsiForAppResponse(okInfo(serial, present ? r::RadioError::NONE : r::RadioError::SIM_ABSENT), imsi);
		return ScopedAStatus::ok();
	}
	ScopedAStatus iccIoForApp(int32_t serial, const rsim::IccIo& io) override {
		rsim::IccIoResult res;
		{ std::lock_guard<std::mutex> lk(g.mu); res = handleIccIoLocked(io); }
		if (mResp) mResp->iccIoForAppResponse(okInfo(serial), res);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getFacilityLockForApp(int32_t serial, const std::string&, const std::string&, int32_t, const std::string&) override {
		if (mResp) mResp->getFacilityLockForAppResponse(okInfo(serial), 0);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getAllowedCarriers(int32_t serial) override {
		rsim::CarrierRestrictions cr{};
		if (mResp) mResp->getAllowedCarriersResponse(okInfo(serial), cr, rsim::SimLockMultiSimPolicy::NO_MULTISIM_POLICY);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setAllowedCarriers(int32_t serial, const rsim::CarrierRestrictions&, rsim::SimLockMultiSimPolicy) override {
		if (mResp) mResp->setAllowedCarriersResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus reportStkServiceIsRunning(int32_t serial) override {
		if (mResp) mResp->reportStkServiceIsRunningResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setSimCardPower(int32_t serial, rsim::CardPowerState) override {
		if (mResp) mResp->setSimCardPowerResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setCarrierInfoForImsiEncryption(int32_t serial, const rsim::ImsiEncryptionInfo&) override {
		if (mResp) mResp->setCarrierInfoForImsiEncryptionResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSimPhonebookCapacity(int32_t serial) override {
		rsim::PhonebookCapacity cap{};
		if (mResp) mResp->getSimPhonebookCapacityResponse(okInfo(serial), cap);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSimPhonebookRecords(int32_t serial) override {
		if (mResp) mResp->getSimPhonebookRecordsResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioNetwork/slot1 ====================
class KwRadioNetwork : public rnet::IRadioNetworkDefault {
	std::shared_ptr<rnet::IRadioNetworkResponse> mResp;
	int32_t mAllowedTypes = (1 << 14) | (1 << 19) | (1 << 3);
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rnet::IRadioNetworkResponse>& resp,
									   const std::shared_ptr<rnet::IRadioNetworkIndication>& ind) override {
		rnet::SignalStrength ss;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			mResp = resp;
			g.netInd = ind;
			ss = g.makeSignalLocked();
		}
		LOGI("IRadioNetwork::setResponseFunctions");
		if (ind) {
			ind->networkStateChanged(r::RadioIndicationType::UNSOLICITED);
			ind->currentSignalStrength(r::RadioIndicationType::UNSOLICITED, ss);
		}
		return ScopedAStatus::ok();
	}
	ScopedAStatus getVoiceRegistrationState(int32_t serial) override {
		rnet::RegStateResult res;
		{ std::lock_guard<std::mutex> lk(g.mu); res = g.makeRegStateLocked(false); }
		if (mResp) mResp->getVoiceRegistrationStateResponse(okInfo(serial), res);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getDataRegistrationState(int32_t serial) override {
		rnet::RegStateResult res;
		{ std::lock_guard<std::mutex> lk(g.mu); res = g.makeRegStateLocked(true); }
		if (mResp) mResp->getDataRegistrationStateResponse(okInfo(serial), res);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getOperator(int32_t serial) override {
		std::string l, s, num;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			if (g.radioOn && g.simPresent) { l = g.opLong; s = g.opShort; num = g.mcc + g.mnc; }
		}
		if (mResp) mResp->getOperatorResponse(okInfo(serial), l, s, num);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSignalStrength(int32_t serial) override {
		rnet::SignalStrength ss;
		{ std::lock_guard<std::mutex> lk(g.mu); ss = g.makeSignalLocked(); }
		if (mResp) mResp->getSignalStrengthResponse(okInfo(serial), ss);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getVoiceRadioTechnology(int32_t serial) override {
		r::RadioTechnology rat;
		{ std::lock_guard<std::mutex> lk(g.mu); rat = (g.radioOn && g.simPresent) ? r::RadioTechnology::LTE : r::RadioTechnology::UNKNOWN; }
		if (mResp) mResp->getVoiceRadioTechnologyResponse(okInfo(serial), rat);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getNetworkSelectionMode(int32_t serial) override {
		if (mResp) mResp->getNetworkSelectionModeResponse(okInfo(serial), false);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setNetworkSelectionModeAutomatic(int32_t serial) override {
		if (mResp) mResp->setNetworkSelectionModeAutomaticResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getAllowedNetworkTypesBitmap(int32_t serial) override {
		if (mResp) mResp->getAllowedNetworkTypesBitmapResponse(okInfo(serial), mAllowedTypes);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setAllowedNetworkTypesBitmap(int32_t serial, int32_t bitmap) override {
		mAllowedTypes = bitmap;
		if (mResp) mResp->setAllowedNetworkTypesBitmapResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getCellInfoList(int32_t serial) override {
		std::vector<rnet::CellInfo> list;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			if (g.radioOn && g.simPresent) {
				rnet::CellInfo ci{};
				ci.registered = true;
				ci.connectionStatus = rnet::CellConnectionStatus::PRIMARY_SERVING;
				rnet::CellInfoLte cl{};
				cl.cellIdentityLte = g.makeCellIdentityLocked().get<rnet::CellIdentity::Tag::lte>();
				cl.signalStrengthLte = g.makeSignalLocked().lte;
				ci.ratSpecificInfo = rnet::CellInfoRatSpecificInfo::make<rnet::CellInfoRatSpecificInfo::Tag::lte>(cl);
				list.push_back(ci);
			}
		}
		if (mResp) mResp->getCellInfoListResponse(okInfo(serial), list);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setCellInfoListRate(int32_t serial, int32_t) override {
		if (mResp) mResp->setCellInfoListRateResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setIndicationFilter(int32_t serial, int32_t) override {
		if (mResp) mResp->setIndicationFilterResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setSignalStrengthReportingCriteria(int32_t serial, const std::vector<rnet::SignalThresholdInfo>&) override {
		if (mResp) mResp->setSignalStrengthReportingCriteriaResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setLinkCapacityReportingCriteria(int32_t serial, int32_t, int32_t, int32_t, const std::vector<int32_t>&, const std::vector<int32_t>&, r::AccessNetwork) override {
		if (mResp) mResp->setLinkCapacityReportingCriteriaResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus isNrDualConnectivityEnabled(int32_t serial) override {
		if (mResp) mResp->isNrDualConnectivityEnabledResponse(okInfo(serial), false);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setNrDualConnectivityState(int32_t serial, rnet::NrDualConnectivityState) override {
		if (mResp) mResp->setNrDualConnectivityStateResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getUsageSetting(int32_t serial) override {
		if (mResp) mResp->getUsageSettingResponse(okInfo(serial), rnet::UsageSetting::VOICE_CENTRIC);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setUsageSetting(int32_t serial, rnet::UsageSetting) override {
		if (mResp) mResp->setUsageSettingResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getBarringInfo(int32_t serial) override {
		rnet::CellIdentity cid;
		{ std::lock_guard<std::mutex> lk(g.mu); cid = g.makeCellIdentityLocked(); }
		if (mResp) mResp->getBarringInfoResponse(okInfo(serial), cid, {});
		return ScopedAStatus::ok();
	}
	ScopedAStatus getImsRegistrationState(int32_t serial) override {
		if (mResp) mResp->getImsRegistrationStateResponse(okInfo(serial), false, r::RadioTechnologyFamily::THREE_GPP);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getAvailableNetworks(int32_t serial) override {
		std::vector<rnet::OperatorInfo> ops;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			rnet::OperatorInfo o{};
			o.alphaLong = g.opLong;
			o.alphaShort = g.opShort;
			o.operatorNumeric = g.mcc + g.mnc;
			o.status = rnet::OperatorInfo::STATUS_CURRENT;
			ops.push_back(o);
		}
		if (mResp) mResp->getAvailableNetworksResponse(okInfo(serial), ops);
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioData/slot1 ====================
class KwRadioData : public rdat::IRadioDataDefault {
	std::shared_ptr<rdat::IRadioDataResponse> mResp;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rdat::IRadioDataResponse>& resp,
									   const std::shared_ptr<rdat::IRadioDataIndication>& ind) override {
		{ std::lock_guard<std::mutex> lk(g.mu); mResp = resp; g.datInd = ind; }
		LOGI("IRadioData::setResponseFunctions");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getDataCallList(int32_t serial) override {
		if (mResp) mResp->getDataCallListResponse(okInfo(serial), {});
		return ScopedAStatus::ok();
	}
	ScopedAStatus setDataAllowed(int32_t serial, bool allow) override {
		{ std::lock_guard<std::mutex> lk(g.mu); g.dataAllowed = allow; }
		if (mResp) mResp->setDataAllowedResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setInitialAttachApn(int32_t serial, const std::optional<rdat::DataProfileInfo>&) override {
		if (mResp) mResp->setInitialAttachApnResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setDataProfile(int32_t serial, const std::vector<rdat::DataProfileInfo>&) override {
		if (mResp) mResp->setDataProfileResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setupDataCall(int32_t serial, r::AccessNetwork, const rdat::DataProfileInfo&, bool,
								rdat::DataRequestReason, const std::vector<rdat::LinkAddress>&,
								const std::vector<std::string>&, int32_t, const std::optional<rdat::SliceInfo>&, bool) override {
		// Return clean empty failure so Telephony does not fight wlan0's real route.
		rdat::SetupDataCallResult res{};
		res.cause = rdat::DataCallFailCause::SERVICE_OPTION_NOT_SUBSCRIBED;
		res.suggestedRetryTime = -1;
		if (mResp) mResp->setupDataCallResponse(okInfo(serial), res);
		return ScopedAStatus::ok();
	}
	ScopedAStatus deactivateDataCall(int32_t serial, int32_t, rdat::DataRequestReason) override {
		if (mResp) mResp->deactivateDataCallResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSlicingConfig(int32_t serial) override {
		rdat::SlicingConfig sc{};
		if (mResp) mResp->getSlicingConfigResponse(okInfo(serial), sc);
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioMessaging/slot1 ====================
class KwRadioMessaging : public rmsg::IRadioMessagingDefault {
	std::shared_ptr<rmsg::IRadioMessagingResponse> mResp;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rmsg::IRadioMessagingResponse>& resp,
									   const std::shared_ptr<rmsg::IRadioMessagingIndication>& ind) override {
		{ std::lock_guard<std::mutex> lk(g.mu); mResp = resp; g.msgInd = ind; }
		LOGI("IRadioMessaging::setResponseFunctions");
		return ScopedAStatus::ok();
	}
	ScopedAStatus sendSms(int32_t serial, const rmsg::GsmSmsMessage& msg) override {
		rmsg::SendSmsResult res{};
		{
			std::lock_guard<std::mutex> lk(g.mu);
			res.messageRef = g.nextSmsRef++;
			res.errorCode = 0;
			g.sendHostLineLocked("sent_sms " + msg.pdu);
		}
		LOGI("sendSms ref=%d pdu_len=%zu", res.messageRef, msg.pdu.size());
		if (mResp) mResp->sendSmsResponse(okInfo(serial), res);
		return ScopedAStatus::ok();
	}
	ScopedAStatus sendSmsExpectMore(int32_t serial, const rmsg::GsmSmsMessage& msg) override {
		return sendSms(serial, msg);
	}
	ScopedAStatus acknowledgeLastIncomingGsmSms(int32_t serial, bool, rmsg::SmsAcknowledgeFailCause) override {
		if (mResp) mResp->acknowledgeLastIncomingGsmSmsResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSmscAddress(int32_t serial) override {
		if (mResp) mResp->getSmscAddressResponse(okInfo(serial), "\"+15550100\",145");
		return ScopedAStatus::ok();
	}
	ScopedAStatus setSmscAddress(int32_t serial, const std::string&) override {
		if (mResp) mResp->setSmscAddressResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus reportSmsMemoryStatus(int32_t serial, bool) override {
		if (mResp) mResp->reportSmsMemoryStatusResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setGsmBroadcastActivation(int32_t serial, bool) override {
		if (mResp) mResp->setGsmBroadcastActivationResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus setGsmBroadcastConfig(int32_t serial, const std::vector<rmsg::GsmBroadcastSmsConfigInfo>&) override {
		if (mResp) mResp->setGsmBroadcastConfigResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
};

// ==================== IRadioVoice/slot1 ====================
class KwRadioVoice : public rvoc::IRadioVoiceDefault {
	std::shared_ptr<rvoc::IRadioVoiceResponse> mResp;
	bool mMute = false;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus responseAcknowledgement() override { return ScopedAStatus::ok(); }
	ScopedAStatus setResponseFunctions(const std::shared_ptr<rvoc::IRadioVoiceResponse>& resp,
									   const std::shared_ptr<rvoc::IRadioVoiceIndication>& ind) override {
		{ std::lock_guard<std::mutex> lk(g.mu); mResp = resp; g.vocInd = ind; }
		LOGI("IRadioVoice::setResponseFunctions");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getCurrentCalls(int32_t serial) override {
		std::vector<rvoc::Call> out;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			for (const auto& mc : g.calls) {
				rvoc::Call c{};
				c.state = mc.state;
				c.index = mc.index;
				c.toa = (!mc.number.empty() && mc.number[0] == '+') ? 145 : 129;
				c.isMpty = false;
				c.isMT = mc.isMT;
				c.als = 0;
				c.isVoice = true;
				c.isVoicePrivacy = false;
				c.number = mc.number;
				c.numberPresentation = rvoc::Call::PRESENTATION_ALLOWED;
				c.namePresentation = rvoc::Call::PRESENTATION_ALLOWED;
				out.push_back(c);
			}
		}
		if (mResp) mResp->getCurrentCallsResponse(okInfo(serial), out);
		return ScopedAStatus::ok();
	}
	ScopedAStatus dial(int32_t serial, const rvoc::Dial& d) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			MockCall mc{};
			mc.index = g.nextCallIdx++;
			mc.state = rvoc::Call::STATE_ACTIVE;
			mc.isMT = false;
			mc.number = d.address;
			g.calls.push_back(mc);
			ind = g.vocInd;
		}
		LOGI("dial %s", d.address.c_str());
		if (mResp) mResp->dialResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus acceptCall(int32_t serial) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			for (auto& c : g.calls) if (c.state == rvoc::Call::STATE_INCOMING) c.state = rvoc::Call::STATE_ACTIVE;
			ind = g.vocInd;
		}
		LOGI("acceptCall");
		if (mResp) mResp->acceptCallResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus hangup(int32_t serial, int32_t gsmIndex) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.calls.erase(std::remove_if(g.calls.begin(), g.calls.end(),
				[gsmIndex](const MockCall& c) { return c.index == gsmIndex; }), g.calls.end());
			ind = g.vocInd;
		}
		LOGI("hangup %d", gsmIndex);
		if (mResp) mResp->hangupConnectionResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus hangupForegroundResumeBackground(int32_t serial) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.calls.clear();
			ind = g.vocInd;
		}
		if (mResp) mResp->hangupForegroundResumeBackgroundResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus hangupWaitingOrBackground(int32_t serial) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.calls.clear();
			ind = g.vocInd;
		}
		if (mResp) mResp->hangupWaitingOrBackgroundResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus rejectCall(int32_t serial) override {
		std::shared_ptr<rvoc::IRadioVoiceIndication> ind;
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.calls.clear();
			ind = g.vocInd;
		}
		if (mResp) mResp->rejectCallResponse(okInfo(serial));
		if (ind) ind->callStateChanged(r::RadioIndicationType::UNSOLICITED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getLastCallFailCause(int32_t serial) override {
		rvoc::LastCallFailCauseInfo info{};
		info.causeCode = rvoc::LastCallFailCause::NORMAL;
		if (mResp) mResp->getLastCallFailCauseResponse(okInfo(serial), info);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getMute(int32_t serial) override {
		if (mResp) mResp->getMuteResponse(okInfo(serial), mMute);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setMute(int32_t serial, bool enable) override {
		mMute = enable;
		if (mResp) mResp->setMuteResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getTtyMode(int32_t serial) override {
		if (mResp) mResp->getTtyModeResponse(okInfo(serial), rvoc::TtyMode::OFF);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setTtyMode(int32_t serial, rvoc::TtyMode) override {
		if (mResp) mResp->setTtyModeResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getClip(int32_t serial) override {
		if (mResp) mResp->getClipResponse(okInfo(serial), rvoc::ClipStatus::CLIP_PROVISIONED);
		return ScopedAStatus::ok();
	}
	ScopedAStatus isVoNrEnabled(int32_t serial) override {
		if (mResp) mResp->isVoNrEnabledResponse(okInfo(serial), false);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setVoNrEnabled(int32_t serial, bool) override {
		if (mResp) mResp->setVoNrEnabledResponse(okInfo(serial));
		return ScopedAStatus::ok();
	}
};

// --- vsock 7077 reader: receives mock SIM/signal/SMS/call commands from page ---
static void vsockReader() {
	for (;;) {
		int fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
		if (fd < 0) { sleep(2); continue; }
		struct sockaddr_vm sa{};
		sa.svm_family = AF_VSOCK;
		sa.svm_cid = VMADDR_CID_HOST;
		sa.svm_port = kVsockPort;
		if (connect(fd, reinterpret_cast<sockaddr*>(&sa), sizeof(sa)) < 0) {
			close(fd);
			sleep(2);
			continue;
		}
		{
			std::lock_guard<std::mutex> lk(g.mu);
			g.vsockFd = fd;
		}
		LOGI("connected to page on vsock %u", kVsockPort);
		std::string acc;
		char buf[1024];
		for (;;) {
			ssize_t n = read(fd, buf, sizeof(buf));
			if (n <= 0) break;
			acc.append(buf, n);
			size_t pos;
			while ((pos = acc.find('\n')) != std::string::npos) {
				std::string line = acc.substr(0, pos);
				acc.erase(0, pos + 1);
				if (!line.empty() && line.back() == '\r') line.pop_back();
				if (line.rfind("sim absent", 0) == 0) {
					std::shared_ptr<rsim::IRadioSimIndication> si;
					std::shared_ptr<rnet::IRadioNetworkIndication> ni;
					std::shared_ptr<rcfg::IRadioConfigIndication> ci;
					rcfg::SimSlotStatus ss;
					{
						std::lock_guard<std::mutex> lk(g.mu);
						g.simPresent = false;
						si = g.simInd; ni = g.netInd; ci = g.cfgInd;
						ss = g.makeSlotStatusLocked();
					}
					if (ci) ci->simSlotsStatusChanged(r::RadioIndicationType::UNSOLICITED, {ss});
					if (si) si->simStatusChanged(r::RadioIndicationType::UNSOLICITED);
					if (ni) ni->networkStateChanged(r::RadioIndicationType::UNSOLICITED);
					LOGI("sim -> absent");
				} else if (line.rfind("sim present ", 0) == 0) {
					char iccid[32], mcc[8], mnc[8], num[32];
					int consumed = 0;
					if (sscanf(line.c_str() + 12, "%31s %7s %7s %31s %n", iccid, mcc, mnc, num, &consumed) >= 4 && consumed > 0) {
						std::string op = line.substr(12 + consumed);
						std::shared_ptr<rsim::IRadioSimIndication> si;
						std::shared_ptr<rnet::IRadioNetworkIndication> ni;
						std::shared_ptr<rcfg::IRadioConfigIndication> ci;
						rcfg::SimSlotStatus ss;
						{
							std::lock_guard<std::mutex> lk(g.mu);
							g.simPresent = true;
							g.iccid = iccid;
							g.mcc = mcc;
							g.mnc = mnc;
							g.imsi = std::string(mcc) + std::string(mnc) + "000000001";
							g.number = num;
							if (!op.empty()) { g.opLong = op; g.opShort = op.substr(0, 8); }
							si = g.simInd; ni = g.netInd; ci = g.cfgInd;
							ss = g.makeSlotStatusLocked();
						}
						if (ci) ci->simSlotsStatusChanged(r::RadioIndicationType::UNSOLICITED, {ss});
						if (si) si->simStatusChanged(r::RadioIndicationType::UNSOLICITED);
						if (ni) ni->networkStateChanged(r::RadioIndicationType::UNSOLICITED);
						LOGI("sim -> present %s (%s%s %s)", iccid, mcc, mnc, op.c_str());
					}
				} else if (line.rfind("signal ", 0) == 0) {
					int dbm = atoi(line.c_str() + 7);
					std::shared_ptr<rnet::IRadioNetworkIndication> ni;
					rnet::SignalStrength ss;
					{
						std::lock_guard<std::mutex> lk(g.mu);
						g.rsrpDbm = std::clamp(dbm, -140, -44);
						ni = g.netInd;
						ss = g.makeSignalLocked();
					}
					if (ni) ni->currentSignalStrength(r::RadioIndicationType::UNSOLICITED, ss);
					LOGI("signal -> %d dBm", dbm);
				} else if (line.rfind("sms ", 0) == 0) {
					char from[64];
					int consumed = 0;
					if (sscanf(line.c_str() + 4, "%63s %n", from, &consumed) >= 1 && consumed > 0) {
						std::string text = line.substr(4 + consumed);
						auto pdu = encodeSmsDeliverPdu(from, text);
						std::shared_ptr<rmsg::IRadioMessagingIndication> mi;
						{ std::lock_guard<std::mutex> lk(g.mu); mi = g.msgInd; }
						if (mi) mi->newSms(r::RadioIndicationType::UNSOLICITED, pdu);
						LOGI("injected incoming SMS from %s (%zu bytes PDU)", from, pdu.size());
					}
				} else if (line.rfind("call ", 0) == 0) {
					std::string from = line.substr(5);
					std::shared_ptr<rvoc::IRadioVoiceIndication> vi;
					{
						std::lock_guard<std::mutex> lk(g.mu);
						MockCall mc{};
						mc.index = g.nextCallIdx++;
						mc.state = rvoc::Call::STATE_INCOMING;
						mc.isMT = true;
						mc.number = from.empty() ? "+15550199" : from;
						g.calls.push_back(mc);
						vi = g.vocInd;
					}
					if (vi) {
						vi->callStateChanged(r::RadioIndicationType::UNSOLICITED);
						rvoc::CdmaSignalInfoRecord rec{};
						vi->callRing(r::RadioIndicationType::UNSOLICITED, true, rec);
					}
					LOGI("incoming call from %s", from.c_str());
				} else if (line == "hangup") {
					std::shared_ptr<rvoc::IRadioVoiceIndication> vi;
					{
						std::lock_guard<std::mutex> lk(g.mu);
						g.calls.clear();
						vi = g.vocInd;
					}
					if (vi) vi->callStateChanged(r::RadioIndicationType::UNSOLICITED);
					LOGI("hangup all calls");
				}
			}
		}
		{
			std::lock_guard<std::mutex> lk(g.mu);
			if (g.vsockFd == fd) g.vsockFd = -1;
		}
		close(fd);
		sleep(2);
	}
}

template <typename Delegator, typename Impl>
static bool regSvc(const char* desc, const char* inst) {
	auto svc = ndk::SharedRefBase::make<Delegator>(ndk::SharedRefBase::make<Impl>());
	std::string name = std::string(desc) + "/" + inst;
	if (AServiceManager_addService(svc->asBinder().get(), name.c_str()) != STATUS_OK) {
		LOGW("failed to register %s", name.c_str());
		return false;
	}
	LOGI("registered %s", name.c_str());
	return true;
}

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(8);
	ABinderProcess_startThreadPool();
	std::thread(vsockReader).detach();

	bool ok = true;
	ok &= regSvc<rcfg::IRadioConfigDelegator, KwRadioConfig>(rcfg::IRadioConfig::descriptor, "default");
	ok &= regSvc<rmod::IRadioModemDelegator, KwRadioModem>(rmod::IRadioModem::descriptor, "slot1");
	ok &= regSvc<rsim::IRadioSimDelegator, KwRadioSim>(rsim::IRadioSim::descriptor, "slot1");
	ok &= regSvc<rnet::IRadioNetworkDelegator, KwRadioNetwork>(rnet::IRadioNetwork::descriptor, "slot1");
	ok &= regSvc<rdat::IRadioDataDelegator, KwRadioData>(rdat::IRadioData::descriptor, "slot1");
	ok &= regSvc<rmsg::IRadioMessagingDelegator, KwRadioMessaging>(rmsg::IRadioMessaging::descriptor, "slot1");
	ok &= regSvc<rvoc::IRadioVoiceDelegator, KwRadioVoice>(rvoc::IRadioVoice::descriptor, "slot1");
	if (!ok) return 1;

	ABinderProcess_joinThreadPool();
	return 0;
}
