// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// kwcdp: lightweight AF_VSOCK <-> Android Chromium DevTools (CDP) bridge
// (AIR-1, journal#860, #861).
//
// Listens on AF_VSOCK (VMADDR_CID_ANY, default port 7080) and proxies each
// accepted host connection bidirectionally to Android Chromium's DevTools
// socket:
//   1. Abstract UNIX socket "\0chrome_devtools_remote"
//   2. Any "@chrome_devtools_remote*" / "@webview_devtools_remote*" found in /proc/net/unix
//   3. TCP 127.0.0.1:9222 fallback
#include <arpa/inet.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

static int connect_abstract_unix(const char *name)
{
	size_t nlen = strlen(name);
	if (nlen == 0 || nlen > sizeof(((struct sockaddr_un *)0)->sun_path) - 2)
		return -1;
	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return -1;
	struct sockaddr_un sa;
	memset(&sa, 0, sizeof sa);
	sa.sun_family = AF_UNIX;
	sa.sun_path[0] = '\0';
	memcpy(sa.sun_path + 1, name, nlen);
	socklen_t len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + nlen);
	if (connect(fd, (struct sockaddr *)&sa, len) < 0) {
		close(fd);
		return -1;
	}
	return fd;
}

static int connect_from_proc_unix(const char *prefix)
{
	FILE *f = fopen("/proc/net/unix", "r");
	if (!f)
		return -1;
	char line[512];
	int found_fd = -1;
	size_t plen = strlen(prefix);
	while (fgets(line, sizeof line, f)) {
		char *at = strchr(line, '@');
		if (!at)
			continue;
		char *name = at + 1;
		char *nl = strpbrk(name, "\r\n \t");
		if (nl)
			*nl = '\0';
		if (strncmp(name, prefix, plen) == 0) {
			found_fd = connect_abstract_unix(name);
			if (found_fd >= 0)
				break;
		}
	}
	fclose(f);
	return found_fd;
}

static int connect_tcp_loopback(unsigned short port)
{
	int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0)
		return -1;
	struct sockaddr_in sa;
	memset(&sa, 0, sizeof sa);
	sa.sin_family = AF_INET;
	sa.sin_port = htons(port);
	sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	if (connect(fd, (struct sockaddr *)&sa, sizeof sa) < 0) {
		close(fd);
		return -1;
	}
	return fd;
}

static int connect_chromium_cdp(void)
{
	int fd = connect_abstract_unix("chrome_devtools_remote");
	if (fd >= 0)
		return fd;
	fd = connect_from_proc_unix("chrome_devtools_remote");
	if (fd >= 0)
		return fd;
	fd = connect_tcp_loopback(9222);
	if (fd >= 0)
		return fd;
	return connect_from_proc_unix("webview_devtools_remote");
}

static int write_all(int fd, const char *buf, ssize_t n)
{
	ssize_t off = 0;
	while (off < n) {
		ssize_t w = write(fd, buf + off, (size_t)(n - off));
		if (w < 0) {
			if (errno == EINTR)
				continue;
			return -1;
		}
		off += w;
	}
	return 0;
}

static void proxy_loop(int a, int b)
{
	char buf[16384];
	int a_eof = 0, b_eof = 0;
	while (!a_eof || !b_eof) {
		struct pollfd pfds[2];
		pfds[0].fd = a_eof ? -1 : a;
		pfds[0].events = POLLIN;
		pfds[0].revents = 0;
		pfds[1].fd = b_eof ? -1 : b;
		pfds[1].events = POLLIN;
		pfds[1].revents = 0;

		int rc = poll(pfds, 2, 60000);
		if (rc < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		if (rc == 0)
			continue;

		if (!a_eof && (pfds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(a, buf, sizeof buf);
			if (n <= 0) {
				a_eof = 1;
				shutdown(b, SHUT_WR);
			} else if (write_all(b, buf, n) < 0) {
				break;
			}
		}
		if (!b_eof && (pfds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
			ssize_t n = read(b, buf, sizeof buf);
			if (n <= 0) {
				b_eof = 1;
				shutdown(a, SHUT_WR);
			} else if (write_all(a, buf, n) < 0) {
				break;
			}
		}
	}
}

int main(int argc, char **argv)
{
	unsigned port = argc > 1 ? (unsigned)strtoul(argv[1], NULL, 10) : 7080;
	signal(SIGPIPE, SIG_IGN);
	signal(SIGCHLD, SIG_IGN);

	int srv = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (srv < 0) {
		perror("kwcdp: socket(AF_VSOCK)");
		return 1;
	}
	int one = 1;
	setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);

	struct sockaddr_vm sa;
	memset(&sa, 0, sizeof sa);
	sa.svm_family = AF_VSOCK;
	sa.svm_cid = VMADDR_CID_ANY;
	sa.svm_port = port;
	if (bind(srv, (struct sockaddr *)&sa, sizeof sa) < 0) {
		perror("kwcdp: bind");
		close(srv);
		return 1;
	}
	if (listen(srv, 16) < 0) {
		perror("kwcdp: listen");
		close(srv);
		return 1;
	}

	for (;;) {
		int cli = accept(srv, NULL, NULL);
		if (cli < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		pid_t pid = fork();
		if (pid == 0) {
			close(srv);
			int cdp = connect_chromium_cdp();
			if (cdp < 0) {
				const char *err =
					"HTTP/1.1 503 Service Unavailable\r\n"
					"Content-Type: text/plain\r\n"
					"Connection: close\r\n\r\n"
					"Chromium DevTools socket not available\n";
				(void)write_all(cli, err, (ssize_t)strlen(err));
				close(cli);
				_exit(0);
			}
			proxy_loop(cli, cdp);
			close(cdp);
			close(cli);
			_exit(0);
		}
		close(cli);
	}
	close(srv);
	return 0;
}
