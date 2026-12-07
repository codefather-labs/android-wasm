#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G1 (journal#441, docs/GPU.md): does Android 16 boot and draw on unkernel's
// virtio-gpu + virglrenderer on WebGL2 (redroid host GPU mode)?
//   G1_GPU=real|swiftshader|cpu [G1_HWC=kwdrm] node tests/browser/g1.mjs OUTDIR [PORT=19557]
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
const HWC = process.env.G1_HWC ?? ""; // "kwdrm": our composer (journal#466), needs an image with the module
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
// G1_BASE=https://…: a deployed site instead of the dev server (G5d, journal#467): no
// vite; the GPU start is chosen on the start screen as a visitor does (gpuChoice).
const LIVE = process.env.G1_BASE?.replace(/\/$/, "");
const vite = LIVE ? { kill() {} } : spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr?.on("data", (b) => process.stderr.write(b));
const base = LIVE ?? `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 32000 + Math.floor(Math.random() * 9000);
const profile = path.join("/tmp", `g1-chrome-${process.pid}`);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--hide-scrollbars", `--remote-debugging-port=${dport}`, `--user-data-dir=${profile}`, ...FLAGS[MODE], "about:blank"], { stdio: "ignore" });
// Whatever ends this process (a crash included) ends its browser and dev server too: an
// orphaned vite keeps the port, and the next run then talks to it (journal#508).
process.on("exit", () => { try { chrome.kill(); } catch {} try { vite.kill(); } catch {} });
let target;
// Up to 60 s: on a loaded host Chrome can take over 15 s to open its port (journal#508).
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error(`[g1] Chrome did not open its debugging port ${dport} within 60 s`); process.exit(2); }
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
	const paused = new Promise((r) => { const prev = ws.onmessage; ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === "Debugger.paused") { ws.onmessage = prev; r(d.params); } else prev(m); }; });
	send("Debugger.pause"); // its answer may not come: the event says it paused
	const p = await Promise.race([paused, sleep(30000).then(() => null)]);
	const stack = p ? p.callFrames.map((f) => `${f.functionName || "(anon)"} ${f.url.replace(/^.*\//, "")}:${f.location.lineNumber + 1}`).join("\n") : "no pause within 30 s (the page's thread does not run JS?)";
	appendFileSync(consoleFile, `\n--- page unresponsive (${why}): main-thread stack ---\n${stack}\n`);
	await report(`page unresponsive (${why}); stack: ${stack.split("\n").slice(0, 6).join(" ← ")}`);
	await send("Debugger.resume").catch(() => {});
}
// limitMs: how long the page may take to answer; a shell call may take its own timeout (sh0).
const ev = async (expression, limitMs = 120000) => {
	const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }),
		sleep(limitMs).then(() => null)]);
	if (!r) { await dumpStack(`no answer in ${limitMs / 1000} s to ${expression.slice(0, 60)}`); throw new Error("page unresponsive"); }
	if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
	return r.result?.result?.value;
};
const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 120) * 1000);
const luma = () => ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = (() => { const o = new OffscreenCanvas(c.width, c.height), y = o.getContext("2d"); y.drawImage(c, 0, 0); return y; })(), w = c.width, h = c.height; let s = 0, n = 0; const seen = new Set();
	for (let y = h * 0.1; y < h * 0.9; y += h / 40) { const d = x.getImageData(0, Math.floor(y), w, 1).data; for (let i = 0; i < d.length; i += 4 * 37) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; seen.add(d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3); } } return { luma: Math.round(s / n), colours: seen.size }; })()`);

// A stop (SIGTERM/SIGINT) still closes Chrome and the dev server.
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { chrome.kill(); vite.kill(); } catch {} process.exit(143); });
const t0 = Date.now();
try {
	await send("Runtime.enable");
	await send("Debugger.enable"); // now: a page that hangs later no longer answers it (journal#473)
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	await send("Page.navigate", { url: LIVE ? `${base}/` : `${base}/?${MODE === "cpu" ? "" : "gpu=virgl"}${HWC ? `&gpuHwc=${HWC}` : ""}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	if (LIVE && MODE !== "cpu") {
		const chosen = await ev(`(() => { const b = document.querySelector('[data-run="gpu"]'); if (!b || b.closest("[hidden]")) return "no GPU choice shown"; b.click(); return b.getAttribute("aria-checked") + " " + (b.title || ""); })()`);
		await step("the site offers GPU and it is chosen", /^true/.test(chosen), chosen);
	}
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
	// G6: which way it started (a GPU snapshot or a cold boot) and why, if it fell back.
	await report(`start path: ${JSON.stringify(await ev("({ path: androidPage.path ?? null, drawPath: androidPage.drawPath ?? null, readyBy: androidPage.readyBy ?? null, restoreError: androidPage.restoreError ?? null, snapshotBytes: androidPage.snapshotBytes ?? null })").catch(() => null))}`);
	if (s.stage === "ready") {
		await sleep(15000); // let the launcher's checks finish: their output must not mix in
		const stack = await sh0("echo egl=$(getprop ro.hardware.egl) gralloc=$(getprop ro.hardware.gralloc) mode=$(getprop ro.boot.redroid_gpu_mode) size=$(getprop ro.boot.redroid_width)x$(getprop ro.boot.redroid_height); wm size; dumpsys SurfaceFlinger 2>/dev/null | grep -m4 -E '^GLES|^EGL|GL_VERSION|OpenGL ES'", 600);
		await step("the guest's graphics stack", true, stack.trim().replace(/\s+/g, " ").slice(0, 900));
		await sleep(5000);
		if (HWC) {
			// journal#476: the picture after a sleep and a wake. Samples once a second:
			// Android's wakefulness, the page canvas, the renderer's presents.
			const samples = [];
			const sample = async (tag) => {
				const w = (await sh0("dumpsys power 2>/dev/null | grep mWakefulness= | head -1", 60).catch(() => "?")).trim().replace("mWakefulness=", "");
				const l = await luma(), g = await ev("androidPage.gpuStats ? { presents: androidPage.gpuStats.presents, errors: androidPage.gpuStats.errors } : null");
				const line = `${tag} t=${Math.round((Date.now() - t0) / 1000)} wake=${w} luma=${l.luma} colours=${l.colours} gpu=${JSON.stringify(g)} frames=${await ev("androidPage.frames")}`;
				samples.push({ tag, wake: w, ...l });
				console.log(`[g1] wake: ${line}`);
				appendFileSync(path.join(outDir, `g5-wake.log`), line + "\n");
			};
			await sample("awake-before");
			await sh0("input keyevent KEYCODE_SLEEP", 60);
			for (let i = 0; i < 8; i++) { await sleep(1000); await sample("sleep"); }
			await sh0("input keyevent KEYCODE_WAKEUP", 60);
			for (let i = 0; i < 10; i++) { await sleep(1000); await sample("wake"); }
			appendFileSync(path.join(outDir, `g5-wake.log`), "--- logcat kwdrm / power ---\n" + (await sh0("logcat -d 2>/dev/null | grep -iE 'kwdrm|hwcomposer|setPowerMode|DisplayPowerController.*(on|off)' | tail -40", 600).catch((e) => String(e))) + "\n"); // long under load: a timed-out call's late output would land in the next call (run 11)
			// Judged by Android's own power state: black while it sleeps, the phone once it is awake
			// (the preset's 60 s screen-off timeout ends any later sample, journal#478).
			const asleep = samples.filter((x) => x.tag === "sleep" && x.wake === "Asleep"), awake = samples.filter((x) => x.tag === "wake" && x.wake === "Awake");
			const ok = asleep.length > 0 && asleep.every((x) => x.luma === 0) && awake.length > 0 && awake.at(-1).luma > 20 && awake.at(-1).colours >= 40;
			await step("the page follows Android's screen: black asleep, the phone after a wake", ok, `asleep ${asleep.length} (luma ${[...new Set(asleep.map((x) => x.luma))]}), awake ${awake.length} (last ${JSON.stringify(awake.at(-1) ?? null)})`);
		}
		// The checks below must not run into the preset's 60 s screen-off timeout (journal#478). `svc power
		// stayon` only holds while plugged in, which the preset's battery is not (run 10): raise the timeout
		// itself (the browser disk is an in-memory overlay, nothing persists) and wake.
		const batt = (await sh0("dumpsys battery 2>/dev/null | grep -E 'powered|status:' | tr '\\n' ' '", 60).catch(() => "")).trim();
		await sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP", 60);
		await report(`screen kept on for the checks: screen_off_timeout 30 min (battery: ${batt})`);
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
		if (HWC) {
			// G5b protocol (journal#466): our composer is the one SurfaceFlinger uses.
			const comp = (await sh0("for p in $(pidof android.hardware.graphics.composer@2.1-service); do grep -m1 -o 'hwcomposer\\.[a-z0-9_]*\\.so' /proc/$p/maps; done; dumpsys SurfaceFlinger 2>/dev/null | grep -c kwdrm", 300)).trim().split(/\s+/);
			await step("the composer service runs hwcomposer.kwdrm", comp[0] === "hwcomposer.kwdrm.so", comp.join(" "));
			// vsync: the display's refresh period as SurfaceFlinger has it (first line of --latency, ns).
			const period = Number((await sh0("dumpsys SurfaceFlinger --latency 2>/dev/null | head -1", 120)).trim().split(/\s+/)[0]);
			await step("vsync near 60 Hz", period > 16.0e6 && period < 17.4e6, `${period} ns = ${(1e9 / period).toFixed(2)} Hz`);
			// The canvas against Android's own screenshot of the same (still) screen: 20 full rows.
			const ROWS = 20;
			const tCap = Date.now();
			const raw = await sh0(`screencap > /data/local/tmp/g5.raw; sz=$(stat -c %s /data/local/tmp/g5.raw); echo SZ=$sz; echo B64; ( W=$(dd if=/data/local/tmp/g5.raw bs=4 count=1 2>/dev/null | od -An -tu4 | tr -d ' '); H=$(dd if=/data/local/tmp/g5.raw bs=4 skip=1 count=1 2>/dev/null | od -An -tu4 | tr -d ' '); F=$(dd if=/data/local/tmp/g5.raw bs=4 skip=2 count=1 2>/dev/null | od -An -tu4 | tr -d ' '); HDR=$((sz - W*H*4)); echo W=$W H=$H F=$F HDR=$HDR; for k in $(seq 0 ${ROWS - 1}); do y=$(( (H * (2*k+1)) / (2*${ROWS}) )); tail -c +$((HDR + y*W*4 + 1)) /data/local/tmp/g5.raw | head -c $((W*4)); done | base64 -w0 ); echo; echo END; rm -f /data/local/tmp/g5.raw`, 900);
			const meta = Object.fromEntries([...raw.matchAll(/\b(W|H|F|HDR)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
			const b64 = (raw.split("B64")[1] ?? "").replace(/W=\d+ H=\d+ F=\d+ HDR=\d+/, "").split("END")[0].replace(/\s+/g, "");
			const rows = await ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = (() => { const o = new OffscreenCanvas(c.width, c.height), y = o.getContext("2d"); y.drawImage(c, 0, 0); return y; })(), H = c.height, out = []; for (let k = 0; k < ${ROWS}; k++) { const y = Math.floor((H * (2 * k + 1)) / (2 * ${ROWS})); out.push(Array.from(x.getImageData(0, y, c.width, 1).data)); } return out; })()`);
			const a = Buffer.from(b64, "base64");
			let same = 0, n = 0;
			const bgr = meta.F === 5; // HAL_PIXEL_FORMAT_BGRA_8888; 1 is RGBA_8888
			for (let k = 0; k < ROWS && (k + 1) * meta.W * 4 <= a.length; k++) {
				const r = rows[k];
				for (let i = 0; i < meta.W; i++) {
					const o = (k * meta.W + i) * 4, R = a[o + (bgr ? 2 : 0)], G = a[o + 1], B = a[o + (bgr ? 0 : 2)];
					const p = i * 4;
					n++;
					if (Math.abs(R - r[p]) <= 8 && Math.abs(G - r[p + 1]) <= 8 && Math.abs(B - r[p + 2]) <= 8) same++;
				}
			}
			const share = n ? same / n : 0;
			if (share < 0.95) {
				// What each side holds: mean colour per row, a few raw pixels, and the canvas again.
				const mean = (get) => Array.from({ length: ROWS }, (_, k) => { let r = 0, g = 0, b = 0; for (let i = 0; i < meta.W; i++) { const [R, G, B] = get(k, i); r += R; g += G; b += B; } return [r, g, b].map((v) => Math.round(v / meta.W)); });
				const capPx = (k, i) => { const o = (k * meta.W + i) * 4; return [a[o + (bgr ? 2 : 0)], a[o + 1], a[o + (bgr ? 0 : 2)]]; };
				const pagePx = (k, i) => rows[k].slice(i * 4, i * 4 + 3);
				const again = await luma();
				const diag = { capSeconds: (Date.now() - tCap) / 1000, meta, b64Chars: b64.length, capMeans: mean(capPx), pageMeans: mean(pagePx), pairs: [0, 360, 720, 1080, 1439].map((i) => ({ i, cap: capPx(10, i), page: pagePx(10, i) })), canvasAfter: again, head: raw.slice(0, 300) };
				appendFileSync(path.join(outDir, "g5-pixels-diag.json"), JSON.stringify(diag) + "\n");
				await report(`pixel diag: cap ${diag.capSeconds}s; row10 cap/page ${JSON.stringify(diag.pairs.slice(0, 3))}; canvas after ${JSON.stringify(again)}`);
			}
			await step("the page canvas matches Android's screencap", n >= meta.W * ROWS * 0.9 && share >= 0.95, `${(share * 100).toFixed(2)}% of ${n} pixels within ±8 (screencap ${meta.W}x${meta.H} format ${meta.F}, header ${meta.HDR} B, ${a.length} B of rows)`);
			// The rows came back through the shell as one long line: the next command must still answer cleanly.
			const echo = (await sh0("echo shell-ok", 60).catch((e) => String(e))).trim();
			if (echo !== "shell-ok") await report(`after the pixel rows the shell answered: ${JSON.stringify(echo.slice(0, 200))}`);
		}
		await send("Page.captureScreenshot", { format: "png" }).then((r) => r.result?.data && writeFileSync(path.join(outDir, `g1-${MODE}-page.png`), Buffer.from(r.result.data, "base64")));
		const times = [];
		for (let i = 1; i <= 3; i++) {
			await sh0("input keyevent KEYCODE_WAKEUP; am force-stop com.android.settings", 120);
			await sleep(4000);
			const o = await sh0("am start -W -n com.android.settings/.Settings 2>&1", 900);
			// TotalTime is missing when Android cannot classify the launch (LaunchState UNKNOWN: .Settings
			// forwards to SettingsHomepageActivity); then a launch with Status ok counts by its WaitTime.
			times.push(Number(o.match(/TotalTime: (\d+)/)?.[1] ?? (/Status: ok/.test(o) ? o.match(/WaitTime: (\d+)/)?.[1] : undefined) ?? NaN));
			if (!/TotalTime: \d+/.test(o)) await report(`Settings open ${i}: no TotalTime; am said: ${o.trim().replace(/\s+/g, " ").slice(0, 600)}`);
			await sh0("input keyevent KEYCODE_HOME", 60);
			await sleep(5000);
		}
		const after = await luma();
		// journal#487: the renderer's own counters after the opens (GpuRenderer.stats via page.gpuStats).
		const gs = await ev("androidPage.gpuStats ? JSON.stringify({ presents: androidPage.gpuStats.presents, commands: androidPage.gpuStats.commands, fenced: androidPage.gpuStats.fenced, parks: androidPage.gpuStats.parks, parkedMs: Math.round(androidPage.gpuStats.parkedMs), reads: androidPage.gpuStats.reads, errors: androidPage.gpuStats.errors }) : null").catch(() => null);
		await report(`gpu stats after the opens: ${gs} (hwc ${HWC || "redroid"}, load ${(await import("node:os")).loadavg().map((x) => x.toFixed(1)).join(" ")})`);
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
