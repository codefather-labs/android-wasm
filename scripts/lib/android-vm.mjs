// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Drive an Android guest on unkernel from a script, by events of the guest
// rather than host timers (journal#146: the host may be busy with other
// work, so fixed delays do not hold).
//
//   const a = await bootAndroid({ image, size: "1440x3120", dpi: 600 });
//   await a.waitBoot();                       // sys.boot_completed=1
//   const out = await a.sh("getprop ro.build.version.sdk");
//   await a.until("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", (o) => /^[1-9]/m.test(o));
//   await a.tap(720, 950);                    // pixels of the display
//   await a.frame("home.png");
//   a.stop();
//
// UNKERNEL points at the unkernel checkout (default ~/Documents/projects/unkernel).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { androidCmdline, consoleSink, makeDevice } from "./device.mjs";
import { progressLine } from "./progress.mjs";

// The device itself (input, shell, frames, events, uiautomator) lives in
// device.mjs, shared with the browser page (journal#275); this file adds
// what is node's: the image and its preset file, PNG files, snapshots on
// disk, pushing host files, and forwarding milestones to the harness.
export { EVENT_PORT, KEY, parseEvent, region } from "./device.mjs";

/**
 * With HARNESS_CALLBACK (the multitool harness's callback URL) set, post
 * Android's milestones there: boot stages, boot completed, an activity
 * displayed, crashes and ANRs (HARNESS_EVENTS=all: every event). The guest
 * never learns the URL; this host process forwards (journal#147).
 */
const forwarded = new Set();
const wtfTimes = [];
const MILESTONE = /^(boot_progress_|wm_boot_animation_done|sf_stop_bootanim|kwevents|am_crash|am_anr|am_wtf)/;
function forwardEvent(e) {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	const all = process.env.HARNESS_EVENTS === "all";
	const displayed = e.tag === "ActivityTaskManager" && /^Displayed /.test(e.msg);
	const fatal = (e.tag === "AndroidRuntime" && /FATAL/.test(e.msg)) || (e.level === "F" && /^(DEBUG|libc)$/.test(e.tag));
	if (!all && !MILESTONE.test(e.tag) && !displayed && !fatal) return;
	// The same warning repeats (am_wtf from early boot, journal#153): post
	// each distinct tag and message once per process.
	const key = `${e.tag}\u0000${e.msg}`;
	if (forwarded.has(key)) return;
	forwarded.add(key);
	// Warnings (am_wtf) at most 5 a minute, whatever their text (journal#155).
	if (e.tag === "am_wtf") {
		const now = Date.now();
		while (wtfTimes.length && now - wtfTimes[0] > 60000) wtfTimes.shift();
		if (wtfTimes.length >= 5) return;
		wtfTimes.push(now);
	}
	const body = { uuid: crypto.randomUUID(), type: "notification", label: `android:${e.tag}`, text: `${e.tag}: ${e.msg}`.slice(0, 500) };
	fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}

/** PNG (RGBA, 8 bits, filter 0) of a frame { width, height, data }. */
export function png(frame) {
	const { width: w, height: h, data } = frame;
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let y = 0; y < h; y++)
		Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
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
	ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Boot an Android image (writes stay in memory unless `persist`). The
 * kernel command line is device.mjs's androidCmdline().
 */
