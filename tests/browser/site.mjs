#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// S3 (journal#342): the android-wasm.dev landing in headless Chrome, before
// Start: one screen on desktop, stacked on mobile, nothing of the image
// fetched, the footer's codefather.dev and the embed's attribution visible,
// the slider by click, keyboard and swipe, links answering.
//   node tests/browser/site.mjs OUTDIR [BASE_URL]
// Without BASE_URL it serves site/ with Vite (dev); with one (e.g.
// https://android-wasm.dev) it checks that deployment instead.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", baseArg] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[site] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
let vite = null, base = baseArg;
if (!base) {
	const port = 20000 + Math.floor(Math.random() * 400);
	vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "site/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
		{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "ignore", "inherit"] });
	base = `http://127.0.0.1:${port}`;
	for (let i = 0; i < 100; i++) {
		try { if ((await fetch(base + "/")).ok) break; } catch {}
		await sleep(300);
	}
}
const page = await lib.openPage("android-site", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
const J = async (expr) => JSON.parse(await ev(`JSON.stringify(${expr})`));
const visible = (sel) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
	return { w: r.width, h: r.height, top: r.top, bottom: r.bottom, vh: innerHeight, opacity: +cs.opacity, vis: cs.visibility, text: el.textContent.trim(), href: el.href ?? null }; })()`;
try {
	// 1. Layout at three sizes, before Start.
	for (const [w, h, mobile] of [[1440, 900, false], [1920, 1080, false], [390, 844, true]]) {
		await page.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });
		await page.goto(base + "/");
		for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
		await sleep(1500);
		const m = await J(`({ sh: document.documentElement.scrollHeight, ih: innerHeight, sw: document.documentElement.scrollWidth, iw: innerWidth,
			intro: document.querySelector(".intro").getBoundingClientRect().toJSON(), device: document.querySelector(".device").getBoundingClientRect().toJSON() })`);
		const dev = await J(visible("footer .dev a"));
		const attr = await J(visible("[data-attribution-loader]"));
		if (!mobile) {
			step(`${w}x${h}: one screen, description left and device right, footer and attribution in view`,
				m.sh <= m.ih + 1 && m.sw <= m.iw && m.intro.right <= m.device.left + 1 && dev && dev.bottom <= m.ih && dev.text === "codefather.dev" && attr && attr.bottom <= m.ih && attr.opacity === 1,
				`scroll ${m.sw}x${m.sh} in ${m.iw}x${m.ih}; intro ends ${Math.round(m.intro.right)}, device starts ${Math.round(m.device.left)}; footer link ${dev?.text} → ${dev?.href}`);
		} else {
			step(`${w}x${h}: stacked, no sideways scroll, the device below the description`,
				m.sw <= m.iw && m.device.top >= m.intro.bottom - 1, `scroll ${m.sw}x${m.sh} in ${m.iw}x${m.ih}; intro ends at ${Math.round(m.intro.bottom)}, device starts at ${Math.round(m.device.top)}`);
		}
		await page.shot(`s3-site-${w}.png`);
	}
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(base + "/");
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await sleep(2000);
	// 2. Nothing of the image before Start: the page's own resource list.
	const res = await J(`performance.getEntriesByType("resource").map((e) => e.name)`);
	const img = res.filter((u) => /\/image\//.test(u));
	const bytes = await J(`performance.getEntriesByType("resource").reduce((s, e) => s + (e.transferSize || 0), 0) + (performance.getEntriesByType("navigation")[0]?.transferSize || 0)`);
	step("nothing of the image is requested before Start", img.length === 0 && (await ev("androidPage.stage")) === "idle", `${res.length} resources, ${img.length} under /image/; ${(bytes / 1024).toFixed(0)} KB transferred`);
	// 3. The slider by click, keyboard and swipe.
	const at = () => ev("androidSite.at()");
	// Manual moves only: pause the auto-advance (checked on its own below).
	if (await ev("androidSite.playing()")) await ev(`document.getElementById("play").click()`);
	await ev("androidSite.go(0)");
	await ev(`document.getElementById("next").click()`);
	const a1 = await at();
	await ev(`document.querySelector("#dots button:nth-child(4)").click()`);
	const a2 = await at();
	await ev(`document.getElementById("next").focus()`);
	await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
	await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
	const a3 = await at();
	// The slider frame, not the track: the track is translated by the slide shown.
	const tr = await J(`document.querySelector(".slider").getBoundingClientRect().toJSON()`);
	const y = tr.top + 60;
	await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tr.left + 300, y, button: "left", buttons: 1, clickCount: 1 });
	await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tr.left + 150, y, button: "left", buttons: 1 });
	await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tr.left + 100, y, button: "left", buttons: 0, clickCount: 1 });
	const a4 = await at();
	const hidden = await J(`[...document.querySelectorAll(".slide")].map((s) => s.getAttribute("aria-hidden"))`);
	step("the slider moves by button, dot, arrow key and swipe, and hides the other slides", a1 === 1 && a2 === 3 && a3 === 2 && a4 === 3 && hidden.filter((x) => x === "false").length === 1,
		`next→${a1}, dot 4→${a2}, ArrowLeft→${a3}, swipe left→${a4}; aria-hidden ${hidden.join(",")}`);
	await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
	const dur = await ev(`getComputedStyle(document.getElementById("track")).transitionDuration`);
	step("with reduced motion the slider does not animate", dur === "0s", `transition-duration ${dur}`);
	await page.send("Emulation.setEmulatedMedia", { features: [] });
	await page.shot("s3-site-slide.png");
	// The slider advances by itself (the user's report of 2026-12-03), and the pause button stops it.
	await page.goto(base + "/");
	await sleep(1500);
	await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
	const p0 = await at();
	await sleep(8000);
	const p1 = await at();
	await ev(`document.getElementById("play").click()`);
	await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
	await sleep(8000);
	const p2 = await at();
	step("the slider advances by itself every 7 s, and Pause stops it", p0 === 0 && p1 === 1 && p2 === 1 && (await ev("androidSite.playing()")) === false, `at 0 s ${p0}, after 8 s ${p1}, paused 8 s later ${p2}`);
	// 4. Links answer (GitHub links to files that this change adds answer once pushed).
	const links = await J(`[...new Set([...document.querySelectorAll("a[href^='http']")].map((a) => a.href))]`);
	const bad = [];
	for (const u of links) {
		try {
			const r = await fetch(u, { method: "GET", redirect: "follow" });
			if (!r.ok) bad.push(`${u} ${r.status}`);
		} catch (e) { bad.push(`${u} ${e}`); }
	}
	step("every outside link answers", bad.length === 0, bad.length ? bad.join("; ") : `${links.length} links`);
} catch (e) {
	step("scenario", false, String(e));
}
await page.close().catch(() => {});
vite?.kill();
const nbad = results.filter((r) => !r).length;
console.log(`[site] ${nbad ? "FAIL" : "ok"} (${results.length - nbad}/${results.length})`);
process.exit(nbad ? 1 : 0);
