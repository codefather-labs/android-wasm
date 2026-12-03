// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// jit_alu: the wasm eBPF JIT (journal#109, journal#113) against the kernel's
// interpreter. Run as root; it toggles /proc/sys/net/core/bpf_jit_enable.
//
//   jit_alu fuzz N [SEED]   N random programs, each loaded twice (JIT off, on)
//                           and run on the same input; all ten registers and
//                           the stack area must match bit for bit. Every
//                           JIT load must report jited_prog_len > 0.
//   jit_alu cpus            one program run on every online CPU in turn
//                           (each CPU installs the module on first use)
//   jit_alu reuse N         N load/run/close cycles of different programs:
//                           slots are reused, results stay right
//   jit_alu exhaust N       N programs alive at once: past the slot count the
//                           JIT declines (jited_prog_len 0) and they still run
//
// Prints "<mode>: ok ..." and exits 0 on success.

#define _GNU_SOURCE
#include <errno.h>
#include <linux/bpf.h>
#include <sched.h>
#include <sys/resource.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define MAXI 512
#define NREG 10
#define SLOTS 14 /* u64 values written out: R0..R9 and 4 stack words */

static long bpf(int cmd, union bpf_attr *a)
{
	return syscall(__NR_bpf, cmd, a, sizeof(*a));
}

static void jit_enable(int on)
{
	FILE *f = fopen("/proc/sys/net/core/bpf_jit_enable", "w");
	if (!f || fprintf(f, "%d\n", on) < 0 || fclose(f)) {
		perror("bpf_jit_enable");
		exit(2);
	}
}

/* ---- program building ---- */
static struct bpf_insn P[MAXI];
static int n;

static void I(uint8_t code, uint8_t dst, uint8_t src, int16_t off, int32_t imm)
{
	if (n >= MAXI) {
		fprintf(stderr, "program too long\n");
		exit(2);
	}
	P[n++] = (struct bpf_insn){ .code = code, .dst_reg = dst, .src_reg = src, .off = off, .imm = imm };
}

static void ldimm64(uint8_t dst, uint64_t v, uint8_t src)
{
	I(BPF_LD | BPF_IMM | BPF_DW, dst, src, 0, (int32_t)(uint32_t)v);
	I(0, 0, 0, 0, (int32_t)(uint32_t)(v >> 32));
}

static uint64_t rs;
static uint64_t rnd(void)
{
	rs ^= rs << 13;
	rs ^= rs >> 7;
	rs ^= rs << 17;
	return rs;
}
static int rn(int k) { return (int)(rnd() % (uint64_t)k); }

/* Values that hit the edge cases: 0, -1, INT_MIN, small, random. */
static uint64_t interesting(void)
{
	switch (rn(8)) {
	case 0: return 0;
	case 1: return (uint64_t)-1;
	case 2: return 1ULL << 63;
	case 3: return 0x80000000ULL;
	case 4: return 0xffffffffULL;
	case 5: return (uint64_t)rn(16);
	default: return rnd();
	}
}
static int32_t imm(void)
{
	switch (rn(6)) {
	case 0: return 0;
	case 1: return -1;
	case 2: return INT32_MIN;
	case 3: return rn(64);
	default: return (int32_t)rnd();
	}
}

