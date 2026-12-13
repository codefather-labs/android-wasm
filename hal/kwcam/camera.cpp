// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// android.hardware.camera.provider-service.kwcam: Android 16 AIDL V3 Camera HAL
// (ICameraProvider/external/0 exposing back + front cameras) backed by unkernel's
// V4L2 /dev/video0 (kwcam) with an in-HAL color-bar fallback and baseline JPEG
// encoder (HW-C1, journal#697, #698).

#include <aidl/android/hardware/camera/common/CameraDeviceStatus.h>
#include <aidl/android/hardware/camera/common/CameraMetadataType.h>
#include <aidl/android/hardware/camera/common/CameraResourceCost.h>
#include <aidl/android/hardware/camera/common/Status.h>
#include <aidl/android/hardware/camera/device/BnCameraDevice.h>
#include <aidl/android/hardware/camera/device/BnCameraDeviceSession.h>
#include <aidl/android/hardware/camera/device/BufferStatus.h>
#include <aidl/android/hardware/camera/device/CameraBlobId.h>
#include <aidl/android/hardware/camera/device/CaptureRequest.h>
#include <aidl/android/hardware/camera/device/CaptureResult.h>
#include <aidl/android/hardware/camera/device/ConfigureStreamsRet.h>
#include <aidl/android/hardware/camera/device/ErrorCode.h>
#include <aidl/android/hardware/camera/device/HalStream.h>
#include <aidl/android/hardware/camera/device/ICameraDeviceCallback.h>
#include <aidl/android/hardware/camera/device/NotifyMsg.h>
#include <aidl/android/hardware/camera/device/RequestTemplate.h>
#include <aidl/android/hardware/camera/device/ShutterMsg.h>
#include <aidl/android/hardware/camera/device/Stream.h>
#include <aidl/android/hardware/camera/device/StreamBuffer.h>
#include <aidl/android/hardware/camera/device/StreamConfiguration.h>
#include <aidl/android/hardware/camera/metadata/CameraMetadataTag.h>
#include <aidl/android/hardware/camera/provider/BnCameraProvider.h>
#include <aidl/android/hardware/camera/provider/ICameraProviderCallback.h>
#include <aidl/android/hardware/graphics/common/BufferUsage.h>
#include <aidl/android/hardware/graphics/common/Dataspace.h>
#include <aidl/android/hardware/graphics/common/PixelFormat.h>
#include <android/binder_manager.h>
#include <android/binder_process.h>
#include <android/log.h>

#include <fcntl.h>
#include <linux/videodev2.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace cc = aidl::android::hardware::camera::common;
namespace cd = aidl::android::hardware::camera::device;
namespace cm = aidl::android::hardware::camera::metadata;
namespace cp = aidl::android::hardware::camera::provider;
namespace gc = aidl::android::hardware::graphics::common;
namespace hw = aidl::android::hardware::common;
using ndk::ScopedAStatus;

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "kwcam", __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, "kwcam", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "kwcam", __VA_ARGS__)

static int64_t nowNs() {
	struct timespec ts{};
	clock_gettime(CLOCK_BOOTTIME, &ts);
	return int64_t(ts.tv_sec) * 1000000000LL + ts.tv_nsec;
}

static inline uint8_t clamp8(int v) { return static_cast<uint8_t>(v < 0 ? 0 : (v > 255 ? 255 : v)); }

// ==================== Self-contained AOSP camera_metadata_t builder ====================
// Matches AOSP system/media/camera/src/camera_metadata.c (version = 1, FLAG_SORTED = 1).
struct CameraMetaHeader {
	uint32_t size;
	uint32_t version;
	uint32_t flags;
	uint32_t entry_count;
	uint32_t entry_capacity;
	uint32_t entries_start;
	uint32_t data_count;
	uint32_t data_capacity;
	uint32_t data_start;
	uint32_t padding;
	uint64_t vendor_id;
};
static_assert(sizeof(CameraMetaHeader) == 48);

struct CameraMetaEntry {
	uint32_t tag;
	uint32_t count;
	union {
		uint32_t offset;
		uint8_t value[4];
	} data;
	uint8_t type;
	uint8_t reserved[3];
};
static_assert(sizeof(CameraMetaEntry) == 16);

class MetaBuilder {
	struct Item {
		uint32_t tag;
		uint8_t type;
		uint32_t count;
		std::vector<uint8_t> bytes;
	};
	std::vector<Item> mItems;

	template <typename T>
	void addRaw(cm::CameraMetadataTag tag, uint8_t type, const T* vals, size_t n) {
		Item it{};
		it.tag = static_cast<uint32_t>(tag);
		it.type = type;
		it.count = static_cast<uint32_t>(n);
		it.bytes.resize(n * sizeof(T));
		if (n > 0) std::memcpy(it.bytes.data(), vals, n * sizeof(T));
		mItems.push_back(std::move(it));
	}

public:
	static constexpr uint8_t TYPE_BYTE = 0;
	static constexpr uint8_t TYPE_INT32 = 1;
	static constexpr uint8_t TYPE_FLOAT = 2;
	static constexpr uint8_t TYPE_INT64 = 3;
	static constexpr uint8_t TYPE_DOUBLE = 4;
	static constexpr uint8_t TYPE_RATIONAL = 5;

	void addU8(cm::CameraMetadataTag t, std::initializer_list<uint8_t> v) { addRaw(t, TYPE_BYTE, v.begin(), v.size()); }
	void addI32(cm::CameraMetadataTag t, std::initializer_list<int32_t> v) { addRaw(t, TYPE_INT32, v.begin(), v.size()); }
	void addI32Vec(cm::CameraMetadataTag t, const std::vector<int32_t>& v) { addRaw(t, TYPE_INT32, v.data(), v.size()); }
	void addF32(cm::CameraMetadataTag t, std::initializer_list<float> v) { addRaw(t, TYPE_FLOAT, v.begin(), v.size()); }
	void addI64(cm::CameraMetadataTag t, std::initializer_list<int64_t> v) { addRaw(t, TYPE_INT64, v.begin(), v.size()); }
	void addI64Vec(cm::CameraMetadataTag t, const std::vector<int64_t>& v) { addRaw(t, TYPE_INT64, v.data(), v.size()); }
	void addRat(cm::CameraMetadataTag t, int32_t num, int32_t den) {
		int32_t pair[2] = {num, den};
		Item it{};
		it.tag = static_cast<uint32_t>(t);
		it.type = TYPE_RATIONAL;
		it.count = 1;
		it.bytes.resize(8);
		std::memcpy(it.bytes.data(), pair, 8);
		mItems.push_back(std::move(it));
	}

