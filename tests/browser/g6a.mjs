#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G6a (journal#517): the spike for a GPU quick start, way D of journal#515.
//   node tests/browser/g6a.mjs OUTDIR [PORT=19559]
// 1. Save: a GPU boot (kwdrm, ANDROID_IMAGE) in headless Chrome on the real
//    GPU with the disk's overlay in IndexedDB (?diskPersist), to ready; then
//    Android's graphics are stopped (GRAPHICS_STOP), the machine snapshotted
//    (refused while 3D state exists: retried), and the snapshot and the
//    overlay's blocks uploaded to the dev server (/__upload).
// 2. Host: the blocks applied to a copy of the image (scripts/overlay-apply.mjs),
//    the snapshot rebound to it (scripts/snapshot-rebind.mjs), its meta marked
//    graphics "stopped".
// 3. Restore: a fresh Chrome profile restores it through the embed's snapshot
//    path; the embed starts the graphics again and waits for the launcher.
//    Times, sizes and the picture are recorded against the cold boot of step 1.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19559"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const image = path.resolve(process.env.ANDROID_IMAGE ?? path.join(homedir(), "Documents/projects/android-wasm-work/android16-g5c.ext4"));
const work = path.dirname(image);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CB = process.env.HARNESS_CALLBACK;
const DROP = process.env.G6A_DROP_CACHES === "1";
const WISP_Q = process.env.G6A_WISP ? `&wisp=${encodeURIComponent(process.env.G6A_WISP)}` : "";
const WARM_CHROMIUM = process.env.G6A_WARM_CHROMIUM === "1";
const WARM_CHROMIUM_URL = process.env.G6A_WARM_CHROMIUM_URL || "https://codefather.dev/";
const results = [];
const report = async (text) => {
	console.log(`[g6a] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "g6a", text: text.slice(0, 1500) }) }).catch(() => {});
};
const step = async (name, ok, detail = "") => { results.push(ok); await report(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`); };
const t0 = Date.now();
const secs = (from = t0) => Math.round((Date.now() - from) / 1000);
const names = { snap: "g6a.kwsnap", blocks: "g6a-blocks.bin", disk: "android-gpu-home-g6a.ext4", rebound: "g6a-rebound.kwsnap" };
// G6A_REUSE=1: keep the last run's saved files and redo only the restore (step 3).
const REUSE = process.env.G6A_REUSE === "1" && existsSync(path.join(work, `${names.rebound}.json`));
if (!REUSE) for (const n of [names.snap, names.blocks, names.disk, names.rebound, `${names.rebound}.gz`, `${names.rebound}.json`, `${names.disk}.preset.json`]) rmSync(path.join(work, n), { force: true });

const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_IMAGE: image, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }
const browsers = new Set();
process.on("exit", () => { for (const b of browsers) try { b.kill(); } catch {} try { vite.kill(); } catch {} });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(143));

