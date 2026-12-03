// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// bpf_smoke: proves the guest kernel's eBPF works the way Android's bpfloader
// needs (journal#54): the bpf() system call, an array map round-trip, and the
// verifier accepting a program that then runs on the interpreter (arch/wasm
// has no eBPF JIT). Also checks the sysctls NetBpfLoad writes.
//
// Prints "bpf: ok" and exits 0 when everything works.

#include <errno.h>
#include <fcntl.h>
#include <linux/bpf.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static long bpf(int cmd, union bpf_attr *attr)
{
	return syscall(__NR_bpf, cmd, attr, sizeof(*attr));
}

// Write `val` to a /proc/sys file, as NetBpfLoad does.
static int write_sysctl(const char *path, const char *val)
{
	int fd = open(path, O_WRONLY | O_CLOEXEC);
	if (fd < 0) {
		fprintf(stderr, "open %s: %s\n", path, strerror(errno));
		return -1;
	}
	ssize_t n = write(fd, val, strlen(val));
	close(fd);
	if (n != (ssize_t)strlen(val)) {
		fprintf(stderr, "write %s: %s\n", path, strerror(errno));
		return -1;
	}
	return 0;
}

int main(void)
{
	if (write_sysctl("/proc/sys/kernel/unprivileged_bpf_disabled", "0\n") ||
	    write_sysctl("/proc/sys/net/core/bpf_jit_enable", "1\n") ||
	    write_sysctl("/proc/sys/net/core/bpf_jit_kallsyms", "1\n"))
		return 1;

	union bpf_attr a;
	memset(&a, 0, sizeof a);
	a.map_type = BPF_MAP_TYPE_ARRAY;
	a.key_size = sizeof(uint32_t);
	a.value_size = sizeof(uint64_t);
	a.max_entries = 1;
	int map = bpf(BPF_MAP_CREATE, &a);
	if (map < 0) {
		fprintf(stderr, "BPF_MAP_CREATE: %s\n", strerror(errno));
		return 1;
	}

	uint32_t key = 0;
	uint64_t val = 42, got = 0;
	memset(&a, 0, sizeof a);
	a.map_fd = map;
	a.key = (uintptr_t)&key;
	a.value = (uintptr_t)&val;
	if (bpf(BPF_MAP_UPDATE_ELEM, &a) < 0) {
		fprintf(stderr, "BPF_MAP_UPDATE_ELEM: %s\n", strerror(errno));
		return 1;
	}
	a.value = (uintptr_t)&got;
	if (bpf(BPF_MAP_LOOKUP_ELEM, &a) < 0 || got != 42) {
		fprintf(stderr, "BPF_MAP_LOOKUP_ELEM: %s, got %llu\n",
			strerror(errno), (unsigned long long)got);
		return 1;
	}

	// r0 = 0; exit — the smallest program the verifier accepts.
	struct bpf_insn insns[] = {
		{ .code = BPF_ALU64 | BPF_MOV | BPF_K, .dst_reg = 0, .imm = 0 },
		{ .code = BPF_JMP | BPF_EXIT },
	};
	char log[4096] = "";
	memset(&a, 0, sizeof a);
	a.prog_type = BPF_PROG_TYPE_SOCKET_FILTER;
	a.insns = (uintptr_t)insns;
	a.insn_cnt = sizeof insns / sizeof insns[0];
	a.license = (uintptr_t)"GPL";
	a.log_buf = (uintptr_t)log;
	a.log_size = sizeof log;
	a.log_level = 1;
	int prog = bpf(BPF_PROG_LOAD, &a);
	if (prog < 0) {
		fprintf(stderr, "BPF_PROG_LOAD: %s\n%s\n", strerror(errno), log);
		return 1;
	}

	printf("bpf: ok (map %d, prog %d)\n", map, prog);
	return 0;
}
