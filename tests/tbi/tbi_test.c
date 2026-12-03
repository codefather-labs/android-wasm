// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// tbi_test: a fast reproduction of the Android-boot blocker (journal#38).
// On real arm64 the CPU ignores the top byte of a data address (TBI), so a
// pointer with a non-zero tag in bits 56-63 dereferences the same memory as
// the untagged one. bionic relies on this. kwemu without TBI faults instead.
//
// Exit 0 and print "tbi: ok" when tagged loads/stores and an atomic hit the
// untagged memory; the kernel kills us with SIGSEGV when TBI is missing.

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

#define TAG(p, t) ((void *)(((uintptr_t)(p)) | ((uintptr_t)(t) << 56)))

int main(void)
{
	size_t n = 4096;
	volatile uint64_t *m = mmap(NULL, n, PROT_READ | PROT_WRITE,
				    MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	if (m == MAP_FAILED) {
		perror("mmap");
		return 2;
	}

	m[0] = 0x1122334455667788ULL;

	// Load through a tagged pointer: must read the same word.
	volatile uint64_t *tp = TAG(m, 0xAB);
	if (tp[0] != 0x1122334455667788ULL) {
		fprintf(stderr, "tbi: tagged load got 0x%llx\n",
			(unsigned long long)tp[0]);
		return 1;
	}

	// Store through a differently-tagged pointer: must hit the same word.
	volatile uint64_t *tp2 = TAG(m, 0x7F);
	tp2[0] = 0xdeadbeefcafef00dULL;
	if (m[0] != 0xdeadbeefcafef00dULL) {
		fprintf(stderr, "tbi: tagged store not visible untagged\n");
		return 1;
	}

	// Atomic (exclusive) through a tagged pointer: LDXR/STXR via __atomic.
	uint64_t *a = (uint64_t *)TAG(m, 0x3C);
	uint64_t want = 0xdeadbeefcafef00dULL;
	if (!__atomic_compare_exchange_n(a, &want, 0x55ULL, 0, __ATOMIC_SEQ_CST,
					 __ATOMIC_SEQ_CST)) {
		fprintf(stderr, "tbi: tagged CAS failed\n");
		return 1;
	}
	if (m[0] != 0x55ULL) {
		fprintf(stderr, "tbi: tagged CAS not visible untagged\n");
		return 1;
	}

	printf("tbi: ok\n");
	return 0;
}
