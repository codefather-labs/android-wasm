// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// audio.primary.kwsnd: Android's primary audio module (the legacy audio HAL,
// hardware/audio.h, loaded by the image's android.hardware.audio@7.0-impl)
// over unkernel's kwsnd sound card, through tinyalsa (HW-A1, journal#624,
// docs/HARDWARE.md). Playback goes to card 0 device 0 (/dev/snd/pcmC0D0p),
// which the page plays through Web Audio; capture reads pcmC0D0c, which the
// page feeds (silence, a mock, or the microphone on request).
//
// The formats are the image's primary_audio_policy_configuration.xml:
// output 44100 Hz stereo S16, input 8000 or 16000 Hz mono S16. Volume is left
// to AudioFlinger (software). When the card cannot be opened (a kernel without
// kwsnd), streams keep Android's timing by sleeping instead of failing, so
// Android behaves as with a muted speaker.

#define LOG_TAG "kwaudio"

#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <android/log.h>
#include <hardware/audio.h>
#include <hardware/hardware.h>
#include <system/audio.h>
#include <tinyalsa/asoundlib.h>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)

#define CARD 0
#define DEVICE 0
#define OUT_RATE 44100
#define OUT_CHANNELS 2
#define OUT_PERIOD 1024
#define OUT_PERIODS 4
#define IN_PERIOD_MS 20
#define IN_PERIODS 4

static int64_t now_ns(void) {
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (int64_t)t.tv_sec * 1000000000LL + t.tv_nsec;
}

/** Sleep until `frames` at `rate` have passed since *start_ns (keeps real-time pace without a card). */
static void pace(int64_t *start_ns, uint64_t *paced, size_t frames, unsigned rate) {
	if (!*start_ns) *start_ns = now_ns();
	*paced += frames;
	int64_t due = *start_ns + (int64_t)(*paced * 1000000000ULL / rate);
	int64_t wait = due - now_ns();
	if (wait > 0) usleep((useconds_t)(wait / 1000));
	else if (wait < -200000000LL) { *start_ns = now_ns(); *paced = 0; } // fell behind: restart the clock
}

struct kw_out {
	struct audio_stream_out stream;
	pthread_mutex_t lock;
	struct pcm *pcm;
	int standby;
	uint64_t written;       // frames since open (presentation position)
	int64_t pace_start;
	uint64_t paced;
	int warned;
};

struct kw_in {
	struct audio_stream_in stream;
	pthread_mutex_t lock;
	struct pcm *pcm;
	unsigned rate;
	int standby;
	int64_t pace_start;
	uint64_t paced;
	int warned;
};

struct kw_dev {
	struct audio_hw_device device;
	int mic_mute;
};

// ---- output ---------------------------------------------------------------

static struct pcm *open_pcm(unsigned flags, unsigned rate, unsigned channels, unsigned period, unsigned count, int *warned) {
	struct pcm_config c = {
		.channels = channels, .rate = rate, .period_size = period, .period_count = count,
		.format = PCM_FORMAT_S16_LE, .start_threshold = (flags & PCM_IN) ? 1 : period,
		.stop_threshold = period * count, .silence_threshold = 0,
	};
	struct pcm *p = pcm_open(CARD, DEVICE, flags, &c);
	if (!p || !pcm_is_ready(p)) {
		if (!*warned) LOGW("pcm_open card %d device %d %s: %s", CARD, DEVICE, (flags & PCM_IN) ? "in" : "out", p ? pcm_get_error(p) : "no memory");
		*warned = 1;
		if (p) pcm_close(p);
		return NULL;
	}
	LOGI("opened card %d device %d %s at %u Hz, %u channels", CARD, DEVICE, (flags & PCM_IN) ? "capture" : "playback", rate, channels);
	return p;
}