/* One random ALU instruction on R0..R9 (R9 is spared inside a loop). */
static void rand_alu(int nregs)
{
	static const uint8_t ops[] = { BPF_ADD, BPF_SUB, BPF_MUL, BPF_DIV, BPF_MOD, BPF_OR,
				       BPF_AND, BPF_XOR, BPF_LSH, BPF_RSH, BPF_ARSH, BPF_NEG,
				       BPF_MOV, BPF_END };
	uint8_t cls = rn(2) ? BPF_ALU64 : BPF_ALU;
	uint8_t op = ops[rn(sizeof ops)];
	uint8_t d = rn(nregs), s = rn(nregs);
	int x = rn(2);

	switch (op) {
	case BPF_NEG:
		I(cls | BPF_NEG, d, 0, 0, 0);
		return;
	case BPF_END: {
		static const int w[] = { 16, 32, 64 };
		/* le/be on BPF_ALU; bswap on BPF_ALU64 (BPF_TO_LE) */
		I(cls | BPF_END | (cls == BPF_ALU && rn(2) ? BPF_TO_BE : BPF_TO_LE), d, 0, 0, w[rn(3)]);
		return;
	}
	case BPF_LSH: case BPF_RSH: case BPF_ARSH:
		if (x)
			I(cls | op | BPF_X, d, s, 0, 0);
		else
			I(cls | op | BPF_K, d, 0, 0, rn(cls == BPF_ALU64 ? 64 : 32));
		return;
	case BPF_DIV: case BPF_MOD: {
		int16_t sg = rn(2); /* off 1: signed (cpu v4) */
		if (x)
			I(cls | op | BPF_X, d, s, sg, 0);
		else {
			int32_t k = imm();
			if (k == 0)
				k = 3; /* division by a zero constant is refused by the verifier */
			I(cls | op | BPF_K, d, 0, sg, k);
		}
		return;
	}
	case BPF_MOV:
		if (x && rn(2)) { /* movsx */
			static const int16_t w64[] = { 8, 16, 32 }, w32[] = { 8, 16 };
			I(cls | BPF_MOV | BPF_X, d, s, cls == BPF_ALU64 ? w64[rn(3)] : w32[rn(2)], 0);
			return;
		}
		/* fall through */
	default:
		if (x)
			I(cls | op | BPF_X, d, s, 0, 0);
		else
			I(cls | op | BPF_K, d, 0, 0, imm());
	}
}

/* Stack traffic: a store of a register, then loads of every size, plain and
 * sign-extending, and atomics on the same slot. Slots -8..-32 of fp. */
static void rand_mem(int nregs)
{
	static const uint8_t sz[] = { BPF_B, BPF_H, BPF_W, BPF_DW };
	int16_t slot = -8 * (1 + rn(4));
	uint8_t d = rn(nregs), s = rn(nregs);

	switch (rn(4)) {
	case 0: { /* store, load back with a random size and offset inside the word */
		uint8_t z = sz[rn(4)];
		int k = z == BPF_DW ? 0 : z == BPF_W ? 4 * rn(2) : z == BPF_H ? 2 * rn(4) : rn(8);
		I(BPF_STX | BPF_MEM | BPF_DW, BPF_REG_10, s, slot, 0);
		I(BPF_LDX | (z != BPF_DW && rn(2) ? BPF_MEMSX : BPF_MEM) | z, d, BPF_REG_10, slot + k, 0);
		return;
	}
	case 1: /* store an immediate of a random size */
		I(BPF_ST | BPF_MEM | sz[rn(4)], BPF_REG_10, 0, slot, imm());
		I(BPF_LDX | BPF_MEM | BPF_DW, d, BPF_REG_10, slot, 0);
		return;
	case 2: { /* atomic rmw, with or without fetch */
		static const int32_t a[] = { BPF_ADD, BPF_AND, BPF_OR, BPF_XOR };
		uint8_t z = rn(2) ? BPF_DW : BPF_W;
		int32_t op = a[rn(4)] | (rn(2) ? BPF_FETCH : 0);
		if (rn(3) == 0)
			op = BPF_XCHG;
		I(BPF_STX | BPF_ATOMIC | z, BPF_REG_10, s, slot, op);
		I(BPF_LDX | BPF_MEM | BPF_DW, d, BPF_REG_10, slot, 0);
		return;
	}
	default: /* cmpxchg against R0 */
		I(BPF_STX | BPF_ATOMIC | (rn(2) ? BPF_DW : BPF_W), BPF_REG_10, s == 0 ? 1 : s, slot,
		  BPF_CMPXCHG);
		I(BPF_LDX | BPF_MEM | BPF_DW, d, BPF_REG_10, slot, 0);
		return;
	}
}

