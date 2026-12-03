// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// peercred: what pid does SO_PEERCRED report for a unix-socket connection made
// from a secondary thread? Linux reports the process id (tgid). Android's init
// relies on it: its property service treats a write of
// selinux.restorecon_recursive from any pid other than 1 as a new restorecon
// request instead of storing it, and init answers vold's request from a
// worker thread (journal#99).
// Prints "peercred: ok" when the thread's connection reports getpid().

#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

static struct sockaddr_un addr;
static pid_t thread_tid;

static void *client(void *arg)
{
	(void)arg;
	thread_tid = syscall(SYS_gettid);
	int c = socket(AF_UNIX, SOCK_STREAM, 0);
	if (connect(c, (struct sockaddr *)&addr, sizeof addr) < 0)
		perror("connect");
	sleep(1);
	close(c);
	return NULL;
}

int main(void)
{
	addr.sun_family = AF_UNIX;
	snprintf(addr.sun_path, sizeof addr.sun_path, "/tmp/peercred.%d", getpid());
	unlink(addr.sun_path);
	int s = socket(AF_UNIX, SOCK_STREAM, 0);
	if (bind(s, (struct sockaddr *)&addr, sizeof addr) < 0 || listen(s, 1) < 0) {
		perror("bind/listen");
		return 1;
	}
	pthread_t t;
	pthread_create(&t, NULL, client, NULL);
	int a = accept(s, NULL, NULL);
	struct ucred cr;
	socklen_t len = sizeof cr;
	if (getsockopt(a, SOL_SOCKET, SO_PEERCRED, &cr, &len) < 0) {
		perror("SO_PEERCRED");
		return 1;
	}
	pthread_join(t, NULL);
	printf("peercred: getpid()=%d thread tid=%d SO_PEERCRED pid=%d\n", getpid(), thread_tid, cr.pid);
	int ok = cr.pid == getpid();
	printf("peercred: %s\n", ok ? "ok" : "WRONG (reports the thread, not the process)");
	return ok ? 0 : 1;
}
