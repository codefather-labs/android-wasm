// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The android-wasm page (W1, journal#276): boots the preset image in this
// tab on unkernel's browser SDK and shows its screen. The device itself
// (shell, input, events, uiautomator) is scripts/lib/device.mjs, the same
// code the node tests run (journal#275 item 2).
import { checkSupport, createKernel } from "unkernel";
import { androidCmdline, consoleSink, makeDevice } from "../../scripts/lib/device.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const statusEl = document.getElementById("status");
const canvas = document.getElementById("screen");
const ctx = canvas.getContext("2d");
const say = (s) => { statusEl.textContent = s; console.log(`[page] ${s}`); };
const page = (globalThis.androidPage = { stage: "loading", events: [], log: [] });

async function boot() {
	const support = typeof checkSupport === "function" ? await checkSupport() : null;
	if (support && support.ok === false) throw new Error(`this browser cannot run it: ${JSON.stringify(support)}`);
	// The preset the image was built with (build-android-image.sh --preset).
	const preset = await (await fetch("/image/android.ext4.preset.json")).json().catch(() => null);
	const p = preset?.preset;
	const width = p?.display.width ?? 1440, height = p?.display.height ?? 3120;
	const dpi = p?.display.density ?? 600, cpus = p?.hardware.cpus ?? 2;
	canvas.width = width;
	canvas.height = height;
	page.preset = preset;
	const con = consoleSink({ onText: (t) => { page.log.push(t); if (page.log.length > 2000) page.log.splice(0, 1000); } });
	const opts = {
		worker: true, cpus, initrd: null, cmdline: androidCmdline(dpi),
		vsock: true, display: { width, height },
		disks: [{ kind: "http", url: new URL("/image/android.ext4", location.href).href }],
		onOutput: con.feed,
	};
	// The preset's memory, or 2048 MiB if this tab cannot get that much
	// (wasm32: at most 4 GiB; design journal#275 item 5).
	let vm, memoryMiB = p?.hardware.memory_mib ?? 3072;
	for (const mib of [memoryMiB, 2048]) {
		try {
			say(`Starting the kernel: ${cpus} CPUs, ${mib} MiB…`);
			vm = await createKernel({ ...opts, memoryMiB: mib });
			memoryMiB = mib;
			break;
		} catch (e) {
			console.warn(`[page] createKernel with ${mib} MiB: ${e}`);
			if (mib === 2048) throw e;
		}
	}
	page.memoryMiB = memoryMiB;
	page.memoryFallback = memoryMiB !== (p?.hardware.memory_mib ?? 3072);
	const ready = (why) => {
		if (page.stage === "ready") return;
		page.stage = "ready";
		page.readyBy = why;
		say(`${p ? `${p.build.manufacturer} ${p.build.model}` : "Android"} is ready`);
	};
	const d = makeDevice(vm, con, {
		width, height,
		onEvent: (e) => {
			page.events.push(e);
			if (/^boot_progress_/.test(e.tag)) say(`Booting Android: ${e.tag.replace("boot_progress_", "")}…`);
			if (e.tag === "kwevents" && /boot_completed/.test(e.msg)) {
				page.stage = "booted";
				// Kernel messages on the console would mix into every command's
				// output (journal#294); the node driver does the same in waitBoot().
				d.sh("su 0 dmesg -n 1", 300).catch(() => {});
				say("Android is up; drawing the home screen…");
				// A phone shows its launcher a second after boot; here drawing it
				// in software takes minutes, longer than the preset's 60 s screen
				// timeout, and a sleeping screen pauses the launcher before it is
				// ever shown (journal#280). Keep the screen awake until then,
				// from the first moment (the 60 s count runs from boot), and
				// after that let it sleep and wake like the phone. "Ready" is the
				// launcher's Displayed or, when a pause cancelled that launch's
				// Displayed (journal#283), the launcher's labelled icons in the view
				// tree. Not "the launcher is on top": it is on top well before it
				// has drawn anything (journal#285).
				d.waitHome().then((h) => ready(h.by === "displayed" ? h.event.msg : `the launcher shows ${h.icons.slice(0, 4).join(", ")}`)).catch((e) => console.warn(`[page] waitHome: ${e}`));
			}
			if (e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3")) ready(e.msg);
		},
		log: (s) => console.log(s),
	});
	page.device = d;
	// The AI router (spec journal#8 + journal#226, W2 journal#277): every
	// method in one registry; agents use describe() and call(), and projects
	// add their own with register(). The page's own touch goes through it too.
	const router = registerDeviceMethods(createRouter(), d, {
		preset,
		status: () => ({ stage: page.stage, memoryMiB: page.memoryMiB, memoryFallback: page.memoryFallback, readyBy: page.readyBy ?? null, error: page.error ?? null }),
		encodePng,
		fetchBytes: async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
	});
	router.register("touch", { group: "input", description: "One raw touch point in display pixels: down/move with down true, lift with down false (the page's canvas uses it).",
		params: { type: "object", properties: { x: { type: "integer" }, y: { type: "integer" }, down: { type: "boolean" }, slot: { type: "integer", minimum: 0, maximum: 9 } }, required: ["x", "y", "down"], additionalProperties: false },
		result: { type: "object" } },
	async ({ x, y, down, slot = 0 }) => { d.touch(slot, x, y, down); });
	globalThis.androidEmu = { describe: () => router.describe(), call: (name, params) => router.call(name, params), register: (name, spec, handler) => { router.register(name, spec, handler); return true; } };
	page.router = router;
	page.stage = "booting";
	say("Booting Android…");
	draw(vm);
	wireTouch(width, height);
}

/** A frame { width, height, data: RGBA } as base64 PNG (the API's screenshot). */
async function encodePng(f) {
	const c = new OffscreenCanvas(f.width, f.height);
	c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
	const buf = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
	let bin = "";
	for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
	return btoa(bin);
}

/** Frames to the canvas as they come (readFrame waits for a fresh one). */
async function draw(vm) {
	for (;;) {
		try {
			const f = await vm.readFrame();
			if (f) {
				const data = f.data instanceof Uint8ClampedArray ? f.data : new Uint8ClampedArray(f.data.buffer ?? f.data, f.data.byteOffset ?? 0, f.width * f.height * 4);
				ctx.putImageData(new ImageData(data, f.width, f.height), 0, 0);
				page.frames = (page.frames ?? 0) + 1;
			} else await new Promise((r) => setTimeout(r, 100));
		} catch (e) {
			console.warn(`[page] frame: ${e}`);
			await new Promise((r) => setTimeout(r, 500));
		}
	}
}

/** Pointer on the canvas → the evdev touchscreen, one finger, in device pixels. */
function wireTouch(width, height) {
	const at = (e) => {
		const r = canvas.getBoundingClientRect();
		return [Math.round(((e.clientX - r.left) / r.width) * width), Math.round(((e.clientY - r.top) / r.height) * height)];
	};
	let down = false;
	// Through the API, as every control path is (spec journal#8).
	const touch = (x, y, isDown) => androidEmu.call("touch", { x, y, down: isDown });
	canvas.addEventListener("pointerdown", (e) => { down = true; canvas.setPointerCapture(e.pointerId); touch(...at(e), true); });
	canvas.addEventListener("pointermove", (e) => { if (down) touch(...at(e), true); });
	const up = () => { if (down) { down = false; touch(0, 0, false); } };
	canvas.addEventListener("pointerup", up);
	canvas.addEventListener("pointercancel", up);
}

boot().catch((e) => { page.stage = "error"; page.error = String(e); say(`Error: ${e}`); console.error(e); });
