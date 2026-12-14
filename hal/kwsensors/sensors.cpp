// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.sensors-service.kwsensors: a sensors HAL (AIDL
// android.hardware.sensors V3, ISensors/default) whose values come from the
// page (HW-S1, journal#668, #669, docs/HARDWARE.md). Android sees an
// accelerometer, a gyroscope, a magnetometer, a light sensor, a proximity
// sensor and a barometer; its sensor service fuses the rotation vector,
// gravity and orientation from them. The page (or an agent: sensors.set,
// sensors.rotate) sends values over vsock (host CID 2, port 7075) as lines
// "accel x y z", "gyro x y z", "mag x y z", "light v", "prox v",
// "pressure v". Until it does, the values are the defaults below (the phone
// upright in portrait, still, in a lit room).
//
// Events go to Android through the fast message queue the framework hands
// to initialize(). It is written here directly, as libfmq's
// MessageQueueBase (system/libfmq android-16.0.0_r4, include/fmq/
// MessageQueueBase.h) does for a SynchronizedReadWrite queue: grantors
// READPTRPOS 0 and WRITEPTRPOS 1 are uint64 byte counters, DATAPTRPOS 2 the
// ring (its extent is the size), EVFLAGWORDPOS 3 the EventFlag word; a write
// copies whole messages at (writePtr % size) and then stores writePtr +=
// bytes with release order; the reader is woken as EventFlag::wake does
// (EventFlag.cpp): atomic OR of the bit, then FUTEX_WAKE_BITSET. The platform
// libfmq's C++ API is not used: it is built against the platform libc++,
// not the NDK's (journal#666, #667).
#include <aidl/android/hardware/sensors/BnSensors.h>
#include <aidl/android/hardware/sensors/ISensorsCallback.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <linux/futex.h>
#include <linux/vm_sockets.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <atomic>
#include <climits>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using namespace aidl::android::hardware::sensors;
using aidl::android::hardware::common::fmq::MQDescriptor;
using aidl::android::hardware::common::fmq::SynchronizedReadWrite;
using ndk::ScopedAStatus;
using Payload = Event::EventPayload;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwsensors", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwsensors", __VA_ARGS__)

static constexpr unsigned kPort = 7075;

enum Handle : int32_t {
	kAccel = 1,
	kGyro,
	kMag,
	kLight,
	kProx,
	kPressure,
	kStepCounter,
	kStepDetector,
	kSigMotion,
	kGyroUncal,
	kMagUncal,
	kCount = kMagUncal,
};

static int64_t bootNs() {
	timespec t;
	clock_gettime(CLOCK_BOOTTIME, &t);
	return int64_t(t.tv_sec) * 1000000000LL + t.tv_nsec;
}

