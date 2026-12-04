#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G1 (journal#441, docs/GPU.md): does Android 16 boot and draw on unkernel's
// virtio-gpu + virglrenderer on WebGL2 (redroid host GPU mode)?
//   G1_GPU=real|swiftshader|cpu node tests/browser/g1.mjs OUTDIR [PORT=19557]
// Starts the dev server (web/vite.config.mjs, the preset image) and a
// headless Chrome with flags for the real GPU (ANGLE on GL; journal#446) or
// SwiftShader, opens /?gpu=virgl (cpu: the plain cold boot, for comparison),
// boots cold, then records the guest's graphics stack, a screen check and
// 3 cold opens of Settings. The page console goes to OUTDIR/g1-<mode>-console.txt.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19557"] = process.argv.slice(2);
const MODE = process.env.G1_GPU ?? "real";
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CB = process.env.HARNESS_CALLBACK;
const consoleFile = path.join(outDir, `g1-${MODE}-console.txt`);
writeFileSync(consoleFile, "");
const results = [];
const report = async (text) => {
	console.log(`[g1] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "g1", text: `${MODE}: ${text}`.slice(0, 1500) }) }).catch(() => {});
};
const step = async (name, ok, detail = "") => { results.push(ok); await report(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`); };

const FLAGS = {
	real: ["--use-angle=gl", "--ignore-gpu-blocklist"],
	swiftshader: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
	cpu: ["--use-angle=gl", "--ignore-gpu-blocklist"],
};
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 32000 + Math.floor(Math.random() * 9000);
const profile = path.join("/tmp", `g1-chrome-${process.pid}`);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--hide-scrollbars", `--remote-debugging-port=${dport}`, `--user-data-dir=${profile}`, ...FLAGS[MODE], "about:blank"], { stdio: "ignore" });
let target;
for (let i = 0; i < 100 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
	const d = JSON.parse(m.data);
	if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
	if (d.method === "Runtime.consoleAPICalled") appendFileSync(consoleFile, `${d.params.type}: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
	if (d.method === "Runtime.exceptionThrown") appendFileSync(consoleFile, `EXCEPTION: ${d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text}\n`);
};
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
// A page that stops answering is paused through the debugger and its stack
// saved (journal#471: run 2 hung with no message).
let dumped = false;
async function dumpStack(why) {
	if (dumped) return;
	dumped = true;
	await send("Debugger.enable");
	const paused = new Promise((r) => { const prev = ws.onmessage; ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === "Debugger.paused") { ws.onmessage = prev; r(d.params); } else prev(m); }; });
	await send("Debugger.pause");
	const p = await Promise.race([paused, sleep(30000).then(() => null)]);
	const stack = p ? p.callFrames.map((f) => `${f.functionName || "(anon)"} ${f.url.replace(/^.*\//, "")}:${f.location.lineNumber + 1}`).join("\n") : "no pause within 30 s (the page's thread does not run JS?)";
	appendFileSync(consoleFile, `\n--- page unresponsive (${why}): main-thread stack ---\n${stack}\n`);
	await report(`page unresponsive (${why}); stack: ${stack.split("\n").slice(0, 6).join(" ← ")}`);
	await send("Debugger.resume").catch(() => {});
}
const ev = async (expression) => {
	const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
		sleep(120000).then(() => null)]);
	if (!r) { await dumpStack(`no answer in 120 s to ${expression.slice(0, 60)}`); throw new Error("page unresponsive"); }
	if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
	return r.result?.result?.value;
};
const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`);
const luma = () => ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = c.getContext("2d"), w = c.width, h = c.height; let s = 0, n = 0; const seen = new Set();
	for (let y = h * 0.1; y < h * 0.9; y += h / 40) { const d = x.getImageData(0, Math.floor(y), w, 1).data; for (let i = 0; i < d.length; i += 4 * 37) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; seen.add(d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3); } } return { luma: Math.round(s / n), colours: seen.size }; })()`);