/** A headless Chrome on the real GPU with a fresh profile, and a CDP session on its page. */
async function browser(name) {
	const dport = 34000 + Math.floor(Math.random() * 9000);
	const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--hide-scrollbars", `--remote-debugging-port=${dport}`,
		`--user-data-dir=/tmp/g6a-chrome-${process.pid}-${name}`, "--use-angle=gl", "--ignore-gpu-blocklist", "about:blank"], { stdio: "ignore" });
	browsers.add(chrome);
	let target;
	for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
	if (!target) throw new Error(`Chrome did not open its debugging port ${dport} within 60 s`);
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r) => (ws.onopen = r));
	let seq = 0;
	const pending = new Map();
	const consoleFile = path.join(outDir, `g6a-${name}-console.txt`);
	writeFileSync(consoleFile, "");
	ws.onmessage = (m) => {
		const d = JSON.parse(m.data);
		if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
		if (d.method === "Runtime.consoleAPICalled") appendFileSync(consoleFile, `${d.params.type}: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
		if (d.method === "Runtime.exceptionThrown") appendFileSync(consoleFile, `EXCEPTION: ${d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text}\n`);
	};
	const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
	const ev = async (expression, limitMs = 120000) => {
		const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), sleep(limitMs).then(() => null)]);
		if (!r) throw new Error(`page unresponsive for ${limitMs / 1000} s: ${expression.slice(0, 60)}`);
		if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
		return r.result?.result?.value;
	};
	const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 120) * 1000);
	await send("Runtime.enable");
	await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	return { ev, sh0, send, close: () => { ws.close(); chrome.kill(); browsers.delete(chrome); } };
}

/** Start and wait for ready, reporting the boot's steps; returns seconds and the page's state. */
async function startAndWait(b, label, limitS = 3000) {
	for (let i = 0; i < 100 && !(await b.ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const ts = Date.now();
	await b.ev("document.querySelector('[data-start]').click()");
	let s = {}, last = "";
	for (let i = 0; i < limitS / 3 && s.stage !== "ready" && s.stage !== "error"; i++) {
		await sleep(3000);
		s = await b.ev(`({ stage: androidPage.stage, error: androidPage.error ?? null, step: androidPage.progress?.snapshot?.().step ?? "", path: androidPage.path ?? null, readyBy: androidPage.readyBy ?? null, restoreError: androidPage.restoreError ?? null, bytes: androidPage.snapshotBytes ?? null })`).catch(() => ({}));
		if (s.step && s.step !== last) { last = s.step; await report(`${label} ${secs(ts)} s: ${s.step}`); }
	}
	return { seconds: (Date.now() - ts) / 1000, state: s };
}

const luma = (b) => b.ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = (() => { const o = new OffscreenCanvas(c.width, c.height), y = o.getContext("2d"); y.drawImage(c, 0, 0); return y; })(), w = c.width, h = c.height; let s = 0, n = 0; const seen = new Set();
	for (let y = h * 0.1; y < h * 0.9; y += h / 40) { const d = x.getImageData(0, Math.floor(y), w, 1).data; for (let i = 0; i < d.length; i += 4 * 37) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; seen.add(d[i] >> 3 << 10 | d[i + 1] >> 3 << 5 | d[i + 2] >> 3); } } return { luma: Math.round(s / n), colours: seen.size }; })()`);

try {
	let cold = { seconds: Number(process.env.G6A_COLD_S ?? NaN) }, meta, ap = { bytes: NaN };
	if (!REUSE) {
	// --- 1. Save ----------------------------------------------------------------
	const a = await browser("save");
	await a.send("Page.navigate", { url: `${base}/?gpu=virgl&gpuHwc=kwdrm&diskPersist=g6a&testHooks=1${WISP_Q}` });
	cold = await startAndWait(a, "cold");
	await step("the GPU cold boot reaches ready", cold.state.stage === "ready", `${cold.seconds.toFixed(0)} s, ${JSON.stringify(cold.state).slice(0, 200)}`);
	if (cold.state.stage !== "ready") throw new Error("no ready machine to save");
	if (WARM_CHROMIUM) {
		await report(`warming Chromium on GPU boot with ${WARM_CHROMIUM_URL}`);
		await a.sh0("pm grant org.chromium.chrome android.permission.POST_NOTIFICATIONS 2>/dev/null || true", 30);
		await a.sh0("cmd wifi set-wifi-enabled enabled 2>/dev/null || svc wifi enable 2>/dev/null", 60);
		for (let i = 0; i < 12; i++) {
			await a.sh0("cmd wifi start-scan 2>/dev/null || true", 60);
			await sleep(2500);
			const scan = await a.sh0("cmd wifi list-scan-results 2>/dev/null", 60);
			if (scan.includes("Home-WiFi-5G")) break;
		}
		await a.sh0("cmd wifi connect-network Home-WiFi-5G open 2>&1 || true", 60);
		let wlan0 = "";
		for (let i = 0; i < 15; i++) {
			await sleep(2000);
			const ip = await a.sh0("ip -4 -o addr show wlan0 2>/dev/null", 30);
			if (/\binet\s+\d+\.\d+\.\d+\.\d+/.test(ip)) { wlan0 = ip.trim(); break; }
		}
		await a.sh0(`am start -W -a android.intent.action.VIEW -d '${WARM_CHROMIUM_URL}' >/dev/null 2>&1 || true`, 240);
		let profileFiles = 0;
		for (let i = 0; i < 30; i++) {
			await sleep(3000);
			profileFiles = Number((await a.sh0("ls -1 /data/user/0/org.chromium.chrome/app_chrome/Default 2>/dev/null | wc -l", 30)).trim()) || 0;
			if (profileFiles >= 5) break;
		}
		await sleep(15000);
		const pid = (await a.sh0("pidof org.chromium.chrome || true", 30)).trim();
		profileFiles = Number((await a.sh0("ls -1 /data/user/0/org.chromium.chrome/app_chrome/Default 2>/dev/null | wc -l", 30)).trim()) || 0;
		await a.sh0("input keyevent KEYCODE_HOME >/dev/null 2>&1 || true", 60);
		await sleep(10000);
		await report(`chromium warmed: url=${WARM_CHROMIUM_URL} pid=${pid || "none"} profileFiles=${profileFiles} wlan0=${wlan0 ? "up" : "none"}`);
	}
	await sleep(20000);
	const stopOut = await a.sh0(`${await a.ev("androidPage.graphicsStop ?? null") ?? "stop zygote; stop surfaceflinger; stop vendor.hwcomposer-2-1; stop vendor.gralloc-2-0"}; sleep 3; sync; ${DROP ? "echo 3 > /proc/sys/vm/drop_caches; " : ""}getprop init.svc.surfaceflinger; getprop init.svc.zygote; getprop init.svc.vendor.hwcomposer-2-1; getprop init.svc.vendor.gralloc-2-0`, 120);
	await report(`graphics stopped: ${stopOut.trim().replace(/\s+/g, " ")}`);
	// The snapshot is refused while 3D state is held: retry while the guest lets it go.
	const snapInfo = await a.ev(`(async () => {
		let last = "";
		for (let i = 0; i < 60; i++) {
			try {
				const s = await androidPage.vm.snapshot({ stop: true });
				globalThis.__g6aSnap = s;
				return { ok: true, tries: i + 1, cpus: s.cpus, disks: s.disks, memoryBytes: s.memory?.byteLength ?? null };
			} catch (e) { last = String(e?.message ?? e); await new Promise((r) => setTimeout(r, 2000)); }
		}
		return { ok: false, last };
	})()`, 300000);
	await step("the GPU machine can be snapshotted once its graphics are stopped", !!snapInfo?.ok, JSON.stringify(snapInfo).slice(0, 500));
	if (!snapInfo?.ok) throw new Error("no snapshot");
	// Upload the snapshot and the overlay's blocks in slices.
	const up = await a.ev(`(async () => {
		const send = async (name, bytes, offset) => { const r = await fetch("/__upload/" + name + "?offset=" + offset, { method: "POST", body: bytes }); if (!r.ok) throw new Error(name + ": HTTP " + r.status); };
		const bytes = androidPage.sdk.encodeSnapshot(globalThis.__g6aSnap);
		const SL = 64 << 20;
		for (let o = 0; o < bytes.byteLength; o += SL) await send(${JSON.stringify(names.snap)}, bytes.subarray(o, Math.min(bytes.byteLength, o + SL)), o);
		const snapBytes = bytes.byteLength;
		globalThis.__g6aSnap = null;
		// The overlay in IndexedDB (js/web/disk.ts IdbStore: "kwdisk:<name>", store "blocks", key = block index).
		const db = await new Promise((ok, no) => { const r = indexedDB.open("kwdisk:g6a"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
		const keys = await new Promise((ok, no) => { const r = db.transaction("blocks").objectStore("blocks").getAllKeys(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
		keys.sort((x, y) => x - y);
		let off = 0, zero = 0;
		const B = 4096, REC = 4 + B, BATCH = 4096;
		for (let i = 0; i < keys.length; i += BATCH) {
			const part = keys.slice(i, i + BATCH);
			const range = IDBKeyRange.bound(part[0], part[part.length - 1]);
			const [ks, vs] = await Promise.all(["getAllKeys", "getAll"].map((m) => new Promise((ok, no) => { const r = db.transaction("blocks").objectStore("blocks")[m](range); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); })));
			const buf = new Uint8Array(ks.length * REC), dv = new DataView(buf.buffer);
			ks.forEach((k, j) => { dv.setUint32(j * REC, k, true); const v = vs[j]; if (v && v.byteLength === B) buf.set(new Uint8Array(v.buffer ?? v, v.byteOffset ?? 0, B), j * REC + 4); else zero++; });
			await send(${JSON.stringify(names.blocks)}, buf, off);
			off += buf.byteLength;
		}
		const meta = await new Promise((ok) => { const r = db.transaction("meta").objectStore("meta").getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => ok(null); });
		return { snapBytes, blocks: keys.length, zeroBlocks: zero, blocksBytes: off, meta };
	})()`, 1800000);
	await report(`uploaded: snapshot ${(up.snapBytes / 1048576).toFixed(0)} MiB, overlay ${up.blocks} blocks (${up.zeroBlocks} zero, ${(up.blocks * 4096 / 1048576).toFixed(0)} MiB)`);
	a.close();

	// --- 2. Host: the published disk and the rebound snapshot ------------------
	const node = process.execPath;
	ap = JSON.parse(execFileSync(node, [path.join(repo, "scripts/overlay-apply.mjs"), image, path.join(work, names.disk), path.join(work, names.blocks)]).toString());
	execFileSync("cp", [`${image}.preset.json`, path.join(work, `${names.disk}.preset.json`)]);
	const rb = execFileSync(node, [path.join(repo, "scripts/snapshot-rebind.mjs"), path.join(work, names.snap), path.join(work, names.disk), `${base}/image/${names.disk}`, path.join(work, names.rebound)], { env: { ...process.env, UNKERNEL: unk } }).toString();
	const metaFile = path.join(work, `${names.rebound}.json`);
	meta = JSON.parse(readFileSync(metaFile, "utf8"));
	meta.graphics = "stopped";
	writeFileSync(metaFile, JSON.stringify(meta, null, 1));
	await step("the overlay applies and the snapshot rebinds to the new disk", existsSync(metaFile), `${ap.blocks} blocks applied; snapshot ${(meta.rawBytes / 1048576).toFixed(0)} MiB raw, ${(meta.gzBytes / 1048576).toFixed(0)} MiB gz; ${rb.trim().split("\n").pop().slice(0, 200)}`);
	} else {
		meta = JSON.parse(readFileSync(path.join(work, `${names.rebound}.json`), "utf8"));
		await report(`reusing the saved snapshot (${(meta.rawBytes / 1048576).toFixed(0)} MiB raw, ${(meta.gzBytes / 1048576).toFixed(0)} MiB gz), graphics ${meta.graphics}`);
	}

	// --- 3. Restore ----------------------------------------------------------------
	const r = await browser("restore");
	await r.send("Page.navigate", { url: `${base}/?gpu=virgl&gpuHwc=kwdrm&gpuSnapshot=/image/${names.rebound}.json${WISP_Q}` });
	const res = await startAndWait(r, "restore", 1800);
	await step("the GPU snapshot restores and Android is ready again", res.state.stage === "ready" && res.state.path === "snapshot", `${res.seconds.toFixed(0)} s (cold boot ${cold.seconds.toFixed(0)} s); ${JSON.stringify(res.state).slice(0, 300)}`);
	if (res.state.stage === "ready") {
		await sleep(10000);
		await r.sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP", 60);
		let pc = await luma(r);
		for (let i = 0; i < 20 && (pc.luma <= 20 || pc.colours < 40); i++) { await sleep(1500); pc = await luma(r); }
		await step("the page shows the phone after the restore", pc.luma > 20 && pc.colours >= 40, JSON.stringify(pc));
		const comp = (await r.sh0("for p in $(pidof android.hardware.graphics.composer@2.1-service); do grep -m1 -o 'hwcomposer\\.[a-z0-9_]*\\.so' /proc/$p/maps; done", 120)).trim();
		await step("the composer is hwcomposer.kwdrm again", comp === "hwcomposer.kwdrm.so", comp);
		const times = [];
		for (let i = 1; i <= 3; i++) {
			await r.sh0("input keyevent KEYCODE_WAKEUP; am force-stop com.android.settings", 120);
			await sleep(4000);
			const o = await r.sh0("am start -W -n com.android.settings/.Settings 2>&1", 900);
			times.push(Number(o.match(/TotalTime: (\d+)/)?.[1] ?? (/Status: ok/.test(o) ? o.match(/WaitTime: (\d+)/)?.[1] : undefined) ?? NaN));
			await r.sh0("input keyevent KEYCODE_HOME", 60);
			await sleep(5000);
		}
		await step("Settings opens after the restore (3 cold opens)", times.every((x) => x > 0), `${times.join(" / ")} ms; screen ${JSON.stringify(await luma(r))}`);
		const crash = (await r.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).trim();
		await step("no crashes after the restore", crash === "0", `logcat -b crash: ${crash}`);
		await r.send("Page.captureScreenshot", { format: "png" }).then((x) => x.result?.data && writeFileSync(path.join(outDir, "g6a-restored-page.png"), Buffer.from(x.result.data, "base64")));
	}
	r.close();
	await report(`summary: cold ${cold.seconds.toFixed(0)} s → restore ${res.seconds.toFixed(0)} s; snapshot ${(meta.rawBytes / 1048576).toFixed(0)} MiB raw / ${(meta.gzBytes / 1048576).toFixed(0)} MiB gz; overlay ${(ap.bytes / 1048576).toFixed(0)} MiB; drop_caches ${DROP}`);
} catch (e) {
	await step("run", false, String(e?.stack ?? e).slice(0, 600));
}
const ok = results.length > 0 && results.every(Boolean);
await report(`${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length}), total ${secs()} s`);
process.exit(ok ? 0 : 1);
