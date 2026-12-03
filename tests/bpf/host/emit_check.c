// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// emit_check: the wasm eBPF JIT's emitter (arch/wasm/net/bpf_jit_comp.c,
// the section between "The emitter." and bw_caps) built for the host, so its
// modules can be validated by node without a kernel build:
//   emit_check MEM32 SHARED in.bin out.wasm
// in.bin is an array of struct bpf_insn. Exit 3: the emitter declined it.
#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <linux/bpf.h>

typedef uint8_t u8; typedef uint16_t u16; typedef uint32_t u32; typedef uint64_t u64;
typedef int8_t s8; typedef int16_t s16; typedef int32_t s32; typedef int64_t s64;
#define BPF_NOSPEC 0xc0
#define BPF_REG_FP BPF_REG_10
#define BPF_REG_AX 12
#ifndef BPF_MEMSX
#define BPF_MEMSX 0x80
#endif
#define BW_STALE (1ULL << 32)
struct bpf_prog { u32 len; struct bpf_insn insnsi[]; };
static u32 bw_gen[1024];
static void __bpf_call_base(void) {}

#include "emitter.inc"

int main(int argc, char **argv)
{
	static struct bw_emit e;
	struct bpf_prog *p;
	FILE *f;
	long sz;
	int err;

	if (argc != 5)
		return 2;
	e.mem32 = atoi(argv[1]);
	e.shared = atoi(argv[2]);
	f = fopen(argv[3], "rb");
	if (!f)
		return 2;
	fseek(f, 0, SEEK_END);
	sz = ftell(f);
	rewind(f);
	p = malloc(sizeof *p + sz);
	p->len = sz / sizeof(struct bpf_insn);
	if (fread(p->insnsi, 1, sz, f) != (size_t)sz)
		return 2;
	fclose(f);
	e.block_of = malloc(p->len * sizeof(int));
	if (find_blocks(&e, p->insnsi, p->len)) {
		fprintf(stderr, "find_blocks failed\n");
		return 3;
	}
	e.cap = 1 << 20;
	e.buf = malloc(e.cap);
	err = emit_module(&e, p, 5, 1);
	if (err) {
		fprintf(stderr, "emit_module: %d\n", err);
		return 3;
	}
	f = fopen(argv[4], "wb");
	fwrite(e.buf, 1, e.pos, f);
	fclose(f);
	return 0;
}
