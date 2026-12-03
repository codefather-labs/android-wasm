// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// nsthread: the shape of Android init's thread layout (journal#100). init
// starts its property-service threads, then its main thread calls
// unshare(CLONE_NEWNS) (SetupMountNamespaces); later a property-service thread
// starts a worker (AsyncRestorecon) that opens /dev/socket/property_service
// and gets ENOENT on unkernel. Here: main starts thread A, main unshares its
// mount namespace, then A starts B, and A and B each open a path. On Linux both
// succeed: A keeps the old namespace and its shared fs_struct, B inherits A's.
// Prints "nsthread: ok" when every lookup works, and A's/B's mountinfo sizes.

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static const char *probe = "/dev/null";
static atomic_int unshared, bad;

static void check(const char *who)
{
	int fd = open(probe, O_RDONLY);
	if (fd < 0) {
		printf("nsthread: %s: open %s: %s\n", who, probe, strerror(errno));
		bad = 1;
	} else {
		close(fd);
	}
	char p[64];
	snprintf(p, sizeof p, "/proc/self/task/%ld/mountinfo", (long)syscall(SYS_gettid));
	int m = open(p, O_RDONLY);
	char buf[8192];
	ssize_t n = m < 0 ? -1 : read(m, buf, sizeof buf);
	if (m >= 0)
		close(m);
	struct stat r, d;
	char rp[64], dp[64];
	snprintf(rp, sizeof rp, "/proc/self/task/%ld/root/", (long)syscall(SYS_gettid));
	snprintf(dp, sizeof dp, "/proc/self/task/%ld/root/dev", (long)syscall(SYS_gettid));
	int rs = stat(rp, &r), ds = stat(dp, &d);
	printf("nsthread: %s: open ok=%d, mountinfo %zd bytes, root ino %ld%s, root/dev ino %ld%s\n", who, fd >= 0, n,
	       rs ? -1L : (long)r.st_ino, rs ? strerror(errno) : "", ds ? -1L : (long)d.st_ino, ds ? strerror(errno) : "");
	if (n <= 0)
		bad = 1;
}

static void *thread_b(void *arg)
{
	(void)arg;
	check("B (started by A after main's unshare)");
	return NULL;
}

static void *thread_a(void *arg)
{
	(void)arg;
	check("A (before)");
	while (!unshared)
		usleep(10000);
	check("A (after main's unshare)");
	pthread_t b;
	pthread_create(&b, NULL, thread_b, NULL);
	pthread_join(b, NULL);
	return NULL;
}

int main(void)
{
	pthread_t a;
	pthread_create(&a, NULL, thread_a, NULL);
	usleep(100000);
	if (unshare(CLONE_NEWNS) < 0) {
		printf("nsthread: unshare: %s\n", strerror(errno));
		return 2;
	}
	check("main (after unshare)");
	unshared = 1;
	pthread_join(a, NULL);
	printf("nsthread: %s\n", bad ? "FAIL" : "ok");
	return bad;
}
