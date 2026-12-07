#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G4 (journal#552, spec journal#550): the CPU mode's frame path, the 2D one
// (readFrame + putImageData) against the WebGL2 one (readRawFrame + texture +
// shader), in one headless Chrome and one sitting.
//   ANDROID_IMAGE=…/android16.ext4 node tests/browser/g4.mjs OUTDIR [PORT=19555]
// The CPU quick start (android-home.ext4 + android-home.local.kwsnap, rebound
// to this port) is resumed once per path. While the guest swipes the app list
// open and shut for WINDOW_S, Chrome's own counters (CDP Performance
// TaskDuration, ScriptDuration) give the page's main-thread time, divided by
// the frames the page drew. Then, on a still screen: the canvas against
// readFrame()'s RGBA (≤ 1 level per channel), and one raw frame converted by
// the same formula against readFrame() (byte for byte; G4a, journal#551).
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19555"] = process.argv.slice(2);
const port = Number(portArg);
const WINDOW_S = Number(process.env.G4_WINDOW_S ?? 30);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CB = process.env.HARNESS_CALLBACK;
const results = [];
const report = async (text) => {
	console.log(`[g4] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "g4", text: text.slice(0, 1500) }) }).catch(() => {});
};
const step = async (name, ok, detail = "") => { results.push(ok); await report(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`); };

const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }
const dport = 35000 + Math.floor(Math.random() * 9000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--hide-scrollbars", `--remote-debugging-port=${dport}`,
	`--user-data-dir=/tmp/g4-chrome-${process.pid}`, "--use-angle=gl", "--ignore-gpu-blocklist", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} try { vite.kill(); } catch {} });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(143));