/* A conditional forward jump over the next few instructions. */
static void rand_jump(int nregs)
{
	static const uint8_t c[] = { BPF_JEQ, BPF_JNE, BPF_JGT, BPF_JGE, BPF_JLT, BPF_JLE,
				     BPF_JSGT, BPF_JSGE, BPF_JSLT, BPF_JSLE, BPF_JSET };
	uint8_t cls = rn(2) ? BPF_JMP : BPF_JMP32;
	int skip = 1 + rn(3);

	if (rn(2))
		I(cls | c[rn(sizeof c)] | BPF_X, rn(nregs), rn(nregs), skip, 0);
	else
		I(cls | c[rn(sizeof c)] | BPF_K, rn(nregs), 0, skip, imm());
	for (int k = 0; k < skip; k++)
		rand_alu(nregs);
}

/* map: one value of SLOTS u64 */
static int map_fd;

static void build(int len)
{
	n = 0;
	/* the stack words read back at the end start defined */
	for (int k = 1; k <= 4; k++)
		I(BPF_ST | BPF_MEM | BPF_DW, BPF_REG_10, 0, -8 * k, 0);
	for (int r = 0; r < NREG; r++)
		ldimm64(r, interesting(), 0);
	for (int k = 0; k < len; k++) {
		switch (rn(10)) {
		case 0: case 1: rand_mem(NREG); break;
		case 2: rand_jump(NREG); break;
		case 3:
			if (rn(4) == 0) { /* a bounded loop, R9 the counter */
				int top;
				I(BPF_ALU64 | BPF_MOV | BPF_K, 9, 0, 0, 1 + rn(4));
				top = n;
				for (int j = 0; j < 3; j++)
					rand_alu(9);
				I(BPF_ALU64 | BPF_SUB | BPF_K, 9, 0, 0, 1);
				I(BPF_JMP | BPF_JNE | BPF_K, 9, 0, top - (n + 1), 0);
				break;
			}
			/* fall through */
		default: rand_alu(NREG); break;
		}
	}
	/* R0..R9 to fp-160..fp-88, the stack words to fp-80..fp-56: SLOTS
	 * contiguous words from fp-160, then into the map value */
	for (int r = 0; r < NREG; r++)
		I(BPF_STX | BPF_MEM | BPF_DW, BPF_REG_10, r, -160 + 8 * r, 0);
	for (int k = 0; k < 4; k++) {
		I(BPF_LDX | BPF_MEM | BPF_DW, 0, BPF_REG_10, -8 * (k + 1), 0);
		I(BPF_STX | BPF_MEM | BPF_DW, BPF_REG_10, 0, -80 + 8 * k, 0);
	}
	/* key 0 at fp-168 */
	I(BPF_ST | BPF_MEM | BPF_W, BPF_REG_10, 0, -168, 0);
	ldimm64(BPF_REG_1, map_fd, BPF_PSEUDO_MAP_FD);
	I(BPF_ALU64 | BPF_MOV | BPF_X, BPF_REG_2, BPF_REG_10, 0, 0);
	I(BPF_ALU64 | BPF_ADD | BPF_K, BPF_REG_2, 0, 0, -168);
	I(BPF_JMP | BPF_CALL, 0, 0, 0, BPF_FUNC_map_lookup_elem);
	I(BPF_JMP | BPF_JNE | BPF_K, 0, 0, 2, 0);
	I(BPF_ALU64 | BPF_MOV | BPF_K, 0, 0, 0, 0);
	I(BPF_JMP | BPF_EXIT, 0, 0, 0, 0);
	for (int k = 0; k < SLOTS; k++) {
		I(BPF_LDX | BPF_MEM | BPF_DW, 1, BPF_REG_10, -160 + 8 * k, 0);
		I(BPF_STX | BPF_MEM | BPF_DW, 0, 1, 8 * k, 0);
	}
	I(BPF_ALU64 | BPF_MOV | BPF_K, 0, 0, 0, 0x5a);
	I(BPF_JMP | BPF_EXIT, 0, 0, 0, 0);
}