/** The sensors Android sees; the handles are the enum above. */
static std::vector<SensorInfo> sensorList() {
	auto mk = [](int32_t h, const char* name, SensorType type, const char* typeStr, float range, float res, float power, int32_t minUs, int32_t maxUs, int32_t flags) {
		SensorInfo s;
		s.sensorHandle = h;
		s.name = name;
		s.vendor = "android-wasm";
		s.version = 1;
		s.type = type;
		s.typeAsString = typeStr;
		s.maxRange = range;
		s.resolution = res;
		s.power = power;
		s.minDelayUs = minUs;
		s.maxDelayUs = maxUs;
		s.fifoReservedEventCount = 0;
		s.fifoMaxEventCount = 0;
		s.flags = flags;
		return s;
	};
	constexpr int32_t kCont = SensorInfo::SENSOR_FLAG_BITS_CONTINUOUS_MODE;
	constexpr int32_t kOnChange = SensorInfo::SENSOR_FLAG_BITS_ON_CHANGE_MODE;
	constexpr int32_t kSpecial = SensorInfo::SENSOR_FLAG_BITS_SPECIAL_REPORTING_MODE;
	constexpr int32_t kOneShotWake = SensorInfo::SENSOR_FLAG_BITS_ONE_SHOT_MODE | SensorInfo::SENSOR_FLAG_BITS_WAKE_UP;
	return {
		mk(kAccel, "kwsensors Accelerometer", SensorType::ACCELEROMETER, "android.sensor.accelerometer", 78.4532f, 0.0023942f, 0.17f, 10000, 200000, kCont),
		mk(kGyro, "kwsensors Gyroscope", SensorType::GYROSCOPE, "android.sensor.gyroscope", 34.906586f, 0.0010652f, 0.57f, 10000, 200000, kCont),
		mk(kMag, "kwsensors Magnetometer", SensorType::MAGNETIC_FIELD, "android.sensor.magnetic_field", 4912.0f, 0.15f, 0.6f, 10000, 200000, kCont),
		mk(kLight, "kwsensors Light", SensorType::LIGHT, "android.sensor.light", 60000.0f, 1.0f, 0.1f, 0, 0, kOnChange),
		mk(kProx, "kwsensors Proximity", SensorType::PROXIMITY, "android.sensor.proximity", 5.0f, 5.0f, 0.1f, 0, 0, kOnChange),
		mk(kPressure, "kwsensors Barometer", SensorType::PRESSURE, "android.sensor.pressure", 1260.0f, 0.01f, 0.004f, 40000, 200000, kCont),
		mk(kStepCounter, "kwsensors Step Counter", SensorType::STEP_COUNTER, "android.sensor.step_counter", 1000000000.0f, 1.0f, 0.05f, 0, 0, kOnChange),
		mk(kStepDetector, "kwsensors Step Detector", SensorType::STEP_DETECTOR, "android.sensor.step_detector", 1.0f, 1.0f, 0.05f, 0, 0, kSpecial),
		mk(kSigMotion, "kwsensors Significant Motion", SensorType::SIGNIFICANT_MOTION, "android.sensor.significant_motion", 1.0f, 1.0f, 0.1f, -1, 0, kOneShotWake),
		mk(kGyroUncal, "kwsensors Gyroscope Uncalibrated", SensorType::GYROSCOPE_UNCALIBRATED, "android.sensor.gyroscope_uncalibrated", 34.906586f, 0.0010652f, 0.57f, 10000, 200000, kCont),
		mk(kMagUncal, "kwsensors Magnetometer Uncalibrated", SensorType::MAGNETIC_FIELD_UNCALIBRATED, "android.sensor.magnetic_field_uncalibrated", 4912.0f, 0.15f, 0.6f, 10000, 200000, kCont),
	};
}

/** The latest values, from the page; the defaults until it sends any. */
struct Values {
	float accel[3] = {0.0f, 9.80665f, 0.0f}; // upright, portrait
	float gyro[3] = {0, 0, 0};
	float mag[3] = {0.0f, 22.0f, -40.0f}; // µT, a mid-latitude field
	float light = 250.0f; // lux, an indoor room
	float prox = 5.0f; // cm: far (the sensor's max range)
	float pressure = 1013.25f; // hPa
	uint64_t stepCount = 0;
};

/** The framework's event queue, mapped, and its EventFlag word. */
class EventQueue {
	std::atomic<uint64_t>* mRead = nullptr;
	std::atomic<uint64_t>* mWrite = nullptr;
	uint8_t* mRing = nullptr;
	std::atomic<uint32_t>* mFlag = nullptr;
	size_t mSize = 0;
	std::vector<std::pair<void*, size_t>> mMaps;
	int64_t mDropped = 0;

