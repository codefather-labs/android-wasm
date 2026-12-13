// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// gralloc.kw.so: thin gralloc0 wrapper over /vendor/lib64/hw/gralloc.redroid.so
// that adds HAL_PIXEL_FORMAT_BLOB (JPEG) and HAL_PIXEL_FORMAT_YCbCr_420_888
// (NV12 layout + lock_ycbcr) support in CPU mode so Android Camera2 still JPEG
// capture and ImageReader YUV_420_888 streams work unmodified.

#include <android/log.h>
#include <dlfcn.h>
#include <errno.h>
#include <hardware/gralloc.h>
#include <hardware/hardware.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <system/graphics.h>

#include <unistd.h>

#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "gralloc_kw", __VA_ARGS__)
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "gralloc_kw", __VA_ARGS__)

#define REDROID_GRALLOC_MAGIC 0x03141592u
#define KW_YUV_TRAILER_MAGIC  0x4B575955u /* "KWYU" */

static int get_redroid_handle_info(buffer_handle_t handle, uint32_t* out_size, void** out_base) {
	if (!handle) return 0;
	const int32_t* raw = (const int32_t*)handle;
	if (raw[0] != 12 || raw[1] != 1 || raw[2] != 8) return 0;
	if ((uint32_t)raw[4] != REDROID_GRALLOC_MAGIC) return 0;
	uint32_t sz = (uint32_t)raw[6];
	void* base = NULL;
	memcpy(&base, (const uint8_t*)handle + 0x20, sizeof(base));
	if (out_size) *out_size = sz;
	if (out_base) *out_base = base;
	return 1;
}

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static const gralloc_module_t* g_real_mod = NULL;

static const gralloc_module_t* get_real_mod(void) {
	pthread_mutex_lock(&g_lock);
	if (!g_real_mod) {
		void* h = dlopen("/vendor/lib64/hw/gralloc.redroid.so", RTLD_NOW | RTLD_LOCAL);
		if (!h) {
			LOGE("dlopen gralloc.redroid.so failed: %s", dlerror());
		} else {
			g_real_mod = (const gralloc_module_t*)dlsym(h, HAL_MODULE_INFO_SYM_AS_STR);
			if (!g_real_mod) LOGE("dlsym HMI failed: %s", dlerror());
		}
	}
	const gralloc_module_t* m = g_real_mod;
	pthread_mutex_unlock(&g_lock);
	return m;
}

typedef struct kw_alloc_device {
	alloc_device_t base;
	alloc_device_t* real;
} kw_alloc_device_t;

static int kw_alloc(struct alloc_device_t* dev, int w, int h, int format, int usage,
                    buffer_handle_t* handle, int* stride) {
	kw_alloc_device_t* d = (kw_alloc_device_t*)dev;
	if (!d || !d->real) return -ENODEV;
	if (format == HAL_PIXEL_FORMAT_BLOB) {
		// Allocate >= w*h bytes via RGBA_8888 (4 Bpp) so ashmem handle is compatible with gralloc.redroid.
		int rw = (w + 3) / 4;
		if (rw < 2) rw = 2;
		int s = 0;
		int rc = d->real->alloc(d->real, rw, h, HAL_PIXEL_FORMAT_RGBA_8888, usage, handle, &s);
		if (rc == 0 && stride) *stride = w;
		return rc;
	}
	if (format == HAL_PIXEL_FORMAT_YCbCr_420_888 || format == HAL_PIXEL_FORMAT_YCrCb_420_SP) {
		// YV12 allocates w*h*2 bytes (>= w*h*3/2 for NV12/NV21).
		int s = 0;
		int rc = d->real->alloc(d->real, w, h, HAL_PIXEL_FORMAT_YV12, usage, handle, &s);
		if (rc == 0) {
			if (stride) *stride = (format == HAL_PIXEL_FORMAT_YCbCr_420_888) ? 0 : s;
			uint32_t sz = 0;
			void* base = NULL;
			if (handle && *handle && get_redroid_handle_info(*handle, &sz, &base) &&
			    base && sz >= (uint32_t)((size_t)w * (size_t)h * 3 / 2 + 16)) {
				uint32_t trailer[4] = { KW_YUV_TRAILER_MAGIC, (uint32_t)w, (uint32_t)h, 0 };
				memcpy((uint8_t*)base + sz - 16, trailer, sizeof(trailer));
			}
		}
		return rc;
	}
	return d->real->alloc(d->real, w, h, format, usage, handle, stride);
}

static int kw_free(struct alloc_device_t* dev, buffer_handle_t handle) {
	kw_alloc_device_t* d = (kw_alloc_device_t*)dev;
	if (!d || !d->real) return -ENODEV;
	return d->real->free(d->real, handle);
}

static int kw_alloc_close(struct hw_device_t* dev) {
	kw_alloc_device_t* d = (kw_alloc_device_t*)dev;
	if (!d) return 0;
	int rc = 0;
	if (d->real && d->real->common.close) rc = d->real->common.close(&d->real->common);
	free(d);
	return rc;
}

static int kw_register_buffer(struct gralloc_module_t const* mod, buffer_handle_t handle) {
	(void)mod;
	const gralloc_module_t* r = get_real_mod();
	return r ? r->registerBuffer(r, handle) : -ENODEV;
}

static int kw_unregister_buffer(struct gralloc_module_t const* mod, buffer_handle_t handle) {
	(void)mod;
	const gralloc_module_t* r = get_real_mod();
	return r ? r->unregisterBuffer(r, handle) : -ENODEV;
}

