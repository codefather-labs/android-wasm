// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// ringbuf_test: proves BPF ring buffers work on unkernel's flat kernel memory
// (journal#65), the way Android's netd uses them: a kernel BPF program
// produces records, user space consumes them through mmap.
//
// A 4096-byte ring takes 48-byte records (40 bytes of payload + 8 of header);
// 4096 is not a multiple of 48, so records keep landing across the end of the
// data area, which the kernel must handle (on flat memory: a DISCARD filler,
// journal#62). Every record carries a sequence number (the test packet's
// length) five times over, so a torn or misplaced record is caught.
//
// Prints "ringbuf: ok" and exits 0 when every record arrives in order.

#include <errno.h>
#include <linux/bpf.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#define RING_SZ 4096
#define PAYLOAD 40

static long bpf(int cmd, union bpf_attr *a)
{
	return syscall(__NR_bpf, cmd, a, sizeof(*a));
}

static int map_create(int type, unsigned max)
{
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.map_type = type;
	a.max_entries = max;
	return bpf(BPF_MAP_CREATE, &a);
}

// r6 = ctx; r2 = skb->len; store r2 five times at fp-40..fp-8;
// bpf_ringbuf_output(map, fp-40, 40, 0); return 0.
static int load_prog(int map)
{
	struct bpf_insn p[] = {
		{ .code = BPF_ALU64 | BPF_MOV | BPF_X, .dst_reg = 6, .src_reg = 1 },
		{ .code = BPF_LDX | BPF_MEM | BPF_W, .dst_reg = 2, .src_reg = 6,
		  .off = 0 /* offsetof(struct __sk_buff, len) */ },
		{ .code = BPF_STX | BPF_MEM | BPF_DW, .dst_reg = 10, .src_reg = 2, .off = -40 },
		{ .code = BPF_STX | BPF_MEM | BPF_DW, .dst_reg = 10, .src_reg = 2, .off = -32 },
		{ .code = BPF_STX | BPF_MEM | BPF_DW, .dst_reg = 10, .src_reg = 2, .off = -24 },
		{ .code = BPF_STX | BPF_MEM | BPF_DW, .dst_reg = 10, .src_reg = 2, .off = -16 },
		{ .code = BPF_STX | BPF_MEM | BPF_DW, .dst_reg = 10, .src_reg = 2, .off = -8 },
		{ .code = BPF_LD | BPF_DW | BPF_IMM, .dst_reg = 1,
		  .src_reg = BPF_PSEUDO_MAP_FD, .imm = map },
		{ 0 }, // second half of the 64-bit immediate
		{ .code = BPF_ALU64 | BPF_MOV | BPF_X, .dst_reg = 2, .src_reg = 10 },
		{ .code = BPF_ALU64 | BPF_ADD | BPF_K, .dst_reg = 2, .imm = -40 },
		{ .code = BPF_ALU64 | BPF_MOV | BPF_K, .dst_reg = 3, .imm = PAYLOAD },
		{ .code = BPF_ALU64 | BPF_MOV | BPF_K, .dst_reg = 4, .imm = 0 },
		{ .code = BPF_JMP | BPF_CALL, .imm = BPF_FUNC_ringbuf_output },
		{ .code = BPF_ALU64 | BPF_MOV | BPF_K, .dst_reg = 0, .imm = 0 },
		{ .code = BPF_JMP | BPF_EXIT },
	};
	static char log[16384];
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.prog_type = BPF_PROG_TYPE_SOCKET_FILTER;
	a.insns = (uintptr_t)p;
	a.insn_cnt = sizeof p / sizeof p[0];
	a.license = (uintptr_t)"GPL";
	a.log_buf = (uintptr_t)log;
	a.log_size = sizeof log;
	a.log_level = 1;
	int fd = bpf(BPF_PROG_LOAD, &a);
	if (fd < 0)
		fprintf(stderr, "BPF_PROG_LOAD: %s\n%s\n", strerror(errno), log);
	return fd;
}

// One run of the program on a packet of `len` bytes: produces one record.
static int run(int prog, unsigned len)
{
	static unsigned char pkt[4096];
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.test.prog_fd = prog;
	a.test.data_in = (uintptr_t)pkt;
	a.test.data_size_in = len;
	a.test.repeat = 1;
	return bpf(BPF_PROG_TEST_RUN, &a);
}