static char vlog[1 << 16];
static int load(int verbose)
{
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.prog_type = BPF_PROG_TYPE_SOCKET_FILTER;
	a.insns = (uintptr_t)P;
	a.insn_cnt = n;
	a.license = (uintptr_t)"GPL";
	if (verbose) {
		a.log_buf = (uintptr_t)vlog;
		a.log_size = sizeof vlog;
		a.log_level = 1;
	}
	return bpf(BPF_PROG_LOAD, &a);
}

static uint32_t jited_len(int fd, uint32_t *xlated)
{
	struct bpf_prog_info info;
	union bpf_attr a;
	memset(&info, 0, sizeof info);
	memset(&a, 0, sizeof a);
	a.info.bpf_fd = fd;
	a.info.info_len = sizeof info;
	a.info.info = (uintptr_t)&info;
	if (bpf(BPF_OBJ_GET_INFO_BY_FD, &a) < 0) {
		perror("BPF_OBJ_GET_INFO_BY_FD");
		exit(1);
	}
	if (xlated)
		*xlated = info.xlated_prog_len;
	return info.jited_prog_len;
}

static int run(int fd, uint32_t *ret, uint64_t out[SLOTS])
{
	static unsigned char pkt[64];
	union bpf_attr a;
	uint32_t key = 0;

	memset(out, 0xee, 8 * SLOTS);
	memset(&a, 0, sizeof a);
	a.map_fd = map_fd;
	a.key = (uintptr_t)&key;
	a.value = (uintptr_t)out;
	bpf(BPF_MAP_UPDATE_ELEM, &a); /* poison the value */
	memset(&a, 0, sizeof a);
	a.test.prog_fd = fd;
	a.test.data_in = (uintptr_t)pkt;
	a.test.data_size_in = sizeof pkt;
	a.test.repeat = 1;
	if (bpf(BPF_PROG_TEST_RUN, &a) < 0)
		return -1;
	*ret = a.test.retval;
	memset(&a, 0, sizeof a);
	a.map_fd = map_fd;
	a.key = (uintptr_t)&key;
	a.value = (uintptr_t)out;
	return bpf(BPF_MAP_LOOKUP_ELEM, &a) < 0 ? -1 : 0;
}

static void make_map(void)
{
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.map_type = BPF_MAP_TYPE_ARRAY;
	a.key_size = 4;
	a.value_size = 8 * SLOTS;
	a.max_entries = 1;
	map_fd = bpf(BPF_MAP_CREATE, &a);
	if (map_fd < 0) {
		perror("BPF_MAP_CREATE");
		exit(1);
	}
}

static void dump(void)
{
	for (int i = 0; i < n; i++)
		fprintf(stderr, "  %3d: code %02x dst %u src %u off %d imm %d\n", i, P[i].code,
			P[i].dst_reg, P[i].src_reg, P[i].off, P[i].imm);
}

