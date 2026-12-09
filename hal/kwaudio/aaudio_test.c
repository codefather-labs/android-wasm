// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// A guest-side check of Android's sound path (HW-A1, journal#624): through
// AAudio, as an app would, so it goes AAudio → AudioFlinger → the primary
// module (audio.primary.kwsnd) → kwsnd → the page.
//   kwaudio-test play [seconds] [hz]   plays a sine tone
//   kwaudio-test rec  [seconds]        records from the mic, prints the RMS
#include <aaudio/AAudio.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int fail(const char *what, aaudio_result_t r) {
	fprintf(stderr, "%s: %s\n", what, AAudio_convertResultToText(r));
	return 1;
}

int main(int argc, char **argv) {
	if (argc < 2) { fprintf(stderr, "usage: %s play|rec [seconds] [hz]\n", argv[0]); return 2; }
	int rec = !strcmp(argv[1], "rec");
	double secs = argc > 2 ? atof(argv[2]) : 2.0, hz = argc > 3 ? atof(argv[3]) : 440.0;
	AAudioStreamBuilder *b;
	aaudio_result_t r = AAudio_createStreamBuilder(&b);
	if (r != AAUDIO_OK) return fail("createStreamBuilder", r);
	AAudioStreamBuilder_setDirection(b, rec ? AAUDIO_DIRECTION_INPUT : AAUDIO_DIRECTION_OUTPUT);
	AAudioStreamBuilder_setFormat(b, AAUDIO_FORMAT_PCM_I16);
	AAudioStreamBuilder_setChannelCount(b, rec ? 1 : 2);
	AAudioStreamBuilder_setSharingMode(b, AAUDIO_SHARING_MODE_SHARED);
	AAudioStream *s;
	r = AAudioStreamBuilder_openStream(b, &s);
	AAudioStreamBuilder_delete(b);
	if (r != AAUDIO_OK) return fail("openStream", r);
	int rate = AAudioStream_getSampleRate(s), ch = AAudioStream_getChannelCount(s);
	printf("%s stream: %d Hz, %d ch\n", rec ? "input" : "output", rate, ch);
	r = AAudioStream_requestStart(s);
	if (r != AAUDIO_OK) return fail("requestStart", r);
	const int chunk = rate / 50; // 20 ms
	int16_t *buf = calloc((size_t)chunk * ch, sizeof(int16_t));
	long total = (long)(secs * rate), done = 0;
	double sum = 0, phase = 0, win = 0, best = 0;
	long winN = 0, zeros = 0;
	while (done < total) {
		int n = chunk;
		if (!rec) {
			for (int i = 0; i < n; i++) {
				int16_t v = (int16_t)(sin(phase) * 12000);
				phase += 2 * M_PI * hz / rate;
				for (int c = 0; c < ch; c++) buf[i * ch + c] = v;
			}
			r = AAudioStream_write(s, buf, n, 1000000000LL);
		} else {
			r = AAudioStream_read(s, buf, n, 1000000000LL);
			if (r > 0) for (int i = 0; i < r * ch; i++) {
				double v = (double)buf[i] * buf[i];
				sum += v; win += v;
				if (!buf[i]) zeros++;
				if (++winN == (long)rate * ch) { double w = sqrt(win / winN); if (w > best) best = w; win = 0; winN = 0; } // the loudest second
			}
		}
		if (r < 0) return fail(rec ? "read" : "write", r);
		done += r;
	}
	AAudioStream_requestStop(s);
	AAudioStream_close(s);
	if (rec) printf("recorded %ld frames, rms %.1f, loudest second rms %.1f, zero samples %.1f%%\n", done, sqrt(sum / (done > 0 ? done * ch : 1)), best, 100.0 * zeros / (done > 0 ? done * ch : 1));
	else printf("played %ld frames at %.0f Hz\n", done, hz);
	return 0;
}
