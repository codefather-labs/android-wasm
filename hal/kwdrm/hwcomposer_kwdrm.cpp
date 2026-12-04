// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// hwcomposer.kwdrm: a minimal HWC2 module for the GPU mode (docs/GPU.md,
// G5b journal#466). The image's composer@2.1 passthrough service loads it by
// name (ro.hardware=kwdrm). Every layer is CLIENT: SurfaceFlinger composes
// the frame on the GPU (Mesa virgl on unkernel's virtio-gpu), and present
// shows that client target on card0's one CRTC through KMS. unkernel shows
// virtio-gpu's scanout on the page. Vsync is a timer at the mode's rate.
//
// Buffers come from gralloc.gbm (redroid's gbm_gralloc): the handle is
// libdrm's struct gralloc_handle_t, whose prime_fd is the dma-buf
// (journal#468).

#include <hardware/hardware.h>
#include <hardware/hwcomposer2.h>
#include <hardware/hwcomposer_defs.h>
#include <android/gralloc_handle.h>

#include <xf86drm.h>
#include <xf86drmMode.h>
#include <drm_fourcc.h>

#include <android/log.h>
#include <sys/system_properties.h>
#include <sys/stat.h>
#include <poll.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <string.h>
#include <time.h>

#include <atomic>
#include <map>
#include <mutex>
#include <thread>
#include <vector>

#define TAG "hwc-kwdrm"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

