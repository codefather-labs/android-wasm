#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-C2 (journal#697, #699, docs/HARDWARE.md): browser camera API test.
//   ANDROID_IMAGE=…/hwc/android-home.ext4 SNAPSHOT=android-home.local.kwsnap.json UNKERNEL=… node tests/browser/camera.mjs OUTDIR [PORT=19563]
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19563"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[camera-page] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 36000 + Math.floor(Math.random() * 9000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--window-size=1280,900",
	`--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/camera-chrome-${process.pid}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} try { vite.kill(); } catch {} });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(143));
let target;
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error("[camera-page] Chrome did not open its debugging port"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "camera-page-console.txt");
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
const sh0 = (cmd, t = 180) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 60) * 1000);

try {
	await send("Runtime.enable");
	await send("Page.enable");
	// Spy on getUserMedia before any page script runs: must stay 0 at load and ready.
	await send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		window.__camSpy = { gumCalls: 0 };
		if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function") {
			const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			navigator.mediaDevices.getUserMedia = function(...args) {
				window.__camSpy.gumCalls++;
				return orig(...args);
			};
		}
	})();` });

	const snap = process.env.SNAPSHOT ? `&snapshot=/image/${encodeURIComponent(process.env.SNAPSHOT)}` : "";
	await send("Page.navigate", { url: `${base}/?testHooks=1${snap}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const spyAtLoad = await ev("window.__camSpy");
	const box = await ev("(() => { const r = document.querySelector('[data-start]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });

	let s = {};
	for (let i = 0; i < 600 && s.stage !== "ready" && s.stage !== "error"; i++) {
		await sleep(3000);
		s = await ev("({ stage: androidPage.stage, path: androidPage.path, error: androidPage.error ?? null })").catch(() => ({}));
	}
	step("boot/restore reaches ready", s.stage === "ready", s);
	if (s.stage !== "ready") throw new Error("not ready");

	// 1. Zero getUserMedia calls on load/ready, source is "mock", camera.* methods registered
	const spyAtReady = await ev("window.__camSpy");
	const c0 = await call("camera.get");
	const names = await ev("androidEmu.describe().filter((m) => m.name.startsWith('camera.')).map((m) => m.name).sort().join(',')");
	step("zero getUserMedia at load/ready, source=mock, camera.get/set/source registered",
		spyAtLoad.gumCalls === 0 && spyAtReady.gumCalls === 0 && c0.source === "mock" && c0.scene === "pattern" && names === "camera.get,camera.set,camera.source",
		{ spyAtLoad, spyAtReady, source: c0.source, scene: c0.scene, names });

	// 2. camera.set updates scene/color cleanly with zero getUserMedia calls
	const cRed = await call("camera.set", { scene: "solid", color: "#ff0000" });
	const cPat = await call("camera.set", { scene: "pattern" });
	const spyAfterSet = await ev("window.__camSpy");
	step("camera.set updates scene/color without asking for permissions",
		cRed.scene === "solid" && cRed.color === "#ff0000" && cPat.scene === "pattern" && spyAfterSet.gumCalls === 0,
		{ cRed: { scene: cRed.scene, color: cRed.color }, cPat: { scene: cPat.scene }, gumCalls: spyAfterSet.gumCalls });

	// 3. dumpsys media.camera sees 2 cameras in browser session
	const dump = await sh0("dumpsys media.camera 2>/dev/null | grep -E 'Number of camera devices:' | head -1", 120);
	step("Android sees 2 cameras in browser session", /Number of camera devices:\s*2/.test(dump), dump.trim());

	// 4. 0 crashes in logcat -b crash
	const crashes = Number((await sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[camera-page] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
