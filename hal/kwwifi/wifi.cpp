// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.wifi-service.kwwifi: combined Android 16 Wi-Fi HAL
// (AIDL android.hardware.wifi V3 IWifi/default) and Supplicant HAL
// (AIDL android.hardware.wifi.supplicant V4 ISupplicant/default) over
// Linux cfg80211 + patched virt_wifi (HW-W2, journal#677, #679).
//
// Mock networks arrive from the page over vsock (host CID 2, port 7076) as
// line batches:
//   clear
//   net <bssid> <freq> <signal_dbm> <secure:0|1> <ssid>
//   commit
//   disconnect
// and are mirrored to /sys/kernel/virt_wifi/networks so Android's real
// wificond + WifiService see them in nl80211 scans. Connections drive
// NL80211_CMD_CONNECT / NL80211_CMD_DISCONNECT directly on wlan0 so
// virt_wifi raises carrier and forwards real Ethernet frames over buried_eth0.
#include <aidl/android/hardware/wifi/BnWifi.h>
#include <aidl/android/hardware/wifi/BnWifiChip.h>
#include <aidl/android/hardware/wifi/BnWifiStaIface.h>
#include <aidl/android/hardware/wifi/IWifiChipEventCallback.h>
#include <aidl/android/hardware/wifi/IWifiEventCallback.h>
#include <aidl/android/hardware/wifi/WifiBand.h>
#include <aidl/android/hardware/wifi/WifiChannelWidthInMhz.h>
#include <aidl/android/hardware/wifi/WifiIfaceMode.h>
#include <aidl/android/hardware/wifi/WifiStatusCode.h>
#include <aidl/android/hardware/wifi/supplicant/BnSupplicant.h>
#include <aidl/android/hardware/wifi/supplicant/BnSupplicantStaIface.h>
#include <aidl/android/hardware/wifi/supplicant/BnSupplicantStaNetwork.h>
#include <aidl/android/hardware/wifi/supplicant/ISupplicantCallback.h>
#include <aidl/android/hardware/wifi/supplicant/ISupplicantStaIfaceCallback.h>
#include <aidl/android/hardware/wifi/supplicant/SupplicantStatusCode.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <linux/genetlink.h>
#include <linux/netlink.h>
#include <linux/nl80211.h>
#include <linux/vm_sockets.h>
#include <net/if.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace wifi = aidl::android::hardware::wifi;
namespace sup = aidl::android::hardware::wifi::supplicant;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwwifi", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwwifi", __VA_ARGS__)

static constexpr unsigned kVsockPort = 7076;
static constexpr const char* kIfaceName = "wlan0";
static constexpr const char* kVirtWifiSysfs = "/sys/kernel/virt_wifi/networks";

static ScopedAStatus wifiErr(wifi::WifiStatusCode c) {
	return ScopedAStatus::fromServiceSpecificError(static_cast<int32_t>(c));
}
static ScopedAStatus supErr(sup::SupplicantStatusCode c) {
	return ScopedAStatus::fromServiceSpecificError(static_cast<int32_t>(c));
}

struct MockNet {
	std::array<uint8_t, 6> bssid{};
	int freq = 5240;
	int signal = -48;
	bool secure = false;
	std::string ssid;
};