	void* map(const MQDescriptor<Event, SynchronizedReadWrite>& d, size_t i) {
		const auto& g = d.grantors[i];
		if (g.fdIndex < 0 || size_t(g.fdIndex) >= d.handle.fds.size()) return nullptr;
		const long page = sysconf(_SC_PAGESIZE);
		const int64_t at = (int64_t(g.offset) / page) * page;
		const size_t len = size_t(g.extent + (g.offset - at));
		void* p = mmap(nullptr, len, PROT_READ | PROT_WRITE, MAP_SHARED, d.handle.fds[g.fdIndex].get(), at);
		if (p == MAP_FAILED) {
			LOGW("mmap grantor %zu: %s", i, strerror(errno));
			return nullptr;
		}
		mMaps.emplace_back(p, len);
		return static_cast<uint8_t*>(p) + (g.offset - at);
	}

public:
	~EventQueue() {
		for (auto& [p, len] : mMaps) munmap(p, len);
	}
	bool open(const MQDescriptor<Event, SynchronizedReadWrite>& d) {
		if (d.quantum != int32_t(sizeof(Event))) {
			LOGW("event queue quantum %d, Event is %zu bytes", d.quantum, sizeof(Event));
			return false;
		}
		if (d.grantors.size() < 4) {
			LOGW("event queue has %zu grantors, no EventFlag word", d.grantors.size());
			return false;
		}
		mRead = static_cast<std::atomic<uint64_t>*>(map(d, 0));
		mWrite = static_cast<std::atomic<uint64_t>*>(map(d, 1));
		mRing = static_cast<uint8_t*>(map(d, 2));
		mFlag = static_cast<std::atomic<uint32_t>*>(map(d, 3));
		mSize = size_t(d.grantors[2].extent);
		if (!mRead || !mWrite || !mRing || !mFlag || mSize < sizeof(Event) || mSize % sizeof(Event)) {
			LOGW("event queue not usable (size %zu)", mSize);
			return false;
		}
		LOGI("event queue: %zu events", mSize / sizeof(Event));
		return true;
	}
	/** Writes the events (all or none) and wakes the reader. */
	bool write(const Event* ev, size_t n) {
		const size_t bytes = n * sizeof(Event);
		uint64_t w = mWrite->load(std::memory_order_relaxed);
		const uint64_t r = mRead->load(std::memory_order_acquire);
		if (w < r || w - r > mSize || mSize - size_t(w - r) < bytes) {
			if (mDropped++ % 1000 == 0) LOGW("event queue full: %lld events dropped", (long long)mDropped);
			return false;
		}
		for (size_t i = 0; i < n; i++) {
			memcpy(mRing + (w % mSize), &ev[i], sizeof(Event));
			w += sizeof(Event);
		}
		mWrite->store(w, std::memory_order_release);
		const uint32_t bit = uint32_t(ISensors::EVENT_QUEUE_FLAG_BITS_READ_AND_PROCESS);
		const uint32_t old = mFlag->fetch_or(bit);
		if ((~old & bit) != 0) syscall(__NR_futex, mFlag, FUTEX_WAKE_BITSET, INT_MAX, nullptr, nullptr, bit);
		return true;
	}
};

class Sensors : public BnSensors {
	std::mutex mLock;
	std::condition_variable mWake;
	std::unique_ptr<EventQueue> mQueue;
	std::shared_ptr<ISensorsCallback> mCallback;
	Values mValues;
	bool mActive[kCount + 1] = {};
	int64_t mPeriodNs[kCount + 1] = {};
	int64_t mNextNs[kCount + 1] = {};
	bool mPending[kCount + 1] = {}; // an on-change / event-driven sensor's value to send
	int32_t mPendingSteps = 0; // queued step detector pulses

	static bool onChange(int32_t h) { return h == kLight || h == kProx || h == kStepCounter; }
	static bool eventDriven(int32_t h) { return onChange(h) || h == kStepDetector || h == kSigMotion; }
	static bool valid(int32_t h) { return h >= kAccel && h <= kCount; }

	Event eventLocked(int32_t h, int64_t t) const {
		Event e;
		e.timestamp = t;
		e.sensorHandle = h;
		auto vec3 = [&](const float* v) {
			Payload::Vec3 x;
			x.x = v[0];
			x.y = v[1];
			x.z = v[2];
			x.status = SensorStatus::ACCURACY_HIGH;
			e.payload.set<Payload::vec3>(x);
		};
		auto uncal = [&](const float* v) {
			Payload::Uncal u;
			u.x = v[0];
			u.y = v[1];
			u.z = v[2];
			u.xBias = 0.0f;
			u.yBias = 0.0f;
			u.zBias = 0.0f;
			e.payload.set<Payload::uncal>(u);
		};
		switch (h) {
		case kAccel: e.sensorType = SensorType::ACCELEROMETER; vec3(mValues.accel); break;
		case kGyro: e.sensorType = SensorType::GYROSCOPE; vec3(mValues.gyro); break;
		case kMag: e.sensorType = SensorType::MAGNETIC_FIELD; vec3(mValues.mag); break;
		case kLight: e.sensorType = SensorType::LIGHT; e.payload.set<Payload::scalar>(mValues.light); break;
		case kProx: e.sensorType = SensorType::PROXIMITY; e.payload.set<Payload::scalar>(mValues.prox); break;
		case kPressure: e.sensorType = SensorType::PRESSURE; e.payload.set<Payload::scalar>(mValues.pressure); break;
		case kStepCounter: e.sensorType = SensorType::STEP_COUNTER; e.payload.set<Payload::stepCount>(int64_t(mValues.stepCount)); break;
		case kStepDetector: e.sensorType = SensorType::STEP_DETECTOR; e.payload.set<Payload::scalar>(1.0f); break;
		case kSigMotion: e.sensorType = SensorType::SIGNIFICANT_MOTION; e.payload.set<Payload::scalar>(1.0f); break;
		case kGyroUncal: e.sensorType = SensorType::GYROSCOPE_UNCALIBRATED; uncal(mValues.gyro); break;
		case kMagUncal: e.sensorType = SensorType::MAGNETIC_FIELD_UNCALIBRATED; uncal(mValues.mag); break;
		}
		return e;
	}

