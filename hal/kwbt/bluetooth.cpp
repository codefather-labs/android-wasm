// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.bluetooth-service.kwbt: Android's Bluetooth HAL (AIDL
// android.hardware.bluetooth V1, IBluetoothHci/default) over the kernel's hci device
// (unkernel's kwbt, whose controller the page provides: an emulated BLE
// controller with mock devices, or the browser's Web Bluetooth). HW-BT,
// journal#629, docs/HARDWARE.md.
//
// As AOSP's default implementation (hardware/interfaces/bluetooth/aidl/default,
// net_bluetooth_mgmt.cpp) does on Linux: hci0 is taken down and bound to an
// HCI user channel, whose packets carry their H4 type byte; they are passed
// between that socket and Android's stack. The image's own HAL
// (bluetooth@1.1-service.sim) runs an in-process controller and never reached
// hci0 (journal#616).
#include <aidl/android/hardware/bluetooth/BnBluetoothHci.h>
#include <aidl/android/hardware/bluetooth/IBluetoothHciCallbacks.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <errno.h>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using namespace aidl::android::hardware::bluetooth;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwbt", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwbt", __VA_ARGS__)

// Linux Bluetooth socket ABI (include/net/bluetooth/hci_sock.h, hci.h).
#ifndef AF_BLUETOOTH
#define AF_BLUETOOTH 31
#endif
#define BTPROTO_HCI 1
#define HCI_CHANNEL_USER 1
#define HCIDEVDOWN _IOW('H', 202, int)
#define HCIGETDEVLIST _IOR('H', 210, int)
struct hci_dev_req {
	uint16_t dev_id;
	uint32_t dev_opt;
};
struct hci_dev_list_req {
	uint16_t dev_num;
	hci_dev_req dev_req[16];
};
struct sockaddr_hci {
	sa_family_t hci_family;
	unsigned short hci_dev;
	unsigned short hci_channel;
};
enum : uint8_t { H4_COMMAND = 1, H4_ACL = 2, H4_SCO = 3, H4_EVENT = 4, H4_ISO = 5 };

/**
 * The controller's hci index: the first the kernel lists, or -1. Usually hci0,
 * but not after a snapshot restore: the restored kernel drops the saved
 * controller and the page's comes back as a new device, hci1 while the old
 * hci0 is still held (unkernel js/core/bluetooth.ts, journal#626).
 */
static int findController() {
	int ctl = socket(AF_BLUETOOTH, SOCK_RAW | SOCK_CLOEXEC, BTPROTO_HCI);
	if (ctl < 0) return -1;
	hci_dev_list_req l{};
	l.dev_num = 16;
	int dev = -1;
	if (ioctl(ctl, HCIGETDEVLIST, &l) == 0 && l.dev_num > 0) dev = l.dev_req[0].dev_id;
	close(ctl);
	return dev;
}

/** The controller bound to an HCI user channel (taken down first: a user channel needs it down). */
static int openUserChannel() {
	int dev = -1;
	for (int tries = 0; tries < 50 && (dev = findController()) < 0; tries++) usleep(200000);
	if (dev < 0) {
		LOGW("no Bluetooth controller in the kernel");
		return -1;
	}
	int ctl = socket(AF_BLUETOOTH, SOCK_RAW | SOCK_CLOEXEC, BTPROTO_HCI);
	if (ctl >= 0) {
		ioctl(ctl, HCIDEVDOWN, dev); // EALREADY when down: fine
		close(ctl);
	}
	for (int tries = 0; tries < 50; tries++) {
		int fd = socket(AF_BLUETOOTH, SOCK_RAW | SOCK_CLOEXEC, BTPROTO_HCI);
		if (fd < 0) {
			LOGW("socket(AF_BLUETOOTH): %s", strerror(errno));
			return -1;
		}
		sockaddr_hci a{};
		a.hci_family = AF_BLUETOOTH;
		a.hci_dev = static_cast<unsigned short>(dev);
		a.hci_channel = HCI_CHANNEL_USER;
		if (bind(fd, reinterpret_cast<sockaddr*>(&a), sizeof(a)) == 0) {
			LOGI("hci%d bound to a user channel", dev);
			return fd;
		}
		LOGW("bind hci%d user channel: %s (try %d)", dev, strerror(errno), tries + 1);
		close(fd);
		usleep(200000); // the device may come back while the page attaches a controller
	}
	return -1;
}

class BluetoothHci : public BnBluetoothHci {
	std::mutex mLock;
	std::shared_ptr<IBluetoothHciCallbacks> mCb;
	int mFd = -1;
	std::atomic<bool> mRunning{false};
	std::thread mReader;
	ndk::ScopedAIBinder_DeathRecipient mDeath;

