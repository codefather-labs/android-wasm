#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-S2 (journal#670, #674, docs/HARDWARE.md): browser sensors as an optional
// source (sensors.source("device" | "mock")) and page-side phone frame rotation
// with inverse touch mapping.
//   ANDROID_IMAGE=…/android16-hws.ext4 UNKERNEL=… node tests/browser/sensors.mjs OUTDIR [PORT=19562]
// With SNAPSHOT=meta.json (a file beside ANDROID_IMAGE) it restores instead of
// booting cold.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19562"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[sensors-page] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };

const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 35000 + Math.floor(Math.random() * 9000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--window-size=1280,900",
	`--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/sensors-chrome-${process.pid}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} try { vite.kill(); } catch {} });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(143));
let target;
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error("[sensors-page] Chrome did not open its debugging port"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "sensors-page-console.txt");
writeFileSync(consoleFile, "");
ws.onmessage = (m) => {
	const d = JSON.parse(m.data);
	if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
	if (d.method === "Runtime.consoleAPICalled") appendFileSync(consoleFile, `${d.params.type}: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
};
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression, limitMs = 600000) => {
	const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), sleep(limitMs).then(() => null)]);
	if (!r) throw new Error(`page unresponsive: ${expression.slice(0, 60)}`);
	if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
	return r.result?.result?.value;
};
const call = (name, params = {}) => ev(`androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)})`);
const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 120) * 1000);

