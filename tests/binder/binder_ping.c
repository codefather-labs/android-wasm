// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// binder_ping: proves binder IPC works in the guest, without any Android
// user space. A parent becomes the context manager (handle 0), a child sends
// it a two-way transaction carrying "ping", and the parent replies "pong".
//
//   binder_ping [/dev/binderfs/binder]
//
// Prints "binder_ping: ok" and exits 0 when the child got the reply.

#include <errno.h>
#include <fcntl.h>
#include <linux/android/binder.h>
#include <linux/android/binderfs.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

#define MAP_SIZE (128 * 1024)

static int open_binder(const char *path)
{
	int fd = open(path, O_RDWR | O_CLOEXEC);
	if (fd < 0) {
		fprintf(stderr, "open %s: %s\n", path, strerror(errno));
		return -1;
	}
	struct binder_version v;
	if (ioctl(fd, BINDER_VERSION, &v) < 0) {
		perror("BINDER_VERSION");
		return -1;
	}
	if (v.protocol_version != BINDER_CURRENT_PROTOCOL_VERSION) {
		fprintf(stderr, "protocol %d, want %d\n", v.protocol_version,
			BINDER_CURRENT_PROTOCOL_VERSION);
		return -1;
	}
	if (mmap(NULL, MAP_SIZE, PROT_READ, MAP_PRIVATE, fd, 0) == MAP_FAILED) {
		perror("mmap");
		return -1;
	}
	return fd;
}

// One BINDER_WRITE_READ: write `wlen` bytes from `w`, read into `r`.
static int bwr(int fd, void *w, size_t wlen, void *r, size_t rlen,
	       size_t *consumed)
{
	struct binder_write_read b = {
		.write_size = wlen,
		.write_buffer = (uintptr_t)w,
		.read_size = rlen,
		.read_buffer = (uintptr_t)r,
	};
	if (ioctl(fd, BINDER_WRITE_READ, &b) < 0) {
		perror("BINDER_WRITE_READ");
		return -1;
	}
	if (consumed)
		*consumed = b.read_consumed;
	return 0;
}

// Walk the read buffer until a BR_TRANSACTION or BR_REPLY; copy it out.
static int find(uint8_t *buf, size_t len, uint32_t want,
		struct binder_transaction_data *out)
{
	size_t off = 0;
	while (off + sizeof(uint32_t) <= len) {
		uint32_t cmd;
		memcpy(&cmd, buf + off, sizeof cmd);
		off += sizeof cmd;
		size_t size = _IOC_SIZE(cmd);
		if (cmd == want) {
			memcpy(out, buf + off, sizeof *out);
			return 1;
		}
		if (cmd == BR_FAILED_REPLY || cmd == BR_DEAD_REPLY) {
			fprintf(stderr, "binder: failed/dead reply\n");
			return -1;
		}
		off += size;
	}
	return 0;
}

static int serve(int fd)
{
	uint8_t rbuf[512];
	struct binder_transaction_data t;
	uint32_t enter = BC_ENTER_LOOPER;
	if (bwr(fd, &enter, sizeof enter, NULL, 0, NULL) < 0)
		return -1;
	for (;;) {
		size_t got;
		if (bwr(fd, NULL, 0, rbuf, sizeof rbuf, &got) < 0)
			return -1;
		int r = find(rbuf, got, BR_TRANSACTION, &t);
		if (r < 0)
			return -1;
		if (r == 0)
			continue;
		char msg[16] = {0};
		memcpy(msg, (void *)(uintptr_t)t.data.ptr.buffer,
		       t.data_size < sizeof msg - 1 ? t.data_size : sizeof msg - 1);
		printf("server: got \"%s\"\n", msg);

		static const char pong[] = "pong";
		struct {
			uint32_t free_cmd;
			binder_uintptr_t free_ptr;
			uint32_t reply_cmd;
			struct binder_transaction_data reply;
		} __attribute__((packed)) w = {
			.free_cmd = BC_FREE_BUFFER,
			.free_ptr = t.data.ptr.buffer,
			.reply_cmd = BC_REPLY,
			.reply = {
				.data_size = sizeof pong,
				.data.ptr.buffer = (uintptr_t)pong,
			},
		};
		if (bwr(fd, &w, sizeof w, NULL, 0, NULL) < 0)
			return -1;
		return 0;
	}
}

static int ping(int fd)
{
	static const char msg[] = "ping";
	struct {
		uint32_t cmd;
		struct binder_transaction_data t;
	} __attribute__((packed)) w = {
		.cmd = BC_TRANSACTION,
		.t = {
			.target.handle = 0,
			.code = 1,
			.data_size = sizeof msg,
			.data.ptr.buffer = (uintptr_t)msg,
		},
	};
	uint8_t rbuf[512];
	size_t got;
	struct binder_transaction_data reply;
	if (bwr(fd, &w, sizeof w, rbuf, sizeof rbuf, &got) < 0)
		return -1;
	for (;;) {
		int r = find(rbuf, got, BR_REPLY, &reply);
		if (r < 0)
			return -1;
		if (r > 0)
			break;
		if (bwr(fd, NULL, 0, rbuf, sizeof rbuf, &got) < 0)
			return -1;
	}
	const char *data = (const char *)(uintptr_t)reply.data.ptr.buffer;
	printf("client: got \"%s\"\n", data);
	return strcmp(data, "pong") == 0 ? 0 : -1;
}

// binderfs starts with only binder-control: add the "binder" device the
// way Android's init does, unless it is there already.
static void add_device(void)
{
	if (access("/dev/binderfs/binder", F_OK) == 0)
		return;
	int ctl = open("/dev/binderfs/binder-control", O_RDWR | O_CLOEXEC);
	if (ctl < 0) {
		perror("open binder-control");
		return;
	}
	struct binderfs_device dev = { .name = "binder" };
	if (ioctl(ctl, BINDER_CTL_ADD, &dev) < 0)
		perror("BINDER_CTL_ADD");
	else
		printf("binderfs: added binder (%u:%u)\n", dev.major, dev.minor);
	close(ctl);
}

int main(int argc, char **argv)
{
	const char *path = argc > 1 ? argv[1] : "/dev/binderfs/binder";
	if (argc <= 1)
		add_device();
	int sfd = open_binder(path);
	if (sfd < 0)
		return 1;
	if (ioctl(sfd, BINDER_SET_CONTEXT_MGR, 0) < 0) {
		perror("BINDER_SET_CONTEXT_MGR");
		return 1;
	}
	pid_t pid = fork();
	if (pid < 0) {
		perror("fork");
		return 1;
	}
	if (pid == 0) {
		int cfd = open_binder(path);
		_exit(cfd < 0 || ping(cfd) < 0 ? 1 : 0);
	}
	if (serve(sfd) < 0)
		return 1;
	int status;
	waitpid(pid, &status, 0);
	if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) {
		fprintf(stderr, "binder_ping: client failed\n");
		return 1;
	}
	printf("binder_ping: ok\n");
	return 0;
}
