// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// futex_shared: can one process wake another through a futex word in shared
// memory? Android's system properties rely on this: a reader (vold's
// WaitForProperty) sleeps in a shared (non-private) FUTEX_WAIT on a word in
// /dev/__properties__, and init wakes it with FUTEX_WAKE from its own mapping
// of the same file (journal#98).
//
// Two cases, each across fork():
//   anon:  a MAP_SHARED | MAP_ANONYMOUS page
//   file:  a MAP_SHARED mapping of a file on tmpfs, each process mapping it on
//          its own (as /dev/__properties__ is mapped by every process)
// Prints "futex_shared: ok" when both wake within a second.

#include <errno.h>
#include <fcntl.h>
#include <linux/futex.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static long futex(_Atomic uint32_t *uaddr, int op, uint32_t val, const struct timespec *ts)
{
	return syscall(SYS_futex, uaddr, op, val, ts, NULL, 0);
}

// The child waits on *w while it is 0, for up to 3 s; exits 0 if it saw 1.
static int waiter(_Atomic uint32_t *w)
{
	struct timespec ts = { .tv_sec = 3 };
	while (atomic_load(w) == 0) {
		long r = futex(w, FUTEX_WAIT, 0, &ts); // shared: no FUTEX_PRIVATE_FLAG
		if (r < 0 && errno == ETIMEDOUT)
			return 2;
	}
	return 0;
}

static int run(const char *name, _Atomic uint32_t *(*map)(void))
{
	_Atomic uint32_t *w = map();
	if (!w)
		return 1;
	atomic_store(w, 0);
	pid_t pid = fork();
	if (pid == 0)
		_exit(waiter(map())); // the child maps the memory on its own
	usleep(300 * 1000);     // let the child block in FUTEX_WAIT
	atomic_store(w, 1);
	futex(w, FUTEX_WAKE, 1, NULL);
	int st;
	waitpid(pid, &st, 0);
	int ok = WIFEXITED(st) && WEXITSTATUS(st) == 0;
	printf("futex_shared: %s: %s\n", name,
	       ok ? "woken" : WEXITSTATUS(st) == 2 ? "NOT woken (timed out)" : "child failed");
	return ok ? 0 : 1;
}

static _Atomic uint32_t *shared_anon;
static _Atomic uint32_t *map_anon(void)
{
	// Mapped once before fork, inherited by the child.
	if (!shared_anon) {
		void *p = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
		shared_anon = p == MAP_FAILED ? NULL : p;
	}
	return shared_anon;
}

static _Atomic uint32_t *map_file(void)
{
	int fd = open("/tmp/futex_shared.page", O_RDWR | O_CREAT, 0600);
	if (fd < 0 || ftruncate(fd, 4096) < 0) {
		perror("open/ftruncate");
		return NULL;
	}
	void *p = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	close(fd);
	return p == MAP_FAILED ? NULL : p;
}

int main(void)
{
	int bad = run("anon", map_anon);
	bad |= run("file", map_file);
	printf("futex_shared: %s\n", bad ? "FAIL" : "ok");
	return bad;
}
