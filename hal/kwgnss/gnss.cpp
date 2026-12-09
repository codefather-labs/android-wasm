// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.gnss-service.kwgnss: a GNSS HAL (AIDL android.hardware.gnss
// V2, IGnss/default) whose fixes come from the page (HW-G, journal#628, #639,
// docs/HARDWARE.md). Android sees a GPS receiver: LocationManager's "gps"
// provider, satellites in view, NMEA. The position is a mock the page or an
// agent sets (location.set / location.route); the page sends it over vsock
// (host CID 2, port 7074) as lines "lat lon alt accuracy speed bearing".
// Until the page sends one, the fix is the default below.
#include <aidl/android/hardware/gnss/BnGnss.h>
#include <aidl/android/hardware/gnss/IGnssCallback.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <linux/vm_sockets.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using namespace aidl::android::hardware::gnss;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwgnss", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwgnss", __VA_ARGS__)

static constexpr unsigned kPort = 7074;

struct Fix {
	double lat = 44.4268, lon = 26.1025; // Bucharest, the preset's time zone; the page sends its own at once
	double alt = 80, acc = 5, speed = 0, bearing = 0;
};

static std::mutex gFixLock;
static Fix gFix;

static int64_t nowMs() {
	return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}
static int64_t bootNs() {
	timespec t;
	clock_gettime(CLOCK_BOOTTIME, &t);
	return int64_t(t.tv_sec) * 1000000000LL + t.tv_nsec;
}

/** Keeps a vsock connection to the page and takes its position lines. */
static void readFixes() {
	for (;;) {
		int fd = socket(AF_VSOCK, SOCK_STREAM, 0);
		sockaddr_vm a{};
		a.svm_family = AF_VSOCK;
		a.svm_cid = VMADDR_CID_HOST;
		a.svm_port = kPort;
		if (fd >= 0 && connect(fd, reinterpret_cast<sockaddr*>(&a), sizeof(a)) == 0) {
			LOGI("connected to the page for positions");
			std::string line;
			char buf[512];
			ssize_t n;
			while ((n = read(fd, buf, sizeof(buf))) > 0) {
				for (ssize_t i = 0; i < n; i++) {
					if (buf[i] != '\n') { line += buf[i]; continue; }
					Fix f;
					if (sscanf(line.c_str(), "%lf %lf %lf %lf %lf %lf", &f.lat, &f.lon, &f.alt, &f.acc, &f.speed, &f.bearing) == 6) {
						std::lock_guard<std::mutex> g(gFixLock);
						gFix = f;
					}
					line.clear();
				}
			}
		}
		if (fd >= 0) close(fd);
		sleep(2);
	}
}

/** An NMEA coordinate: ddmm.mmmm with its hemisphere. */
static std::string nmeaCoord(double v, bool lat) {
	char out[32];
	double a = std::fabs(v);
	int d = int(a);
	snprintf(out, sizeof(out), lat ? "%02d%07.4f,%c" : "%03d%07.4f,%c", d, (a - d) * 60, lat ? (v >= 0 ? 'N' : 'S') : (v >= 0 ? 'E' : 'W'));
	return out;
}
static std::string nmeaSentence(const std::string& body) {
	unsigned char c = 0;
	for (char ch : body) c ^= static_cast<unsigned char>(ch);
	char tail[8];
	snprintf(tail, sizeof(tail), "*%02X\r\n", c);
	return "$" + body + tail;
}

class Gnss : public BnGnss {
	std::mutex mLock;
	std::condition_variable mWake;
	std::shared_ptr<IGnssCallback> mCb;
	bool mStarted = false, mNmea = true, mSv = true, mClosed = false;
	int mIntervalMs = 1000;
	std::thread mThread;

	static ScopedAStatus unsupported() { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }

	void report() {
		std::unique_lock<std::mutex> l(mLock);
		for (;;) {
			mWake.wait_for(l, std::chrono::milliseconds(mIntervalMs), [&] { return mClosed; });
			if (mClosed) return;
			if (!mStarted || !mCb) continue;
			auto cb = mCb;
			bool sv = mSv, nmea = mNmea;
			l.unlock();
			Fix f;
			{
				std::lock_guard<std::mutex> g(gFixLock);
				f = gFix;
			}
			GnssLocation loc;
			loc.gnssLocationFlags = GnssLocation::HAS_LAT_LONG | GnssLocation::HAS_ALTITUDE | GnssLocation::HAS_SPEED | GnssLocation::HAS_BEARING |
				GnssLocation::HAS_HORIZONTAL_ACCURACY | GnssLocation::HAS_VERTICAL_ACCURACY | GnssLocation::HAS_SPEED_ACCURACY | GnssLocation::HAS_BEARING_ACCURACY;
			loc.latitudeDegrees = f.lat;
			loc.longitudeDegrees = f.lon;
			loc.altitudeMeters = f.alt;
			loc.speedMetersPerSec = f.speed;
			loc.bearingDegrees = f.bearing;
			loc.horizontalAccuracyMeters = f.acc;
			loc.verticalAccuracyMeters = f.acc * 1.5;
			loc.speedAccuracyMetersPerSecond = 0.5;
			loc.bearingAccuracyDegrees = 5;
			loc.timestampMillis = nowMs();
			loc.elapsedRealtime.flags = ElapsedRealtime::HAS_TIMESTAMP_NS | ElapsedRealtime::HAS_TIME_UNCERTAINTY_NS;
			loc.elapsedRealtime.timestampNs = bootNs();
			loc.elapsedRealtime.timeUncertaintyNs = 1000000;
			if (sv) {
				// A plausible sky: GPS and Galileo satellites around, most used in the fix.
				static const struct { int svid; GnssConstellationType c; float el, az, cn0; } sky[] = {
					{2, GnssConstellationType::GPS, 62, 45, 38}, {5, GnssConstellationType::GPS, 41, 120, 35}, {12, GnssConstellationType::GPS, 28, 210, 31},
					{15, GnssConstellationType::GPS, 55, 300, 37}, {19, GnssConstellationType::GPS, 18, 80, 27}, {24, GnssConstellationType::GPS, 35, 170, 33},
					{4, GnssConstellationType::GALILEO, 47, 260, 36}, {11, GnssConstellationType::GALILEO, 22, 20, 29}, {30, GnssConstellationType::GALILEO, 66, 150, 39},
				};
				std::vector<IGnssCallback::GnssSvInfo> list;
				for (const auto& s : sky) {
					IGnssCallback::GnssSvInfo i;
					i.svid = s.svid;
					i.constellation = s.c;
					i.cN0Dbhz = s.cn0;
					i.basebandCN0DbHz = s.cn0 - 3;
					i.elevationDegrees = s.el;
					i.azimuthDegrees = s.az;
					i.carrierFrequencyHz = 1575420000LL;
					i.svFlag = int(IGnssCallback::GnssSvFlags::HAS_EPHEMERIS_DATA) | int(IGnssCallback::GnssSvFlags::HAS_ALMANAC_DATA) |
						int(IGnssCallback::GnssSvFlags::HAS_CARRIER_FREQUENCY) | (s.cn0 >= 30 ? int(IGnssCallback::GnssSvFlags::USED_IN_FIX) : 0);
					list.push_back(i);
				}
				cb->gnssSvStatusCb(list);
			}
			cb->gnssLocationCb(loc);
			if (nmea) {
				time_t t = time(nullptr);
				tm u;
				gmtime_r(&t, &u);
				char hms[16];
				snprintf(hms, sizeof(hms), "%02d%02d%02d.00", u.tm_hour, u.tm_min, u.tm_sec);
				char rest[96];
				snprintf(rest, sizeof(rest), ",1,08,0.9,%.1f,M,0.0,M,,", f.alt);
				cb->gnssNmeaCb(loc.timestampMillis, nmeaSentence(std::string("GPGGA,") + hms + "," + nmeaCoord(f.lat, true) + "," + nmeaCoord(f.lon, false) + rest));
			}
			l.lock();
		}
	}

public:
	Gnss() { mThread = std::thread([this] { report(); }); }
	~Gnss() override {
		{
			std::lock_guard<std::mutex> g(mLock);
			mClosed = true;
		}
		mWake.notify_all();
		if (mThread.joinable()) mThread.join();
	}

