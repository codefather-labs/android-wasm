#!/usr/bin/env node
// Boot an Android image on the unkernel kernel and save what Android draws as
// a PNG (journal#77, journal#79):
//   node scripts/capture-frame.mjs IMAGE.ext4 OUT.png [SECONDS] [WxH]
// The frame comes from the host side (vm.readFrame()), the same path the
// browser page uses, so the guest needs no help. Writes to the image stay in
// memory. The console is asked for sys.boot_completed every 20 s; once it is 1
// the script waits SETTLE seconds for the home screen and saves the frame.
// Without boot_completed it saves the most detailed frame seen by SECONDS.
// UNKERNEL points at the unkernel checkout (default ~/Documents/projects/unkernel).
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

const [image, out, secsArg = "900", sizeArg = "720x1560"] = process.argv.slice(2);
if (!image || !out) {
	console.error("usage: capture-frame.mjs IMAGE.ext4 OUT.png [SECONDS] [WxH]");
	process.exit(2);
}
const SECONDS = Number(secsArg);
const SETTLE = 30;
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

const cmdline = "console=hvc0 root=/dev/wda rw init=/init androidboot.hardware=redroid " +
	"androidboot.redroid_gpu_mode=guest androidboot.selinux=permissive androidboot.console=hvc0";
let console_ = "";
const vm = await createKernel({
	worker: true,
	cpus: 2,
	memoryMiB: 3072,
	initrd: null,
	cmdline,
	// A worker takes disk specs, not BlockDevice objects (js/core/devices.ts).
	disks: [{ kind: "file", path: path.resolve(image), snapshot: true }],
	display: { width, height },
	onOutput: (b) => { console_ = (console_ + Buffer.from(b).toString("latin1")).slice(-4096); },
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
		}
	}
	if (bootedAt !== null && elapsed() - bootedAt >= SETTLE) break;
	if (elapsed() >= SECONDS) {
		console.log(`[capture] no boot_completed by ${SECONDS} s; saving the most detailed frame`);
		break;
	}
}
if (!best) {
	console.error("[capture] no frame at all");
	process.exit(1);
}
writeFileSync(out, png(best));
console.log(`[capture] ${out}: ${best.width}x${best.height}, ~${bestDetail} colours in the sample, boot_completed ${bootedAt ?? "no"}`);
vm.stop();
process.exit(0);
