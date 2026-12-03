#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// W1 (journal#276): the preset image boots in a browser tab, and its screen
// and touch work there.
//   node tests/browser/boot.mjs OUTDIR
// Starts the page's dev server (web/vite.config.mjs, unkernel's Vite), opens
// it in headless Chrome through unkernel's test library (web/test/lib.mjs),
// and waits on the page's own state (globalThis.androidPage, web/src/main.mjs).
// Touch goes through the page's path: DevTools mouse events on the canvas,
// which the page turns into evdev touches. UNKERNEL, ANDROID_IMAGE: as for
// the page.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = "."] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[w1] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);

// The page's dev server.
const port = 19000 + Math.floor(Math.random() * 1000);
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stdout.on("data", (b) => process.env.VERBOSE && process.stderr.write(b));
vite.stderr.on("data", (b) => process.stderr.write(b));
for (let i = 0; i < 100; i++) {
	try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
	await sleep(300);
}
const base = `http://127.0.0.1:${port}`;
const page = await lib.openPage("android", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
const state = () => ev("JSON.stringify({ stage: androidPage.stage, error: androidPage.error, mem: androidPage.memoryMiB, fb: androidPage.memoryFallback, frames: androidPage.frames, n: androidPage.events.length })").then(JSON.parse).catch(() => ({}));
async function waitStage(want, timeoutS, what) {
	const t = Date.now();
	for (;;) {
		const s = await state();
		if (s.stage === "error") throw new Error(`page error: ${s.error}`);
		if (want.includes(s.stage)) return s;
		if ((Date.now() - t) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}: ${JSON.stringify(s)}`);
		await sleep(5000);
	}
}
// In device pixels → the canvas's CSS pixels in the page.
async function toPage(x, y) {
	const r = JSON.parse(await ev(`(() => { const r = document.querySelector(".aw-screen canvas").getBoundingClientRect(); return JSON.stringify([r.left, r.top, r.width, r.height]); })()`));
	return [r[0] + (x / 1440) * r[2], r[1] + (y / 3120) * r[3]];
}
const mouse = (type, x, y) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, pointerType: "mouse" });
async function canvasSwipe(x1, y1, x2, y2, steps = 10) {
	const [a, b] = await toPage(x1, y1), [c, d] = await toPage(x2, y2);
	await mouse("mousePressed", a, b);
	for (let i = 1; i <= steps; i++) { await sleep(40); await mouse("mouseMoved", a + ((c - a) * i) / steps, b + ((d - b) * i) / steps); }
	await mouse("mouseReleased", c, d);
}
async function canvasTap(x, y) {
	const [a, b] = await toPage(x, y);
	await mouse("mousePressed", a, b);
	await sleep(80);
	await mouse("mouseReleased", a, b);
}
const waitPageEvent = (re, timeoutS, what, after = 0) => (async () => {
	const t = Date.now();
	for (;;) {
		const m = await ev(`JSON.stringify(androidPage.events.slice(${after}).find((e) => ${re}.test(e.tag + ": " + e.msg)) ?? null)`).then(JSON.parse);
		if (m) return m;
		if ((Date.now() - t) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
		await sleep(3000);
	}
})();

try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	await page.goto(base);
	// The embed boots only when Start is pressed (S2, journal#337).
	for (let i = 0; i < 100 && !(await page.evaluate("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await page.evaluate("document.querySelector('[data-start]').click()");
	const s1 = await waitStage(["booting", "booted", "ready"], 600, "kernel start");
	step("the kernel starts in the tab", true, `memory ${s1.mem} MiB${s1.fb ? " (fallback from the preset's)" : ""}, at ${secs()} s`);
	await waitStage(["booted", "ready"], 3600, "boot_completed");
	const stages = await ev(`JSON.stringify(androidPage.events.filter((e) => /^boot_progress_/.test(e.tag)).map((e) => e.tag))`).then(JSON.parse);
	step("boot stages arrive in order up to boot_completed", stages.length >= 4 && stages[0] === "boot_progress_start", `${stages.join(" < ")} (${secs()} s)`);
	await waitStage(["ready"], 1800, "launcher Displayed");
	// Ready: the launcher's Displayed, or the launcher resumed on top when a
	// pause cancelled that launch's Displayed (journal#283).
	step("the launcher is up", true, `${await ev("androidPage.readyBy")} at ${secs()} s`);
	// The home screen drawn: the launcher's labelled icons in the view tree
	// (not colours: the wallpaper's gradient fooled that, journal#285).
	let icons = [];
	for (let i = 0; i < 30 && icons.length < 3; i++) {
		const xml = await ev(`androidPage.device.uiDump({ tries: 1 }).catch(() => "")`);
		icons = [...xml.matchAll(/<node [^>]*text="([^"]+)"[^>]*package="com\.android\.launcher3"/g)].map((m) => m[1]);
		if (icons.length < 3) await sleep(10000);
	}
	await page.shot("w1-home.png");
	step("the canvas shows the home screen with the launcher's icons", icons.length >= 3, `${icons.slice(0, 6).join(", ")} (${icons.length} labelled launcher nodes); canvas ${await ev(`document.querySelector(".aw-screen canvas").width + "x" + document.querySelector(".aw-screen canvas").height`)}`);
	// The launcher's input focus, waking the screen while waiting (journal#285).
	for (let i = 0; i < 40; i++) {
		await ev("androidPage.device.wake()");
		const f = await ev(`androidPage.device.sh0("logcat -d -b events | grep input_focus | tail -1")`);
		if (/Focus entering \S+ com\.android\.launcher3/.test(f)) break;
		await sleep(15000);
	}
	// Touch through the canvas: swipe up to the app list, tap Settings.
	await ev("androidPage.device.wake()");
	await canvasSwipe(720, 2800, 720, 900);
	let icon = null, list = null;
	for (let i = 0; i < 12 && !icon; i++) {
		const nodes = JSON.parse(await ev(`androidPage.device.uiDump().then((x) => JSON.stringify(androidPage.device.uiNodes(x)))`));
		list = nodes.find((n) => /^(Search apps|Поиск приложений)$/.test((n.text || n.desc).trim()) && n.w > 0) ?? list;
		icon = nodes.find((n) => /^(Settings|Настройки)$/.test(n.text || n.desc) && n.w > 0 && n.y > 300);
		if (!icon) await sleep(10000);
	}
	step("a swipe on the canvas opens the app list", !!list, list ? `search field at ${list.x},${list.y}` : "no app list");
	await page.shot("w1-apps.png");
	const mark = await ev("androidPage.events.length");
	if (icon) {
		await ev("androidPage.device.wake()");
		await canvasTap(icon.x, icon.y);
	}
	const st = icon ? await waitPageEvent("/Displayed com\\.android\\.settings\\/\\.Settings/", 600, "Settings Displayed", mark).catch(() => null) : null;
	step("a tap on the canvas opens Settings", !!st, st ? st.msg : icon ? "no Displayed .Settings" : "no Настройки icon");
	await page.shot("w1-settings.png");
	// The preset holds in the tab.
	const props = (await ev(`androidPage.device.sh0("getprop ro.product.model; wm size | tail -1; wm density | tail -1")`)).trim().split("\n").map((l) => l.trim());
	step("the preset holds in the tab", props[0] === "SM-S948B" && /1440x3120/.test(props[1]) && /600/.test(props[2]), props.join(" | "));
	const served = await (await fetch(`${base}/image/stats`)).json();
	const bc = await waitPageEvent("/kwevents: boot_completed/", 1, "boot_completed").catch(() => null);
	console.log(`[w1] measured: ${served.requests} Range requests, ${(served.bytes / 1048576).toFixed(0)} MiB of the image fetched; memory ${s1.mem} MiB; boot_completed at host ${bc ? (bc.h - t0 / 1000).toFixed(0) : "?"} s; ${await ev("androidPage.frames")} frames drawn; total ${secs()} s`);
	writeFileSync(path.join(outDir, "w1-console.txt"), await ev("androidPage.log.join('')").catch(() => ""));
} catch (e) {
	step("scenario", false, String(e));
	try { await page.shot("w1-error.png"); } catch {}
	// What Android did before the failure (journal#291): the console and the
	// bridge's events, kept before the tab closes.
	try { writeFileSync(path.join(outDir, "w1-error-console.txt"), await ev("androidPage.log.join('')")); } catch {}
	try { writeFileSync(path.join(outDir, "w1-error-events.jsonl"), (await ev("androidPage.events.map((e) => JSON.stringify(e)).join('\\n')")) + "\n"); } catch {}
}
await page.close().catch(() => {});
vite.kill();
const bad = results.filter((r) => !r).length;
console.log(`[w1] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