	void addAvailableCharacteristicsKeys() {
		std::vector<int32_t> keys;
		keys.reserve(mItems.size() + 1);
		for (const auto& it : mItems) keys.push_back(static_cast<int32_t>(it.tag));
		keys.push_back(static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_REQUEST_AVAILABLE_CHARACTERISTICS_KEYS));
		addI32Vec(cm::CameraMetadataTag::ANDROID_REQUEST_AVAILABLE_CHARACTERISTICS_KEYS, keys);
	}

	cd::CameraMetadata build() {
		std::sort(mItems.begin(), mItems.end(), [](const Item& a, const Item& b) { return a.tag < b.tag; });
		auto align8 = [](uint32_t x) { return (x + 7u) & ~7u; };
		uint32_t n = static_cast<uint32_t>(mItems.size());
		uint32_t entriesStart = sizeof(CameraMetaHeader);
		uint32_t dataStart = align8(entriesStart + n * sizeof(CameraMetaEntry));
		std::vector<uint8_t> dataPool;
		std::vector<CameraMetaEntry> entries(n);
		for (uint32_t i = 0; i < n; i++) {
			const auto& it = mItems[i];
			CameraMetaEntry& e = entries[i];
			std::memset(&e, 0, sizeof(e));
			e.tag = it.tag;
			e.count = it.count;
			e.type = it.type;
			if (it.bytes.size() <= 4) {
				if (!it.bytes.empty()) std::memcpy(e.data.value, it.bytes.data(), it.bytes.size());
			} else {
				uint32_t off = align8(static_cast<uint32_t>(dataPool.size()));
				dataPool.resize(off + it.bytes.size(), 0);
				std::memcpy(dataPool.data() + off, it.bytes.data(), it.bytes.size());
				e.data.offset = off;
			}
		}
		uint32_t dataBytes = align8(static_cast<uint32_t>(dataPool.size()));
		dataPool.resize(dataBytes, 0);
		uint32_t totalSize = dataStart + dataBytes;

		CameraMetaHeader hdr{};
		hdr.size = totalSize;
		hdr.version = 1;
		hdr.flags = 1; // FLAG_SORTED
		hdr.entry_count = n;
		hdr.entry_capacity = n;
		hdr.entries_start = entriesStart;
		hdr.data_count = dataBytes;
		hdr.data_capacity = dataBytes;
		hdr.data_start = dataStart;
		hdr.padding = 0;
		hdr.vendor_id = UINT64_MAX;

		cd::CameraMetadata out{};
		out.metadata.assign(totalSize, 0);
		std::memcpy(out.metadata.data(), &hdr, sizeof(hdr));
		if (n > 0) std::memcpy(out.metadata.data() + entriesStart, entries.data(), n * sizeof(CameraMetaEntry));
		if (!dataPool.empty()) std::memcpy(out.metadata.data() + dataStart, dataPool.data(), dataPool.size());
		return out;
	}
};