	void readLoop(int fd, std::shared_ptr<IBluetoothHciCallbacks> cb) {
		std::vector<uint8_t> buf(4096);
		while (mRunning) {
			pollfd p{fd, POLLIN, 0};
			if (poll(&p, 1, 200) <= 0) continue;
			ssize_t n = read(fd, buf.data(), buf.size());
			if (n <= 0) {
				if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
				if (!mRunning) break;
				// The controller went away under us (a snapshot restore detaches
				// it, journal#626). The HAL has no way to report that on this
				// interface, so, as AOSP's HALs do on a lost device, it exits:
				// init restarts it, the stack sees it die and starts again, and
				// the next initialize() binds whatever controller is there then.
				LOGW("hci read: %s: the controller is gone, restarting the HAL", n < 0 ? strerror(errno) : "closed");
				_exit(1);
			}
			std::vector<uint8_t> pkt(buf.begin() + 1, buf.begin() + n);
			switch (buf[0]) {
				case H4_EVENT: cb->hciEventReceived(pkt); break;
				case H4_ACL: cb->aclDataReceived(pkt); break;
				case H4_SCO: cb->scoDataReceived(pkt); break;
				case H4_ISO: cb->isoDataReceived(pkt); break;
				default: LOGW("unknown packet type %u", buf[0]);
			}
		}
	}

	ScopedAStatus send(uint8_t type, const std::vector<uint8_t>& data) {
		std::lock_guard<std::mutex> g(mLock);
		if (mFd < 0) return ScopedAStatus::fromServiceSpecificError(int32_t(Status::UNABLE_TO_OPEN_INTERFACE));
		std::vector<uint8_t> pkt;
		pkt.reserve(data.size() + 1);
		pkt.push_back(type);
		pkt.insert(pkt.end(), data.begin(), data.end());
		ssize_t n = write(mFd, pkt.data(), pkt.size());
		if (n != ssize_t(pkt.size())) LOGW("hci write: %zd of %zu (%s)", n, pkt.size(), n < 0 ? strerror(errno) : "short");
		return ScopedAStatus::ok();
	}

	void shutdown() {
		mRunning = false;
		if (mReader.joinable()) mReader.join();
		std::lock_guard<std::mutex> g(mLock);
		if (mFd >= 0) ::close(mFd);
		mFd = -1;
		mCb = nullptr;
	}

public:
	BluetoothHci() : mDeath(AIBinder_DeathRecipient_new([](void* self) {
		LOGW("the Bluetooth stack died: closing the controller");
		static_cast<BluetoothHci*>(self)->shutdown();
	})) {}

	ScopedAStatus initialize(const std::shared_ptr<IBluetoothHciCallbacks>& cb) override {
		if (!cb) return ScopedAStatus::fromExceptionCode(EX_ILLEGAL_ARGUMENT);
		{
			std::lock_guard<std::mutex> g(mLock);
			if (mFd >= 0) {
				cb->initializationComplete(Status::ALREADY_INITIALIZED);
				return ScopedAStatus::ok();
			}
		}
		int fd = openUserChannel();
		if (fd < 0) {
			cb->initializationComplete(Status::UNABLE_TO_OPEN_INTERFACE);
			return ScopedAStatus::ok();
		}
		{
			std::lock_guard<std::mutex> g(mLock);
			mFd = fd;
			mCb = cb;
		}
		AIBinder_linkToDeath(cb->asBinder().get(), mDeath.get(), this);
		mRunning = true;
		mReader = std::thread([this, fd, cb] { readLoop(fd, cb); });
		cb->initializationComplete(Status::SUCCESS);
		LOGI("initialized");
		return ScopedAStatus::ok();
	}
	ScopedAStatus sendHciCommand(const std::vector<uint8_t>& d) override { return send(H4_COMMAND, d); }
	ScopedAStatus sendAclData(const std::vector<uint8_t>& d) override { return send(H4_ACL, d); }
	ScopedAStatus sendScoData(const std::vector<uint8_t>& d) override { return send(H4_SCO, d); }
	ScopedAStatus sendIsoData(const std::vector<uint8_t>& d) override { return send(H4_ISO, d); }
	ScopedAStatus close() override {
		shutdown();
		LOGI("closed");
		return ScopedAStatus::ok();
	}
};

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(2);
	ABinderProcess_startThreadPool();
	auto hci = ndk::SharedRefBase::make<BluetoothHci>();
	const std::string name = std::string(BluetoothHci::descriptor) + "/default";
	binder_status_t st = AServiceManager_addService(hci->asBinder().get(), name.c_str());
	if (st != STATUS_OK) {
		LOGW("addService %s: %d", name.c_str(), st);
		return 1;
	}
	LOGI("%s registered", name.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