static int fuzz(long count, uint64_t seed)
{
	long rejected = 0, ok = 0;
	uint32_t xl = 0, jl = 0;

	rs = seed ? seed : 0x9e3779b97f4a7c15ULL;
	for (long c = 0; c < count; c++) {
		uint64_t a[SLOTS], b[SLOTS];
		uint32_t ra, rb;
		int fi, fj;

		build(10 + rn(40));
		jit_enable(0);
		fi = load(0);
		if (fi < 0) { /* the generator made something the verifier refuses */
			if (rejected++ < 3) {
				load(1);
				fprintf(stderr, "fuzz: case %ld refused: %s\n%.400s\n", c, strerror(errno),
					vlog + (strlen(vlog) > 400 ? strlen(vlog) - 400 : 0));
			}
			continue;
		}
		jit_enable(1);
		fj = load(0);
		if (fj < 0) {
			fprintf(stderr, "fuzz: case %ld loads without the JIT but not with it: %s\n", c,
				strerror(errno));
			dump();
			return 1;
		}
		if (jited_len(fi, NULL) != 0) {
			fprintf(stderr, "fuzz: case %ld: JIT off, but jited\n", c);
			return 1;
		}
		jl = jited_len(fj, &xl);
		if (jl == 0) {
			fprintf(stderr, "fuzz: case %ld was not JIT-compiled\n", c);
			dump();
			return 1;
		}
		if (run(fi, &ra, a) || run(fj, &rb, b)) {
			perror("fuzz: run");
			return 1;
		}
		if (ra != rb || memcmp(a, b, sizeof a)) {
			fprintf(stderr, "fuzz: case %ld (seed %llu) differs: ret %u vs %u\n", c,
				(unsigned long long)seed, ra, rb);
			for (int k = 0; k < SLOTS; k++)
				fprintf(stderr, "  %s%d interp %016llx jit %016llx%s\n", k < NREG ? "R" : "S",
					k < NREG ? k : k - NREG, (unsigned long long)a[k],
					(unsigned long long)b[k], a[k] != b[k] ? "  <--" : "");
			dump();
			return 1;
		}
		close(fi);
		close(fj);
		ok++;
	}
	printf("fuzz: ok (%ld programs equal, %ld refused by the verifier; last: jited %u bytes, xlated %u)\n",
	       ok, rejected, jl, xl);
	return ok > 0 ? 0 : 1;
}

/* A small fixed program: R0 = data length * 3 + 7 through a helper-free path. */
static void small(int k)
{
	n = 0;
	I(BPF_LDX | BPF_MEM | BPF_W, 0, 1, 0, 0); /* skb->len */
	I(BPF_ALU64 | BPF_MUL | BPF_K, 0, 0, 0, 3);
	I(BPF_ALU64 | BPF_ADD | BPF_K, 0, 0, 0, k);
	I(BPF_JMP | BPF_EXIT, 0, 0, 0, 0);
}

static int run_small(int fd, uint32_t *ret)
{
	static unsigned char pkt[64];
	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.test.prog_fd = fd;
	a.test.data_in = (uintptr_t)pkt;
	a.test.data_size_in = sizeof pkt;
	a.test.repeat = 1;
	if (bpf(BPF_PROG_TEST_RUN, &a) < 0)
		return -1;
	*ret = a.test.retval;
	return 0;
}

/* small(k) returns base + k, base = 3 * the skb length test runs give; it is
 * taken from the interpreter. */
static uint32_t base;
static void get_base(void)
{
	int fd;
	jit_enable(0);
	small(0);
	fd = load(0);
	if (fd < 0 || run_small(fd, &base)) {
		fprintf(stderr, "base: interpreter run failed\n");
		exit(1);
	}
	close(fd);
}

static int cpus(void)
{
	long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
	int fd, bad = 0;
	uint32_t r;

	get_base();
	jit_enable(1);
	small(7);
	fd = load(0);
	if (fd < 0 || !jited_len(fd, NULL)) {
		fprintf(stderr, "cpus: load/JIT failed\n");
		return 1;
	}
	for (int pass = 0; pass < 2; pass++)
		for (long c = 0; c < ncpu; c++) {
			cpu_set_t set;
			struct timespec t0, t1;
			CPU_ZERO(&set);
			CPU_SET(c, &set);
			if (sched_setaffinity(0, sizeof set, &set)) {
				perror("sched_setaffinity");
				return 1;
			}
			clock_gettime(CLOCK_MONOTONIC, &t0);
			if (run_small(fd, &r))
				return 1;
			clock_gettime(CLOCK_MONOTONIC, &t1);
			printf("cpus: pass %d cpu %ld (on %d): %u in %.3f ms\n", pass, c, sched_getcpu(), r,
			       (t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) / 1e6);
			if (r != base + 7 || sched_getcpu() != c)
				bad = 1;
		}
	printf("cpus: %s (%ld CPUs)\n", bad ? "FAIL" : "ok", ncpu);
	return bad;
}