static uint32_t out_get_sample_rate(const struct audio_stream *s) { (void)s; return OUT_RATE; }
static int out_set_sample_rate(struct audio_stream *s, uint32_t r) { (void)s; return r == OUT_RATE ? 0 : -ENOSYS; }
static size_t out_get_buffer_size(const struct audio_stream *s) { (void)s; return OUT_PERIOD * OUT_CHANNELS * sizeof(int16_t); }
static audio_channel_mask_t out_get_channels(const struct audio_stream *s) { (void)s; return AUDIO_CHANNEL_OUT_STEREO; }
static audio_format_t out_get_format(const struct audio_stream *s) { (void)s; return AUDIO_FORMAT_PCM_16_BIT; }
static int out_set_format(struct audio_stream *s, audio_format_t f) { (void)s; return f == AUDIO_FORMAT_PCM_16_BIT ? 0 : -ENOSYS; }

static int out_standby(struct audio_stream *s) {
	struct kw_out *o = (struct kw_out *)s;
	pthread_mutex_lock(&o->lock);
	if (o->pcm) { pcm_close(o->pcm); o->pcm = NULL; }
	o->standby = 1;
	o->pace_start = 0;
	o->paced = 0;
	pthread_mutex_unlock(&o->lock);
	return 0;
}

static int stream_dump(const struct audio_stream *s, int fd) { (void)s; (void)fd; return 0; }
static int stream_set_parameters(struct audio_stream *s, const char *kv) { (void)s; (void)kv; return 0; }
static char *stream_get_parameters(const struct audio_stream *s, const char *keys) { (void)s; (void)keys; return strdup(""); }
static int stream_add_effect(const struct audio_stream *s, effect_handle_t e) { (void)s; (void)e; return 0; }
static int stream_remove_effect(const struct audio_stream *s, effect_handle_t e) { (void)s; (void)e; return 0; }
static audio_devices_t out_get_device(const struct audio_stream *s) { (void)s; return AUDIO_DEVICE_OUT_SPEAKER; }
static int stream_set_device(struct audio_stream *s, audio_devices_t d) { (void)s; (void)d; return 0; }

static uint32_t out_get_latency(const struct audio_stream_out *s) {
	(void)s;
	return (uint32_t)((uint64_t)OUT_PERIOD * OUT_PERIODS * 1000 / OUT_RATE);
}
static int out_set_volume(struct audio_stream_out *s, float l, float r) { (void)s; (void)l; (void)r; return -ENOSYS; }

static ssize_t out_write(struct audio_stream_out *s, const void *buf, size_t bytes) {
	struct kw_out *o = (struct kw_out *)s;
	const size_t frame = OUT_CHANNELS * sizeof(int16_t);
	size_t frames = bytes / frame;
	pthread_mutex_lock(&o->lock);
	if (o->standby) {
		o->pcm = open_pcm(PCM_OUT, OUT_RATE, OUT_CHANNELS, OUT_PERIOD, OUT_PERIODS, &o->warned);
		o->standby = 0;
	}
	int ok = 0;
	if (o->pcm) {
		int r = pcm_writei(o->pcm, buf, (unsigned)frames);
		if (r < 0) {
			LOGW("pcm_writei: %s; reopening", pcm_get_error(o->pcm));
			pcm_close(o->pcm);
			o->pcm = open_pcm(PCM_OUT, OUT_RATE, OUT_CHANNELS, OUT_PERIOD, OUT_PERIODS, &o->warned);
		} else ok = 1;
	}
	o->written += frames;
	pthread_mutex_unlock(&o->lock);
	if (!ok) pace(&o->pace_start, &o->paced, frames, OUT_RATE); // no card: keep Android's timing
	return (ssize_t)bytes;
}

static int out_get_render_position(const struct audio_stream_out *s, uint32_t *dsp) {
	const struct kw_out *o = (const struct kw_out *)s;
	*dsp = (uint32_t)o->written;
	return 0;
}