// ==================== Minimal baseline JPEG encoder (NV12 -> JFIF) ====================
namespace jpeg {
static const uint8_t kZigZag[64] = {
	0,  1,  5,  6,  14, 15, 27, 28,
	2,  4,  7,  13, 16, 26, 29, 42,
	3,  8,  12, 17, 25, 30, 41, 43,
	9,  11, 18, 24, 31, 40, 44, 53,
	10, 19, 23, 32, 39, 45, 52, 54,
	20, 22, 33, 38, 46, 51, 55, 60,
	21, 34, 37, 47, 50, 56, 59, 61,
	35, 36, 48, 49, 57, 58, 62, 63
};
static const uint8_t kQuantY[64] = {
	8, 6, 5, 8, 12, 20, 26, 31,
	6, 6, 7, 10, 13, 29, 30, 28,
	7, 7, 8, 12, 20, 29, 35, 28,
	7, 9, 11, 15, 26, 44, 40, 31,
	9, 11, 19, 28, 34, 55, 52, 39,
	12, 18, 28, 32, 41, 52, 57, 46,
	25, 32, 39, 44, 52, 61, 60, 51,
	36, 46, 48, 49, 56, 50, 52, 50
};
static const uint8_t kQuantC[64] = {
	9, 9, 12, 24, 50, 50, 50, 50,
	9, 11, 13, 33, 50, 50, 50, 50,
	12, 13, 28, 50, 50, 50, 50, 50,
	24, 33, 50, 50, 50, 50, 50, 50,
	50, 50, 50, 50, 50, 50, 50, 50,
	50, 50, 50, 50, 50, 50, 50, 50,
	50, 50, 50, 50, 50, 50, 50, 50,
	50, 50, 50, 50, 50, 50, 50, 50
};
static const uint8_t kDcBits[16] = {0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0};
static const uint8_t kDcVals[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
static const uint8_t kAcBits[16] = {0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,125};
static const uint8_t kAcVals[162] = {
	0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,
	0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,
	0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
	0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,
	0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,
	0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
	0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,
	0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,
	0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
	0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
	0xf9,0xfa
};

struct HuffTab {
	uint16_t code[256]{};
	uint8_t len[256]{};
	void build(const uint8_t bits[16], const uint8_t* vals) {
		uint16_t c = 0;
		int idx = 0;
		for (int l = 1; l <= 16; l++) {
			for (int i = 0; i < bits[l - 1]; i++) {
				uint8_t s = vals[idx++];
				code[s] = c++;
				len[s] = static_cast<uint8_t>(l);
			}
			c <<= 1;
		}
	}
};

struct BitWriter {
	std::vector<uint8_t>& out;
	uint32_t buf = 0;
	int nbits = 0;
	void put(uint16_t bits, int n) {
		buf = (buf << n) | (bits & ((1u << n) - 1u));
		nbits += n;
		while (nbits >= 8) {
			nbits -= 8;
			uint8_t b = static_cast<uint8_t>((buf >> nbits) & 0xFF);
			out.push_back(b);
			if (b == 0xFF) out.push_back(0x00);
		}
	}
	void flush() {
		if (nbits > 0) put(0xFF, 8 - nbits);
	}
};

static void fdct8x8(const float in[64], float out[64]) {
	static float cosT[8][8];
	static bool init = false;
	if (!init) {
		for (int u = 0; u < 8; u++)
			for (int x = 0; x < 8; x++)
				cosT[u][x] = std::cos((2 * x + 1) * u * 3.14159265358979323846f / 16.0f);
		init = true;
	}
	float tmp[64];
	for (int y = 0; y < 8; y++) {
		for (int u = 0; u < 8; u++) {
			float s = 0;
			for (int x = 0; x < 8; x++) s += in[y * 8 + x] * cosT[u][x];
			tmp[y * 8 + u] = s * (u == 0 ? 0.35355339f : 0.5f);
		}
	}
	for (int u = 0; u < 8; u++) {
		for (int v = 0; v < 8; v++) {
			float s = 0;
			for (int y = 0; y < 8; y++) s += tmp[y * 8 + u] * cosT[v][y];
			out[v * 8 + u] = s * (v == 0 ? 0.35355339f : 0.5f);
		}
	}
}

static void encodeBlock(BitWriter& bw, const float pix[64], const uint8_t q[64],
						const HuffTab& dcH, const HuffTab& acH, int& prevDc) {
	float dct[64];
	fdct8x8(pix, dct);
	int zz[64];
	for (int i = 0; i < 64; i++) {
		int v = static_cast<int>(std::lround(dct[i] / q[i]));
		zz[kZigZag[i]] = v;
	}
	auto catBits = [](int v, int& cat, uint16_t& bits) {
		int a = v < 0 ? -v : v;
		cat = 0;
		while (a > 0) { cat++; a >>= 1; }
		bits = static_cast<uint16_t>(v < 0 ? (v + (1 << cat) - 1) : v);
	};
	int diff = zz[0] - prevDc;
	prevDc = zz[0];
	int cat; uint16_t bits;
	catBits(diff, cat, bits);
	bw.put(dcH.code[cat], dcH.len[cat]);
	if (cat > 0) bw.put(bits, cat);

	int zeros = 0;
	for (int i = 1; i < 64; i++) {
		if (zz[i] == 0) { zeros++; continue; }
		while (zeros >= 16) { bw.put(acH.code[0xF0], acH.len[0xF0]); zeros -= 16; }
		catBits(zz[i], cat, bits);
		uint8_t sym = static_cast<uint8_t>((zeros << 4) | cat);
		bw.put(acH.code[sym], acH.len[sym]);
		bw.put(bits, cat);
		zeros = 0;
	}
	if (zeros > 0) bw.put(acH.code[0x00], acH.len[0x00]);
}

static std::vector<uint8_t> encodeNv12(const uint8_t* nv12, int w, int h) {
	static HuffTab dcH, acH;
	static bool init = false;
	if (!init) { dcH.build(kDcBits, kDcVals); acH.build(kAcBits, kAcVals); init = true; }

	std::vector<uint8_t> out;
	out.reserve(w * h / 4);
	auto w16 = [&](uint16_t v) { out.push_back(v >> 8); out.push_back(v & 0xFF); };

	// SOI + APP0 (JFIF)
	w16(0xFFD8);
	w16(0xFFE0); w16(16);
	out.insert(out.end(), {'J','F','I','F',0, 1,1, 0, 0,1, 0,1, 0,0});

	// DQT (table 0 = Y, table 1 = C)
	auto writeDqt = [&](uint8_t id, const uint8_t q[64]) {
		w16(0xFFDB); w16(67); out.push_back(id);
		uint8_t zzq[64];
		for (int i = 0; i < 64; i++) zzq[kZigZag[i]] = q[i];
		out.insert(out.end(), zzq, zzq + 64);
	};
	writeDqt(0, kQuantY);
	writeDqt(1, kQuantC);

	// SOF0 (Baseline DCT, YCbCr 4:4:4 sampling for simplicity)
	w16(0xFFC0); w16(17); out.push_back(8); w16(h); w16(w); out.push_back(3);
	out.insert(out.end(), {1, 0x11, 0,  2, 0x11, 1,  3, 0x11, 1});

	// DHT (DC 0, AC 0)
	auto writeDht = [&](uint8_t clsId, const uint8_t bits[16], const uint8_t* vals, size_t nv) {
		w16(0xFFC4); w16(static_cast<uint16_t>(19 + nv)); out.push_back(clsId);
		out.insert(out.end(), bits, bits + 16);
		out.insert(out.end(), vals, vals + nv);
	};
	writeDht(0x00, kDcBits, kDcVals, sizeof(kDcVals));
	writeDht(0x10, kAcBits, kAcVals, sizeof(kAcVals));

	// SOS
	w16(0xFFDA); w16(12); out.push_back(3);
	out.insert(out.end(), {1, 0x00, 2, 0x00, 3, 0x00, 0, 63, 0});

	const uint8_t* yPlane = nv12;
	const uint8_t* uvPlane = nv12 + w * h;
	BitWriter bw{out};
	int dcY = 0, dcCb = 0, dcCr = 0;
	float bY[64], bCb[64], bCr[64];
	for (int by = 0; by < h; by += 8) {
		for (int bx = 0; bx < w; bx += 8) {
			for (int dy = 0; dy < 8; dy++) {
				int y = std::min(by + dy, h - 1);
				for (int dx = 0; dx < 8; dx++) {
					int x = std::min(bx + dx, w - 1);
					int idx = dy * 8 + dx;
					bY[idx] = float(yPlane[y * w + x]) - 128.0f;
					int uvIdx = (y >> 1) * w + (x & ~1);
					bCb[idx] = float(uvPlane[uvIdx]) - 128.0f;
					bCr[idx] = float(uvPlane[uvIdx + 1]) - 128.0f;
				}
			}
			encodeBlock(bw, bY, kQuantY, dcH, acH, dcY);
			encodeBlock(bw, bCb, kQuantC, dcH, acH, dcCb);
			encodeBlock(bw, bCr, kQuantC, dcH, acH, dcCr);
		}
	}
	bw.flush();
	w16(0xFFD9); // EOI
	return out;
}
} // namespace jpeg

// ==================== V4L2 /dev/video0 reader + fallback pattern ====================
class V4l2Source {
	std::mutex mMu;
	int mFd = -1;
	int mW = 640, mH = 480;
	struct Buf { void* ptr = nullptr; size_t len = 0; };
	std::vector<Buf> mBufs;
	bool mStreaming = false;
	uint32_t mSeq = 0;
	int64_t mLastFrameNs = 0;

	void stopLocked() {
		if (mFd >= 0) {
			if (mStreaming) {
				v4l2_buf_type t = V4L2_BUF_TYPE_VIDEO_CAPTURE;
				ioctl(mFd, VIDIOC_STREAMOFF, &t);
				mStreaming = false;
			}
			for (auto& b : mBufs) if (b.ptr && b.ptr != MAP_FAILED) munmap(b.ptr, b.len);
			mBufs.clear();
			close(mFd);
			mFd = -1;
		}
	}