static _Atomic unsigned long *cons_pos, *prod_pos;
static unsigned char *data;
static uint64_t expect = 0; // 0 until the first record fixes the base
static long nrec, ndiscard;

// Consume everything committed; return -1 on a bad record.
static int consume(void)
{
	unsigned long c = atomic_load_explicit(cons_pos, memory_order_acquire);
	unsigned long p = atomic_load_explicit(prod_pos, memory_order_acquire);
	while (c < p) {
		uint32_t *hdr = (uint32_t *)(data + (c & (RING_SZ - 1)));
		uint32_t len = atomic_load_explicit((_Atomic uint32_t *)hdr,
						    memory_order_acquire);
		if (len & BPF_RINGBUF_BUSY_BIT)
			break;
		uint32_t n = len & ~(BPF_RINGBUF_BUSY_BIT | BPF_RINGBUF_DISCARD_BIT);
		if (len & BPF_RINGBUF_DISCARD_BIT) {
			ndiscard++;
		} else {
			if (n != PAYLOAD) {
				fprintf(stderr, "ringbuf: record %ld has %u bytes\n", nrec, n);
				return -1;
			}
			const uint64_t *v = (const uint64_t *)(hdr + 2);
			if (expect == 0)
				expect = v[0];
			for (int k = 0; k < PAYLOAD / 8; k++) {
				if (v[k] != expect) {
					fprintf(stderr, "ringbuf: record %ld word %d is %llu, want %llu (pos %lu)\n",
						nrec, k, (unsigned long long)v[k],
						(unsigned long long)expect, c);
					return -1;
				}
			}
			expect++;
			nrec++;
		}
		c += (n + BPF_RINGBUF_HDR_SZ + 7) & ~7u;
	}
	atomic_store_explicit(cons_pos, c, memory_order_release);
	return 0;
}

int main(void)
{
	long ps = sysconf(_SC_PAGESIZE);
	int map = map_create(BPF_MAP_TYPE_RINGBUF, RING_SZ);
	if (map < 0) {
		fprintf(stderr, "ringbuf: create: %s\n", strerror(errno));
		return 1;
	}
	cons_pos = mmap(NULL, ps, PROT_READ | PROT_WRITE, MAP_SHARED, map, 0);
	void *ro = mmap(NULL, ps + 2 * RING_SZ, PROT_READ, MAP_SHARED, map, ps);
	if (cons_pos == MAP_FAILED || ro == MAP_FAILED) {
		fprintf(stderr, "ringbuf: mmap: %s\n", strerror(errno));
		return 1;
	}
	prod_pos = ro;
	data = (unsigned char *)ro + ps;

	int prog = load_prog(map);
	if (prog < 0)
		return 1;

	// 2000 records in batches of 50 (2400 bytes, fits the 4096-byte ring).
	unsigned len = 64;
	for (int b = 0; b < 40; b++) {
		for (int i = 0; i < 50; i++)
			if (run(prog, len++) < 0) {
				fprintf(stderr, "ringbuf: test run: %s\n", strerror(errno));
				return 1;
			}
		if (consume())
			return 1;
	}
	if (nrec != 2000) {
		fprintf(stderr, "ringbuf: got %ld records, want 2000\n", nrec);
		return 1;
	}
	if (ndiscard == 0) {
		fprintf(stderr, "ringbuf: no wrap filler seen (ok only on a double-mapping kernel)\n");
	}

	// A full ring: 120 records without consuming; the ones that do not fit
	// are dropped by the helper, and what was kept must still be intact.
	long before = nrec;
	for (int i = 0; i < 120; i++)
		run(prog, len++);
	expect = 0; // the dropped tail breaks the sequence; restart the base
	if (consume())
		return 1;
	long kept = nrec - before;
	if (kept <= 0 || kept >= 120) {
		fprintf(stderr, "ringbuf: full ring kept %ld of 120\n", kept);
		return 1;
	}

	// User-space producers need the kernel to read records that wrap.
	int u = map_create(BPF_MAP_TYPE_USER_RINGBUF, RING_SZ);
	printf("ringbuf: user ringbuf create: %s\n", u < 0 ? strerror(errno) : "ok");

	printf("ringbuf: ok (%ld records, %ld fillers, full ring kept %ld)\n",
	       nrec, ndiscard, kept);
	return 0;
}