static int kw_lock(struct gralloc_module_t const* mod, buffer_handle_t handle,
                   int usage, int l, int t, int w, int h, void** vaddr) {
	(void)mod;
	const gralloc_module_t* r = get_real_mod();
	return r ? r->lock(r, handle, usage, l, t, w, h, vaddr) : -ENODEV;
}

static int kw_unlock(struct gralloc_module_t const* mod, buffer_handle_t handle) {
	(void)mod;
	const gralloc_module_t* r = get_real_mod();
	return r ? r->unlock(r, handle) : -ENODEV;
}

static int kw_lock_ycbcr(struct gralloc_module_t const* mod, buffer_handle_t handle,
                         int usage, int l, int t, int w, int h, struct android_ycbcr* ycbcr) {
	(void)mod;
	if (!ycbcr) return -EINVAL;
	const gralloc_module_t* r = get_real_mod();
	if (!r) return -ENODEV;
	void* base = NULL;
	int rc = r->lock(r, handle, usage, l, t, w, h, &base);
	if (rc != 0 || !base) {
		LOGE("lock_ycbcr real->lock rc=%d base=%p w=%d h=%d", rc, base, w, h);
		return rc ? rc : -EINVAL;
	}
	uint8_t* p = (uint8_t*)base;
	if (w <= 0 || h <= 0) {
		uint32_t sz = 0;
		if (get_redroid_handle_info(handle, &sz, NULL) && sz >= 16) {
			uint32_t trailer[4] = {0};
			memcpy(trailer, p + sz - 16, sizeof(trailer));
			if (trailer[0] == KW_YUV_TRAILER_MAGIC && trailer[1] > 0 && trailer[2] > 0) {
				w = (int)trailer[1];
				h = (int)trailer[2];
			}
		}
	}
	if (w <= 0 || h <= 0) {
		LOGE("lock_ycbcr cannot determine dims w=%d h=%d", w, h);
		return -EINVAL;
	}
	memset(ycbcr, 0, sizeof(*ycbcr));
	// Matches hal/kwcam NV12 layout for YCBCR_420_888: Y plane (w*h), interleaved U/V plane (w*h/2).
	ycbcr->y = p;
	ycbcr->cb = p + (size_t)w * (size_t)h;
	ycbcr->cr = p + (size_t)w * (size_t)h + 1;
	ycbcr->ystride = (size_t)w;
	ycbcr->cstride = (size_t)w;
	ycbcr->chroma_step = 2;
	return 0;
}

static int kw_lock_async(struct gralloc_module_t const* mod, buffer_handle_t handle,
                         int usage, int l, int t, int w, int h, void** vaddr, int fence_fd) {
	if (fence_fd >= 0) close(fence_fd);
	return kw_lock(mod, handle, usage, l, t, w, h, vaddr);
}

static int kw_unlock_async(struct gralloc_module_t const* mod, buffer_handle_t handle, int* fence_fd) {
	if (fence_fd) *fence_fd = -1;
	return kw_unlock(mod, handle);
}

static int kw_lock_async_ycbcr(struct gralloc_module_t const* mod, buffer_handle_t handle,
                               int usage, int l, int t, int w, int h,
                               struct android_ycbcr* ycbcr, int fence_fd) {
	if (fence_fd >= 0) close(fence_fd);
	return kw_lock_ycbcr(mod, handle, usage, l, t, w, h, ycbcr);
}

static int kw_open(const struct hw_module_t* module, const char* name, struct hw_device_t** device) {
	const gralloc_module_t* r = get_real_mod();
	if (!r || !r->common.methods || !r->common.methods->open) return -ENODEV;
	if (strcmp(name, GRALLOC_HARDWARE_GPU0) == 0) {
		struct hw_device_t* real_dev = NULL;
		int rc = r->common.methods->open(&r->common, name, &real_dev);
		if (rc != 0) return rc;
		kw_alloc_device_t* d = (kw_alloc_device_t*)calloc(1, sizeof(*d));
		if (!d) {
			if (real_dev && real_dev->close) real_dev->close(real_dev);
			return -ENOMEM;
		}
		d->real = (alloc_device_t*)real_dev;
		d->base.common.tag = HARDWARE_DEVICE_TAG;
		d->base.common.version = 0;
		d->base.common.module = (struct hw_module_t*)module;
		d->base.common.close = kw_alloc_close;
		d->base.alloc = kw_alloc;
		d->base.free = kw_free;
		*device = &d->base.common;
		return 0;
	}
	return r->common.methods->open(&r->common, name, device);
}

static struct hw_module_methods_t kw_module_methods = {
	.open = kw_open,
};

gralloc_module_t HAL_MODULE_INFO_SYM = {
	.common = {
		.tag = HARDWARE_MODULE_TAG,
		.module_api_version = GRALLOC_MODULE_API_VERSION_0_3,
		.hal_api_version = HARDWARE_HAL_API_VERSION,
		.id = GRALLOC_HARDWARE_MODULE_ID,
		.name = "android-wasm gralloc wrapper",
		.author = "codefather.dev",
		.methods = &kw_module_methods,
	},
	.registerBuffer = kw_register_buffer,
	.unregisterBuffer = kw_unregister_buffer,
	.lock = kw_lock,
	.unlock = kw_unlock,
	.perform = NULL,
	.lock_ycbcr = kw_lock_ycbcr,
	.lockAsync = kw_lock_async,
	.unlockAsync = kw_unlock_async,
	.lockAsync_ycbcr = kw_lock_async_ycbcr,
};