	bool startLocked(int w, int h) {
		stopLocked();
		int fd = open("/dev/video0", O_RDWR | O_NONBLOCK | O_CLOEXEC);
		if (fd < 0) return false;
		v4l2_format fmt{};
		fmt.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
		fmt.fmt.pix.width = w;
		fmt.fmt.pix.height = h;
		fmt.fmt.pix.pixelformat = V4L2_PIX_FMT_NV12;
		fmt.fmt.pix.field = V4L2_FIELD_NONE;
		if (ioctl(fd, VIDIOC_S_FMT, &fmt) < 0) { close(fd); return false; }
		mW = fmt.fmt.pix.width;
		mH = fmt.fmt.pix.height;

		// Request 10 fps so WASM guest CPU stays responsive during live preview.
		v4l2_streamparm sp{};
		sp.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
		sp.parm.capture.timeperframe.numerator = 1;
		sp.parm.capture.timeperframe.denominator = 10;
		ioctl(fd, VIDIOC_S_PARM, &sp);

		v4l2_requestbuffers req{};
		req.count = 2;
		req.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
		req.memory = V4L2_MEMORY_MMAP;
		if (ioctl(fd, VIDIOC_REQBUFS, &req) < 0 || req.count == 0) { close(fd); return false; }

		mBufs.resize(req.count);
		for (uint32_t i = 0; i < req.count; i++) {
			v4l2_buffer b{};
			b.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
			b.memory = V4L2_MEMORY_MMAP;
			b.index = i;
			if (ioctl(fd, VIDIOC_QUERYBUF, &b) < 0) { mFd = fd; stopLocked(); return false; }
			void* p = mmap(nullptr, b.length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, b.m.offset);
			if (p == MAP_FAILED) { mFd = fd; stopLocked(); return false; }
			mBufs[i] = {p, b.length};
			if (ioctl(fd, VIDIOC_QBUF, &b) < 0) { mFd = fd; stopLocked(); return false; }
		}
		v4l2_buf_type t = V4L2_BUF_TYPE_VIDEO_CAPTURE;
		if (ioctl(fd, VIDIOC_STREAMON, &t) < 0) { mFd = fd; stopLocked(); return false; }
		mFd = fd;
		mStreaming = true;
		LOGI("opened /dev/video0 NV12 %dx%d", mW, mH);
		return true;
	}

	static void fillFallbackNv12(std::vector<uint8_t>& out, int w, int h, uint32_t seq) {
		out.resize(w * h * 3 / 2);
		static const uint8_t bars[8][3] = {
			{235,128,128}, {210,16,146}, {170,166,16}, {145,54,34},
			{106,202,222}, {81,90,240},  {41,240,110}, {16,128,128}
		};
		int shift = (seq * 4) % w;
		uint8_t* Y = out.data();
		uint8_t* UV = out.data() + w * h;
		for (int y = 0; y < h; y++) {
			for (int x = 0; x < w; x++) {
				int b = (((x + shift) % w) * 8) / w;
				Y[y * w + x] = bars[b][0];
				if ((y & 1) == 0 && (x & 1) == 0) {
					UV[(y >> 1) * w + x] = bars[b][1];
					UV[(y >> 1) * w + x + 1] = bars[b][2];
				}
			}
		}
	}

public:
	void stop() { std::lock_guard<std::mutex> lk(mMu); stopLocked(); }