static int out_get_presentation_position(const struct audio_stream_out *s, uint64_t *frames, struct timespec *ts) {
	struct kw_out *o = (struct kw_out *)s;
	pthread_mutex_lock(&o->lock);
	uint64_t pending = 0;
	if (o->pcm) {
		unsigned avail = 0;
		struct timespec t;
		if (pcm_get_htimestamp(o->pcm, &avail, &t) == 0) {
			uint64_t buffered = (uint64_t)OUT_PERIOD * OUT_PERIODS;
			pending = buffered > avail ? buffered - avail : 0;
			*ts = t;
		} else clock_gettime(CLOCK_MONOTONIC, ts);
	} else clock_gettime(CLOCK_MONOTONIC, ts);
	*frames = o->written > pending ? o->written - pending : 0;
	pthread_mutex_unlock(&o->lock);
	return 0;
}

static int out_get_next_write_timestamp(const struct audio_stream_out *s, int64_t *ts) { (void)s; (void)ts; return -ENOSYS; }

// ---- input ----------------------------------------------------------------

static uint32_t in_get_sample_rate(const struct audio_stream *s) { return ((const struct kw_in *)s)->rate; }
static int in_set_sample_rate(struct audio_stream *s, uint32_t r) { (void)s; (void)r; return -ENOSYS; }
static size_t in_period(unsigned rate) { return rate * IN_PERIOD_MS / 1000; }
static size_t in_get_buffer_size(const struct audio_stream *s) { return in_period(((const struct kw_in *)s)->rate) * sizeof(int16_t); }
static audio_channel_mask_t in_get_channels(const struct audio_stream *s) { (void)s; return AUDIO_CHANNEL_IN_MONO; }
static audio_devices_t in_get_device(const struct audio_stream *s) { (void)s; return AUDIO_DEVICE_IN_BUILTIN_MIC; }

static int in_standby(struct audio_stream *s) {
	struct kw_in *i = (struct kw_in *)s;
	pthread_mutex_lock(&i->lock);
	if (i->pcm) { pcm_close(i->pcm); i->pcm = NULL; }
	i->standby = 1;
	i->pace_start = 0;
	i->paced = 0;
	pthread_mutex_unlock(&i->lock);
	return 0;
}

static int in_set_gain(struct audio_stream_in *s, float g) { (void)s; (void)g; return 0; }

static ssize_t in_read(struct audio_stream_in *s, void *buf, size_t bytes) {
	struct kw_in *i = (struct kw_in *)s;
	struct kw_dev *dev = NULL; (void)dev;
	size_t frames = bytes / sizeof(int16_t);
	pthread_mutex_lock(&i->lock);
	if (i->standby) {
		i->pcm = open_pcm(PCM_IN, i->rate, 1, (unsigned)in_period(i->rate), IN_PERIODS, &i->warned);
		i->standby = 0;
	}
	int ok = 0;
	if (i->pcm) {
		if (pcm_readi(i->pcm, buf, (unsigned)frames) < 0) {
			LOGW("pcm_readi: %s; reopening", pcm_get_error(i->pcm));
			pcm_close(i->pcm);
			i->pcm = open_pcm(PCM_IN, i->rate, 1, (unsigned)in_period(i->rate), IN_PERIODS, &i->warned);
		} else ok = 1;
	}
	pthread_mutex_unlock(&i->lock);
	if (!ok) {
		memset(buf, 0, bytes);
		pace(&i->pace_start, &i->paced, frames, i->rate);
	}
	return (ssize_t)bytes;
}

static uint32_t in_get_input_frames_lost(struct audio_stream_in *s) { (void)s; return 0; }

// ---- device ---------------------------------------------------------------

