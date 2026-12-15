// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.vibrator-service.kwvibrator: a virtual Vibrator HAL (AIDL
// android.hardware.vibrator V3, IVibrator/default, HW-V1 journal#773, #774).
// Android's VibratorManagerService discovers IVibrator/default and routes
// VibrationEffect / HapticFeedback calls here. Events are streamed over vsock
// (host CID 2, port 7078) as newline-delimited commands:
//   "on <timeoutMs> <amplitude>"
//   "off"
//   "amp <amplitude>"
//   "effect <effectId> <strength> <durationMs>"
#include <aidl/android/hardware/vibrator/BnVibrator.h>
#include <aidl/android/hardware/vibrator/IVibratorCallback.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <linux/vm_sockets.h>
#include <poll.h>
#include <sys/eventfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using namespace aidl::android::hardware::vibrator;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwvibrator", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwvibrator", __VA_ARGS__)

static constexpr unsigned kPort = 7078;
static constexpr size_t kMaxQueue = 256;

static int32_t effectDurationMs(Effect effect) {
	switch (effect) {
	case Effect::CLICK: return 20;
	case Effect::DOUBLE_CLICK: return 50;
	case Effect::TICK: return 10;
	case Effect::THUD: return 35;
	case Effect::POP: return 25;
	case Effect::HEAVY_CLICK: return 40;
	default: return -1;
	}
}

static bool validStrength(EffectStrength s) {
	return s == EffectStrength::LIGHT || s == EffectStrength::MEDIUM || s == EffectStrength::STRONG;
}

class Vibrator : public BnVibrator {
	std::mutex mLock;
	std::condition_variable mTimerCv;
	bool mActive = false;
	uint64_t mSeq = 0;
	float mAmplitude = 1.0f;
	std::chrono::steady_clock::time_point mEndTime{};
	std::shared_ptr<IVibratorCallback> mCallback;

	std::mutex mTxLock;
	std::deque<std::string> mTxQueue;
	int mWakeFd = -1;

	void enqueueLine(std::string line) {
		{
			std::lock_guard<std::mutex> g(mTxLock);
			if (mTxQueue.size() >= kMaxQueue) mTxQueue.pop_front();
			mTxQueue.push_back(std::move(line));
		}
		if (mWakeFd >= 0) {
			uint64_t one = 1;
			ssize_t r = write(mWakeFd, &one, sizeof(one));
			(void)r;
		}
	}

	void timerLoop() {
		std::unique_lock<std::mutex> g(mLock);
		for (;;) {
			if (!mActive) {
				mTimerCv.wait(g);
				continue;
			}
			const uint64_t seq = mSeq;
			const auto end = mEndTime;
			if (mTimerCv.wait_until(g, end) == std::cv_status::timeout && mActive && mSeq == seq) {
				auto cb = std::move(mCallback);
				mActive = false;
				g.unlock();
				if (cb) cb->onComplete();
				g.lock();
			}
		}
	}

	void vsockLoop() {
		for (;;) {
			int fd = socket(AF_VSOCK, SOCK_STREAM, 0);
			sockaddr_vm a{};
			a.svm_family = AF_VSOCK;
			a.svm_cid = VMADDR_CID_HOST;
			a.svm_port = kPort;
			if (fd >= 0 && connect(fd, reinterpret_cast<sockaddr*>(&a), sizeof(a)) == 0) {
				LOGI("connected to host vsock port %u", kPort);
				bool ok = true;
				while (ok) {
					std::string line;
					{
						std::lock_guard<std::mutex> g(mTxLock);
						if (!mTxQueue.empty()) line = mTxQueue.front();
					}
					if (line.empty()) {
						// Poll both the vsock fd (for peer close / snapshot restore)
						// and mWakeFd (for newly enqueued vibration events).
						pollfd fds[2]{};
						fds[0].fd = fd;
						fds[0].events = POLLIN | POLLRDHUP;
						fds[1].fd = mWakeFd;
						fds[1].events = POLLIN;
						int rc = poll(fds, mWakeFd >= 0 ? 2 : 1, 2000);
						if (rc < 0) {
							if (errno == EINTR) continue;
							ok = false;
							break;
						}
						if (fds[0].revents & (POLLERR | POLLHUP | POLLRDHUP | POLLNVAL)) {
							ok = false;
							break;
						}
						if (fds[0].revents & POLLIN) {
							char buf[64];
							ssize_t n = recv(fd, buf, sizeof(buf), MSG_DONTWAIT);
							if (n <= 0) {
								ok = false;
								break;
							}
						}
						if (mWakeFd >= 0 && (fds[1].revents & POLLIN)) {
							uint64_t val = 0;
							ssize_t r = read(mWakeFd, &val, sizeof(val));
							(void)r;
						}
						continue;
					}
					const char* p = line.data();
					size_t left = line.size();
					while (left > 0) {
						ssize_t n = send(fd, p, left, MSG_NOSIGNAL);
						if (n <= 0) {
							ok = false;
							break;
						}
						p += n;
						left -= size_t(n);
					}
					if (ok) {
						std::lock_guard<std::mutex> g(mTxLock);
						if (!mTxQueue.empty()) mTxQueue.pop_front();
					}
				}
				LOGW("vsock connection lost, reconnecting");
			}
			if (fd >= 0) close(fd);
			sleep(2);
		}
	}

public:
	Vibrator() {
		mWakeFd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
		std::thread([this] { timerLoop(); }).detach();
		std::thread([this] { vsockLoop(); }).detach();
	}

