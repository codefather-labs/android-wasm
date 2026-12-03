#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Boot an Android image on the unkernel kernel and save what Android draws as
// a PNG (journal#77, journal#79):
//   node scripts/capture-frame.mjs IMAGE.ext4 OUT.png [SECONDS] [WxH] [DPI]
// The frame comes from the host side (vm.readFrame()), the same path the
// browser page uses, so the guest needs no help. Writes to the image stay in
// memory. The console is asked for sys.boot_completed every 20 s; once it is 1
// the script waits SETTLE seconds for the home screen and saves the frame.
// Without boot_completed it saves the most detailed frame seen by SECONDS.
// UNKERNEL points at the unkernel checkout (default ~/Documents/projects/unkernel);
// CONSOLE_LOG=FILE keeps the whole console in FILE.
import { appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

const [image, out, secsArg = "1500", sizeArg = "1440x3120", dpiArg = "600"] = process.argv.slice(2);
if (!image || !out) {
	console.error("usage: capture-frame.mjs IMAGE.ext4 OUT.png [SECONDS] [WxH] [DPI]");
	process.exit(2);
}
const SECONDS = Number(secsArg);
// SETTLE (env): seconds to let the home screen draw after boot_completed and
// after the launcher resumes (default 30).
const SETTLE = Number(process.env.SETTLE ?? 30);
const [width, height] = sizeArg.split("x").map(Number);
const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
const { createKernel } = await import(path.join(unk, "js/node.ts"));

// PNG: RGBA, 8 bits, every scanline with filter 0 (none).
function png(frame) {
	const { width: w, height: h, data } = frame;
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let y = 0; y < h; y++) {
		raw[y * (w * 4 + 1)] = 0;
		Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
	}
	const chunk = (type, body) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(body.length);
		const tb = Buffer.concat([Buffer.from(type, "ascii"), body]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(tb) >>> 0);
		return Buffer.concat([len, tb, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr.set([8, 6, 0, 0, 0], 8); // depth 8, RGBA, deflate, filter 0, no interlace
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

// Distinct colours in a sample of the frame: a blank or test frame has few.
function detail(frame) {
	const seen = new Set();
	const d = frame.data;
	for (let i = 0; i < d.length; i += 4 * 97) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
	return seen.size;
}

if (process.argv.includes("--selftest")) {
	// The encoder alone: a 3x2 frame with known pixels.
	const data = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
		10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255]);
	writeFileSync(out, png({ width: 3, height: 2, data }));
	console.log(`selftest: wrote ${out}`);
	process.exit(0);
}

// The androidboot.* parameters go after "--": the kernel hands those words to
// init as its arguments, which is where redroid's init (built for containers,
// where /proc/cmdline is the host's) reads them. Before "--" they never reached
// ro.boot.* (journal#90).
// androidboot.hardware is left out on purpose: as ro.hardware=redroid it makes
// the composer load hwcomposer.redroid.so, redroid's container display, which
// never draws to /dev/graphics/fb0; without it the framebuffer HAL draws there
// (journal#91).
const cmdline = "console=hvc0 root=/dev/wda rw init=/init -- " +
	"androidboot.redroid_gpu_mode=guest androidboot.selinux=permissive androidboot.console=hvc0 " +
	`androidboot.redroid_dpi=${Number(dpiArg)}`;
let console_ = "";
// CONSOLE_LOG=FILE: also keep the whole console (kernel log, init, shell).
const consoleLog = process.env.CONSOLE_LOG;
const vm = await createKernel({
	worker: true,
	cpus: Number(process.env.CPUS ?? 2), // guest CPUs (env CPUS)
	memoryMiB: 3072,
	initrd: null,
	cmdline,
	// A worker takes disk specs, not BlockDevice objects (js/core/devices.ts).
	disks: [{ kind: "file", path: path.resolve(image), snapshot: true }],
	display: { width, height },
	onOutput: (b) => {
		const text = Buffer.from(b).toString("latin1");
		console_ = (console_ + text).slice(-65536);
		if (consoleLog) appendFileSync(consoleLog, text);
	},
});

const start = Date.now();
const elapsed = () => Math.round((Date.now() - start) / 1000);
let best = null, bestDetail = 0, bootedAt = null;
for (;;) {
	await new Promise((r) => setTimeout(r, 20_000));
	const f = await vm.readFrame();
	if (f) {
		const d = detail(f);
		if (d >= bestDetail) {
			best = { width: f.width, height: f.height, data: new Uint8ClampedArray(f.data) };
			bestDetail = d;
		}
	}
	if (bootedAt === null) {
		console_ = "";
		await vm.write("getprop sys.boot_completed\n");
		await new Promise((r) => setTimeout(r, 3000));
		if (/(^|\n)1\r?\n/.test(console_)) {
			bootedAt = elapsed();
			console.log(`[capture] sys.boot_completed=1 at ${bootedAt} s`);
			// What Android itself reports for the screen.
			console_ = "";
			await vm.write("wm size; wm density\n");
			await new Promise((r) => setTimeout(r, 8000));
			for (const m of console_.matchAll(/Physical (size|density): (\S+)/g))
				console.log(`[capture] wm ${m[1]}: ${m[2]}`);
		}
	}
	if (bootedAt !== null && elapsed() - bootedAt >= SETTLE) break;
	if (elapsed() >= SECONDS) {
		console.log(`[capture] no boot_completed by ${SECONDS} s; saving the most detailed frame`);
		break;
	}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A console command; its output (what the console printed meanwhile).
async function sh(cmd, waitMs) {
	console_ = "";
	await vm.write(cmd + "\n");
	await sleep(waitMs);
	return console_;
}
async function save(file, label) {
	const f = await vm.readFrame();
	if (!f) return console.log(`[capture] ${label}: no frame`);
	const copy = { width: f.width, height: f.height, data: new Uint8ClampedArray(f.data) };
	writeFileSync(file, png(copy));
	console.log(`[capture] ${label} ${file}: ${copy.width}x${copy.height}, ~${detail(copy)} colours in the sample`);
}

if (bootedAt === null) {
	if (!best) {
		console.error("[capture] no frame at all");
		process.exit(1);
	}
	writeFileSync(out, png(best));
	console.log(`[capture] ${out}: ${best.width}x${best.height}, ~${bestDetail} colours in the sample, boot_completed no`);
	vm.stop();
	process.exit(0);
}

// The home screen: press HOME until the launcher is the resumed activity, let
// it draw its icons, save; then swipe up for the app list and save that too.
// BEFORE_HOME (env): a shell command run as root once boot completes, before
// the launcher is brought up (for experiments such as a property change);
// its output goes to the log. BEFORE_HOME_WAIT: seconds to collect it (30).
if (process.env.BEFORE_HOME) {
	// Its output goes to a file first and is printed afterwards with kernel
	// messages muted, so console noise does not push it out of the buffer.
	const q = (c) => c.replace(/'/g, "'\\''");
	await sh(`su 0 sh -c '(${q(process.env.BEFORE_HOME)}) > /data/local/tmp/before_home.txt 2>&1'`,
		Number(process.env.BEFORE_HOME_WAIT ?? 30) * 1000);
	await sh("su 0 dmesg -n 1", 3000);
	const o = await sh("su 0 cat /data/local/tmp/before_home.txt", 15000);
	console.log(`[capture] BEFORE_HOME output:\n${o}`);
}
let launcher = null;
for (let i = 0; i < 40 && !launcher; i++) {
	await sh("input keyevent KEYCODE_HOME", 3000);
	const o = await sh("dumpsys activity activities | grep -m1 -E 'mResumedActivity|topResumedActivity'", 10000);
	const m = o.match(/ActivityRecord\{\S+ \S+ ([\w.]+)\/([\w.$]+)/);
	// The real launcher, not Settings' FallbackHome ("Phone is starting"),
	// which holds the home slot until the launcher is ready.
	if (m && !/FallbackHome/.test(m[2]) && /launcher|quickstep|home/i.test(m[1] + m[2])) launcher = `${m[1]}/${m[2]}`;
	else await sleep(15000);
}
console.log(`[capture] resumed activity: ${launcher ?? "no launcher after 40 tries"} at ${elapsed()} s`);
await sleep(SETTLE * 1000);
await save(out, "home");
const drawer = out.replace(/\.png$/, "") + "-apps.png";
await sh(`input swipe ${width >> 1} ${Math.round(height * 0.9)} ${width >> 1} ${Math.round(height * 0.3)} 400`, 3000);
await sleep(SETTLE * 1000);
await save(drawer, "apps");
vm.stop();
process.exit(0);