static int reuse(long count)
{
	uint32_t r;

	get_base();
	jit_enable(1);
	for (long c = 0; c < count; c++) {
		int fd;
		small((int)(c % 1000));
		fd = load(0);
		if (fd < 0 || !jited_len(fd, NULL) || run_small(fd, &r) || r != base + (c % 1000)) {
			fprintf(stderr, "reuse: cycle %ld failed (fd %d, r %u)\n", c, fd, r);
			return 1;
		}
		/* run it on another CPU too, where a stale module may sit in the slot */
		if (sysconf(_SC_NPROCESSORS_ONLN) > 1) {
			cpu_set_t set;
			CPU_ZERO(&set);
			CPU_SET(c & 1, &set);
			sched_setaffinity(0, sizeof set, &set);
			if (run_small(fd, &r) || r != base + (c % 1000)) {
				fprintf(stderr, "reuse: cycle %ld wrong on cpu %ld: %u\n", c, c & 1, r);
				return 1;
			}
		}
		close(fd);
	}
	printf("reuse: ok (%ld cycles)\n", count);
	return 0;
}

static int exhaust(long count)
{
	int *fds = calloc(count, sizeof *fds);
	long jited = 0, interp = 0;
	uint32_t r;
	/* one descriptor per live program, beyond the default 1024 */
	struct rlimit rl = { count + 64, count + 64 };

	if (setrlimit(RLIMIT_NOFILE, &rl)) {
		perror("setrlimit");
		return 1;
	}

	get_base();
	jit_enable(1);
	for (long c = 0; c < count; c++) {
		small((int)c);
		fds[c] = load(0);
		if (fds[c] < 0) {
			fprintf(stderr, "exhaust: load %ld: %s\n", c, strerror(errno));
			return 1;
		}
		if (jited_len(fds[c], NULL))
			jited++;
		else
			interp++;
	}
	for (long c = 0; c < count; c++)
		if (run_small(fds[c], &r) || r != (uint32_t)(base + c)) {
			fprintf(stderr, "exhaust: program %ld wrong: %u\n", c, r);
			return 1;
		}
	for (long c = 0; c < count; c++)
		close(fds[c]);
	printf("exhaust: ok (%ld programs: %ld JIT-compiled, %ld interpreted; all correct)\n", count,
	       jited, interp);
	return 0;
}

int main(int argc, char **argv)
{
	if (argc < 2) {
		fprintf(stderr, "usage: jit_alu fuzz N [SEED] | cpus | reuse N | exhaust N\n");
		return 2;
	}
	if (!strcmp(argv[1], "dump")) {
		/* dump N DIR [SEED]: write the generated programs (struct bpf_insn
		 * arrays) for the host-side emitter check, tests/bpf/host/ */
		char path[4096];
		long count = argc > 2 ? atol(argv[2]) : 100;
		rs = argc > 4 ? strtoull(argv[4], 0, 0) : 0x9e3779b97f4a7c15ULL;
		map_fd = 3;
		for (long c = 0; c < count; c++) {
			FILE *f;
			build(10 + rn(40));
			snprintf(path, sizeof path, "%s/prog%05ld.bin", argc > 3 ? argv[3] : ".", c);
			f = fopen(path, "wb");
			if (!f || fwrite(P, sizeof P[0], n, f) != (size_t)n || fclose(f)) {
				perror(path);
				return 1;
			}
		}
		return 0;
	}
	make_map();
	if (!strcmp(argv[1], "fuzz"))
		return fuzz(argc > 2 ? atol(argv[2]) : 1000, argc > 3 ? strtoull(argv[3], 0, 0) : 0);
	if (!strcmp(argv[1], "cpus"))
		return cpus();
	if (!strcmp(argv[1], "reuse"))
		return reuse(argc > 2 ? atol(argv[2]) : 3000);
	if (!strcmp(argv[1], "exhaust"))
		return exhaust(argc > 2 ? atol(argv[2]) : 1100);
	return 2;
}