static std::string formatMac(const std::array<uint8_t, 6>& m) {
	char buf[24];
	snprintf(buf, sizeof(buf), "%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
	return buf;
}

static bool parseMac(const char* s, std::array<uint8_t, 6>& out) {
	unsigned int b[6];
	if (sscanf(s, "%2x:%2x:%2x:%2x:%2x:%2x", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) != 6) return false;
	for (int i = 0; i < 6; i++) out[i] = static_cast<uint8_t>(b[i]);
	return true;
}

static std::array<uint8_t, 6> readIfaceMac(const char* ifname) {
	std::array<uint8_t, 6> mac = {0x02, 0x00, 0x00, 0x00, 0x00, 0x01};
	std::ifstream f(std::string("/sys/class/net/") + ifname + "/address");
	std::string line;
	if (std::getline(f, line)) parseMac(line.c_str(), mac);
	return mac;
}

static bool setIfaceUp(const char* ifname, bool up) {
	int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
	if (fd < 0) return false;
	struct ifreq ifr{};
	strncpy(ifr.ifr_name, ifname, IFNAMSIZ - 1);
	bool ok = false;
	if (ioctl(fd, SIOCGIFFLAGS, &ifr) == 0) {
		if (up) ifr.ifr_flags |= IFF_UP;
		else ifr.ifr_flags &= ~IFF_UP;
		ok = (ioctl(fd, SIOCSIFFLAGS, &ifr) == 0);
	}
	close(fd);
	return ok;
}

// --- Minimal raw NETLINK_GENERIC client for NL80211_CMD_CONNECT / DISCONNECT ---
namespace nl {
struct Msg {
	std::vector<uint8_t> buf;
	Msg(uint16_t type, uint16_t flags, uint8_t cmd, uint8_t version) {
		buf.resize(NLMSG_HDRLEN + GENL_HDRLEN, 0);
		auto* nlh = reinterpret_cast<nlmsghdr*>(buf.data());
		nlh->nlmsg_type = type;
		nlh->nlmsg_flags = flags;
		nlh->nlmsg_seq = 1;
		auto* gh = reinterpret_cast<genlmsghdr*>(buf.data() + NLMSG_HDRLEN);
		gh->cmd = cmd;
		gh->version = version;
	}
	void addAttr(uint16_t type, const void* data, size_t len) {
		size_t off = buf.size();
		size_t total = NLA_ALIGN(NLA_HDRLEN + len);
		buf.resize(off + total, 0);
		auto* nla = reinterpret_cast<nlattr*>(buf.data() + off);
		nla->nla_len = static_cast<uint16_t>(NLA_HDRLEN + len);
		nla->nla_type = type;
		if (len > 0) memcpy(buf.data() + off + NLA_HDRLEN, data, len);
	}
	void addU32(uint16_t type, uint32_t v) { addAttr(type, &v, sizeof(v)); }
	void addU16(uint16_t type, uint16_t v) { addAttr(type, &v, sizeof(v)); }
	void addStr(uint16_t type, const char* s) { addAttr(type, s, strlen(s) + 1); }
	void finish() {
		reinterpret_cast<nlmsghdr*>(buf.data())->nlmsg_len = static_cast<uint32_t>(buf.size());
	}
};

static int openGenl() {
	int fd = socket(AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_GENERIC);
	if (fd < 0) return -1;
	struct timeval tv{2, 0};
	setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
	struct sockaddr_nl sa{};
	sa.nl_family = AF_NETLINK;
	if (bind(fd, reinterpret_cast<sockaddr*>(&sa), sizeof(sa)) < 0) { close(fd); return -1; }
	return fd;
}

static int resolveNl80211Family(int fd) {
	Msg m(GENL_ID_CTRL, NLM_F_REQUEST | NLM_F_ACK, CTRL_CMD_GETFAMILY, 1);
	m.addStr(CTRL_ATTR_FAMILY_NAME, "nl80211");
	m.finish();
	if (send(fd, m.buf.data(), m.buf.size(), 0) < 0) return -1;
	uint8_t rx[4096];
	ssize_t n = recv(fd, rx, sizeof(rx), 0);
	if (n < static_cast<ssize_t>(NLMSG_HDRLEN)) return -1;
	auto* nlh = reinterpret_cast<nlmsghdr*>(rx);
	if (nlh->nlmsg_type == NLMSG_ERROR) return -1;
	size_t off = NLMSG_HDRLEN + GENL_HDRLEN;
	while (off + NLA_HDRLEN <= static_cast<size_t>(n)) {
		auto* nla = reinterpret_cast<nlattr*>(rx + off);
		if (nla->nla_len < NLA_HDRLEN) break;
		if (nla->nla_type == CTRL_ATTR_FAMILY_ID && nla->nla_len >= NLA_HDRLEN + 2) {
			uint16_t id = 0;
			memcpy(&id, rx + off + NLA_HDRLEN, 2);
			return id;
		}
		off += NLA_ALIGN(nla->nla_len);
	}
	return -1;
}

static int sendAndAck(int fd, Msg& m) {
	m.finish();
	if (send(fd, m.buf.data(), m.buf.size(), 0) < 0) return -errno;
	uint8_t rx[2048];
	ssize_t n = recv(fd, rx, sizeof(rx), 0);
	if (n < static_cast<ssize_t>(NLMSG_HDRLEN + sizeof(nlmsgerr))) return -EIO;
	auto* nlh = reinterpret_cast<nlmsghdr*>(rx);
	if (nlh->nlmsg_type == NLMSG_ERROR) {
		auto* err = reinterpret_cast<nlmsgerr*>(rx + NLMSG_HDRLEN);
		return err->error;
	}
	return 0;
}

static bool connect(const char* ifname, const std::string& ssid, const std::array<uint8_t, 6>& bssid, int freq) {
	unsigned ifidx = if_nametoindex(ifname);
	if (!ifidx) { LOGW("nl80211 connect: no ifindex for %s", ifname); return false; }
	int fd = openGenl();
	if (fd < 0) return false;
	int fam = resolveNl80211Family(fd);
	if (fam < 0) { close(fd); return false; }
	Msg m(static_cast<uint16_t>(fam), NLM_F_REQUEST | NLM_F_ACK, NL80211_CMD_CONNECT, 0);
	m.addU32(NL80211_ATTR_IFINDEX, ifidx);
	m.addAttr(NL80211_ATTR_SSID, ssid.data(), ssid.size());
	m.addAttr(NL80211_ATTR_MAC, bssid.data(), bssid.size());
	m.addU32(NL80211_ATTR_WIPHY_FREQ, static_cast<uint32_t>(freq));
	int rc = sendAndAck(fd, m);
	close(fd);
	LOGI("nl80211 connect %s (%s freq=%d): rc=%d", ssid.c_str(), formatMac(bssid).c_str(), freq, rc);
	return rc == 0 || rc == -EALREADY;
}

static bool disconnect(const char* ifname, uint16_t reason = 3) {
	unsigned ifidx = if_nametoindex(ifname);
	if (!ifidx) return false;
	int fd = openGenl();
	if (fd < 0) return false;
	int fam = resolveNl80211Family(fd);
	if (fam < 0) { close(fd); return false; }
	Msg m(static_cast<uint16_t>(fam), NLM_F_REQUEST | NLM_F_ACK, NL80211_CMD_DISCONNECT, 0);
	m.addU32(NL80211_ATTR_IFINDEX, ifidx);
	m.addU16(NL80211_ATTR_REASON_CODE, reason);
	int rc = sendAndAck(fd, m);
	close(fd);
	LOGI("nl80211 disconnect %s: rc=%d", ifname, rc);
	return rc == 0 || rc == -ENOTCONN || rc == -EINVAL;
}
} // namespace nl

// --- Shared mock network state (synced with /sys/kernel/virt_wifi/networks) ---
struct SharedState {
	std::mutex mu;
	std::vector<MockNet> nets;
	bool connected = false;
	MockNet active{};
	int activeNetId = -1;
	std::function<void()> onExternalDisconnect;

	SharedState() {
		nets = {
			{{0x02, 0x42, 0xac, 0x11, 0x00, 0x01}, 5240, -48, false, "Home-WiFi-5G"},
			{{0x02, 0x42, 0xac, 0x11, 0x00, 0x02}, 5240, -62, true, "Office-5G"},
			{{0x02, 0x42, 0xac, 0x11, 0x00, 0x03}, 2432, -75, false, "Cafe-Guest"},
		};
	}

	void writeSysfsLocked() {
		std::ofstream f(kVirtWifiSysfs, std::ios::trunc);
		if (!f) { LOGW("cannot open %s for writing", kVirtWifiSysfs); return; }
		if (nets.empty()) {
			f << "clear\n";
		} else {
			for (const auto& n : nets) {
				f << formatMac(n.bssid) << " " << n.freq << " " << n.signal << " "
				  << (n.secure ? 1 : 0) << " " << n.ssid << "\n";
			}
		}
		f.flush();
	}

	bool findNetworkLocked(const std::string& ssid, const std::vector<uint8_t>& bssid, MockNet& out) {
		bool checkBssid = (bssid.size() == 6 && std::any_of(bssid.begin(), bssid.end(), [](uint8_t b) { return b != 0; }));
		for (const auto& n : nets) {
			if (n.ssid != ssid) continue;
			if (checkBssid && memcmp(n.bssid.data(), bssid.data(), 6) != 0) continue;
			out = n;
			return true;
		}
		return false;
	}
};

static SharedState gState;

// ==================== android.hardware.wifi V3 ====================

class KwStaIfaceImpl : public wifi::IWifiStaIfaceDefault {
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus getName(std::string* out) override { *out = kIfaceName; return ScopedAStatus::ok(); }
	ScopedAStatus getFeatureSet(int32_t* out) override {
		*out = static_cast<int32_t>(wifi::IWifiStaIface::FeatureSetMask::STA_5G);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getFactoryMacAddress(std::array<uint8_t, 6>* out) override {
		*out = readIfaceMac(kIfaceName);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setMacAddress(const std::array<uint8_t, 6>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setScanMode(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus enableNdOffload(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus enableLinkLayerStatsCollection(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus disableLinkLayerStatsCollection() override { return ScopedAStatus::ok(); }
	ScopedAStatus setDtimMultiplier(int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus registerEventCallback(const std::shared_ptr<wifi::IWifiStaIfaceEventCallback>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus getApfPacketFilterCapabilities(wifi::StaApfPacketFilterCapabilities* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus getBackgroundScanCapabilities(wifi::StaBackgroundScanCapabilities* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus getRoamingCapabilities(wifi::StaRoamingCapabilities* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus configureRoaming(const wifi::StaRoamingConfig&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setRoamingState(wifi::StaRoamingState) override { return ScopedAStatus::ok(); }
	ScopedAStatus getLinkLayerStats(wifi::StaLinkLayerStats* out) override {
		*out = {};
		return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED);
	}
	ScopedAStatus startDebugPacketFateMonitoring() override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus getDebugRxPacketFates(std::vector<wifi::WifiDebugRxPacketFateReport>*) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus getDebugTxPacketFates(std::vector<wifi::WifiDebugTxPacketFateReport>*) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus getCachedScanData(wifi::CachedScanData*) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus twtGetCapabilities(wifi::TwtCapabilities*) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus installApfPacketFilter(const std::vector<uint8_t>&) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus readApfPacketFilterData(std::vector<uint8_t>*) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus startBackgroundScan(int32_t, const wifi::StaBackgroundScanParameters&) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus stopBackgroundScan(int32_t) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus startRssiMonitoring(int32_t, int32_t, int32_t) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus stopRssiMonitoring(int32_t) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus startSendingKeepAlivePackets(int32_t, const std::vector<uint8_t>&, char16_t, const std::array<uint8_t, 6>&, const std::array<uint8_t, 6>&, int32_t) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
	ScopedAStatus stopSendingKeepAlivePackets(int32_t) override { return wifiErr(wifi::WifiStatusCode::ERROR_NOT_SUPPORTED); }
};

class KwChipImpl : public wifi::IWifiChipDefault {
	std::mutex mMu;
	int32_t mMode = 0;
	bool mModeConfigured = false;
	std::shared_ptr<wifi::IWifiStaIface> mSta;
	std::vector<std::shared_ptr<wifi::IWifiChipEventCallback>> mCbs;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus getId(int32_t* out) override { *out = 0; return ScopedAStatus::ok(); }
	ScopedAStatus getFeatureSet(int32_t* out) override { *out = 0; return ScopedAStatus::ok(); }
	ScopedAStatus getAvailableModes(std::vector<wifi::IWifiChip::ChipMode>* out) override {
		wifi::IWifiChip::ChipMode m{};
		m.id = 0;
		wifi::IWifiChip::ChipConcurrencyCombination comb{};
		wifi::IWifiChip::ChipConcurrencyCombinationLimit lim{};
		lim.types = {wifi::IfaceConcurrencyType::STA};
		lim.maxIfaces = 1;
		comb.limits.push_back(lim);
		m.availableCombinations.push_back(comb);
		out->push_back(m);
		return ScopedAStatus::ok();
	}
	ScopedAStatus configureChip(int32_t modeId) override {
		std::vector<std::shared_ptr<wifi::IWifiChipEventCallback>> cbs;
		{
			std::lock_guard<std::mutex> lk(mMu);
			mMode = modeId;
			mModeConfigured = true;
			cbs = mCbs;
		}
		for (auto& cb : cbs) cb->onChipReconfigured(modeId);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getMode(int32_t* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (!mModeConfigured) return wifiErr(wifi::WifiStatusCode::ERROR_NOT_AVAILABLE);
		*out = mMode;
		return ScopedAStatus::ok();
	}
	ScopedAStatus createStaIface(std::shared_ptr<wifi::IWifiStaIface>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		setIfaceUp(kIfaceName, true);
		if (!mSta) mSta = ndk::SharedRefBase::make<wifi::IWifiStaIfaceDelegator>(ndk::SharedRefBase::make<KwStaIfaceImpl>());
		*out = mSta;
		LOGI("IWifiChip::createStaIface -> %s", kIfaceName);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getStaIfaceNames(std::vector<std::string>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		out->clear();
		if (mSta) out->push_back(kIfaceName);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getStaIface(const std::string& ifname, std::shared_ptr<wifi::IWifiStaIface>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (!mSta || ifname != kIfaceName) return wifiErr(wifi::WifiStatusCode::ERROR_INVALID_ARGS);
		*out = mSta;
		return ScopedAStatus::ok();
	}
	ScopedAStatus removeStaIface(const std::string& ifname) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (ifname == kIfaceName) mSta.reset();
		return ScopedAStatus::ok();
	}
	ScopedAStatus getApIfaceNames(std::vector<std::string>* out) override { out->clear(); return ScopedAStatus::ok(); }
	ScopedAStatus getNanIfaceNames(std::vector<std::string>* out) override { out->clear(); return ScopedAStatus::ok(); }
	ScopedAStatus getP2pIfaceNames(std::vector<std::string>* out) override { out->clear(); return ScopedAStatus::ok(); }
	ScopedAStatus registerEventCallback(const std::shared_ptr<wifi::IWifiChipEventCallback>& cb) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (cb) mCbs.push_back(cb);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getWifiChipCapabilities(wifi::WifiChipCapabilities* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus getSupportedRadioCombinations(std::vector<wifi::WifiRadioCombination>* out) override {
		wifi::WifiRadioCombination rc{};
		wifi::WifiRadioConfiguration c24{wifi::WifiBand::BAND_24GHZ, wifi::WifiAntennaMode::WIFI_ANTENNA_MODE_1X1};
		wifi::WifiRadioConfiguration c5{wifi::WifiBand::BAND_5GHZ, wifi::WifiAntennaMode::WIFI_ANTENNA_MODE_1X1};
		rc.radioConfigurations = {c24, c5};
		out->push_back(rc);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getUsableChannels(wifi::WifiBand, int32_t, int32_t, std::vector<wifi::WifiUsableChannel>* out) override {
		out->push_back({2432, wifi::WifiChannelWidthInMhz::WIDTH_20, static_cast<int32_t>(wifi::WifiIfaceMode::IFACE_MODE_STA)});
		out->push_back({5240, wifi::WifiChannelWidthInMhz::WIDTH_80, static_cast<int32_t>(wifi::WifiIfaceMode::IFACE_MODE_STA)});
		return ScopedAStatus::ok();
	}
	ScopedAStatus requestChipDebugInfo(wifi::IWifiChip::ChipDebugInfo* out) override {
		out->driverDescription = "virt_wifi";
		out->firmwareDescription = "kwwifi-1.0";
		return ScopedAStatus::ok();
	}
	ScopedAStatus getDebugRingBuffersStatus(std::vector<wifi::WifiDebugRingBufferStatus>* out) override { out->clear(); return ScopedAStatus::ok(); }
	ScopedAStatus getDebugHostWakeReasonStats(wifi::WifiDebugHostWakeReasonStats* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus setCountryCode(const std::array<uint8_t, 2>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus enableDebugErrorAlerts(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus startLoggingToDebugRingBuffer(const std::string&, wifi::WifiDebugRingBufferVerboseLevel, int32_t, int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus stopLoggingToDebugRingBuffer() override { return ScopedAStatus::ok(); }
	ScopedAStatus flushRingBufferToFile() override { return ScopedAStatus::ok(); }
	ScopedAStatus forceDumpToDebugRingBuffer(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setLatencyMode(wifi::IWifiChip::LatencyMode) override { return ScopedAStatus::ok(); }
	ScopedAStatus setMultiStaPrimaryConnection(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setMultiStaUseCase(wifi::IWifiChip::MultiStaUseCase) override { return ScopedAStatus::ok(); }
	ScopedAStatus resetTxPowerScenario() override { return ScopedAStatus::ok(); }
	ScopedAStatus selectTxPowerScenario(wifi::IWifiChip::TxPowerScenario) override { return ScopedAStatus::ok(); }
	ScopedAStatus setCoexUnsafeChannels(const std::vector<wifi::IWifiChip::CoexUnsafeChannel>&, int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus enableStaChannelForPeerNetwork(int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus setMloMode(wifi::IWifiChip::ChipMloMode) override { return ScopedAStatus::ok(); }
	ScopedAStatus setVoipMode(wifi::IWifiChip::VoipMode) override { return ScopedAStatus::ok(); }
};

class KwWifiImpl : public wifi::IWifiDefault {
	std::mutex mMu;
	bool mStarted = false;
	std::shared_ptr<wifi::IWifiChip> mChip;
	std::vector<std::shared_ptr<wifi::IWifiEventCallback>> mCbs;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus isStarted(bool* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		*out = mStarted;
		return ScopedAStatus::ok();
	}
	ScopedAStatus start() override {
		std::vector<std::shared_ptr<wifi::IWifiEventCallback>> cbs;
		{
			std::lock_guard<std::mutex> lk(mMu);
			mStarted = true;
			if (!mChip) mChip = ndk::SharedRefBase::make<wifi::IWifiChipDelegator>(ndk::SharedRefBase::make<KwChipImpl>());
			cbs = mCbs;
		}
		setIfaceUp(kIfaceName, true);
		LOGI("IWifi::start");
		for (auto& cb : cbs) cb->onStart();
		return ScopedAStatus::ok();
	}
	ScopedAStatus stop() override {
		std::vector<std::shared_ptr<wifi::IWifiEventCallback>> cbs;
		{
			std::lock_guard<std::mutex> lk(mMu);
			mStarted = false;
			mChip.reset();
			cbs = mCbs;
		}
		LOGI("IWifi::stop");
		for (auto& cb : cbs) cb->onStop();
		return ScopedAStatus::ok();
	}
	ScopedAStatus getChipIds(std::vector<int32_t>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		out->clear();
		if (mStarted) out->push_back(0);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getChip(int32_t chipId, std::shared_ptr<wifi::IWifiChip>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (!mStarted || chipId != 0 || !mChip) return wifiErr(wifi::WifiStatusCode::ERROR_NOT_STARTED);
		*out = mChip;
		return ScopedAStatus::ok();
	}
	ScopedAStatus registerEventCallback(const std::shared_ptr<wifi::IWifiEventCallback>& cb) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (cb) mCbs.push_back(cb);
		return ScopedAStatus::ok();
	}
};

// ==================== android.hardware.wifi.supplicant V4 ====================

class KwSupStaIfaceImpl;

struct NetCfg {
	int id = 0;
	std::vector<uint8_t> ssid;
	std::vector<uint8_t> bssid;
	sup::KeyMgmtMask keyMgmt = sup::KeyMgmtMask::NONE;
	sup::ProtoMask proto = static_cast<sup::ProtoMask>(0);
	sup::AuthAlgMask authAlg = sup::AuthAlgMask::OPEN;
	sup::PairwiseCipherMask pairwise = static_cast<sup::PairwiseCipherMask>(0);
	sup::GroupCipherMask group = static_cast<sup::GroupCipherMask>(0);
	std::string pskPassphrase;
	std::vector<uint8_t> psk;
	std::string saePassword;
	std::string idStr;
	bool scanSsid = false;
	bool requirePmf = false;
	bool enabled = false;
};

class KwSupStaIfaceImpl : public sup::ISupplicantStaIfaceDefault {
	std::mutex mMu;
	int mNextId = 0;
	std::map<int, std::shared_ptr<NetCfg>> mNets;
	std::vector<std::shared_ptr<sup::ISupplicantStaIfaceCallback>> mCbs;
	std::atomic<uint64_t> mConnGen{0};

	std::vector<std::shared_ptr<sup::ISupplicantStaIfaceCallback>> copyCbs() {
		std::lock_guard<std::mutex> lk(mMu);
		return mCbs;
	}

	void notifyState(sup::StaIfaceCallbackState st, int netId, const std::string& ssid,
					 const std::array<uint8_t, 6>& bssid, sup::KeyMgmtMask km, int freq) {
		sup::SupplicantStateChangeData d{};
		d.newState = st;
		d.id = netId;
		d.ssid.assign(ssid.begin(), ssid.end());
		d.bssid = bssid;
		d.keyMgmtMask = km;
		d.frequencyMhz = freq;
		d.filsHlpSent = false;
		for (auto& cb : copyCbs()) cb->onSupplicantStateChanged(d);
	}

public:
	void connectNetwork(std::shared_ptr<NetCfg> cfg) {
		uint64_t gen = ++mConnGen;
		std::thread([self = ref<KwSupStaIfaceImpl>(), cfg, gen]() {
			std::string ssid(cfg->ssid.begin(), cfg->ssid.end());
			MockNet target{};
			bool found = false;
			{
				std::lock_guard<std::mutex> lk(gState.mu);
				found = gState.findNetworkLocked(ssid, cfg->bssid, target);
			}
			if (!found) {
				LOGW("connect: SSID '%s' not in mock networks", ssid.c_str());
				for (auto& cb : self->copyCbs()) cb->onNetworkNotFound(cfg->ssid);
				return;
			}
			if (target.secure) {
				bool hasKey = !cfg->pskPassphrase.empty() || !cfg->psk.empty() || !cfg->saePassword.empty();
				if (!hasKey) {
					LOGW("connect: secure SSID '%s' rejected (no passphrase)", ssid.c_str());
					sup::AssociationRejectionData rej{};
					rej.ssid = cfg->ssid;
					rej.bssid.assign(target.bssid.begin(), target.bssid.end());
					rej.statusCode = sup::StaIfaceStatusCode::UNSPECIFIED_FAILURE;
					for (auto& cb : self->copyCbs()) cb->onAssociationRejected(rej);
					return;
				}
			}
			auto km = target.secure ? sup::KeyMgmtMask::WPA_PSK : sup::KeyMgmtMask::NONE;
			self->notifyState(sup::StaIfaceCallbackState::ASSOCIATING, cfg->id, ssid, target.bssid, km, target.freq);
			nl::disconnect(kIfaceName);
			usleep(50000);
			if (self->mConnGen.load() != gen) return;
			if (!nl::connect(kIfaceName, ssid, target.bssid, target.freq)) {
				sup::AssociationRejectionData rej{};
				rej.ssid = cfg->ssid;
				rej.bssid.assign(target.bssid.begin(), target.bssid.end());
				rej.statusCode = sup::StaIfaceStatusCode::UNSPECIFIED_FAILURE;
				for (auto& cb : self->copyCbs()) cb->onAssociationRejected(rej);
				return;
			}
			// virt_wifi completes cfg80211_connect_result + netif_carrier_on in 200 ms.
			usleep(350000);
			if (self->mConnGen.load() != gen) return;
			{
				std::lock_guard<std::mutex> lk(gState.mu);
				gState.connected = true;
				gState.active = target;
				gState.activeNetId = cfg->id;
			}
			std::vector<uint8_t> bssidVec(target.bssid.begin(), target.bssid.end());
			for (auto& cb : self->copyCbs()) {
				cb->onBssFrequencyChanged(target.freq);
				cb->onBssidChanged(sup::BssidChangeReason::ASSOC_COMPLETE, bssidVec);
			}
			self->notifyState(sup::StaIfaceCallbackState::ASSOCIATED, cfg->id, ssid, target.bssid, km, target.freq);
			self->notifyState(sup::StaIfaceCallbackState::COMPLETED, cfg->id, ssid, target.bssid, km, target.freq);
			LOGI("connected to '%s' (%s, %d dBm, %d MHz)", ssid.c_str(), formatMac(target.bssid).c_str(), target.signal, target.freq);
		}).detach();
	}

	void doDisconnect(bool locallyGenerated) {
		++mConnGen;
		MockNet prev{};
		int prevId = -1;
		bool wasConn = false;
		{
			std::lock_guard<std::mutex> lk(gState.mu);
			wasConn = gState.connected;
			prev = gState.active;
			prevId = gState.activeNetId;
			gState.connected = false;
			gState.activeNetId = -1;
		}
		nl::disconnect(kIfaceName);
		if (wasConn) {
			std::vector<uint8_t> bssidVec(prev.bssid.begin(), prev.bssid.end());
			for (auto& cb : copyCbs()) {
				cb->onDisconnected(bssidVec, locallyGenerated, sup::StaIfaceReasonCode::DEAUTH_LEAVING);
			}
		}
		std::array<uint8_t, 6> zero{};
		notifyState(sup::StaIfaceCallbackState::DISCONNECTED, prevId, "", zero, sup::KeyMgmtMask::NONE, 0);
	}

	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus getName(std::string* out) override { *out = kIfaceName; return ScopedAStatus::ok(); }
	ScopedAStatus getType(sup::IfaceType* out) override { *out = sup::IfaceType::STA; return ScopedAStatus::ok(); }
	ScopedAStatus getMacAddress(std::vector<uint8_t>* out) override {
		auto m = readIfaceMac(kIfaceName);
		out->assign(m.begin(), m.end());
		return ScopedAStatus::ok();
	}
	ScopedAStatus registerCallback(const std::shared_ptr<sup::ISupplicantStaIfaceCallback>& cb) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (cb) mCbs.push_back(cb);
		return ScopedAStatus::ok();
	}
	ScopedAStatus addNetwork(std::shared_ptr<sup::ISupplicantStaNetwork>* out) override;
	ScopedAStatus getNetwork(int32_t id, std::shared_ptr<sup::ISupplicantStaNetwork>* out) override;
	ScopedAStatus removeNetwork(int32_t id) override {
		{
			std::lock_guard<std::mutex> lk(mMu);
			if (!mNets.erase(id)) return supErr(sup::SupplicantStatusCode::FAILURE_NETWORK_UNKNOWN);
		}
		for (auto& cb : copyCbs()) cb->onNetworkRemoved(id);
		return ScopedAStatus::ok();
	}
	ScopedAStatus listNetworks(std::vector<int32_t>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		out->clear();
		for (const auto& kv : mNets) out->push_back(kv.first);
		return ScopedAStatus::ok();
	}
	ScopedAStatus disconnect() override {
		doDisconnect(true);
		return ScopedAStatus::ok();
	}
	ScopedAStatus reconnect() override {
		std::shared_ptr<NetCfg> target;
		{
			std::lock_guard<std::mutex> lk(mMu);
			for (const auto& kv : mNets) {
				if (kv.second->enabled && !kv.second->ssid.empty()) { target = kv.second; break; }
			}
		}
		if (target) connectNetwork(target);
		return ScopedAStatus::ok();
	}
	ScopedAStatus reassociate() override { return reconnect(); }
	ScopedAStatus enableAutoReconnect(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setPowerSave(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setSuspendModeEnabled(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setCountryCode(const std::vector<uint8_t>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setBtCoexistenceMode(sup::BtCoexistenceMode) override { return ScopedAStatus::ok(); }
	ScopedAStatus setBtCoexistenceScanModeEnabled(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setExternalSim(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setMboCellularDataStatus(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setQosPolicyFeatureEnabled(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsDeviceName(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsDeviceType(const std::vector<uint8_t>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsManufacturer(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsModelName(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsModelNumber(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsSerialNumber(const std::string&) override { return ScopedAStatus::ok(); }
	ScopedAStatus setWpsConfigMethods(sup::WpsConfigMethods) override { return ScopedAStatus::ok(); }
	ScopedAStatus startRxFilter() override { return ScopedAStatus::ok(); }
	ScopedAStatus stopRxFilter() override { return ScopedAStatus::ok(); }
	ScopedAStatus addRxFilter(sup::RxFilterType) override { return ScopedAStatus::ok(); }
	ScopedAStatus removeRxFilter(sup::RxFilterType) override { return ScopedAStatus::ok(); }
	ScopedAStatus removeAllQosPolicies() override { return ScopedAStatus::ok(); }
	ScopedAStatus disableMscs() override { return ScopedAStatus::ok(); }
	ScopedAStatus cancelWps() override { return ScopedAStatus::ok(); }
	ScopedAStatus filsHlpFlushRequest() override { return ScopedAStatus::ok(); }
	ScopedAStatus addExtRadioWork(const std::string&, int32_t, int32_t, int32_t* out) override { *out = 1; return ScopedAStatus::ok(); }
	ScopedAStatus removeExtRadioWork(int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus getUsdCapabilities(sup::UsdCapabilities* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus getKeyMgmtCapabilities(sup::KeyMgmtMask* out) override {
		*out = static_cast<sup::KeyMgmtMask>(
			static_cast<int32_t>(sup::KeyMgmtMask::NONE) |
			static_cast<int32_t>(sup::KeyMgmtMask::WPA_PSK) |
			static_cast<int32_t>(sup::KeyMgmtMask::SAE));
		return ScopedAStatus::ok();
	}
	ScopedAStatus getWpaDriverCapabilities(sup::WpaDriverCapabilitiesMask* out) override {
		*out = static_cast<sup::WpaDriverCapabilitiesMask>(0);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getConnectionCapabilities(sup::ConnectionCapabilities* out) override {
		*out = {};
		out->technology = sup::WifiTechnology::VHT;
		out->channelBandwidth = static_cast<int32_t>(sup::WifiChannelWidthInMhz::WIDTH_80);
		out->maxNumberTxSpatialStreams = 1;
		out->maxNumberRxSpatialStreams = 1;
		return ScopedAStatus::ok();
	}
	ScopedAStatus getConnectionMloLinksInfo(sup::MloLinksInfo* out) override { *out = {}; return ScopedAStatus::ok(); }
	ScopedAStatus getSignalPollResults(std::vector<sup::SignalPollResult>* out) override {
		out->clear();
		std::lock_guard<std::mutex> lk(gState.mu);
		if (gState.connected) {
			sup::SignalPollResult r{};
			r.linkId = 0;
			r.currentRssiDbm = gState.active.signal;
			r.txBitrateMbps = 54;
			r.rxBitrateMbps = 54;
			r.frequencyMhz = gState.active.freq;
			out->push_back(r);
		}
		return ScopedAStatus::ok();
	}
};

class KwSupStaNetworkImpl : public sup::ISupplicantStaNetworkDefault {
	std::shared_ptr<KwSupStaIfaceImpl> mIface;
	std::shared_ptr<NetCfg> mCfg;
public:
	KwSupStaNetworkImpl(std::shared_ptr<KwSupStaIfaceImpl> iface, std::shared_ptr<NetCfg> cfg)
		: mIface(std::move(iface)), mCfg(std::move(cfg)) {}

	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus getId(int32_t* out) override { *out = mCfg->id; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceName(std::string* out) override { *out = kIfaceName; return ScopedAStatus::ok(); }
	ScopedAStatus getType(sup::IfaceType* out) override { *out = sup::IfaceType::STA; return ScopedAStatus::ok(); }
	ScopedAStatus registerCallback(const std::shared_ptr<sup::ISupplicantStaNetworkCallback>&) override { return ScopedAStatus::ok(); }

	ScopedAStatus setSsid(const std::vector<uint8_t>& v) override { mCfg->ssid = v; return ScopedAStatus::ok(); }
	ScopedAStatus getSsid(std::vector<uint8_t>* out) override { *out = mCfg->ssid; return ScopedAStatus::ok(); }
	ScopedAStatus setBssid(const std::vector<uint8_t>& v) override { mCfg->bssid = v; return ScopedAStatus::ok(); }
	ScopedAStatus getBssid(std::vector<uint8_t>* out) override { *out = mCfg->bssid; return ScopedAStatus::ok(); }
	ScopedAStatus setKeyMgmt(sup::KeyMgmtMask v) override { mCfg->keyMgmt = v; return ScopedAStatus::ok(); }
	ScopedAStatus getKeyMgmt(sup::KeyMgmtMask* out) override { *out = mCfg->keyMgmt; return ScopedAStatus::ok(); }
	ScopedAStatus setProto(sup::ProtoMask v) override { mCfg->proto = v; return ScopedAStatus::ok(); }
	ScopedAStatus getProto(sup::ProtoMask* out) override { *out = mCfg->proto; return ScopedAStatus::ok(); }
	ScopedAStatus setAuthAlg(sup::AuthAlgMask v) override { mCfg->authAlg = v; return ScopedAStatus::ok(); }
	ScopedAStatus getAuthAlg(sup::AuthAlgMask* out) override { *out = mCfg->authAlg; return ScopedAStatus::ok(); }
	ScopedAStatus setPairwiseCipher(sup::PairwiseCipherMask v) override { mCfg->pairwise = v; return ScopedAStatus::ok(); }
	ScopedAStatus getPairwiseCipher(sup::PairwiseCipherMask* out) override { *out = mCfg->pairwise; return ScopedAStatus::ok(); }
	ScopedAStatus setGroupCipher(sup::GroupCipherMask v) override { mCfg->group = v; return ScopedAStatus::ok(); }
	ScopedAStatus getGroupCipher(sup::GroupCipherMask* out) override { *out = mCfg->group; return ScopedAStatus::ok(); }
	ScopedAStatus setGroupMgmtCipher(sup::GroupMgmtCipherMask) override { return ScopedAStatus::ok(); }
	ScopedAStatus setPskPassphrase(const std::string& v) override { mCfg->pskPassphrase = v; return ScopedAStatus::ok(); }
	ScopedAStatus getPskPassphrase(std::string* out) override { *out = mCfg->pskPassphrase; return ScopedAStatus::ok(); }
	ScopedAStatus setPsk(const std::vector<uint8_t>& v) override { mCfg->psk = v; return ScopedAStatus::ok(); }
	ScopedAStatus getPsk(std::vector<uint8_t>* out) override { *out = mCfg->psk; return ScopedAStatus::ok(); }
	ScopedAStatus setSaePassword(const std::string& v) override { mCfg->saePassword = v; return ScopedAStatus::ok(); }
	ScopedAStatus getSaePassword(std::string* out) override { *out = mCfg->saePassword; return ScopedAStatus::ok(); }
	ScopedAStatus setSaeH2eMode(sup::SaeH2eMode) override { return ScopedAStatus::ok(); }
	ScopedAStatus setIdStr(const std::string& v) override { mCfg->idStr = v; return ScopedAStatus::ok(); }
	ScopedAStatus getIdStr(std::string* out) override { *out = mCfg->idStr; return ScopedAStatus::ok(); }
	ScopedAStatus setScanSsid(bool v) override { mCfg->scanSsid = v; return ScopedAStatus::ok(); }
	ScopedAStatus getScanSsid(bool* out) override { *out = mCfg->scanSsid; return ScopedAStatus::ok(); }
	ScopedAStatus setRequirePmf(bool v) override { mCfg->requirePmf = v; return ScopedAStatus::ok(); }
	ScopedAStatus getRequirePmf(bool* out) override { *out = mCfg->requirePmf; return ScopedAStatus::ok(); }
	ScopedAStatus setProactiveKeyCaching(bool) override { return ScopedAStatus::ok(); }
	ScopedAStatus setUpdateIdentifier(int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus disableEht() override { return ScopedAStatus::ok(); }
	ScopedAStatus setVendorData(const std::vector<aidl::android::hardware::wifi::common::OuiKeyedData>&) override { return ScopedAStatus::ok(); }

	ScopedAStatus enable(bool noConnect) override {
		mCfg->enabled = true;
		if (!noConnect) mIface->connectNetwork(mCfg);
		return ScopedAStatus::ok();
	}
	ScopedAStatus disable() override {
		mCfg->enabled = false;
		return ScopedAStatus::ok();
	}
	ScopedAStatus select() override {
		mCfg->enabled = true;
		mIface->connectNetwork(mCfg);
		return ScopedAStatus::ok();
	}
};

ScopedAStatus KwSupStaIfaceImpl::addNetwork(std::shared_ptr<sup::ISupplicantStaNetwork>* out) {
	auto cfg = std::make_shared<NetCfg>();
	{
		std::lock_guard<std::mutex> lk(mMu);
		cfg->id = mNextId++;
		mNets[cfg->id] = cfg;
	}
	*out = ndk::SharedRefBase::make<sup::ISupplicantStaNetworkDelegator>(
		ndk::SharedRefBase::make<KwSupStaNetworkImpl>(ref<KwSupStaIfaceImpl>(), cfg));
	for (auto& cb : copyCbs()) cb->onNetworkAdded(cfg->id);
	return ScopedAStatus::ok();
}

ScopedAStatus KwSupStaIfaceImpl::getNetwork(int32_t id, std::shared_ptr<sup::ISupplicantStaNetwork>* out) {
	std::shared_ptr<NetCfg> cfg;
	{
		std::lock_guard<std::mutex> lk(mMu);
		auto it = mNets.find(id);
		if (it == mNets.end()) return supErr(sup::SupplicantStatusCode::FAILURE_NETWORK_UNKNOWN);
		cfg = it->second;
	}
	*out = ndk::SharedRefBase::make<sup::ISupplicantStaNetworkDelegator>(
		ndk::SharedRefBase::make<KwSupStaNetworkImpl>(ref<KwSupStaIfaceImpl>(), cfg));
	return ScopedAStatus::ok();
}

class KwSupplicantImpl : public sup::ISupplicantDefault {
	std::mutex mMu;
	std::shared_ptr<KwSupStaIfaceImpl> mStaImpl;
	std::shared_ptr<sup::ISupplicantStaIface> mSta;
	std::vector<std::shared_ptr<sup::ISupplicantCallback>> mCbs;
	sup::DebugLevel mLevel = sup::DebugLevel::INFO;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }
	ScopedAStatus addStaInterface(const std::string& ifName, std::shared_ptr<sup::ISupplicantStaIface>* out) override {
		std::vector<std::shared_ptr<sup::ISupplicantCallback>> cbs;
		{
			std::lock_guard<std::mutex> lk(mMu);
			if (!mStaImpl) {
				mStaImpl = ndk::SharedRefBase::make<KwSupStaIfaceImpl>();
				mSta = ndk::SharedRefBase::make<sup::ISupplicantStaIfaceDelegator>(mStaImpl);
				std::lock_guard<std::mutex> glk(gState.mu);
				gState.onExternalDisconnect = [w = std::weak_ptr<KwSupStaIfaceImpl>(mStaImpl)]() {
					if (auto s = w.lock()) s->doDisconnect(false);
				};
			}
			*out = mSta;
			cbs = mCbs;
		}
		LOGI("ISupplicant::addStaInterface(%s)", ifName.c_str());
		for (auto& cb : cbs) cb->onInterfaceCreated(ifName);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getStaInterface(const std::string& ifName, std::shared_ptr<sup::ISupplicantStaIface>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (!mSta || ifName != kIfaceName) return supErr(sup::SupplicantStatusCode::FAILURE_IFACE_UNKNOWN);
		*out = mSta;
		return ScopedAStatus::ok();
	}
	ScopedAStatus listInterfaces(std::vector<sup::IfaceInfo>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		out->clear();
		if (mSta) out->push_back({sup::IfaceType::STA, kIfaceName});
		return ScopedAStatus::ok();
	}
	ScopedAStatus removeInterface(const sup::IfaceInfo& info) override {
		std::vector<std::shared_ptr<sup::ISupplicantCallback>> cbs;
		{
			std::lock_guard<std::mutex> lk(mMu);
			if (info.name == kIfaceName) {
				if (mStaImpl) mStaImpl->doDisconnect(true);
				mSta.reset();
				mStaImpl.reset();
			}
			cbs = mCbs;
		}
		for (auto& cb : cbs) cb->onInterfaceRemoved(info.name);
		return ScopedAStatus::ok();
	}
	ScopedAStatus registerCallback(const std::shared_ptr<sup::ISupplicantCallback>& cb) override {
		std::lock_guard<std::mutex> lk(mMu);
		if (cb) mCbs.push_back(cb);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setDebugParams(sup::DebugLevel level, bool, bool) override { mLevel = level; return ScopedAStatus::ok(); }
	ScopedAStatus getDebugLevel(sup::DebugLevel* out) override { *out = mLevel; return ScopedAStatus::ok(); }
	ScopedAStatus isDebugShowKeysEnabled(bool* out) override { *out = false; return ScopedAStatus::ok(); }
	ScopedAStatus isDebugShowTimestampEnabled(bool* out) override { *out = false; return ScopedAStatus::ok(); }
	ScopedAStatus setConcurrencyPriority(sup::IfaceType) override { return ScopedAStatus::ok(); }
	ScopedAStatus registerNonStandardCertCallback(const std::shared_ptr<sup::INonStandardCertCallback>&) override { return ScopedAStatus::ok(); }
	ScopedAStatus terminate() override { return ScopedAStatus::ok(); }
};

// --- vsock 7076 reader: receives mock network list and disconnect commands from page ---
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
		LOGI("connected to page on vsock %u", kVsockPort);
		std::string acc;
		std::vector<MockNet> staged;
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
				if (line == "clear") {
					staged.clear();
				} else if (line.rfind("net ", 0) == 0) {
					char macStr[32];
					int freq = 5240, sig = -50, sec = 0, consumed = 0;
					if (sscanf(line.c_str() + 4, "%31s %d %d %d %n", macStr, &freq, &sig, &sec, &consumed) >= 4 && consumed > 0) {
						MockNet mn{};
						if (parseMac(macStr, mn.bssid)) {
							mn.freq = freq;
							mn.signal = sig;
							mn.secure = (sec != 0);
							mn.ssid = line.substr(4 + consumed);
							if (!mn.ssid.empty() && staged.size() < 16) staged.push_back(mn);
						}
					}
				} else if (line == "commit") {
					std::function<void()> disc;
					{
						std::lock_guard<std::mutex> lk(gState.mu);
						gState.nets = staged;
						gState.writeSysfsLocked();
						if (gState.connected) {
							MockNet tmp{};
							if (!gState.findNetworkLocked(gState.active.ssid, {}, tmp)) {
								disc = gState.onExternalDisconnect;
							}
						}
					}
					LOGI("updated mock networks (%zu entries)", staged.size());
					if (disc) disc();
				} else if (line == "disconnect") {
					std::function<void()> disc;
					{
						std::lock_guard<std::mutex> lk(gState.mu);
						disc = gState.onExternalDisconnect;
					}
					if (disc) disc();
				}
			}
		}
		close(fd);
		sleep(2);
	}
}

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(4);
	ABinderProcess_startThreadPool();

	{
		std::lock_guard<std::mutex> lk(gState.mu);
		gState.writeSysfsLocked();
	}
	std::thread(vsockReader).detach();

	auto wifiSvc = ndk::SharedRefBase::make<wifi::IWifiDelegator>(ndk::SharedRefBase::make<KwWifiImpl>());
	auto supSvc = ndk::SharedRefBase::make<sup::ISupplicantDelegator>(ndk::SharedRefBase::make<KwSupplicantImpl>());

	const std::string wifiName = std::string(wifi::IWifi::descriptor) + "/default";
	const std::string supName = std::string(sup::ISupplicant::descriptor) + "/default";

	if (AServiceManager_addService(wifiSvc->asBinder().get(), wifiName.c_str()) != STATUS_OK) {
		LOGW("failed to register %s", wifiName.c_str());
		return 1;
	}
	if (AServiceManager_addService(supSvc->asBinder().get(), supName.c_str()) != STATUS_OK) {
		LOGW("failed to register %s", supName.c_str());
		return 1;
	}
	LOGI("registered %s and %s", wifiName.c_str(), supName.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