// A stop (SIGTERM/SIGINT) still closes Chrome and the dev server.
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { chrome.kill(); vite.kill(); } catch {} process.exit(143); });
const t0 = Date.now();
try {
	await send("Runtime.enable");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	await send("Page.navigate", { url: `${base}/?${MODE === "cpu" ? "" : "gpu=virgl"}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const webgl = await ev(`(() => { const g = document.createElement("canvas").getContext("webgl2"); if (!g) return "none"; const e = g.getExtension("WEBGL_debug_renderer_info"); return g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER); })()`);
	await report(`page's WebGL2: ${webgl}`);
	await ev("document.querySelector('[data-start]').click()");
	let s = {}, last = "";
	for (let i = 0; i < 2400 && s.stage !== "ready" && s.stage !== "error"; i++) {
		await sleep(3000);
		s = await ev(`({ stage: androidPage.stage, error: androidPage.error ?? null, step: androidPage.progress?.snapshot?.().step ?? "", gpu: androidPage.router ? null : undefined })`).catch(() => ({}));
		if (s.step && s.step !== last) { last = s.step; await report(`${Math.round((Date.now() - t0) / 1000)} s: ${s.step}`); }
	}
	await step("Android boots to ready", s.stage === "ready", `${s.stage}${s.error ? `, ${s.error}` : ""} after ${Math.round((Date.now() - t0) / 1000)} s`);
	if (s.stage === "ready") {
		await sleep(15000); // let the launcher's checks finish: their output must not mix in
		const stack = await sh0("echo egl=$(getprop ro.hardware.egl) gralloc=$(getprop ro.hardware.gralloc) mode=$(getprop ro.boot.redroid_gpu_mode) size=$(getprop ro.boot.redroid_width)x$(getprop ro.boot.redroid_height); wm size; dumpsys SurfaceFlinger 2>/dev/null | grep -m4 -E '^GLES|^EGL|GL_VERSION|OpenGL ES'", 600);
		await step("the guest's graphics stack", true, stack.trim().replace(/\s+/g, " ").slice(0, 900));
		await sleep(5000);
		// The page shows nothing in GPU mode yet (redroid's HWC is a dummy,
		// journal#450): Android's own screenshot judges the screen.
		const shot = await sh0("input keyevent KEYCODE_WAKEUP; sleep 2; screencap -p /data/local/tmp/g1.png; stat -c %s /data/local/tmp/g1.png", 300);
		const bytes = Number(shot.trim().split(/\s+/).pop());
		const sc = await luma();
		await step("Android's screenshot shows a screen", bytes > 30000, `screencap PNG ${bytes} B`);
		// G5 (journal#466): with hwcomposer.kwdrm the page shows the GPU frame too.
		let pc = sc;
		for (let i = 0; i < 20 && (pc.luma <= 20 || pc.colours < 40); i++) { await sleep(1500); pc = await luma(); }
		await step("the page canvas shows the phone", pc.luma > 20 && pc.colours >= 40, JSON.stringify(pc));
		await send("Page.captureScreenshot", { format: "png" }).then((r) => r.result?.data && writeFileSync(path.join(outDir, `g1-${MODE}-page.png`), Buffer.from(r.result.data, "base64")));
		const times = [];
		for (let i = 1; i <= 3; i++) {
			await sh0("input keyevent KEYCODE_WAKEUP; am force-stop com.android.settings", 120);
			await sleep(4000);
			const o = await sh0("am start -W -n com.android.settings/.Settings 2>&1", 900);
			times.push(Number(o.match(/TotalTime: (\d+)/)?.[1] ?? NaN));
			await sh0("input keyevent KEYCODE_HOME", 60);
			await sleep(5000);
		}
		const after = await luma();
		await step("Settings opens (3 cold opens)", times.every((x) => x > 0), `${times.join(" / ")} ms; screen ${JSON.stringify(after)}`);
		const crash = (await sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).trim();
		const heads = crash === "0" ? "" : (await sh0("logcat -b crash -d 2>/dev/null | grep -E 'Process:|Cmdline:|Abort message|FATAL EXCEPTION' | head -12", 120)).trim().replace(/\s+/g, " ");
		await step("no crashes", crash === "0", `logcat -b crash: ${crash}${heads ? `; ${heads.slice(0, 600)}` : ""}`);
	} else {
		const tail = await ev("androidPage.log.slice(-40).join('').slice(-3000)").catch(() => "");
		appendFileSync(consoleFile, `\n--- guest console tail ---\n${tail}\n`);
	}
} catch (e) {
	await step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	ws.close(); chrome.kill(); vite.kill();
}
const ok = results.length > 0 && results.every(Boolean);
await report(`${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length}), total ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(ok ? 0 : 1);