static int adev_open_output_stream(struct audio_hw_device *d, audio_io_handle_t h, audio_devices_t devices,
		audio_output_flags_t flags, struct audio_config *config, struct audio_stream_out **out, const char *address) {
	(void)d; (void)h; (void)devices; (void)flags; (void)address;
	if (config->sample_rate != OUT_RATE || config->channel_mask != AUDIO_CHANNEL_OUT_STEREO || config->format != AUDIO_FORMAT_PCM_16_BIT) {
		config->sample_rate = OUT_RATE;
		config->channel_mask = AUDIO_CHANNEL_OUT_STEREO;
		config->format = AUDIO_FORMAT_PCM_16_BIT;
		return -EINVAL; // AudioFlinger retries with these
	}
	struct kw_out *o = calloc(1, sizeof(*o));
	if (!o) return -ENOMEM;
	pthread_mutex_init(&o->lock, NULL);
	o->standby = 1;
	struct audio_stream *c = &o->stream.common;
	c->get_sample_rate = out_get_sample_rate; c->set_sample_rate = out_set_sample_rate;
	c->get_buffer_size = out_get_buffer_size; c->get_channels = out_get_channels;
	c->get_format = out_get_format; c->set_format = out_set_format; c->standby = out_standby;
	c->dump = stream_dump; c->get_device = out_get_device; c->set_device = stream_set_device;
	c->set_parameters = stream_set_parameters; c->get_parameters = stream_get_parameters;
	c->add_audio_effect = stream_add_effect; c->remove_audio_effect = stream_remove_effect;
	o->stream.get_latency = out_get_latency; o->stream.set_volume = out_set_volume;
	o->stream.write = out_write; o->stream.get_render_position = out_get_render_position;
	o->stream.get_next_write_timestamp = out_get_next_write_timestamp;
	o->stream.get_presentation_position = out_get_presentation_position;
	*out = &o->stream;
	LOGI("output stream opened (44100 Hz stereo S16 → kwsnd)");
	return 0;
}

static void adev_close_output_stream(struct audio_hw_device *d, struct audio_stream_out *s) {
	(void)d;
	out_standby(&s->common);
	pthread_mutex_destroy(&((struct kw_out *)s)->lock);
	free(s);
}

static int in_rate_ok(uint32_t r) { return r == 8000 || r == 16000 || r == 44100 || r == 48000; }

static size_t adev_get_input_buffer_size(const struct audio_hw_device *d, const struct audio_config *c) {
	(void)d;
	if (!in_rate_ok(c->sample_rate) || c->format != AUDIO_FORMAT_PCM_16_BIT || audio_channel_count_from_in_mask(c->channel_mask) != 1) return 0;
	return in_period(c->sample_rate) * sizeof(int16_t);
}

static int adev_open_input_stream(struct audio_hw_device *d, audio_io_handle_t h, audio_devices_t devices,
		struct audio_config *config, struct audio_stream_in **in, audio_input_flags_t flags, const char *address, audio_source_t source) {
	(void)d; (void)h; (void)devices; (void)flags; (void)address; (void)source;
	if (!in_rate_ok(config->sample_rate) || config->channel_mask != AUDIO_CHANNEL_IN_MONO || config->format != AUDIO_FORMAT_PCM_16_BIT) {
		config->sample_rate = in_rate_ok(config->sample_rate) ? config->sample_rate : 16000;
		config->channel_mask = AUDIO_CHANNEL_IN_MONO;
		config->format = AUDIO_FORMAT_PCM_16_BIT;
		return -EINVAL;
	}
	struct kw_in *i = calloc(1, sizeof(*i));
	if (!i) return -ENOMEM;
	pthread_mutex_init(&i->lock, NULL);
	i->standby = 1;
	i->rate = config->sample_rate;
	struct audio_stream *c = &i->stream.common;
	c->get_sample_rate = in_get_sample_rate; c->set_sample_rate = in_set_sample_rate;
	c->get_buffer_size = in_get_buffer_size; c->get_channels = in_get_channels;
	c->get_format = out_get_format; c->set_format = out_set_format; c->standby = in_standby;
	c->dump = stream_dump; c->get_device = in_get_device; c->set_device = stream_set_device;
	c->set_parameters = stream_set_parameters; c->get_parameters = stream_get_parameters;
	c->add_audio_effect = stream_add_effect; c->remove_audio_effect = stream_remove_effect;
	i->stream.set_gain = in_set_gain; i->stream.read = in_read;
	i->stream.get_input_frames_lost = in_get_input_frames_lost;
	*in = &i->stream;
	LOGI("input stream opened (%u Hz mono S16 ← kwsnd)", i->rate);
	return 0;
}