	/** Sends what is due; sleeps until the next one, or for ever while nothing is active (no CPU). */
	void emitLoop() {
		std::unique_lock<std::mutex> g(mLock);
		for (;;) {
			const int64_t now = bootNs();
			std::vector<Event> out;
			int64_t next = INT64_MAX;
			for (int32_t h = kAccel; h <= kCount; h++) {
				if (!mActive[h]) continue;
				if (h == kStepDetector) {
					while (mPendingSteps > 0) {
						out.push_back(eventLocked(h, now));
						mPendingSteps--;
					}
					continue;
				}
				if (h == kSigMotion) {
					if (mPending[h]) {
						out.push_back(eventLocked(h, now));
						mPending[h] = false;
						mActive[h] = false; // one-shot sensor auto-disables after firing
					}
					continue;
				}
				if (onChange(h)) {
					if (mPending[h]) {
						out.push_back(eventLocked(h, now));
						mPending[h] = false;
					}
					continue;
				}
				if (mNextNs[h] <= now) {
					out.push_back(eventLocked(h, now));
					mNextNs[h] = std::max(mNextNs[h] + mPeriodNs[h], now + mPeriodNs[h] / 2);
				}
				next = std::min(next, mNextNs[h]);
			}
			if (!out.empty() && mQueue) mQueue->write(out.data(), out.size());
			if (next == INT64_MAX) mWake.wait(g);
			else mWake.wait_for(g, std::chrono::nanoseconds(std::max<int64_t>(next - bootNs(), 0)));
		}
	}

	/** Keeps a vsock connection to the page and takes its value lines. */
	void readValues() {
		for (;;) {
			int fd = socket(AF_VSOCK, SOCK_STREAM, 0);
			sockaddr_vm a{};
			a.svm_family = AF_VSOCK;
			a.svm_cid = VMADDR_CID_HOST;
			a.svm_port = kPort;
			if (fd >= 0 && connect(fd, reinterpret_cast<sockaddr*>(&a), sizeof(a)) == 0) {
				LOGI("connected to the page for sensor values");
				std::string line;
				char buf[512];
				ssize_t n;
				while ((n = read(fd, buf, sizeof(buf))) > 0) {
					for (ssize_t i = 0; i < n; i++) {
						if (buf[i] != '\n') { line += buf[i]; continue; }
						apply(line);
						line.clear();
					}
				}
			}
			if (fd >= 0) close(fd);
			sleep(2);
		}
	}