	// Reads one NV12 frame into `out` (w*h*3/2 bytes), paced to <= 10 fps.
	void captureNv12(int reqW, int reqH, std::vector<uint8_t>& out) {
		std::lock_guard<std::mutex> lk(mMu);
		constexpr int64_t kMinIntervalNs = 100000000LL; // 100 ms (10 fps)
		int64_t now = nowNs();
		if (mLastFrameNs > 0 && now - mLastFrameNs < kMinIntervalNs) {
			usleep(static_cast<useconds_t>((kMinIntervalNs - (now - mLastFrameNs)) / 1000));
		}
		mLastFrameNs = nowNs();
		uint32_t seq = mSeq++;
		if (!mStreaming || mW != reqW || mH != reqH) {
			if (!startLocked(reqW, reqH)) {
				fillFallbackNv12(out, reqW, reqH, seq);
				return;
			}
		}
		// Wait briefly for a frame from kwcam's V4L2 timer (up to 150 ms).
		v4l2_buffer b{};
		b.type = V4L2_BUF_TYPE_VIDEO_CAPTURE;
		b.memory = V4L2_MEMORY_MMAP;
		bool got = false;
		for (int tries = 0; tries < 15; tries++) {
			if (ioctl(mFd, VIDIOC_DQBUF, &b) == 0) { got = true; break; }
			usleep(10000);
		}
		size_t need = size_t(reqW) * reqH * 3 / 2;
		if (got && b.index < mBufs.size() && mBufs[b.index].len >= need && mW == reqW && mH == reqH) {
			out.resize(need);
			std::memcpy(out.data(), mBufs[b.index].ptr, need);
			ioctl(mFd, VIDIOC_QBUF, &b);
		} else {
			if (got) ioctl(mFd, VIDIOC_QBUF, &b);
			fillFallbackNv12(out, reqW, reqH, seq);
		}
	}
};

static V4l2Source gV4l2;

// ==================== Buffer writing helpers ====================
static void nv12ToRgba(const uint8_t* nv12, int w, int h, uint8_t* dst, int dstStridePx) {
	const uint8_t* yP = nv12;
	const uint8_t* uvP = nv12 + w * h;
	const int dstStrideB = dstStridePx * 4;
	for (int y = 0; y + 1 < h; y += 2) {
		const uint8_t* y0 = yP + y * w;
		const uint8_t* y1 = y0 + w;
		const uint8_t* uv = uvP + (y >> 1) * w;
		uint8_t* d0 = dst + y * dstStrideB;
		uint8_t* d1 = d0 + dstStrideB;
		for (int x = 0; x + 1 < w; x += 2) {
			int U = int(uv[x]) - 128;
			int V = int(uv[x + 1]) - 128;
			int rV = 409 * V + 128;
			int gUV = -100 * U - 208 * V + 128;
			int bU = 516 * U + 128;

			int c00 = 298 * (int(y0[x]) - 16);
			d0[x * 4 + 0] = clamp8((c00 + bU) >> 8);
			d0[x * 4 + 1] = clamp8((c00 + gUV) >> 8);
			d0[x * 4 + 2] = clamp8((c00 + rV) >> 8);
			d0[x * 4 + 3] = 255;

			int c01 = 298 * (int(y0[x + 1]) - 16);
			d0[x * 4 + 4] = clamp8((c01 + bU) >> 8);
			d0[x * 4 + 5] = clamp8((c01 + gUV) >> 8);
			d0[x * 4 + 6] = clamp8((c01 + rV) >> 8);
			d0[x * 4 + 7] = 255;

			int c10 = 298 * (int(y1[x]) - 16);
			d1[x * 4 + 0] = clamp8((c10 + bU) >> 8);
			d1[x * 4 + 1] = clamp8((c10 + gUV) >> 8);
			d1[x * 4 + 2] = clamp8((c10 + rV) >> 8);
			d1[x * 4 + 3] = 255;

			int c11 = 298 * (int(y1[x + 1]) - 16);
			d1[x * 4 + 4] = clamp8((c11 + bU) >> 8);
			d1[x * 4 + 5] = clamp8((c11 + gUV) >> 8);
			d1[x * 4 + 6] = clamp8((c11 + rV) >> 8);
			d1[x * 4 + 7] = 255;
		}
	}
}

static bool writeStreamBuffer(int fd, int w, int h, gc::PixelFormat fmt, int blobBufSize, const std::vector<uint8_t>& nv12) {
	if (fd < 0) return false;
	struct stat st{};
	size_t mapSize = 0;
	if (fstat(fd, &st) == 0 && st.st_size > 0) mapSize = static_cast<size_t>(st.st_size);
	if (mapSize == 0) {
		if (fmt == gc::PixelFormat::BLOB) mapSize = blobBufSize > 0 ? size_t(blobBufSize) : size_t(1024 * 1024);
		else if (fmt == gc::PixelFormat::YCBCR_420_888 || fmt == gc::PixelFormat::YCRCB_420_SP) mapSize = size_t(w) * h * 3 / 2;
		else mapSize = size_t(w) * h * 4;
	}
	void* p = mmap(nullptr, mapSize, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	if (p == MAP_FAILED) {
		LOGW("mmap fd=%d size=%zu failed", fd, mapSize);
		return false;
	}
	uint8_t* dst = static_cast<uint8_t*>(p);
	if (fmt == gc::PixelFormat::BLOB) {
		auto jpg = jpeg::encodeNv12(nv12.data(), w, h);
		size_t totalBlob = (blobBufSize > 0 && size_t(blobBufSize) <= mapSize) ? size_t(blobBufSize) : mapSize;
		size_t maxJpg = totalBlob > 8 ? totalBlob - 8 : 0;
		size_t copyLen = std::min(jpg.size(), maxJpg);
		if (copyLen > 0) std::memcpy(dst, jpg.data(), copyLen);
		// CameraBlob trailer at end of BLOB buffer: { int32_t blobId (JPEG=255), int32_t blobSizeBytes }
		if (totalBlob >= 8) {
			int32_t trailer[2] = { static_cast<int32_t>(cd::CameraBlobId::JPEG), static_cast<int32_t>(copyLen) };
			std::memcpy(dst + totalBlob - 8, trailer, 8);
		}
	} else if (fmt == gc::PixelFormat::YV12) {
		// Planar YV12: Y (w*h), V ((w/2)*(h/2)), U ((w/2)*(h/2)); 640 and 1280 are 16-byte aligned.
		size_t ySize = size_t(w) * h;
		size_t cSize = ySize / 4;
		if (mapSize >= ySize + cSize * 2) {
			std::memcpy(dst, nv12.data(), ySize);
			const uint8_t* uvSrc = nv12.data() + ySize;
			uint8_t* vDst = dst + ySize;
			uint8_t* uDst = vDst + cSize;
			for (size_t i = 0; i < cSize; i++) {
				uDst[i] = uvSrc[i * 2];
				vDst[i] = uvSrc[i * 2 + 1];
			}
		}
	} else if (fmt == gc::PixelFormat::YCBCR_420_888 || fmt == gc::PixelFormat::YCRCB_420_SP) {
		size_t ySize = size_t(w) * h;
		if (mapSize >= ySize * 3 / 2) {
			std::memcpy(dst, nv12.data(), ySize);
			// Write NV21 (V then U) for YCRCB_420_SP, or I420/NV12 for YCBCR_420_888
			const uint8_t* uvSrc = nv12.data() + ySize;
			uint8_t* uvDst = dst + ySize;
			if (fmt == gc::PixelFormat::YCRCB_420_SP) {
				for (size_t i = 0; i < ySize / 2; i += 2) {
					uvDst[i] = uvSrc[i + 1];
					uvDst[i + 1] = uvSrc[i];
				}
			} else {
				std::memcpy(uvDst, uvSrc, ySize / 2);
			}
		}
	} else {
		// RGBA_8888 / RGBX_8888 / IMPLEMENTATION_DEFINED (overridden to RGBA_8888)
		int stridePx = w;
		if (mapSize >= size_t(w) * h * 4) nv12ToRgba(nv12.data(), w, h, dst, stridePx);
	}
	munmap(p, mapSize);
	return true;
}

// ==================== Static Characteristics & Request Templates ====================
static cd::CameraMetadata buildCharacteristics(int camIdx) {
	// camIdx 0 = BACK (LENS_FACING_BACK=1), camIdx 1 = FRONT (LENS_FACING_FRONT=0)
	const uint8_t facing = (camIdx == 0) ? 1 : 0;
	const int32_t orientation = (camIdx == 0) ? 90 : 270;
	MetaBuilder m;
	// Color / control
	m.addU8(cm::CameraMetadataTag::ANDROID_COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_AVAILABLE_ANTIBANDING_MODES, {0, 3});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_AVAILABLE_MODES, {0, 1});
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES, {15, 30, 30, 30});
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_AE_COMPENSATION_RANGE, {0, 0});
	m.addRat(cm::CameraMetadataTag::ANDROID_CONTROL_AE_COMPENSATION_STEP, 0, 1);
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_LOCK_AVAILABLE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AF_AVAILABLE_MODES, {0, 1, 4});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AVAILABLE_EFFECTS, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AVAILABLE_MODES, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AVAILABLE_SCENE_MODES, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_AVAILABLE_MODES, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_LOCK_AVAILABLE, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_MAX_REGIONS, {0, 0, 0});
	m.addU8(cm::CameraMetadataTag::ANDROID_DISTORTION_CORRECTION_AVAILABLE_MODES, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_FLASH_INFO_AVAILABLE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_INFO_SUPPORTED_HARDWARE_LEVEL, {0}); // LIMITED
	m.addI32(cm::CameraMetadataTag::ANDROID_JPEG_AVAILABLE_THUMBNAIL_SIZES, {0, 0, 160, 120});
	m.addI32(cm::CameraMetadataTag::ANDROID_JPEG_MAX_SIZE, {1024 * 1024});
	m.addU8(cm::CameraMetadataTag::ANDROID_LENS_FACING, {facing});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_INFO_AVAILABLE_APERTURES, {2.0f});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_INFO_AVAILABLE_FOCAL_LENGTHS, {4.0f});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_INFO_HYPERFOCAL_DISTANCE, {0.0f});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_INFO_MINIMUM_FOCUS_DISTANCE, {0.0f});
	m.addU8(cm::CameraMetadataTag::ANDROID_NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_REQUEST_AVAILABLE_CAPABILITIES, {0}); // BACKWARD_COMPATIBLE
	m.addI32(cm::CameraMetadataTag::ANDROID_REQUEST_MAX_NUM_INPUT_STREAMS, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_REQUEST_MAX_NUM_OUTPUT_STREAMS, {0, 2, 1});
	m.addI32(cm::CameraMetadataTag::ANDROID_REQUEST_PARTIAL_RESULT_COUNT, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_REQUEST_PIPELINE_MAX_DEPTH, {4});

	// Stream configurations: (format, width, height, OUTPUT=0)
	const int32_t kFmts[] = {
		static_cast<int32_t>(gc::PixelFormat::IMPLEMENTATION_DEFINED),
		static_cast<int32_t>(gc::PixelFormat::YCBCR_420_888),
		static_cast<int32_t>(gc::PixelFormat::RGBA_8888),
		static_cast<int32_t>(gc::PixelFormat::BLOB),
	};
	const int32_t kSizes[][2] = { {640, 480}, {1280, 720} };
	std::vector<int32_t> streamCfgs;
	std::vector<int64_t> minDurs, stallDurs;
	for (int32_t fmt : kFmts) {
		for (auto& sz : kSizes) {
			streamCfgs.insert(streamCfgs.end(), {fmt, sz[0], sz[1], 0});
			minDurs.insert(minDurs.end(), {fmt, sz[0], sz[1], 33333333LL});
			int64_t stall = (fmt == static_cast<int32_t>(gc::PixelFormat::BLOB)) ? 50000000LL : 0LL;
			stallDurs.insert(stallDurs.end(), {fmt, sz[0], sz[1], stall});
		}
	}
	m.addF32(cm::CameraMetadataTag::ANDROID_SCALER_AVAILABLE_MAX_DIGITAL_ZOOM, {1.0f});
	m.addI32Vec(cm::CameraMetadataTag::ANDROID_SCALER_AVAILABLE_STREAM_CONFIGURATIONS, streamCfgs);
	m.addI64Vec(cm::CameraMetadataTag::ANDROID_SCALER_AVAILABLE_MIN_FRAME_DURATIONS, minDurs);
	m.addI64Vec(cm::CameraMetadataTag::ANDROID_SCALER_AVAILABLE_STALL_DURATIONS, stallDurs);
	m.addU8(cm::CameraMetadataTag::ANDROID_SCALER_CROPPING_TYPE, {0});

	m.addI32(cm::CameraMetadataTag::ANDROID_SENSOR_AVAILABLE_TEST_PATTERN_MODES, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_SENSOR_INFO_ACTIVE_ARRAY_SIZE, {0, 0, 1280, 720});
	m.addF32(cm::CameraMetadataTag::ANDROID_SENSOR_INFO_PHYSICAL_SIZE, {4.8f, 3.6f});
	m.addI32(cm::CameraMetadataTag::ANDROID_SENSOR_INFO_PIXEL_ARRAY_SIZE, {1280, 720});
	m.addU8(cm::CameraMetadataTag::ANDROID_SENSOR_INFO_TIMESTAMP_SOURCE, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_SENSOR_ORIENTATION, {orientation});
	m.addU8(cm::CameraMetadataTag::ANDROID_STATISTICS_INFO_AVAILABLE_FACE_DETECT_MODES, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_STATISTICS_INFO_MAX_FACE_COUNT, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_SYNC_MAX_LATENCY, {-1}); // UNKNOWN

	// Available request / result / characteristics keys
	m.addI32(cm::CameraMetadataTag::ANDROID_REQUEST_AVAILABLE_REQUEST_KEYS, {
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AE_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AE_TARGET_FPS_RANGE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AF_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_CAPTURE_INTENT),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_FLASH_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_JPEG_QUALITY),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_JPEG_ORIENTATION),
	});
	m.addI32(cm::CameraMetadataTag::ANDROID_REQUEST_AVAILABLE_RESULT_KEYS, {
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AE_EXPOSURE_COMPENSATION),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AE_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AE_STATE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AF_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AF_STATE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_STATE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_CONTROL_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_FLASH_MODE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_FLASH_STATE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_LENS_APERTURE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_LENS_FOCAL_LENGTH),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_LENS_FOCUS_DISTANCE),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_SENSOR_EXPOSURE_TIME),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_SENSOR_SENSITIVITY),
		static_cast<int32_t>(cm::CameraMetadataTag::ANDROID_SENSOR_TIMESTAMP),
	});
	m.addAvailableCharacteristicsKeys();
	return m.build();
}