	ScopedAStatus setCallback(const std::shared_ptr<IGnssCallback>& cb) override {
		if (!cb) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		{
			std::lock_guard<std::mutex> g(mLock);
			mCb = cb;
		}
		cb->gnssSetCapabilitiesCb(IGnssCallback::CAPABILITY_SCHEDULING);
		IGnssCallback::GnssSystemInfo info;
		info.yearOfHw = 2026;
		info.name = "android-wasm kwgnss";
		cb->gnssSetSystemInfoCb(info);
		LOGI("callback set");
		return ScopedAStatus::ok();
	}
	ScopedAStatus close() override {
		std::lock_guard<std::mutex> g(mLock);
		mStarted = false;
		mCb = nullptr;
		return ScopedAStatus::ok();
	}
	ScopedAStatus start() override {
		std::shared_ptr<IGnssCallback> cb;
		{
			std::lock_guard<std::mutex> g(mLock);
			mStarted = true;
			cb = mCb;
		}
		if (cb) {
			cb->gnssStatusCb(IGnssCallback::GnssStatusValue::ENGINE_ON);
			cb->gnssStatusCb(IGnssCallback::GnssStatusValue::SESSION_BEGIN);
		}
		mWake.notify_all();
		LOGI("start");
		return ScopedAStatus::ok();
	}
	ScopedAStatus stop() override {
		std::shared_ptr<IGnssCallback> cb;
		{
			std::lock_guard<std::mutex> g(mLock);
			mStarted = false;
			cb = mCb;
		}
		if (cb) {
			cb->gnssStatusCb(IGnssCallback::GnssStatusValue::SESSION_END);
			cb->gnssStatusCb(IGnssCallback::GnssStatusValue::ENGINE_OFF);
		}
		LOGI("stop");
		return ScopedAStatus::ok();
	}
	ScopedAStatus setPositionMode(const IGnss::PositionModeOptions& o) override {
		std::lock_guard<std::mutex> g(mLock);
		mIntervalMs = o.minIntervalMs >= 1000 ? o.minIntervalMs : 1000;
		return ScopedAStatus::ok();
	}
	ScopedAStatus startSvStatus() override { std::lock_guard<std::mutex> g(mLock); mSv = true; return ScopedAStatus::ok(); }
	ScopedAStatus stopSvStatus() override { std::lock_guard<std::mutex> g(mLock); mSv = false; return ScopedAStatus::ok(); }
	ScopedAStatus startNmea() override { std::lock_guard<std::mutex> g(mLock); mNmea = true; return ScopedAStatus::ok(); }
	ScopedAStatus stopNmea() override { std::lock_guard<std::mutex> g(mLock); mNmea = false; return ScopedAStatus::ok(); }
	ScopedAStatus injectTime(int64_t, int64_t, int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus injectLocation(const GnssLocation&) override { return ScopedAStatus::ok(); }
	ScopedAStatus injectBestLocation(const GnssLocation&) override { return ScopedAStatus::ok(); }
	ScopedAStatus deleteAidingData(IGnss::GnssAidingData) override { return ScopedAStatus::ok(); }

	// Extensions: none, all answered "unsupported". Android's GnssNative checks the
	// status, not the interface: an OK with null (allowed for the @nullable ones by
	// the AIDL) makes it wrap null and crash system_server in
	// GnssPsdsAidl::setCallback during GnssNative_init (journal#640).
	ScopedAStatus getExtensionPsds(std::shared_ptr<IGnssPsds>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssBatching(std::shared_ptr<IGnssBatching>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssGeofence(std::shared_ptr<IGnssGeofence>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssNavigationMessage(std::shared_ptr<IGnssNavigationMessageInterface>*) override { return unsupported(); }
	ScopedAStatus getExtensionMeasurementCorrections(std::shared_ptr<measurement_corrections::IMeasurementCorrectionsInterface>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssConfiguration(std::shared_ptr<IGnssConfiguration>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssMeasurement(std::shared_ptr<IGnssMeasurementInterface>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssPowerIndication(std::shared_ptr<IGnssPowerIndication>*) override { return unsupported(); }
	ScopedAStatus getExtensionAGnss(std::shared_ptr<IAGnss>*) override { return unsupported(); }
	ScopedAStatus getExtensionAGnssRil(std::shared_ptr<IAGnssRil>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssDebug(std::shared_ptr<IGnssDebug>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssVisibilityControl(std::shared_ptr<visibility_control::IGnssVisibilityControl>*) override { return unsupported(); }
	ScopedAStatus getExtensionGnssAntennaInfo(std::shared_ptr<IGnssAntennaInfo>*) override { return unsupported(); }
};

int main() {
	std::thread(readFixes).detach();
	ABinderProcess_setThreadPoolMaxThreadCount(1);
	auto gnss = ndk::SharedRefBase::make<Gnss>();
	const std::string name = std::string(Gnss::descriptor) + "/default";
	binder_status_t st = AServiceManager_addService(gnss->asBinder().get(), name.c_str());
	if (st != STATUS_OK) {
		LOGW("addService %s: %d", name.c_str(), st);
		return 1;
	}
	LOGI("%s registered", name.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
