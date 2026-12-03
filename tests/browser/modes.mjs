#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// E1/E3 (journal#385, #387; docs/MODES.md): the display modes and the BIOS
// view in headless Chrome, from a quick-start snapshot on a local dev server.
//   node tests/browser/modes.mjs OUTDIR PORT MODE(hd|8bit) DISK SNAPSHOT_META
// e.g. ... 19555 8bit android-home-8bit.ext4 android-home-8bit.local.kwsnap.json
// The snapshot is rebound to http://127.0.0.1:PORT/image/DISK (fixed port).
// Checks: ready by the snapshot path; the screen draws (not black); in 8bit
// the 360x780 canvas, pixelated, ≤ 10 frames/s and animations off; the BIOS
// view (labels of the home screen, no frames while on, a tap through it, the
// attribution visible); back to the screen draws again. Saves the home
// screen's view dump as OUTDIR/bios-launcher.xml (the unit test's fixture).
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19555", mode = "hd", disk = "android-home.ext4", meta = "android-home.kwsnap.json"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[modes] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const t0 = Date.now();
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
	try { if ((await fetch(base + "/")).ok) break; } catch {}
	await sleep(300);
}
const page = await lib.openPage(`android-modes-${mode}`, { shots: outDir });
const ev = (expr) => page.evaluate(expr);
const J = async (expr) => JSON.parse(await ev(`JSON.stringify(${expr})`));
const frames = () => ev("androidPage.frames ?? 0");
const luma = () => ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = c.getContext("2d"), w = c.width, h = c.height; let s = 0, n = 0;
	for (let y = h * 0.1; y < h * 0.9; y += h / 40) { const d = x.getImageData(0, Math.floor(y), w, 1).data; for (let i = 0; i < d.length; i += 4 * 7) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; } } return Math.round(s / n); })()`);
const call = (name, params = {}) => J(`await androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)})`).catch(async () => JSON.parse(await ev(`androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)}).then((r) => JSON.stringify(r))`)));
try {
	const [vw, vh] = (process.env.VIEWPORT ?? "720x1600").split("x").map(Number);
	await page.send("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
	await page.goto(`${base}/?image=/image/${disk}&snapshot=/image/${meta}&mode=${mode}`);
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	const tStart = Date.now();
	await ev("document.querySelector('[data-start]').click()");
	let s = {};
	for (let i = 0; i < 900 && s.stage !== "ready" && s.stage !== "error"; i++) { await sleep(2000); s = await J(`({ stage: androidPage.stage, path: androidPage.path ?? null, err: androidPage.error ?? androidPage.restoreError ?? null })`).catch(() => ({})); }
	step(`${mode}: ready by the quick start`, s.stage === "ready" && s.path === "snapshot", `${JSON.stringify(s)}; Start → ready ${((Date.now() - tStart) / 1000).toFixed(1)} s`);
	let l = 0;
	for (let i = 0; i < 20 && l < 20; i++) { await sleep(500); l = await luma(); }
	await page.shot(`modes-${mode}-screen.png`);
	step(`${mode}: the screen shows the phone, not black`, l >= 20, `mean luma ${l}`);
	if (mode === "8bit") {
		const c = await J(`(() => { const c = document.querySelector(".aw-screen canvas"); return { w: c.width, h: c.height, r: getComputedStyle(c).imageRendering }; })()`);
		step("8bit: Android's display is 360x780 and the canvas is pixelated", c.w === 360 && c.h === 780 && c.r === "pixelated", JSON.stringify(c));
		// Frames while something moves: open and close the notification shade.
		const f0 = await frames(), tf = Date.now();
		await call("shell", { cmd: "cmd statusbar expand-notifications; sleep 3; cmd statusbar collapse; sleep 3; cmd statusbar expand-notifications; sleep 3; cmd statusbar collapse" }).catch(() => {});
		await sleep(Math.max(0, 20000 - (Date.now() - tf)));
		const rate = ((await frames()) - f0) / ((Date.now() - tf) / 1000);
		step("8bit: the page draws at most 10 frames per second", rate <= 10.5, `${rate.toFixed(2)} frames/s over ${((Date.now() - tf) / 1000).toFixed(0)} s`);
		let anim = "";
		for (let i = 0; i < 10 && !/^0(\.0)?\s+0(\.0)?\s+0(\.0)?$/.test(anim); i++) { await sleep(2000); anim = (await ev(`androidPage.device.sh0("settings get global window_animation_scale; settings get global transition_animation_scale; settings get global animator_duration_scale", 120)`)).trim().replace(/\s+/g, " "); }
		step("8bit: animations are off", /^0(\.0)? 0(\.0)? 0(\.0)?$/.test(anim), anim);
	}
	// The BIOS view.
	await ev("androidPage.device.wake()");
	await call("home").catch(() => {});
	await sleep(3000);
	const xml = await ev(`androidPage.device.uiDump({ tries: 3 }).catch(() => "")`);
	writeFileSync(path.join(outDir, `bios-launcher-${mode}.xml`), xml);
	const v = await call("view", { view: "bios" });
	const g = await J(`({ text: document.querySelector(".aw-bios pre").textContent, hits: [...document.querySelectorAll(".aw-bios .aw-hit")].map((e) => e.textContent), shown: !document.querySelector(".aw-bios").hidden })`);
	await page.shot(`modes-${mode}-bios.png`);
	const labels = ["Галерея", "Камера", "Контакты"].filter((x) => g.text.includes(x));
	step(`${mode}: the BIOS view shows the home screen as text`, v.view === "bios" && g.shown && labels.length >= 2 && g.hits.length >= 2, `labels ${labels.join(", ")}; ${g.hits.length} buttons: ${g.hits.slice(0, 6).join(" ")}`);
	const fb0 = await frames();
	await sleep(10000);
	const fb1 = await frames();
	step(`${mode}: no frames are drawn in the BIOS view`, fb1 === fb0, `${fb1 - fb0} frames in 10 s`);
	const attr = await J(`(() => { const a = document.querySelector("[data-attribution]"), r = a.getBoundingClientRect(); return { hidden: a.hidden, text: a.textContent.trim(), w: r.width, h: r.height, vis: getComputedStyle(a).visibility }; })()`);
	// Layout (journal#397): nothing covers the attribution, and the grid fits its panel.
	const lay = await J(`(() => { const R = (s) => document.querySelector(s).getBoundingClientRect(); const a = R("[data-attribution]"), cut = (b) => !(b.right <= a.left || b.left >= a.right || b.bottom <= a.top || b.top >= a.bottom);
		const t = document.createRange(); t.selectNodeContents(document.querySelector("[data-attribution]")); const tr = t.getBoundingClientRect();
		const v = [...document.querySelectorAll(".aw-view, .aw-remode")].filter((b) => !b.hidden).map((b) => b.getBoundingClientRect());
		const cover = v.some((b) => !(b.right <= tr.left || b.left >= tr.right || b.bottom <= tr.top || b.top >= tr.bottom));
		const box = R(".aw-bios"), pre = document.querySelector(".aw-bios pre"), bar = R(".aw-bios-bar");
		return { textCovered: cover, textInBox: tr.left >= a.left - 0.5 && tr.right <= a.right + 0.5, gridW: pre.scrollWidth, preW: pre.clientWidth, gridH: pre.scrollHeight, preH: pre.clientHeight, barInside: bar.bottom <= box.bottom + 0.5 && bar.right <= box.right + 0.5 }; })()`);
	step(`${mode}: no button covers the attribution and the BIOS grid fits its panel`, !lay.textCovered && lay.textInBox && lay.gridW <= lay.preW && lay.gridH <= lay.preH && lay.barInside, JSON.stringify(lay));
	step(`${mode}: the attribution stays visible in the BIOS view`, !attr.hidden && attr.w > 0 && attr.h > 0 && attr.vis === "visible" && /codefather\.dev/.test(attr.text), JSON.stringify(attr));
	// A tap through the BIOS view: the Gallery button opens the Gallery.
	const top0 = (await call("status")).top ?? "";
	await ev(`[...document.querySelectorAll(".aw-bios .aw-hit")].find((e) => /Галерея|Gallery/.test(e.textContent))?.click()`);
	let top1 = top0, text1 = g.text;
	for (let i = 0; i < 20 && (top1 === top0 || text1 === g.text); i++) { await sleep(3000); top1 = (await call("status")).top ?? ""; text1 = await ev(`document.querySelector(".aw-bios pre").textContent`); }
	await page.shot(`modes-${mode}-bios-tap.png`);
	step(`${mode}: a click on a BIOS label taps it and the view refreshes`, top1 !== top0 && /gallery/i.test(top1) && text1 !== g.text, `top ${top0} → ${top1}`);
	await call("home").catch(() => {});
	// Back to the screen.
	await call("view", { view: "screen" });
	await ev("androidPage.device.wake()");
	const fs0 = await frames();
	await sleep(6000);
	const fs1 = await frames();
	step(`${mode}: back on the screen, frames are drawn again`, fs1 > fs0 && (await ev(`document.querySelector(".aw-bios").hidden`)), `${fs1 - fs0} frames in 6 s`);
	const st = await call("status");
	step(`${mode}: status reports the mode and the view`, st.mode === mode && st.view === "screen", JSON.stringify({ mode: st.mode, view: st.view }));
} catch (e) {
	step("run", false, String(e?.stack ?? e));
} finally {
	await page.close().catch(() => {});
	vite.kill();
}
const ok = results.length > 0 && results.every(Boolean);
console.log(`[modes] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length}), total ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(ok ? 0 : 1);
