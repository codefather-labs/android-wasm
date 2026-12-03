#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// S2 (journal#337): the embed before and right after Start, in headless
// Chrome. Checks that nothing of the image is requested before Start, that
// the attribution the licence requires is visible and links to
// codefather.dev, and that Start brings the kernel up. The full boot and the
// API are boot.mjs (W1) and api.mjs (W2).
//   node tests/browser/embed.mjs OUTDIR [PATH=/]
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", pagePath = "/"] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[embed] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const port = 19000 + Math.floor(Math.random() * 1000);
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
for (let i = 0; i < 100; i++) {
	try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
	await sleep(300);
}
const base = `http://127.0.0.1:${port}`;
const stats = async () => (await fetch(`${base}/image/stats`)).json();
const page = await lib.openPage("android-embed", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(base + pagePath);
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await sleep(5000); // anything the page would fetch on its own has had time to
	const s0 = await stats();
	step("nothing of the image is requested before Start", s0.any === 0 && s0.bytes === 0, JSON.stringify(s0));
	step("the page is idle with a Start button", (await ev("androidPage.stage")) === "idle" && (await ev("!!document.querySelector('[data-start]:not([disabled])')")));
	const a = JSON.parse(await ev(`(() => { const el = document.querySelector("[data-attribution-loader]"); const l = el && el.querySelector("a"); if (!el || !l) return "null";
		const r = el.getBoundingClientRect(), cs = getComputedStyle(el), lr = l.getBoundingClientRect();
		return JSON.stringify({ text: el.textContent.trim(), href: l.href, w: r.width, h: r.height, top: r.top, bottom: r.bottom, vh: innerHeight, opacity: cs.opacity, visibility: cs.visibility, display: cs.display, fontPx: parseFloat(cs.fontSize), lw: lr.width }); })()`));
	step("the loader shows the attribution, visible and linking to codefather.dev",
		!!a && a.text === "Android on WebAssembly by codefather.dev" && a.href === "https://codefather.dev/" && a.w > 0 && a.h > 0 && a.lw > 0 && a.top >= 0 && a.bottom <= a.vh && a.opacity === "1" && a.visibility === "visible" && a.display !== "none" && a.fontPx >= 11,
		JSON.stringify(a));
	const dup = await ev(`(() => { const b = document.querySelector("[data-attribution]"); return !!b && b.hidden && getComputedStyle(b).display === "none"; })()`);
	step("one attribution at a time: the bezel's is hidden while the loader shows its own", dup === true);
	await page.shot("s2-embed-idle.png");
	await ev("document.querySelector('[data-start]').click()");
	let st = "";
	for (let i = 0; i < 120 && !["booting", "booted", "ready", "error"].includes(st); i++) { await sleep(5000); st = await ev("androidPage.stage"); }
	const s1 = await stats();
	step("Start brings the kernel up and the image is read on demand", st === "booting" || st === "booted" || st === "ready", `stage ${st}, ${s1.requests} range requests, ${(s1.bytes / 1048576).toFixed(1)} MiB so far`);
	await sleep(20000);
	await page.shot("s2-embed-started.png");
} catch (e) {
	step("scenario", false, String(e));
}
await page.close().catch(() => {});
vite.kill();
const bad = results.filter((r) => !r).length;
console.log(`[embed] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