static void adev_close_input_stream(struct audio_hw_device *d, struct audio_stream_in *s) {
	(void)d;
	in_standby(&s->common);
	pthread_mutex_destroy(&((struct kw_in *)s)->lock);
	free(s);
}

static int adev_init_check(const struct audio_hw_device *d) { (void)d; return 0; }
static int adev_set_voice_volume(struct audio_hw_device *d, float v) { (void)d; (void)v; return 0; }
static int adev_set_master_volume(struct audio_hw_device *d, float v) { (void)d; (void)v; return -ENOSYS; }
static int adev_get_master_volume(struct audio_hw_device *d, float *v) { (void)d; (void)v; return -ENOSYS; }
static int adev_set_master_mute(struct audio_hw_device *d, bool m) { (void)d; (void)m; return -ENOSYS; }
static int adev_get_master_mute(struct audio_hw_device *d, bool *m) { (void)d; (void)m; return -ENOSYS; }
static int adev_set_mode(struct audio_hw_device *d, audio_mode_t m) { (void)d; (void)m; return 0; }
static int adev_set_mic_mute(struct audio_hw_device *d, bool m) { ((struct kw_dev *)d)->mic_mute = m; return 0; }
static int adev_get_mic_mute(const struct audio_hw_device *d, bool *m) { *m = ((const struct kw_dev *)d)->mic_mute; return 0; }
static int adev_set_parameters(struct audio_hw_device *d, const char *kv) { (void)d; (void)kv; return 0; }
static char *adev_get_parameters(const struct audio_hw_device *d, const char *keys) { (void)d; (void)keys; return strdup(""); }
static int adev_dump(const struct audio_hw_device *d, int fd) { (void)d; (void)fd; return 0; }

static int adev_close(hw_device_t *d) { free(d); return 0; }

static int adev_open(const hw_module_t *module, const char *name, hw_device_t **device) {
	if (strcmp(name, AUDIO_HARDWARE_INTERFACE) != 0) return -EINVAL;
	struct kw_dev *a = calloc(1, sizeof(*a));
	if (!a) return -ENOMEM;
	a->device.common.tag = HARDWARE_DEVICE_TAG;
	a->device.common.version = AUDIO_DEVICE_API_VERSION_2_0;
	a->device.common.module = (struct hw_module_t *)module;
	a->device.common.close = adev_close;
	a->device.init_check = adev_init_check;
	a->device.set_voice_volume = adev_set_voice_volume;
	a->device.set_master_volume = adev_set_master_volume;
	a->device.get_master_volume = adev_get_master_volume;
	a->device.set_master_mute = adev_set_master_mute;
	a->device.get_master_mute = adev_get_master_mute;
	a->device.set_mode = adev_set_mode;
	a->device.set_mic_mute = adev_set_mic_mute;
	a->device.get_mic_mute = adev_get_mic_mute;
	a->device.set_parameters = adev_set_parameters;
	a->device.get_parameters = adev_get_parameters;
	a->device.get_input_buffer_size = adev_get_input_buffer_size;
	a->device.open_output_stream = adev_open_output_stream;
	a->device.close_output_stream = adev_close_output_stream;
	a->device.open_input_stream = adev_open_input_stream;
	a->device.close_input_stream = adev_close_input_stream;
	a->device.dump = adev_dump;
	*device = &a->device.common;
	LOGI("audio.primary.kwsnd opened");
	return 0;
}

static struct hw_module_methods_t hal_module_methods = { .open = adev_open };

__attribute__((visibility("default")))
struct audio_module HAL_MODULE_INFO_SYM = {
	.common = {
		.tag = HARDWARE_MODULE_TAG,
		.module_api_version = AUDIO_MODULE_API_VERSION_0_1,
		.hal_api_version = HARDWARE_HAL_API_VERSION,
		.id = AUDIO_HARDWARE_MODULE_ID,
		.name = "android-wasm kwsnd audio HAL",
		.author = "codefather.dev",
		.methods = &hal_module_methods,
	},
};