static cd::CameraMetadata buildDefaultRequest(cd::RequestTemplate type) {
	uint8_t intent = 1; // PREVIEW
	if (type == cd::RequestTemplate::STILL_CAPTURE) intent = 2;
	else if (type == cd::RequestTemplate::VIDEO_RECORD) intent = 3;
	else if (type == cd::RequestTemplate::VIDEO_SNAPSHOT) intent = 4;
	MetaBuilder m;
	m.addU8(cm::CameraMetadataTag::ANDROID_COLOR_CORRECTION_ABERRATION_MODE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_ANTIBANDING_MODE, {3});
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_AE_EXPOSURE_COMPENSATION, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_LOCK, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_MODE, {1});
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_AE_TARGET_FPS_RANGE, {15, 30});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AF_MODE, {4});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_LOCK, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_MODE, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_CAPTURE_INTENT, {intent});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_EFFECT_MODE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_MODE, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_SCENE_MODE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_VIDEO_STABILIZATION_MODE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_FLASH_MODE, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_JPEG_ORIENTATION, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_JPEG_QUALITY, {85});
	m.addU8(cm::CameraMetadataTag::ANDROID_JPEG_THUMBNAIL_QUALITY, {85});
	m.addI32(cm::CameraMetadataTag::ANDROID_JPEG_THUMBNAIL_SIZE, {160, 120});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_FOCAL_LENGTH, {4.0f});
	m.addU8(cm::CameraMetadataTag::ANDROID_NOISE_REDUCTION_MODE, {0});
	m.addI32(cm::CameraMetadataTag::ANDROID_SCALER_CROP_REGION, {0, 0, 1280, 720});
	m.addU8(cm::CameraMetadataTag::ANDROID_STATISTICS_FACE_DETECT_MODE, {0});
	return m.build();
}

