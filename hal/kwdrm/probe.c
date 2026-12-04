// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// kwdrm-probe MODULE.so [open]: loads the HWC module as the composer would and
// prints its module info; with "open", opens the device too (needs card0).
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
struct mod { unsigned tag; unsigned short mav, hav; const char *id, *name, *author; struct { int (*open)(const void *, const char *, void **); } *methods; };
int main(int argc, char **argv) {
	void *h = dlopen(argc > 1 ? argv[1] : "/vendor/lib64/hw/hwcomposer.kwdrm.so", RTLD_NOW);
	if (!h) { printf("dlopen: %s\n", dlerror()); return 1; }
	struct mod *m = dlsym(h, "HMI");
	if (!m) { printf("no HMI: %s\n", dlerror()); return 1; }
	printf("module id=%s name=\"%s\" api=0x%x\n", m->id, m->name, m->mav);
	if (argc > 2 && !strcmp(argv[2], "open")) {
		void *dev = 0;
		int r = m->methods->open(m, "composer", &dev);
		printf("open: %d %s\n", r, r == 0 ? "ok" : "failed");
	}
	return 0;
}