namespace {

constexpr hwc2_display_t kDisplay = 1;
constexpr hwc2_config_t kConfig = 1;

struct Layer {
	int32_t type = HWC2_COMPOSITION_INVALID;
};

struct Device {
	hwc2_device_t base;
	std::mutex lock;
	int fd = -1;
	uint32_t crtc = 0, connector = 0;
	drmModeModeInfo mode{};
	bool modeSet = false;
	int32_t dpi = 160;
	std::map<hwc2_layer_t, Layer> layers;
	hwc2_layer_t nextLayer = 1;
	std::vector<hwc2_layer_t> changed;
	buffer_handle_t target = nullptr;
	int targetFence = -1;
	std::map<ino_t, uint32_t> fbs;  // dma-buf inode -> KMS framebuffer
	// callbacks
	HWC2_PFN_HOTPLUG hotplug = nullptr; hwc2_callback_data_t hotplugData = nullptr;
	HWC2_PFN_VSYNC vsync = nullptr; hwc2_callback_data_t vsyncData = nullptr;
	HWC2_PFN_REFRESH refresh = nullptr; hwc2_callback_data_t refreshData = nullptr;
	std::atomic<bool> vsyncOn{false}, quit{false};
	std::thread vsyncThread;
	uint32_t frames = 0;
};

Device* dev(hwc2_device_t* d) { return reinterpret_cast<Device*>(d); }

int64_t nowNs() {
	timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return int64_t(t.tv_sec) * 1000000000 + t.tv_nsec;
}

int64_t periodNs(Device* d) {
	uint32_t hz = d->mode.vrefresh ? d->mode.vrefresh : 60;
	return 1000000000LL / hz;
}

// card0's first connected connector, its preferred mode, and a CRTC for it.
bool openKms(Device* d) {
	d->fd = open("/dev/dri/card0", O_RDWR | O_CLOEXEC);
	if (d->fd < 0) { LOGE("open /dev/dri/card0: %s", strerror(errno)); return false; }
	drmModeRes* res = drmModeGetResources(d->fd);
	if (!res) { LOGE("drmModeGetResources: %s", strerror(errno)); return false; }
	bool ok = false;
	for (int i = 0; i < res->count_connectors && !ok; i++) {
		drmModeConnector* c = drmModeGetConnector(d->fd, res->connectors[i]);
		if (!c) continue;
		if (c->connection == DRM_MODE_CONNECTED && c->count_modes > 0) {
			int pick = 0;
			for (int m = 0; m < c->count_modes; m++) if (c->modes[m].type & DRM_MODE_TYPE_PREFERRED) { pick = m; break; }
			d->mode = c->modes[pick];
			d->connector = c->connector_id;
			uint32_t crtc = 0;
			drmModeEncoder* e = c->encoder_id ? drmModeGetEncoder(d->fd, c->encoder_id) : nullptr;
			if (e && e->crtc_id) crtc = e->crtc_id;
			for (int k = 0; !crtc && k < c->count_encoders; k++) {
				drmModeEncoder* ek = drmModeGetEncoder(d->fd, c->encoders[k]);
				if (!ek) continue;
				for (int j = 0; j < res->count_crtcs; j++) if (ek->possible_crtcs & (1u << j)) { crtc = res->crtcs[j]; break; }
				drmModeFreeEncoder(ek);
			}
			if (e) drmModeFreeEncoder(e);
			d->crtc = crtc;
			ok = crtc != 0;
		}
		drmModeFreeConnector(c);
	}
	drmModeFreeResources(res);
	if (!ok) { LOGE("no connected connector with a CRTC on card0"); return false; }
	LOGI("card0: connector %u crtc %u mode %ux%u@%u", d->connector, d->crtc, d->mode.hdisplay, d->mode.vdisplay, d->mode.vrefresh);
	return true;
}

// virtio-gpu's fb_create accepts only (host-order) XRGB8888 and ARGB8888 and
// returns -ENOENT for anything else (journal#470). For a 3D (virgl) resource
// the host draws the resource's own texture, so the declared format does not
// change its colours; 32-bit buffers are declared XRGB8888.
uint32_t drmFormat(uint32_t hal) {
	(void)hal;
	return DRM_FORMAT_XRGB8888;
}

// A KMS framebuffer for a gralloc gbm buffer, cached by its dma-buf.
uint32_t framebuffer(Device* d, buffer_handle_t h) {
	const gralloc_handle_t* g = reinterpret_cast<const gralloc_handle_t*>(h);
	if (!g || g->magic != GRALLOC_HANDLE_MAGIC) { LOGE("not a gbm gralloc handle"); return 0; }
	struct stat st;
	if (fstat(g->prime_fd, &st) != 0) { LOGE("fstat prime_fd: %s", strerror(errno)); return 0; }
	auto it = d->fbs.find(st.st_ino);
	if (it != d->fbs.end()) return it->second;
	uint32_t gem = 0, fb = 0;
	if (drmPrimeFDToHandle(d->fd, g->prime_fd, &gem) != 0) { LOGE("drmPrimeFDToHandle: %s", strerror(errno)); return 0; }
	uint32_t handles[4] = {gem}, pitches[4] = {g->stride}, offsets[4] = {0};
	if (drmModeAddFB2(d->fd, g->width, g->height, drmFormat(g->format), handles, pitches, offsets, &fb, 0) != 0) {
		LOGE("drmModeAddFB2 %ux%u fmt %u stride %u: %s", g->width, g->height, g->format, g->stride, strerror(errno));
		return 0;
	}
	LOGI("framebuffer %u for buffer ino %lu (%ux%u, stride %u)", fb, (unsigned long)st.st_ino, g->width, g->height, g->stride);
	d->fbs[st.st_ino] = fb;
	return fb;
}

void vsyncLoop(Device* d) {
	int64_t next = nowNs();
	while (!d->quit) {
		int64_t p = periodNs(d);
		next += p;
		int64_t wait = next - nowNs();
		if (wait < 0) { next = nowNs(); wait = 0; }
		timespec ts{time_t(wait / 1000000000), long(wait % 1000000000)};
		nanosleep(&ts, nullptr);
		if (d->vsyncOn && d->vsync) d->vsync(d->vsyncData, kDisplay, next);
	}
}

#define DEV Device* d = dev(device); std::lock_guard<std::mutex> g(d->lock)
#define CHECK_DISPLAY if (display != kDisplay) return HWC2_ERROR_BAD_DISPLAY

// --- device ---
int32_t createVirtualDisplay(hwc2_device_t*, uint32_t, uint32_t, int32_t*, hwc2_display_t*) { return HWC2_ERROR_NO_RESOURCES; }
int32_t destroyVirtualDisplay(hwc2_device_t*, hwc2_display_t) { return HWC2_ERROR_BAD_DISPLAY; }
uint32_t getMaxVirtualDisplayCount(hwc2_device_t*) { return 0; }
void dump(hwc2_device_t* device, uint32_t* outSize, char* outBuffer) {
	Device* d = dev(device);
	char s[256];
	int n = snprintf(s, sizeof s, "hwc-kwdrm: %ux%u@%u crtc %u, %u frames, %zu framebuffers\n", d->mode.hdisplay, d->mode.vdisplay, d->mode.vrefresh, d->crtc, d->frames, d->fbs.size());
	if (!outBuffer) { *outSize = n; return; }
	uint32_t k = *outSize < uint32_t(n) ? *outSize : n;
	memcpy(outBuffer, s, k);
	*outSize = k;
}
int32_t registerCallback(hwc2_device_t* device, int32_t descriptor, hwc2_callback_data_t data, hwc2_function_pointer_t pointer) {
	Device* d = dev(device);
	switch (descriptor) {
		case HWC2_CALLBACK_HOTPLUG:
			d->hotplug = reinterpret_cast<HWC2_PFN_HOTPLUG>(pointer); d->hotplugData = data;
			if (d->hotplug) d->hotplug(data, kDisplay, HWC2_CONNECTION_CONNECTED);
			return HWC2_ERROR_NONE;
		case HWC2_CALLBACK_VSYNC:
			d->vsync = reinterpret_cast<HWC2_PFN_VSYNC>(pointer); d->vsyncData = data; return HWC2_ERROR_NONE;
		case HWC2_CALLBACK_REFRESH:
			d->refresh = reinterpret_cast<HWC2_PFN_REFRESH>(pointer); d->refreshData = data; return HWC2_ERROR_NONE;
		default: return HWC2_ERROR_NONE;  // newer callbacks are optional
	}
}

// --- display ---
int32_t acceptDisplayChanges(hwc2_device_t* device, hwc2_display_t display) {
	DEV; CHECK_DISPLAY;
	for (auto id : d->changed) d->layers[id].type = HWC2_COMPOSITION_CLIENT;
	d->changed.clear();
	return HWC2_ERROR_NONE;
}
int32_t createLayer(hwc2_device_t* device, hwc2_display_t display, hwc2_layer_t* outLayer) {
	DEV; CHECK_DISPLAY;
	*outLayer = d->nextLayer++;
	d->layers[*outLayer] = Layer{};
	return HWC2_ERROR_NONE;
}
int32_t destroyLayer(hwc2_device_t* device, hwc2_display_t display, hwc2_layer_t layer) {
	DEV; CHECK_DISPLAY;
	return d->layers.erase(layer) ? HWC2_ERROR_NONE : HWC2_ERROR_BAD_LAYER;
}
int32_t getActiveConfig(hwc2_device_t*, hwc2_display_t display, hwc2_config_t* outConfig) { CHECK_DISPLAY; *outConfig = kConfig; return HWC2_ERROR_NONE; }
int32_t getChangedCompositionTypes(hwc2_device_t* device, hwc2_display_t display, uint32_t* outNum, hwc2_layer_t* outLayers, int32_t* outTypes) {
	DEV; CHECK_DISPLAY;
	if (!outLayers) { *outNum = d->changed.size(); return HWC2_ERROR_NONE; }
	uint32_t n = *outNum < d->changed.size() ? *outNum : d->changed.size();
	for (uint32_t i = 0; i < n; i++) { outLayers[i] = d->changed[i]; outTypes[i] = HWC2_COMPOSITION_CLIENT; }
	*outNum = n;
	return HWC2_ERROR_NONE;
}
int32_t getClientTargetSupport(hwc2_device_t* device, hwc2_display_t display, uint32_t width, uint32_t height, int32_t format, int32_t dataspace) {
	DEV; CHECK_DISPLAY;
	(void)format; (void)dataspace;
	return (width == d->mode.hdisplay && height == d->mode.vdisplay) ? HWC2_ERROR_NONE : HWC2_ERROR_UNSUPPORTED;
}
int32_t getColorModes(hwc2_device_t*, hwc2_display_t display, uint32_t* outNum, int32_t* outModes) {
	CHECK_DISPLAY;
	if (outModes && *outNum >= 1) outModes[0] = HAL_COLOR_MODE_NATIVE;
	*outNum = 1;
	return HWC2_ERROR_NONE;
}
int32_t getDisplayAttribute(hwc2_device_t* device, hwc2_display_t display, hwc2_config_t config, int32_t attribute, int32_t* outValue) {
	DEV; CHECK_DISPLAY;
	if (config != kConfig) return HWC2_ERROR_BAD_CONFIG;
	switch (attribute) {
		case HWC2_ATTRIBUTE_WIDTH: *outValue = d->mode.hdisplay; break;
		case HWC2_ATTRIBUTE_HEIGHT: *outValue = d->mode.vdisplay; break;
		case HWC2_ATTRIBUTE_VSYNC_PERIOD: *outValue = int32_t(periodNs(d)); break;
		case HWC2_ATTRIBUTE_DPI_X: case HWC2_ATTRIBUTE_DPI_Y: *outValue = d->dpi * 1000; break;
		case HWC2_ATTRIBUTE_CONFIG_GROUP: *outValue = 0; break;
		default: *outValue = -1; return HWC2_ERROR_BAD_PARAMETER;
	}
	return HWC2_ERROR_NONE;
}
int32_t getDisplayConfigs(hwc2_device_t*, hwc2_display_t display, uint32_t* outNum, hwc2_config_t* outConfigs) {
	CHECK_DISPLAY;
	if (outConfigs && *outNum >= 1) outConfigs[0] = kConfig;
	*outNum = 1;
	return HWC2_ERROR_NONE;
}
int32_t getDisplayName(hwc2_device_t*, hwc2_display_t display, uint32_t* outSize, char* outName) {
	CHECK_DISPLAY;
	static const char name[] = "kwdrm";
	if (!outName) { *outSize = sizeof name - 1; return HWC2_ERROR_NONE; }
	uint32_t n = *outSize < sizeof name - 1 ? *outSize : sizeof name - 1;
	memcpy(outName, name, n);
	*outSize = n;
	return HWC2_ERROR_NONE;
}
int32_t getDisplayRequests(hwc2_device_t*, hwc2_display_t display, int32_t* outDisplayRequests, uint32_t* outNum, hwc2_layer_t*, int32_t*) {
	CHECK_DISPLAY; *outDisplayRequests = 0; *outNum = 0; return HWC2_ERROR_NONE;
}
int32_t getDisplayType(hwc2_device_t*, hwc2_display_t display, int32_t* outType) { CHECK_DISPLAY; *outType = HWC2_DISPLAY_TYPE_PHYSICAL; return HWC2_ERROR_NONE; }
int32_t getDozeSupport(hwc2_device_t*, hwc2_display_t display, int32_t* outSupport) { CHECK_DISPLAY; *outSupport = 0; return HWC2_ERROR_NONE; }
int32_t getHdrCapabilities(hwc2_device_t*, hwc2_display_t display, uint32_t* outNum, int32_t*, float*, float*, float*) { CHECK_DISPLAY; *outNum = 0; return HWC2_ERROR_NONE; }
int32_t getReleaseFences(hwc2_device_t*, hwc2_display_t display, uint32_t* outNum, hwc2_layer_t*, int32_t*) { CHECK_DISPLAY; *outNum = 0; return HWC2_ERROR_NONE; }

int32_t presentDisplay(hwc2_device_t* device, hwc2_display_t display, int32_t* outPresentFence) {
	DEV; CHECK_DISPLAY;
	*outPresentFence = -1;
	if (d->targetFence >= 0) {
		pollfd p{d->targetFence, POLLIN, 0};
		poll(&p, 1, 3000);  // the client target's acquire fence
		close(d->targetFence);
		d->targetFence = -1;
	}
	if (!d->target) return HWC2_ERROR_NONE;
	uint32_t fb = framebuffer(d, d->target);
	if (!fb) return HWC2_ERROR_NONE;
	int r;
	if (!d->modeSet) {
		r = drmModeSetCrtc(d->fd, d->crtc, fb, 0, 0, &d->connector, 1, &d->mode);
		if (r == 0) { d->modeSet = true; LOGI("first frame on crtc %u", d->crtc); }
	} else {
		r = drmModeSetCrtc(d->fd, d->crtc, fb, 0, 0, &d->connector, 1, &d->mode);
	}
	if (r != 0) LOGE("drmModeSetCrtc: %s", strerror(errno));
	else d->frames++;
	return HWC2_ERROR_NONE;
}
int32_t setActiveConfig(hwc2_device_t*, hwc2_display_t display, hwc2_config_t config) { CHECK_DISPLAY; return config == kConfig ? HWC2_ERROR_NONE : HWC2_ERROR_BAD_CONFIG; }
int32_t setClientTarget(hwc2_device_t* device, hwc2_display_t display, buffer_handle_t target, int32_t acquireFence, int32_t, hwc_region_t) {
	DEV; CHECK_DISPLAY;
	if (d->targetFence >= 0) close(d->targetFence);
	d->target = target;
	d->targetFence = acquireFence;
	return HWC2_ERROR_NONE;
}
int32_t setColorMode(hwc2_device_t*, hwc2_display_t display, int32_t mode) { CHECK_DISPLAY; return mode == HAL_COLOR_MODE_NATIVE ? HWC2_ERROR_NONE : HWC2_ERROR_UNSUPPORTED; }
int32_t setColorTransform(hwc2_device_t*, hwc2_display_t display, const float*, int32_t) { CHECK_DISPLAY; return HWC2_ERROR_NONE; }
int32_t setOutputBuffer(hwc2_device_t*, hwc2_display_t, buffer_handle_t, int32_t) { return HWC2_ERROR_UNSUPPORTED; }
int32_t setPowerMode(hwc2_device_t*, hwc2_display_t display, int32_t) { CHECK_DISPLAY; return HWC2_ERROR_NONE; }
int32_t setVsyncEnabled(hwc2_device_t* device, hwc2_display_t display, int32_t enabled) {
	CHECK_DISPLAY;
	dev(device)->vsyncOn = enabled == HWC2_VSYNC_ENABLE;
	return HWC2_ERROR_NONE;
}
int32_t validateDisplay(hwc2_device_t* device, hwc2_display_t display, uint32_t* outNumTypes, uint32_t* outNumRequests) {
	DEV; CHECK_DISPLAY;
	d->changed.clear();
	for (auto& [id, l] : d->layers) if (l.type != HWC2_COMPOSITION_CLIENT) d->changed.push_back(id);
	*outNumTypes = d->changed.size();
	*outNumRequests = 0;
	return d->changed.empty() ? HWC2_ERROR_NONE : HWC2_ERROR_HAS_CHANGES;
}

// --- layers (all CLIENT: only the type matters) ---
int32_t setCursorPosition(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, int32_t, int32_t) { return HWC2_ERROR_NONE; }
int32_t setLayerBuffer(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, buffer_handle_t, int32_t acquireFence) { if (acquireFence >= 0) close(acquireFence); return HWC2_ERROR_NONE; }
int32_t setLayerSurfaceDamage(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, hwc_region_t) { return HWC2_ERROR_NONE; }
int32_t setLayerBlendMode(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, int32_t) { return HWC2_ERROR_NONE; }
int32_t setLayerColor(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, hwc_color_t) { return HWC2_ERROR_NONE; }
int32_t setLayerCompositionType(hwc2_device_t* device, hwc2_display_t display, hwc2_layer_t layer, int32_t type) {
	DEV; CHECK_DISPLAY;
	auto it = d->layers.find(layer);
	if (it == d->layers.end()) return HWC2_ERROR_BAD_LAYER;
	it->second.type = type;
	return HWC2_ERROR_NONE;
}
int32_t setLayerDataspace(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, int32_t) { return HWC2_ERROR_NONE; }
int32_t setLayerDisplayFrame(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, hwc_rect_t) { return HWC2_ERROR_NONE; }
int32_t setLayerPlaneAlpha(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, float) { return HWC2_ERROR_NONE; }
int32_t setLayerSidebandStream(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, const native_handle_t*) { return HWC2_ERROR_UNSUPPORTED; }
int32_t setLayerSourceCrop(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, hwc_frect_t) { return HWC2_ERROR_NONE; }
int32_t setLayerTransform(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, int32_t) { return HWC2_ERROR_NONE; }
int32_t setLayerVisibleRegion(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, hwc_region_t) { return HWC2_ERROR_NONE; }
int32_t setLayerZOrder(hwc2_device_t*, hwc2_display_t, hwc2_layer_t, uint32_t) { return HWC2_ERROR_NONE; }

// Typed, so a signature that does not match hwcomposer2.h does not compile.
#define FN(pfn, f) do { pfn typed = f; return reinterpret_cast<hwc2_function_pointer_t>(typed); } while (0)
hwc2_function_pointer_t getFunction(hwc2_device_t*, int32_t descriptor) {
	switch (descriptor) {
		case HWC2_FUNCTION_CREATE_VIRTUAL_DISPLAY: FN(HWC2_PFN_CREATE_VIRTUAL_DISPLAY, createVirtualDisplay);
		case HWC2_FUNCTION_DESTROY_VIRTUAL_DISPLAY: FN(HWC2_PFN_DESTROY_VIRTUAL_DISPLAY, destroyVirtualDisplay);
		case HWC2_FUNCTION_DUMP: FN(HWC2_PFN_DUMP, dump);
		case HWC2_FUNCTION_GET_MAX_VIRTUAL_DISPLAY_COUNT: FN(HWC2_PFN_GET_MAX_VIRTUAL_DISPLAY_COUNT, getMaxVirtualDisplayCount);
		case HWC2_FUNCTION_REGISTER_CALLBACK: FN(HWC2_PFN_REGISTER_CALLBACK, registerCallback);
		case HWC2_FUNCTION_ACCEPT_DISPLAY_CHANGES: FN(HWC2_PFN_ACCEPT_DISPLAY_CHANGES, acceptDisplayChanges);
		case HWC2_FUNCTION_CREATE_LAYER: FN(HWC2_PFN_CREATE_LAYER, createLayer);
		case HWC2_FUNCTION_DESTROY_LAYER: FN(HWC2_PFN_DESTROY_LAYER, destroyLayer);
		case HWC2_FUNCTION_GET_ACTIVE_CONFIG: FN(HWC2_PFN_GET_ACTIVE_CONFIG, getActiveConfig);
		case HWC2_FUNCTION_GET_CHANGED_COMPOSITION_TYPES: FN(HWC2_PFN_GET_CHANGED_COMPOSITION_TYPES, getChangedCompositionTypes);
		case HWC2_FUNCTION_GET_CLIENT_TARGET_SUPPORT: FN(HWC2_PFN_GET_CLIENT_TARGET_SUPPORT, getClientTargetSupport);
		case HWC2_FUNCTION_GET_COLOR_MODES: FN(HWC2_PFN_GET_COLOR_MODES, getColorModes);
		case HWC2_FUNCTION_GET_DISPLAY_ATTRIBUTE: FN(HWC2_PFN_GET_DISPLAY_ATTRIBUTE, getDisplayAttribute);
		case HWC2_FUNCTION_GET_DISPLAY_CONFIGS: FN(HWC2_PFN_GET_DISPLAY_CONFIGS, getDisplayConfigs);
		case HWC2_FUNCTION_GET_DISPLAY_NAME: FN(HWC2_PFN_GET_DISPLAY_NAME, getDisplayName);
		case HWC2_FUNCTION_GET_DISPLAY_REQUESTS: FN(HWC2_PFN_GET_DISPLAY_REQUESTS, getDisplayRequests);
		case HWC2_FUNCTION_GET_DISPLAY_TYPE: FN(HWC2_PFN_GET_DISPLAY_TYPE, getDisplayType);
		case HWC2_FUNCTION_GET_DOZE_SUPPORT: FN(HWC2_PFN_GET_DOZE_SUPPORT, getDozeSupport);
		case HWC2_FUNCTION_GET_HDR_CAPABILITIES: FN(HWC2_PFN_GET_HDR_CAPABILITIES, getHdrCapabilities);
		case HWC2_FUNCTION_GET_RELEASE_FENCES: FN(HWC2_PFN_GET_RELEASE_FENCES, getReleaseFences);
		case HWC2_FUNCTION_PRESENT_DISPLAY: FN(HWC2_PFN_PRESENT_DISPLAY, presentDisplay);
		case HWC2_FUNCTION_SET_ACTIVE_CONFIG: FN(HWC2_PFN_SET_ACTIVE_CONFIG, setActiveConfig);
		case HWC2_FUNCTION_SET_CLIENT_TARGET: FN(HWC2_PFN_SET_CLIENT_TARGET, setClientTarget);
		case HWC2_FUNCTION_SET_COLOR_MODE: FN(HWC2_PFN_SET_COLOR_MODE, setColorMode);
		case HWC2_FUNCTION_SET_COLOR_TRANSFORM: FN(HWC2_PFN_SET_COLOR_TRANSFORM, setColorTransform);
		case HWC2_FUNCTION_SET_OUTPUT_BUFFER: FN(HWC2_PFN_SET_OUTPUT_BUFFER, setOutputBuffer);
		case HWC2_FUNCTION_SET_POWER_MODE: FN(HWC2_PFN_SET_POWER_MODE, setPowerMode);
		case HWC2_FUNCTION_SET_VSYNC_ENABLED: FN(HWC2_PFN_SET_VSYNC_ENABLED, setVsyncEnabled);
		case HWC2_FUNCTION_VALIDATE_DISPLAY: FN(HWC2_PFN_VALIDATE_DISPLAY, validateDisplay);
		case HWC2_FUNCTION_SET_CURSOR_POSITION: FN(HWC2_PFN_SET_CURSOR_POSITION, setCursorPosition);
		case HWC2_FUNCTION_SET_LAYER_BUFFER: FN(HWC2_PFN_SET_LAYER_BUFFER, setLayerBuffer);
		case HWC2_FUNCTION_SET_LAYER_SURFACE_DAMAGE: FN(HWC2_PFN_SET_LAYER_SURFACE_DAMAGE, setLayerSurfaceDamage);
		case HWC2_FUNCTION_SET_LAYER_BLEND_MODE: FN(HWC2_PFN_SET_LAYER_BLEND_MODE, setLayerBlendMode);
		case HWC2_FUNCTION_SET_LAYER_COLOR: FN(HWC2_PFN_SET_LAYER_COLOR, setLayerColor);
		case HWC2_FUNCTION_SET_LAYER_COMPOSITION_TYPE: FN(HWC2_PFN_SET_LAYER_COMPOSITION_TYPE, setLayerCompositionType);
		case HWC2_FUNCTION_SET_LAYER_DATASPACE: FN(HWC2_PFN_SET_LAYER_DATASPACE, setLayerDataspace);
		case HWC2_FUNCTION_SET_LAYER_DISPLAY_FRAME: FN(HWC2_PFN_SET_LAYER_DISPLAY_FRAME, setLayerDisplayFrame);
		case HWC2_FUNCTION_SET_LAYER_PLANE_ALPHA: FN(HWC2_PFN_SET_LAYER_PLANE_ALPHA, setLayerPlaneAlpha);
		case HWC2_FUNCTION_SET_LAYER_SIDEBAND_STREAM: FN(HWC2_PFN_SET_LAYER_SIDEBAND_STREAM, setLayerSidebandStream);
		case HWC2_FUNCTION_SET_LAYER_SOURCE_CROP: FN(HWC2_PFN_SET_LAYER_SOURCE_CROP, setLayerSourceCrop);
		case HWC2_FUNCTION_SET_LAYER_TRANSFORM: FN(HWC2_PFN_SET_LAYER_TRANSFORM, setLayerTransform);
		case HWC2_FUNCTION_SET_LAYER_VISIBLE_REGION: FN(HWC2_PFN_SET_LAYER_VISIBLE_REGION, setLayerVisibleRegion);
		case HWC2_FUNCTION_SET_LAYER_Z_ORDER: FN(HWC2_PFN_SET_LAYER_Z_ORDER, setLayerZOrder);
		default: return nullptr;  // optional (2.2+) functions
	}
}

void getCapabilities(hwc2_device_t*, uint32_t* outCount, int32_t*) { *outCount = 0; }

int closeDevice(hw_device_t* device) {
	Device* d = reinterpret_cast<Device*>(device);
	d->quit = true;
	if (d->vsyncThread.joinable()) d->vsyncThread.join();
	if (d->fd >= 0) close(d->fd);
	delete d;
	return 0;
}

int openDevice(const hw_module_t* module, const char* name, hw_device_t** out) {
	if (strcmp(name, HWC_HARDWARE_COMPOSER) != 0) return -EINVAL;
	Device* d = new Device();
	if (!openKms(d)) { int e = errno ? errno : ENODEV; if (d->fd >= 0) close(d->fd); delete d; return -e; }
	char v[PROP_VALUE_MAX] = {};
	if (__system_property_get("ro.boot.redroid_dpi", v) > 0 && atoi(v) > 0) d->dpi = atoi(v);
	d->base.common.tag = HARDWARE_DEVICE_TAG;
	d->base.common.version = HWC_DEVICE_API_VERSION_2_0;
	d->base.common.module = const_cast<hw_module_t*>(module);
	d->base.common.close = closeDevice;
	d->base.getCapabilities = getCapabilities;
	d->base.getFunction = getFunction;
	d->vsyncThread = std::thread(vsyncLoop, d);
	*out = &d->base.common;
	LOGI("hwc-kwdrm open: %ux%u@%u, dpi %d", d->mode.hdisplay, d->mode.vdisplay, d->mode.vrefresh, d->dpi);
	return 0;
}

hw_module_methods_t methods = {.open = openDevice};

}  // namespace

extern "C" __attribute__((visibility("default"))) hw_module_t HAL_MODULE_INFO_SYM = {
	.tag = HARDWARE_MODULE_TAG,
	.module_api_version = HWC_MODULE_API_VERSION_0_1,
	.hal_api_version = HARDWARE_HAL_API_VERSION,
	.id = HWC_HARDWARE_MODULE_ID,
	.name = "kwdrm hwcomposer (android-wasm GPU mode)",
	.author = "codefather.dev",
	.methods = &methods,
};