static cd::CameraMetadata buildCaptureResultMeta(int64_t tsNs) {
	MetaBuilder m;
	m.addI32(cm::CameraMetadataTag::ANDROID_CONTROL_AE_EXPOSURE_COMPENSATION, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_MODE, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AE_STATE, {2}); // CONVERGED
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AF_MODE, {4});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AF_STATE, {4}); // FOCUSED_LOCKED
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_MODE, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_AWB_STATE, {2}); // CONVERGED
	m.addU8(cm::CameraMetadataTag::ANDROID_CONTROL_MODE, {1});
	m.addU8(cm::CameraMetadataTag::ANDROID_FLASH_MODE, {0});
	m.addU8(cm::CameraMetadataTag::ANDROID_FLASH_STATE, {0});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_APERTURE, {2.0f});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_FOCAL_LENGTH, {4.0f});
	m.addF32(cm::CameraMetadataTag::ANDROID_LENS_FOCUS_DISTANCE, {0.0f});
	m.addI64(cm::CameraMetadataTag::ANDROID_SENSOR_EXPOSURE_TIME, {16666667LL});
	m.addI32(cm::CameraMetadataTag::ANDROID_SENSOR_SENSITIVITY, {100});
	m.addI64(cm::CameraMetadataTag::ANDROID_SENSOR_TIMESTAMP, {tsNs});
	return m.build();
}

// ==================== ICameraDeviceSession ====================
struct ConfiguredStream {
	int32_t id = 0;
	int32_t width = 640;
	int32_t height = 480;
	gc::PixelFormat fmt = gc::PixelFormat::RGBA_8888;
	int32_t blobSize = 0;
};

class KwCameraDeviceSession : public cd::ICameraDeviceSessionDefault {
	int mCamIdx;
	std::shared_ptr<cd::ICameraDeviceCallback> mCb;
	std::mutex mMu;
	std::map<int32_t, ConfiguredStream> mStreams;
	// Cache of bufferId -> dup'd fd[0] (Camera3 sends NativeHandle once per bufferId).
	std::map<std::pair<int32_t, int64_t>, int> mBufCache;

	void clearCacheLocked() {
		for (auto& kv : mBufCache) if (kv.second >= 0) ::close(kv.second);
		mBufCache.clear();
	}

public:
	KwCameraDeviceSession(int idx, std::shared_ptr<cd::ICameraDeviceCallback> cb)
		: mCamIdx(idx), mCb(std::move(cb)) {}
	~KwCameraDeviceSession() override {
		std::lock_guard<std::mutex> lk(mMu);
		clearCacheLocked();
	}

	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }

	ScopedAStatus close() override {
		std::lock_guard<std::mutex> lk(mMu);
		clearCacheLocked();
		mStreams.clear();
		gV4l2.stop();
		LOGI("cam %d session closed", mCamIdx);
		return ScopedAStatus::ok();
	}

	ScopedAStatus configureStreams(const cd::StreamConfiguration& cfg, std::vector<cd::HalStream>* out) override {
		std::lock_guard<std::mutex> lk(mMu);
		clearCacheLocked();
		mStreams.clear();
		out->clear();
		for (const auto& s : cfg.streams) {
			gc::PixelFormat ovFmt = s.format;
			if (ovFmt == gc::PixelFormat::IMPLEMENTATION_DEFINED) ovFmt = gc::PixelFormat::RGBA_8888;
			ConfiguredStream cs{s.id, s.width, s.height, ovFmt, s.bufferSize};
			mStreams[s.id] = cs;

			cd::HalStream hs{};
			hs.id = s.id;
			hs.overrideFormat = ovFmt;
			hs.producerUsage = static_cast<gc::BufferUsage>(
				static_cast<int64_t>(gc::BufferUsage::CPU_WRITE_OFTEN) |
				static_cast<int64_t>(gc::BufferUsage::CAMERA_OUTPUT));
			hs.consumerUsage = gc::BufferUsage::CPU_READ_NEVER;
			hs.maxBuffers = 4;
			hs.overrideDataSpace = s.dataSpace;
			hs.physicalCameraId = s.physicalCameraId;
			hs.supportOffline = false;
			hs.enableHalBufferManager = false;
			out->push_back(std::move(hs));
			LOGI("cam %d configureStream id=%d %dx%d fmt=%d->%d blob=%d",
				mCamIdx, s.id, s.width, s.height, int(s.format), int(ovFmt), s.bufferSize);
		}
		return ScopedAStatus::ok();
	}

	ScopedAStatus configureStreamsV2(const cd::StreamConfiguration& cfg, cd::ConfigureStreamsRet* out) override {
		return configureStreams(cfg, &out->halStreams);
	}

	ScopedAStatus constructDefaultRequestSettings(cd::RequestTemplate type, cd::CameraMetadata* out) override {
		LOGI("cam %d constructDefaultRequestSettings type=%d", mCamIdx, int(type));
		*out = buildDefaultRequest(type);
		return ScopedAStatus::ok();
	}

	ScopedAStatus flush() override { return ScopedAStatus::ok(); }

	ScopedAStatus getCaptureRequestMetadataQueue(
		hw::fmq::MQDescriptor<int8_t, hw::fmq::SynchronizedReadWrite>* out) override {
		LOGI("cam %d getCaptureRequestMetadataQueue", mCamIdx);
		*out = {};
		return ScopedAStatus::ok();
	}

	ScopedAStatus getCaptureResultMetadataQueue(
		hw::fmq::MQDescriptor<int8_t, hw::fmq::SynchronizedReadWrite>* out) override {
		LOGI("cam %d getCaptureResultMetadataQueue", mCamIdx);
		*out = {};
		return ScopedAStatus::ok();
	}

	ScopedAStatus isReconfigurationRequired(const cd::CameraMetadata&, const cd::CameraMetadata&, bool* out) override {
		*out = false;
		return ScopedAStatus::ok();
	}

	ScopedAStatus processCaptureRequest(const std::vector<cd::CaptureRequest>& reqs,
										const std::vector<cd::BufferCache>& cachesToRemove,
										int32_t* numProcessed) override {
		{
			std::lock_guard<std::mutex> lk(mMu);
			for (const auto& c : cachesToRemove) {
				auto it = mBufCache.find({c.streamId, c.bufferId});
				if (it != mBufCache.end()) {
					if (it->second >= 0) ::close(it->second);
					mBufCache.erase(it);
				}
			}
		}

		int32_t count = 0;
		for (const auto& req : reqs) {
			int64_t ts = nowNs();

			// 1. Notify SHUTTER
			if (mCb) {
				cd::ShutterMsg sm{};
				sm.frameNumber = req.frameNumber;
				sm.timestamp = ts;
				sm.readoutTimestamp = ts;
				cd::NotifyMsg nm = cd::NotifyMsg::make<cd::NotifyMsg::shutter>(sm);
				mCb->notify({nm});
			}

			// 2. Fill each output buffer
			std::vector<cd::StreamBuffer> outBufs;
			outBufs.reserve(req.outputBuffers.size());
			for (const auto& ob : req.outputBuffers) {
				ConfiguredStream cs{};
				int fd = -1;
				{
					std::lock_guard<std::mutex> lk(mMu);
					auto sit = mStreams.find(ob.streamId);
					if (sit != mStreams.end()) cs = sit->second;
					auto key = std::make_pair(ob.streamId, ob.bufferId);
					if (!ob.buffer.fds.empty() && ob.buffer.fds[0].get() >= 0) {
						auto old = mBufCache.find(key);
						if (old != mBufCache.end() && old->second >= 0) ::close(old->second);
						mBufCache[key] = dup(ob.buffer.fds[0].get());
					}
					auto cit = mBufCache.find(key);
					if (cit != mBufCache.end()) fd = cit->second;
				}
				std::vector<uint8_t> nv12;
				gV4l2.captureNv12(cs.width, cs.height, nv12);
				bool ok = writeStreamBuffer(fd, cs.width, cs.height, cs.fmt, cs.blobSize, nv12);

				cd::StreamBuffer rb{};
				rb.streamId = ob.streamId;
				rb.bufferId = ob.bufferId;
				rb.status = ok ? cd::BufferStatus::OK : cd::BufferStatus::ERROR;
				outBufs.push_back(std::move(rb));
			}

			// 3. Deliver CaptureResult
			if (mCb) {
				cd::CaptureResult cr{};
				cr.frameNumber = req.frameNumber;
				cr.fmqResultSize = 0;
				cr.result = buildCaptureResultMeta(ts);
				cr.outputBuffers = std::move(outBufs);
				cr.inputBuffer.streamId = -1;
				cr.partialResult = 1;
				std::vector<cd::CaptureResult> crs;
				crs.push_back(std::move(cr));
				mCb->processCaptureResult(crs);
			}
			count++;
		}
		*numProcessed = count;
		return ScopedAStatus::ok();
	}

	ScopedAStatus signalStreamFlush(const std::vector<int32_t>&, int32_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus repeatingRequestEnd(int32_t, const std::vector<int32_t>&) override { return ScopedAStatus::ok(); }
};

