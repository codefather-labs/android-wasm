// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// kwevpipe: copy stdin to the host over vsock (CID 2, the port given), for
// the Android event bridge (android-wasm journal#147, journal#148). init
// runs `logcat ... | kwevpipe PORT` (vendor/etc/init/kwevents.rc). The host
// side (scripts/lib/android-vm.mjs) listens with vm.vsock.listen(PORT).
// While the host is not listening (connect refused) it retries every 2 s and
// drops what arrives meanwhile, so logcat never blocks on it; after a broken
// connection it reconnects the same way.
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

static int open_vsock(unsigned port)
{
	struct sockaddr_vm a = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = port };
	int s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (s < 0)
		return -1;
	if (connect(s, (struct sockaddr *)&a, sizeof a) < 0) {
		close(s);
		return -1;
	}
	return s;
}

int main(int argc, char **argv)
{
	unsigned port = argc > 1 ? (unsigned)strtoul(argv[1], NULL, 10) : 7070;
	char buf[16384];
	int s = -1;
	time_t next_try = 0;

	for (;;) {
		ssize_t n = read(0, buf, sizeof buf);
		if (n == 0)
			return 0;
		if (n < 0) {
			if (errno == EINTR)
				continue;
			return 1;
		}
		if (s < 0 && time(NULL) >= next_try) {
			s = open_vsock(port);
			if (s < 0)
				next_try = time(NULL) + 2;
		}
		if (s < 0)
			continue; /* host not listening: drop */
		for (ssize_t off = 0; off < n;) {
			ssize_t w = write(s, buf + off, n - off);
			if (w < 0) {
				if (errno == EINTR)
					continue;
				close(s);
				s = -1;
				next_try = time(NULL) + 2;
				break;
			}
			off += w;
		}
	}
}
