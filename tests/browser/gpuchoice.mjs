#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G3 (journal#444, #454): the CPU/GPU choice before Start, in headless Chrome
// with the real GPU and with SwiftShader. No full boot.
//   node tests/browser/gpuchoice.mjs OUTDIR [PORT=19558]
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19558"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[gpuchoice] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`); };
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

async function browser(flags, name) {
	const dport = 33000 + Math.floor(Math.random() * 9000);
	const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", `--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/gpuchoice-${process.pid}-${name}`, ...flags, "about:blank"], { stdio: "ignore" });
	let t;
	for (let i = 0; i < 100 && !t; i++) { await sleep(150); try { t = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
	const ws = new WebSocket(t.webSocketDebuggerUrl);
	await new Promise((r) => (ws.onopen = r));
	let seq = 0; const pending = new Map();
	ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
	const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
	const ev = async (e) => (await send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
	const open = async (q) => { await send("Page.navigate", { url: `${base}/?${q}` }); for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200); await sleep(500); };
	const state = () => ev(`JSON.stringify({ shown: !document.querySelector(".aw-modes").hidden, gpu: document.querySelector('[data-run="gpu"]')?.getAttribute("aria-checked"), title: document.querySelector('[data-run="gpu"]')?.title, note: document.querySelector(".aw-note").textContent.slice(0, 80), status: document.querySelector(".aw-status").textContent })`).then(JSON.parse);
	return { ev, send, open, state, close: () => { ws.close(); chrome.kill(); } };
}
try {
	const b = await browser(["--use-angle=gl", "--ignore-gpu-blocklist"], "real");
	await b.open("gpu=choice");
	let s = await b.state();
	step("with a real GPU the CPU/GPU choice shows, naming the GPU, CPU by default", s.shown && s.gpu === "false" && /Radeon|AMD|GPU/i.test(s.title), JSON.stringify(s));
	await b.ev(`document.querySelector('[data-run="gpu"]').click()`);
	s = await b.state();
	step("choosing GPU switches the note to the GPU start", s.gpu === "true" && /GPU/.test(s.note), JSON.stringify(s));
	await b.open("gpu=choice");
	s = await b.state();
	step("the choice is remembered across a reload", s.gpu === "true", JSON.stringify(s));
	await b.open("gpu=choice&gpuImage=/image/does-not-exist.ext4");
	await b.ev(`document.querySelector('[data-start]').click()`);
	let fb = null;
	for (let i = 0; i < 60 && !fb; i++) { await sleep(1000); s = await b.state().catch(() => null); if (s && /GPU start failed/.test(s.status)) fb = s; }
	step("a GPU start that fails falls back to the CPU, saying why", !!fb && fb.gpu === "false", JSON.stringify(fb ?? s));
	// journal#499: a renderer that cannot load (on the site a .mjs served with the
	// wrong type) must fail the GPU start too, not leave Android looping without a GPU.
	await b.send("Network.enable");
	await b.send("Network.setBlockedURLs", { urls: ["*virgl*"] });
	await b.open("gpu=choice");
	await b.ev(`document.querySelector('[data-run="gpu"]').click()`);
	await b.ev(`document.querySelector('[data-start]').click()`);
	fb = null;
	for (let i = 0; i < 120 && !fb; i++) { await sleep(1000); s = await b.state().catch(() => null); if (s && /GPU start failed/.test(s.status)) fb = s; }
	step("a GPU renderer that cannot load falls back to the CPU, saying why", !!fb && fb.gpu === "false" && /renderer/.test(fb.status), JSON.stringify(fb ?? s));
	await b.send("Network.setBlockedURLs", { urls: [] });
	// G6 (spec journal#516 item 2, todo journal#531): a GPU snapshot that cannot be used
	// (here its meta is missing) falls back to the GPU cold boot from the clean
	// gpuImage, saying why, and that boot goes on.
	await b.open("gpu=virgl&gpuSnapshot=/image/missing-gpu.kwsnap.json");
	await b.ev(`document.querySelector('[data-start]').click()`);
	let g = null;
	for (let i = 0; i < 120 && !g; i++) {
		await sleep(1000);
		const x = await b.ev("(async () => { const st = globalThis.androidEmu ? await androidEmu.call('status') : null; return JSON.stringify({ stage: androidPage.stage, path: androidPage.path ?? null, restoreError: androidPage.restoreError ?? null, gpu: st?.gpu ?? st?.result?.gpu ?? null }); })()").then(JSON.parse).catch(() => null);
		if (x && ["booting", "booted", "ready"].includes(x.stage)) g = x;
	}
	step("a GPU snapshot that cannot be used falls back to the GPU cold boot, saying why", !!g && g.path === "cold" && !!g.restoreError && g.gpu === "virgl", JSON.stringify(g));
	b.close();
	const sw = await browser(["--use-angle=swiftshader", "--enable-unsafe-swiftshader"], "sw");
	await sw.open("gpu=choice");
	s = await sw.state();
	step("with software WebGL (SwiftShader) the choice stays hidden", !s.shown, JSON.stringify(s));
	await sw.open("");
	s = await sw.state();
	step("without gpu=choice the start screen is as before (no choice, quick start note)", !s.shown && !/GPU/.test(s.note), JSON.stringify(s));
	sw.close();
} catch (e) {
	step("run", false, String(e?.stack ?? e));
} finally {
	vite.kill();
}
const ok = results.length > 0 && results.every(Boolean);
console.log(`[gpuchoice] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