try {
	await send("Runtime.enable");
	await send("Page.enable");
	// Spy on sensor listener registration and permission prompts before any page code runs.
	await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		window.__sensSpy = { motionAdds: 0, orientAdds: 0, permCalls: 0 };
		const origAdd = window.addEventListener.bind(window);
		window.addEventListener = function(type, fn, opts) {
			if (type === "devicemotion") window.__sensSpy.motionAdds++;
			if (type === "deviceorientation") window.__sensSpy.orientAdds++;
			return origAdd(type, fn, opts);
		};
		for (const C of [window.DeviceMotionEvent, window.DeviceOrientationEvent]) {
			if (C && typeof C.requestPermission === "function") {
				const o = C.requestPermission.bind(C);
				C.requestPermission = function() { window.__sensSpy.permCalls++; return o(); };
			}
		}
	})();` });
	const snap = process.env.SNAPSHOT ? `&snapshot=/image/${encodeURIComponent(process.env.SNAPSHOT)}` : "";
	await send("Page.navigate", { url: `${base}/?testHooks=1${snap}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const spyAtLoad = await ev("window.__sensSpy");
	const box = await ev("(() => { const r = document.querySelector('[data-start]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
	let s = {};
	for (let i = 0; i < 600 && s.stage !== "ready" && s.stage !== "error"; i++) { await sleep(3000); s = await ev("({ stage: androidPage.stage, path: androidPage.path, error: androidPage.error ?? null })").catch(() => ({})); }
	step("boot/restore reaches ready", s.stage === "ready", s);
	if (s.stage !== "ready") throw new Error("not ready");

	// 1. At load / boot: no browser sensor listeners, no permission asked, source is "mock".
	const spyAtReady = await ev("window.__sensSpy");
	const s0 = await call("sensors.get");
	const names = await ev("androidEmu.describe().filter((m) => m.name.startsWith('sensors.')).map((m) => m.name).join(',')");
	step("at load and ready: no browser sensor asked for and source is mock",
		spyAtLoad.motionAdds === 0 && spyAtLoad.orientAdds === 0 && spyAtReady.motionAdds === 0 && spyAtReady.orientAdds === 0 && spyAtReady.permCalls === 0 && s0.source === "mock" && names.includes("sensors.source"),
		{ spyAtLoad, spyAtReady, source: s0.source, names });

	// 2. CDP DeviceMotion + DeviceOrientation overrides: ignored in "mock", forwarded in "device" to kwsens.
	await send("Emulation.setSensorOverrideEnabled", { enabled: true, type: "accelerometer" });
	await send("Emulation.setSensorOverrideEnabled", { enabled: true, type: "gyroscope" });
	await send("Emulation.setSensorOverrideReadings", { type: "accelerometer", reading: { xyz: { x: 2.5, y: 5.5, z: 7.5 } } });
	await send("Emulation.setSensorOverrideReadings", { type: "gyroscope", reading: { xyz: { x: 0.2, y: 0.4, z: 0.6 } } });
	await send("DeviceOrientation.setDeviceOrientationOverride", { alpha: 90, beta: 30, gamma: 15 });
	await sleep(500);
	const stillMock = await call("sensors.get");
	await call("apps.install", { apk: readFileSync(path.join(repo, "vendor/build/apps/kwsens.apk")).toString("base64") });
	const dev = await call("sensors.source", { source: "device" });
	await sleep(1000);
	const afterDev = await call("sensors.get");
	await sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am force-stop dev.codefather.kwsens; logcat -c", 60);
	await sh0("am start -W -n dev.codefather.kwsens/.Main --ei secs 60 >/dev/null 2>&1", 300);
	let log = "";
	for (let i = 0; i < 30 && !/accel 2\.5\d* 5\.5\d* 7\.5\d*/.test(log); i++) {
		await sleep(2000);
		log = await sh0("logcat -d -s kwsens:I 2>/dev/null", 60);
	}
	writeFileSync(path.join(outDir, "kwsens-device.txt"), log);
	const appSaw = /accel 2\.5\d* 5\.5\d* 7\.5\d*/.test(log);
	const magMoved = Math.abs(afterDev.mag[0] - 0) > 1 || Math.abs(afterDev.mag[1] - 22) > 1;
	step("sensors.source('device') forwards browser motion/orientation to Android's kwsens",
		Math.abs(stillMock.accel[1] - 9.80665) < 0.05 && dev.source === "device" && appSaw && magMoved,
		{ mockBefore: stillMock.accel, pageAccel: afterDev.accel, pageMag: afterDev.mag.map((v) => +v.toFixed(1)), appLine: log.match(/accel 2\.5.*/)?.[0] ?? null });

	// 3. Switching back to "mock" stops browser overrides from updating Android's sensors.
	const back = await call("sensors.source", { source: "mock" });
	await call("sensors.rotate", { pose: "portrait" });
	await send("Emulation.setSensorOverrideReadings", { type: "accelerometer", reading: { xyz: { x: -4, y: 1, z: 2 } } });
	await sleep(1000);
	const afterMock = await call("sensors.get");
	step("sensors.source('mock') stops browser sensor forwarding",
		back.source === "mock" && afterMock.source === "mock" && Math.abs(afterMock.accel[0]) < 0.05 && Math.abs(afterMock.accel[1] - 9.80665) < 0.05,
		{ source: afterMock.source, accel: afterMock.accel });

	// 4. Rotation on the page (option A, journal#674): frame rotates to landscape and touches map through the inverse.
	await sh0("am force-stop dev.codefather.kwsens; settings put system accelerometer_rotation 1; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am start -W -a android.settings.SETTINGS >/dev/null 2>&1", 300);
	await sleep(4000);
	const rect0 = await ev("(() => { const p = document.querySelector('.aw-phone'); const r = p.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), rot: p.dataset.rotation }; })()");
	await call("sensors.rotate", { pose: "landscape" });
	let rectL = rect0;
	for (let i = 0; i < 20 && rectL.rot !== "90"; i++) {
		await sleep(2000);
		rectL = await ev("(() => { const p = document.querySelector('.aw-phone'); const r = p.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), rot: p.dataset.rotation, land: p.classList.contains('aw-land') }; })()");
	}
	const shot = await send("Page.captureScreenshot", { format: "png" });
	if (shot.result?.data) writeFileSync(path.join(outDir, "sensors-landscape.png"), Buffer.from(shot.result.data, "base64"));

	// Verify inverse touch mapping on the rotated canvas: click visual (0.25, 0.25) -> native ((1-0.25)*1440, 0.25*3120) = (1080, 780).
	await ev(`(() => {
		window.__taps = [];
		const orig = androidEmu.call.bind(androidEmu);
		androidEmu.call = (name, params) => { if (name === "touch" && params.down) window.__taps.push(params); return orig(name, params); };
	})()`);
	const cbox = await ev("(() => { const r = document.querySelector('.aw-screen canvas').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()");
	const vx = cbox.left + cbox.width * 0.25, vy = cbox.top + cbox.height * 0.25;
	await send("Input.dispatchMouseEvent", { type: "mousePressed", x: vx, y: vy, button: "left", clickCount: 1 });
	await sleep(100);
	await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: vx, y: vy, button: "left", clickCount: 1 });
	let taps = [];
	for (let i = 0; i < 40 && taps.length === 0; i++) {
		await sleep(500);
		taps = await ev("window.__taps");
	}
	const t0 = taps[0];
	const touchOk = !!t0 && Math.abs(t0.x - 1080) <= 15 && Math.abs(t0.y - 780) <= 15;

	await call("sensors.rotate", { pose: "portrait" });
	let rectP = rectL;
	for (let i = 0; i < 20 && rectP.rot !== "0"; i++) {
		await sleep(2000);
		rectP = await ev("(() => { const p = document.querySelector('.aw-phone'); const r = p.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), rot: p.dataset.rotation, land: p.classList.contains('aw-land') }; })()");
	}
	step("page frame rotates to landscape and back to portrait, and touch maps through the inverse",
		rect0.rot === "0" && rect0.h > rect0.w && rectL.rot === "90" && rectL.w > rectL.h && rectL.land && touchOk && rectP.rot === "0" && rectP.h > rectP.w,
		{ portrait0: rect0, landscape: rectL, tapAt25_25: t0, portraitBack: rectP });

	const crashes = Number((await sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
}
const ok = results.length > 0 && results.every(Boolean);
console.log(`[sensors-page] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