export async function bootAndroid({ image, size, dpi, cpus, memoryMiB, headless = false,
	consoleLog, persist = false, restore, events = true, onEvent, onHalEvent, cmdlineExtra = "", devices = {}, log = (s) => console.log(s) } = {}) {
	// The device preset the image was built with (IMAGE.preset.json, written
	// by build-android-image.sh --preset; spec journal#218): the screen,
	// density, CPUs and memory come from it. Arguments given here still win.
	const presetFile = `${image}.preset.json`;
	const preset = existsSync(presetFile) ? JSON.parse(readFileSync(presetFile, "utf8")) : null;
	const p = preset?.preset;
	size ??= p ? `${p.display.width}x${p.display.height}` : "1440x3120";
	dpi ??= p?.display.density ?? 600;
	cpus ??= p?.hardware.cpus ?? 2;
	memoryMiB ??= p?.hardware.memory_mib ?? 3072;
	if (p) log(`[android] preset ${p.device.id}: ${p.build.manufacturer} ${p.build.model}, ${size} @${dpi}, ${cpus} CPUs, ${memoryMiB} MiB`);
	if (preset?.warning) log(`[android] preset WARNING: ${preset.warning}`);
	const [width, height] = size.split("x").map(Number);
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	const { createKernel } = await import(path.join(unk, "js/node.ts"));
	const { decodeSnapshot, encodeSnapshot } = await import(path.join(unk, "js/core/index.ts"));
	const con = consoleSink({ onText: consoleLog ? (t) => appendFileSync(consoleLog, t) : undefined });
	// A restore (`restore`: a snapshot file) resumes the saved machine: same
	// kernel, CPUs and devices; the disk must be the one it was saved with,
	// unchanged, so it runs with snapshot (in-memory) writes.
	const snapBuf = restore ? await readFile(restore) : null;
	const boot = snapBuf
		? { worker: true, transferRestore: true, restore: decodeSnapshot(new Uint8Array(snapBuf.buffer, snapBuf.byteOffset, snapBuf.byteLength)) }
		: { worker: true, cpus, memoryMiB, initrd: null, cmdline: androidCmdline(dpi, cmdlineExtra) };
	// Headless mode (journal#284, #290, #801, #811): Android 16's vendor.hwcomposer-2-1
	// requires /dev/fb0 (without it, hwcomposer exits 1 -> surfaceflinger restarts ->
	// zygote loops before boot_completed). Cold headless boot uses a tiny 64x64 virtual
	// framebuffer (16 KiB vs 18 MiB at 1440x3120, ~1100x fewer pixels for SurfaceFlinger
	// and bootanim), then enterHeadless() disables animations and sleeps the display.
	// Snapshot restore keeps the snapshot's display device and uses enterHeadless().
	const useDisplay = headless && !snapBuf ? { width: 64, height: 64 } : { width, height };
	const vm = await createKernel({
		...boot,
		// The event bridge (overlay/redroid/files/vendor/etc/init/kwevents.rc)
		// connects to the host over vsock. A snapshot restores with the
		// devices it was saved with, so keep this the same for both.
		vsock: events,
		disks: [{ kind: "file", path: path.resolve(image), snapshot: !persist }],
		// unkernel's device options (sound, soundIn, camera, bluetooth, serial,
		// usb: js/core/instance.ts), passed as given; none by default, so boots
		// and snapshots stay as they were (virtual hardware, journal#614).
		...devices,
		display: useDisplay,
		onOutput: con.feed,
	});
	const a = makeDevice(vm, con, {
		width, height, events,
		onEvent: (e) => { forwardEvent(e); onEvent?.(e); },
		onHalEvent,
		log,
	});
	// The engine's start-up progress (progress.mjs), one log line per step.
	let lastStep = null;
	a.progress.subscribe((s) => { if (s.key !== lastStep) { lastStep = s.key; log(`[android] progress ${progressLine(s)}`); } });
	a.progress.stage("kernel-up");
	// The version-mismatch warning also goes to the harness, as a bridge event.
	if (preset?.warning) forwardEvent({ t: Date.now() / 1000, pid: 0, level: "W", tag: "kwevents", msg: `preset: ${preset.warning}` });
	return Object.assign(a, {
		/** The preset the image was built with (IMAGE.preset.json), or null. */
		preset,
		/** True when started in headless mode (journal#284). */
		headless: !!headless,
		/** Disable UI animations and put display to sleep so guest rendering CPU drops to ~0. */
		async enterHeadless() {
			const cmds = [
				"settings put global window_animation_scale 0",
				"settings put global transition_animation_scale 0",
				"settings put global animator_duration_scale 0",
			];
			if (useDisplay) cmds.push("input keyevent KEYCODE_SLEEP");
			await a.sh0(cmds.join("; "), 60);
		},
		/** Save the current frame as PNG; returns { width, height }. */
		async frame(file) {
			const f = await a.rawFrame();
			if (!f) throw new Error("no frame");
			writeFileSync(file, png(f));
			log(`[android] frame ${file} at ${a.elapsed()} s`);
			return { width: f.width, height: f.height };
		},
		/** Save the machine to `file` (and stop it with `stop`); returns its size in bytes. */
		async save(file, opts) {
			const bytes = encodeSnapshot(await a.snapshot(opts));
			writeFileSync(file, bytes);
			log(`[android] snapshot ${file}: ${(bytes.length / 1048576).toFixed(0)} MiB at ${a.elapsed()} s`);
			return bytes.length;
		},
		/** Copy a host file into the guest at guestPath (device.mjs pushBytes). */
		push(file, guestPath, opts = {}) {
			return a.pushBytes(new Uint8Array(readFileSync(file)), guestPath, { name: file, ...opts });
		},
	});
}