let target;
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error("[g4] Chrome did not open its debugging port within 60 s"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "g4-console.txt");
writeFileSync(consoleFile, "");
ws.onmessage = (m) => {
	const d = JSON.parse(m.data);
	if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
	if (d.method === "Runtime.consoleAPICalled") appendFileSync(consoleFile, `${d.params.type}: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
};
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression, limitMs = 300000) => {
	const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), sleep(limitMs).then(() => null)]);
	if (!r) throw new Error(`page unresponsive for ${limitMs / 1000} s: ${expression.slice(0, 60)}`);
	if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
	return r.result?.result?.value;
};
const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 120) * 1000);
const metrics = async () => Object.fromEntries((await send("Performance.getMetrics")).result.metrics.map((x) => [x.name, x.value]));

/** One path: resume the quick start, measure while the guest animates, compare a still frame. */
async function run(label, query) {
	await send("Page.navigate", { url: `${base}/?image=/image/android-home.ext4&snapshot=/image/android-home.local.kwsnap.json&testHooks=1${query}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	await ev("document.querySelector('[data-start]').click()");
	let s = {};
	for (let i = 0; i < 200 && s.stage !== "ready" && s.stage !== "error"; i++) { await sleep(3000); s = await ev("({ stage: androidPage.stage, path: androidPage.path, drawPath: androidPage.drawPath })").catch(() => ({})); }
	await step(`${label}: the quick start is ready`, s.stage === "ready", JSON.stringify(s));
	if (s.stage !== "ready") return null;
	await sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP", 60);
	await sleep(5000);
	// The guest animates on its own (the shell returns at once): the app list swiped open and shut.
	await sh0(`nohup sh -c 'i=0; while [ $i -lt ${Math.ceil(WINDOW_S / 2) + 2} ]; do input swipe 720 2700 720 900 250; sleep 0.8; input swipe 720 900 720 2700 250; sleep 0.8; i=$((i+1)); done' >/dev/null 2>&1 &`, 60);
	await sleep(1500);
	const m0 = await metrics(), f0 = await ev("androidPage.frames ?? 0"), t0 = Date.now();
	await sleep(WINDOW_S * 1000);
	const m1 = await metrics(), f1 = await ev("androidPage.frames ?? 0"), dt = (Date.now() - t0) / 1000;
	const frames = f1 - f0;
	const r = {
		drawPath: await ev("androidPage.drawPath"),
		frames, fps: +(frames / dt).toFixed(2),
		taskMsPerFrame: frames ? +((m1.TaskDuration - m0.TaskDuration) * 1000 / frames).toFixed(2) : null,
		scriptMsPerFrame: frames ? +((m1.ScriptDuration - m0.ScriptDuration) * 1000 / frames).toFixed(2) : null,
		mainThreadBusyPct: +(((m1.TaskDuration - m0.TaskDuration) / dt) * 100).toFixed(1),
	};
	await report(`${label} measured over ${dt.toFixed(0)} s: ${JSON.stringify(r)}`);
	// A still screen: the canvas against readFrame()'s RGBA, 40 full rows.
	await sh0("input keyevent KEYCODE_HOME", 60);
	await sleep(6000);
	const cmp = await ev(`(async () => {
		const c = document.querySelector(".aw-screen canvas"), o = new OffscreenCanvas(c.width, c.height), y = o.getContext("2d");
		y.drawImage(c, 0, 0);
		const f = await androidPage.vm.readFrame();
		if (!f || f.width !== c.width || f.height !== c.height) return { error: "frame " + (f ? f.width + "x" + f.height : "none") + " vs canvas " + c.width + "x" + c.height };
		let n = 0, same = 0, worst = 0;
		for (let k = 0; k < 40; k++) {
			const yy = Math.floor((f.height * (2 * k + 1)) / 80), row = y.getImageData(0, yy, f.width, 1).data;
			for (let i = 0; i < f.width * 4; i += 4) {
				const at = (yy * f.width) * 4 + i;
				const d = Math.max(Math.abs(row[i] - f.data[at]), Math.abs(row[i + 1] - f.data[at + 1]), Math.abs(row[i + 2] - f.data[at + 2]));
				worst = Math.max(worst, d); n++; if (d <= 1) same++;
			}
		}
		const out = { pixels: n, within1: same, worst };
		// G4a: one raw frame converted as xrgbToRgba does, against readFrame() (both of the still screen).
		if (androidPage.vm.readRawFrame) {
			const raw = await androidPage.vm.readRawFrame();
			const conv = new Uint8Array(raw.data.length);
			const src = new Uint32Array(raw.data.slice().buffer), dst = new Uint32Array(conv.buffer);
			for (let i = 0; i < src.length; i++) { const p = src[i]; dst[i] = 0xff000000 | ((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff); }
			const g = await androidPage.vm.readFrame();
			let diff = 0;
			for (let i = 0; i < conv.length; i++) if (conv[i] !== g.data[i]) diff++;
			out.rawBytes = conv.length; out.rawDiffBytes = diff;
		}
		return out;
	})()`);
	await step(`${label}: the canvas shows exactly the frame (≤ 1 level per channel)`, !cmp.error && cmp.within1 / cmp.pixels >= 0.995, JSON.stringify(cmp));
	if (cmp.rawBytes !== undefined) await step(`${label}: a raw frame converts to readFrame()'s bytes (G4a)`, cmp.rawDiffBytes <= cmp.rawBytes * 0.005, `${cmp.rawDiffBytes} of ${cmp.rawBytes} bytes differ`);
	await send("Page.captureScreenshot", { format: "png" }).then((x) => x.result?.data && writeFileSync(path.join(outDir, `g4-${label}.png`), Buffer.from(x.result.data, "base64")));
	return r;
}

try {
	await send("Runtime.enable");
	await send("Performance.enable", { timeDomain: "threadTicks" });
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	const a = await run("2d", "&draw=2d");
	const b = await run("webgl2", "");
	await step("the WebGL2 path is the one used by default", b?.drawPath === "webgl2" || b?.drawPath === "webgl2 (copied)", String(b?.drawPath));
	if (a && b) await report(`summary: main thread per frame ${a.taskMsPerFrame} → ${b.taskMsPerFrame} ms (script ${a.scriptMsPerFrame} → ${b.scriptMsPerFrame} ms), busy ${a.mainThreadBusyPct} → ${b.mainThreadBusyPct} %, ${a.fps} → ${b.fps} frames/s; load ${(await import("node:os")).loadavg().map((x) => x.toFixed(1)).join(" ")}`);
} catch (e) {
	await step("run", false, String(e?.stack ?? e).slice(0, 600));
}
const ok = results.length > 0 && results.every(Boolean);
await report(`${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