// ==================== ICameraDevice ====================
class KwCameraDevice : public cd::ICameraDeviceDefault {
	int mCamIdx;
public:
	explicit KwCameraDevice(int idx) : mCamIdx(idx) {}
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }

	ScopedAStatus getCameraCharacteristics(cd::CameraMetadata* out) override {
		*out = buildCharacteristics(mCamIdx);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getResourceCost(cc::CameraResourceCost* out) override {
		out->resourceCost = 50;
		out->conflictingDevices.clear();
		return ScopedAStatus::ok();
	}
	ScopedAStatus isStreamCombinationSupported(const cd::StreamConfiguration&, bool* out) override {
		*out = true;
		return ScopedAStatus::ok();
	}
	ScopedAStatus isStreamCombinationWithSettingsSupported(const cd::StreamConfiguration&, bool* out) override {
		*out = true;
		return ScopedAStatus::ok();
	}
	ScopedAStatus open(const std::shared_ptr<cd::ICameraDeviceCallback>& cb,
					   std::shared_ptr<cd::ICameraDeviceSession>* out) override {
		LOGI("open camera %d", mCamIdx);
		*out = ndk::SharedRefBase::make<cd::ICameraDeviceSessionDelegator>(
			ndk::SharedRefBase::make<KwCameraDeviceSession>(mCamIdx, cb));
		return ScopedAStatus::ok();
	}
	ScopedAStatus constructDefaultRequestSettings(cd::RequestTemplate type, cd::CameraMetadata* out) override {
		*out = buildDefaultRequest(type);
		return ScopedAStatus::ok();
	}
	ScopedAStatus getSessionCharacteristics(const cd::StreamConfiguration&, cd::CameraMetadata* out) override {
		*out = buildCharacteristics(mCamIdx);
		return ScopedAStatus::ok();
	}
	ScopedAStatus setTorchMode(bool) override {
		return ScopedAStatus::fromServiceSpecificError(static_cast<int32_t>(cc::Status::OPERATION_NOT_SUPPORTED));
	}
};

// ==================== ICameraProvider/external/0 ====================
class KwCameraProvider : public cp::ICameraProviderDefault {
	std::shared_ptr<cp::ICameraProviderCallback> mCb;
public:
	ScopedAStatus getInterfaceVersion(int32_t* out) override { *out = version; return ScopedAStatus::ok(); }
	ScopedAStatus getInterfaceHash(std::string* out) override { *out = hash; return ScopedAStatus::ok(); }

	ScopedAStatus setCallback(const std::shared_ptr<cp::ICameraProviderCallback>& cb) override {
		mCb = cb;
		LOGI("ICameraProvider::setCallback");
		return ScopedAStatus::ok();
	}
	ScopedAStatus getVendorTags(std::vector<cc::VendorTagSection>* out) override {
		out->clear();
		return ScopedAStatus::ok();
	}
	ScopedAStatus getCameraIdList(std::vector<std::string>* out) override {
		*out = { "device@1.1/external/0", "device@1.1/external/1" };
		return ScopedAStatus::ok();
	}
	ScopedAStatus getCameraDeviceInterface(const std::string& name, std::shared_ptr<cd::ICameraDevice>* out) override {
		int idx = (name.find("/1") != std::string::npos) ? 1 : 0;
		*out = ndk::SharedRefBase::make<cd::ICameraDeviceDelegator>(
			ndk::SharedRefBase::make<KwCameraDevice>(idx));
		return ScopedAStatus::ok();
	}
	ScopedAStatus notifyDeviceStateChange(int64_t) override { return ScopedAStatus::ok(); }
	ScopedAStatus getConcurrentCameraIds(std::vector<cp::ConcurrentCameraIdCombination>* out) override {
		out->clear();
		return ScopedAStatus::ok();
	}
	ScopedAStatus isConcurrentStreamCombinationSupported(
		const std::vector<cp::CameraIdAndStreamCombination>&, bool* out) override {
		*out = false;
		return ScopedAStatus::ok();
	}
};

int main() {
	ABinderProcess_setThreadPoolMaxThreadCount(8);
	ABinderProcess_startThreadPool();

	auto svc = ndk::SharedRefBase::make<cp::ICameraProviderDelegator>(
		ndk::SharedRefBase::make<KwCameraProvider>());
	std::string name = std::string(cp::ICameraProvider::descriptor) + "/external/0";
	if (AServiceManager_addService(svc->asBinder().get(), name.c_str()) != STATUS_OK) {
		LOGE("failed to register %s", name.c_str());
		return 1;
	}
	LOGI("registered %s (2 cameras: back + front)", name.c_str());
	ABinderProcess_joinThreadPool();
	return 0;
}