	void apply(const std::string& line) {
		char name[16];
		float v[3];
		int k = sscanf(line.c_str(), "%15s %f %f %f", name, &v[0], &v[1], &v[2]);
		if (k < 1) return;
		std::lock_guard<std::mutex> g(mLock);
		auto set3 = [&](float* dst) { if (k == 4) memcpy(dst, v, sizeof(v)); };
		auto set1 = [&](float* dst, int32_t h) {
			if (k >= 2 && *dst != v[0]) { *dst = v[0]; mPending[h] = true; }
		};
		if (!strcmp(name, "accel")) set3(mValues.accel);
		else if (!strcmp(name, "gyro")) set3(mValues.gyro);
		else if (!strcmp(name, "mag")) set3(mValues.mag);
		else if (!strcmp(name, "light")) set1(&mValues.light, kLight);
		else if (!strcmp(name, "prox")) set1(&mValues.prox, kProx);
		else if (!strcmp(name, "pressure")) { if (k >= 2) mValues.pressure = v[0]; }
		else if (!strcmp(name, "step")) {
			int32_t n = (k >= 2) ? int32_t(v[0]) : 1;
			if (n > 0) {
				mValues.stepCount += uint64_t(n);
				mPending[kStepCounter] = true;
				if (mActive[kStepDetector]) {
					mPendingSteps = std::min<int32_t>(mPendingSteps + std::min<int32_t>(n, 50), 50);
				}
			}
		} else if (!strcmp(name, "motion")) {
			if (mActive[kSigMotion]) mPending[kSigMotion] = true;
		} else return;
		mWake.notify_all();
	}

public:
	Sensors() {
		std::thread([this] { emitLoop(); }).detach();
		std::thread([this] { readValues(); }).detach();
	}

	ScopedAStatus getSensorsList(std::vector<SensorInfo>* out) override {
		*out = sensorList();
		return ScopedAStatus::ok();
	}
	ScopedAStatus initialize(const MQDescriptor<Event, SynchronizedReadWrite>& events, const MQDescriptor<int32_t, SynchronizedReadWrite>&,
				 const std::shared_ptr<ISensorsCallback>& cb) override {
		auto q = std::make_unique<EventQueue>();
		if (!q->open(events)) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		std::lock_guard<std::mutex> g(mLock);
		// A second initialize (the framework restarted): start again with nothing active.
		for (int32_t h = kAccel; h <= kCount; h++) mActive[h] = mPending[h] = false;
		mPendingSteps = 0;
		mQueue = std::move(q);
		mCallback = cb;
		LOGI("initialized");
		return ScopedAStatus::ok();
	}
	ScopedAStatus activate(int32_t h, bool enabled) override {
		if (!valid(h)) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		std::lock_guard<std::mutex> g(mLock);
		mActive[h] = enabled;
		if (enabled) {
			if (!mPeriodNs[h]) mPeriodNs[h] = 200000000LL;
			mNextNs[h] = bootNs();
			mPending[h] = onChange(h); // an on-change sensor reports its value on activation
			if (h == kStepDetector) mPendingSteps = 0;
		} else {
			if (h == kStepDetector) mPendingSteps = 0;
			if (h == kSigMotion) mPending[h] = false;
		}
		mWake.notify_all();
		return ScopedAStatus::ok();
	}
	ScopedAStatus batch(int32_t h, int64_t periodNs, int64_t) override {
		if (!valid(h)) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		std::lock_guard<std::mutex> g(mLock);
		mPeriodNs[h] = std::min<int64_t>(std::max<int64_t>(periodNs, 10000000LL), 200000000LL);
		mWake.notify_all();
		return ScopedAStatus::ok();
	}
	ScopedAStatus flush(int32_t h) override {
		if (!valid(h)) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		std::lock_guard<std::mutex> g(mLock);
		Event e;
		e.timestamp = 0;
		e.sensorHandle = h;
		e.sensorType = SensorType::META_DATA;
		Payload::MetaData m;
		m.what = Payload::MetaData::MetaDataEventType::META_DATA_FLUSH_COMPLETE;
		e.payload.set<Payload::meta>(m);
		if (mQueue) mQueue->write(&e, 1);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setOperationMode(ISensors::OperationMode mode) override {
		return mode == ISensors::OperationMode::NORMAL ? ScopedAStatus::ok() : ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION);
	}
	ScopedAStatus injectSensorData(const Event&) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus registerDirectChannel(const ISensors::SharedMemInfo&, int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus unregisterDirectChannel(int32_t) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus configDirectReport(int32_t, int32_t, ISensors::RateLevel, int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
};

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(2);
	ABinderProcess_startThreadPool();
	auto s = ndk::SharedRefBase::make<Sensors>();
	const std::string name = std::string(Sensors::descriptor) + "/default";
	binder_status_t st = AServiceManager_addService(s->asBinder().get(), name.c_str());
	if (st != STATUS_OK) {
		LOGW("addService %s: %d", name.c_str(), st);
		return 1;
	}
	LOGI("%s registered", name.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