	ScopedAStatus getCapabilities(int32_t* _aidl_return) override {
		*_aidl_return = IVibrator::CAP_ON_CALLBACK |
				IVibrator::CAP_PERFORM_CALLBACK |
				IVibrator::CAP_AMPLITUDE_CONTROL;
		return ScopedAStatus::ok();
	}

	ScopedAStatus off() override {
		{
			std::lock_guard<std::mutex> g(mLock);
			mSeq++;
			mActive = false;
			mCallback.reset();
		}
		mTimerCv.notify_all();
		enqueueLine("off\n");
		return ScopedAStatus::ok();
	}

	ScopedAStatus on(int32_t timeoutMs, const std::shared_ptr<IVibratorCallback>& callback) override {
		if (timeoutMs <= 0) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		float amp = 1.0f;
		{
			std::lock_guard<std::mutex> g(mLock);
			mSeq++;
			mActive = true;
			mEndTime = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
			mCallback = callback;
			amp = mAmplitude;
		}
		mTimerCv.notify_all();
		char buf[64];
		snprintf(buf, sizeof(buf), "on %d %.4f\n", timeoutMs, amp);
		enqueueLine(buf);
		return ScopedAStatus::ok();
	}

	ScopedAStatus perform(Effect effect, EffectStrength strength, const std::shared_ptr<IVibratorCallback>& callback, int32_t* _aidl_return) override {
		const int32_t dur = effectDurationMs(effect);
		if (dur < 0 || !validStrength(strength)) {
			return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION);
		}
		*_aidl_return = dur;
		{
			std::lock_guard<std::mutex> g(mLock);
			mSeq++;
			mActive = true;
			mEndTime = std::chrono::steady_clock::now() + std::chrono::milliseconds(dur);
			mCallback = callback;
		}
		mTimerCv.notify_all();
		char buf[64];
		snprintf(buf, sizeof(buf), "effect %d %d %d\n", int(effect), int(strength), dur);
		enqueueLine(buf);
		return ScopedAStatus::ok();
	}

	ScopedAStatus getSupportedEffects(std::vector<Effect>* _aidl_return) override {
		*_aidl_return = {
			Effect::CLICK,
			Effect::DOUBLE_CLICK,
			Effect::TICK,
			Effect::THUD,
			Effect::POP,
			Effect::HEAVY_CLICK,
		};
		return ScopedAStatus::ok();
	}

	ScopedAStatus setAmplitude(float amplitude) override {
		if (!(amplitude > 0.0f && amplitude <= 1.0f)) {
			return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		}
		{
			std::lock_guard<std::mutex> g(mLock);
			mAmplitude = amplitude;
		}
		char buf[64];
		snprintf(buf, sizeof(buf), "amp %.4f\n", amplitude);
		enqueueLine(buf);
		return ScopedAStatus::ok();
	}

	ScopedAStatus setExternalControl(bool) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getCompositionDelayMax(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getCompositionSizeMax(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getSupportedPrimitives(std::vector<CompositePrimitive>*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPrimitiveDuration(CompositePrimitive, int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus compose(const std::vector<CompositeEffect>&, const std::shared_ptr<IVibratorCallback>&) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getSupportedAlwaysOnEffects(std::vector<Effect>*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus alwaysOnEnable(int32_t, Effect, EffectStrength) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus alwaysOnDisable(int32_t) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getResonantFrequency(float*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getQFactor(float*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getFrequencyResolution(float*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getFrequencyMinimum(float*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getBandwidthAmplitudeMap(std::vector<float>*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPwlePrimitiveDurationMax(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPwleCompositionSizeMax(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getSupportedBraking(std::vector<Braking>*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus composePwle(const std::vector<PrimitivePwle>&, const std::shared_ptr<IVibratorCallback>&) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus performVendorEffect(const VendorEffect&, const std::shared_ptr<IVibratorCallback>&) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getFrequencyToOutputAccelerationMap(std::vector<FrequencyAccelerationMapEntry>*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPwleV2PrimitiveDurationMaxMillis(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPwleV2CompositionSizeMax(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus getPwleV2PrimitiveDurationMinMillis(int32_t*) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
	ScopedAStatus composePwleV2(const CompositePwleV2&, const std::shared_ptr<IVibratorCallback>&) override { return ScopedAStatus::fromExceptionCode(EX_UNSUPPORTED_OPERATION); }
};

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(2);
	ABinderProcess_startThreadPool();
	auto v = ndk::SharedRefBase::make<Vibrator>();
	const std::string name = std::string(Vibrator::descriptor) + "/default";
	binder_status_t st = AServiceManager_addService(v->asBinder().get(), name.c_str());
	if (st != STATUS_OK) {
		LOGW("addService %s: %d", name.c_str(), st);
		return 1;
	}
	LOGI("%s registered", name.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
