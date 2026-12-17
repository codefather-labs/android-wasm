#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q1 (journal#361): the quick start in headless Chrome. The dev server runs
// on a fixed PORT, because the snapshot is rebound to the image's exact URL.
//   node tests/browser/restore.mjs OUTDIR PORT [SNAPSHOT_META=android-home.kwsnap.json]
// Serves WORKDIR (ANDROID_IMAGE's directory)/android-home.ext4 and
// android-home.kwsnap.{gz,json} under /image/ (web/vite.config.mjs). Checks:
// the home screen after the restore, touch on the canvas, the API, the
// fallback for a snapshot that does not fit, and measures sizes and times.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const emitCallback = async (label, text) => {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
	}).catch(() => {});
};

const [outDir = ".", portArg = "19555", snapName = "android-home.kwsnap.json"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[restore] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) {
	try { if ((await fetch(base + "/")).ok) break; } catch {}
	await sleep(300);
}
const stats = async () => (await fetch(`${base}/image/stats`)).json();
const page = await lib.openPage("android-restore", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
const J = async (expr) => JSON.parse(await ev(`JSON.stringify(${expr})`));
const mouse = (type, x, y) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, pointerType: "mouse" });
async function toPage(x, y) {
	const r = await J(`document.querySelector(".aw-screen canvas").getBoundingClientRect().toJSON()`);
	return [r.left + (x / 1440) * r.width, r.top + (y / 3120) * r.height];
}
async function waitStage(want, timeoutS) {
	const t = Date.now();
	for (;;) {
		const s = await J(`({ stage: androidPage.stage, path: androidPage.path ?? null, error: androidPage.error ?? null, restoreError: androidPage.restoreError ?? null })`).catch(() => ({}));
		if (s.stage === "error") throw new Error(`page error: ${s.error}`);
		if (want.includes(s.stage)) return s;
		if ((Date.now() - t) / 1000 > timeoutS) throw new Error(`timeout: ${JSON.stringify(s)}`);
		await sleep(2000);
	}
}
try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	// 1. The quick start.
	const wispQ = process.env.WISP_URL ? `&wisp=${encodeURIComponent(process.env.WISP_URL)}` : "";
	await page.goto(`${base}/?image=/image/android-home.ext4&snapshot=/image/${snapName}${wispQ}`);
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	const tStart = Date.now();
	await ev("document.querySelector('[data-start]').click()");
	const s = await waitStage(["ready"], 1800);
	const tReady = (Date.now() - tStart) / 1000;
	const sb = await J("androidPage.snapshotBytes ?? null");
	const st0 = await stats();
	step("the quick start restores the snapshot (no cold boot)", s.path === "snapshot", `path ${s.path}${s.restoreError ? `; ${s.restoreError}` : ""}; Start → ready ${tReady.toFixed(1)} s; snapshot ${sb ? `${(sb.gz / 1048576).toFixed(0)} MB gz, ${(sb.raw / 1048576).toFixed(0)} MB raw` : "-"}`);
	// The home screen: the launcher's labelled icons in the view tree.
	let icons = [];
	const tIcons = Date.now();
	for (let i = 0; i < 12 && icons.length < 3; i++) {
		const xml = await ev(`androidPage.device.uiDump({ tries: 1 }).catch(() => "")`);
		icons = [...xml.matchAll(/<node [^>]*text="([^"]+)"[^>]*package="com\.android\.launcher3"/g)].map((m) => m[1]);
		if (icons.length < 3) await sleep(5000);
	}
	await page.shot("q1-restored.png");
	step("the home screen is there after the restore", icons.length >= 3, `${icons.slice(0, 5).join(", ")} after ${((Date.now() - tIcons) / 1000).toFixed(0)} s more`);
	// 2. Touch on the canvas: swipe up to the app list, tap Settings.
	// Budgets are measured in guest uptime (/proc/uptime, constraint journal#146)
	// rather than fixed host polls so heavy host load never causes premature
	// timeouts (journal#534, #657, #814). Screen is woken before each gesture.
	const guestUptime = async () => parseFloat(await ev(`androidPage.device.sh("cut -d' ' -f1 /proc/uptime").catch(() => "0")`)) || 0;
	const tTouch = Date.now();
	const gTouch0 = await guestUptime();
	// Wait for InputDispatcher to hold focus on launcher3 before swiping.
	for (;;) {
		const focus = await ev(`androidPage.device.sh("logcat -d -b events | grep input_focus | tail -1").catch(() => "")`);
		if (/Focus entering \S+ com\.android\.launcher3/.test(focus)) break;
		if ((await guestUptime()) - gTouch0 >= 30) break;
		await sleep(3000);
	}
	const [a, b] = await toPage(720, 2800), [c, d2] = await toPage(720, 900);
	const swipe = async () => {
		await ev("androidPage.device.wake()");
		await mouse("mousePressed", a, b);
		for (let i = 1; i <= 10; i++) { await sleep(40); await mouse("mouseMoved", a + ((c - a) * i) / 10, b + ((d2 - b) * i) / 10); }
		await mouse("mouseReleased", c, d2);
	};
	const isSearch = (n) => /^(Search apps|Поиск приложений)$/.test((n.text || n.desc || "").trim()) && n.w > 0 && n.h > 0;
	let icon = null, swipes = 0;
	for (; swipes < 3 && !icon; ) {
		await swipe();
		swipes++;
		const gSwipe0 = await guestUptime();
		for (;;) {
			const nodes = JSON.parse(await ev(`androidPage.device.uiDump().then((x) => JSON.stringify(androidPage.device.uiNodes(x))).catch(() => "[]")`));
			if (nodes.find(isSearch)) {
				icon = nodes.find((n) => /^(Settings|Настройки)$/.test((n.text || n.desc || "").trim()) && n.w > 0 && n.y > 300) ?? null;
				if (icon) break;
			}
			if ((await guestUptime()) - gSwipe0 >= 45) break;
			await sleep(4000);
		}
	}
	const listS = (Date.now() - tTouch) / 1000;
	const listGuestS = (await guestUptime()) - gTouch0;
	let opened = false;
	if (icon) {
		await ev("androidPage.device.wake()");
		const [x, y] = await toPage(icon.x, icon.y);
		await mouse("mousePressed", x, y);
		await sleep(80);
		await mouse("mouseReleased", x, y);
		const gTap0 = await guestUptime();
		for (;;) {
			opened = /Settings/.test(await ev(`androidPage.device.top().catch(() => "")`));
			if (opened || (await guestUptime()) - gTap0 >= 60) break;
			await sleep(4000);
		}
	}
	await page.shot("q1-settings.png");
	const settingsS = (Date.now() - tTouch) / 1000;
	const settingsGuestS = (await guestUptime()) - gTouch0;
	const touchDetail = icon
		? `Settings@${icon.x},${icon.y} after ${listS.toFixed(0)} s host / ${listGuestS.toFixed(1)} s guest (${swipes} swipe(s)); opened=${opened} at ${settingsS.toFixed(0)} s host / ${settingsGuestS.toFixed(1)} s guest; load ${readFileSync("/proc/loadavg", "utf8").split(" ")[0]}`
		: `no app list after ${swipes} swipes (${listGuestS.toFixed(1)} s guest)`;
	step("touch on the canvas works after the restore (app list, then Settings)", !!icon && opened, touchDetail);
	await emitCallback("td1-restore-touch", touchDetail);
	// 3. The API.
	const status = JSON.parse(await ev(`androidEmu.call("status").then((r) => JSON.stringify(r))`));
	const gp = JSON.parse(await ev(`androidEmu.call("getprop", { name: "ro.product.model" }).then((r) => JSON.stringify(r))`));
	step("the API works after the restore", status.stage === "ready" && gp.value === "SM-S948B", `${JSON.stringify({ stage: status.stage, uptimeS: status.uptimeS, model: gp.value })}`);
	// The sleeping screen (journal#371): after 70 s idle the hint shows and Android sleeps; one tap wakes it.
	await sleep(70000);
	const s0 = JSON.parse(await ev(`(async () => JSON.stringify({ hint: !document.querySelector(".aw-sleep").hidden, awake: await androidPage.device.isAwake() }))()`));
	const [tx, ty] = await toPage(720, 1560);
	await mouse("mousePressed", tx, ty);
	await sleep(80);
	await mouse("mouseReleased", tx, ty);
	await sleep(8000);
	const s1 = JSON.parse(await ev(`(async () => JSON.stringify({ hint: !document.querySelector(".aw-sleep").hidden, awake: await androidPage.device.isAwake() }))()`));
	step("after a minute idle the screen sleeps with a hint; one tap wakes it", s0.hint && s0.awake === false && !s1.hint && s1.awake === true, JSON.stringify({ before: s0, after: s1 }));
	await ev(`document.querySelector(".aw-power").click()`);
	// Polled, not a fixed wait: on a loaded host the key takes longer (journal#146, #457).
	let off = {};
	for (let i = 0; i < 12; i++) {
		await sleep(5000);
		off = JSON.parse(await ev(`(async () => JSON.stringify({ awake: await androidPage.device.isAwake(), button: !document.querySelector(".aw-power").hidden }))()`));
		if (off.awake === false) break;
	}
	step("the frame's power button turns the screen off", off.button && off.awake === false, JSON.stringify(off));
	const st1 = await stats();
	console.log(`[restore] measured: Start → ready ${tReady.toFixed(1)} s; snapshot ${sb ? `${sb.gz} B gz / ${sb.raw} B raw` : "-"}; image read until ready ${(st0.bytes / 1048576).toFixed(1)} MiB in ${st0.requests} requests, until the end ${(st1.bytes / 1048576).toFixed(1)} MiB; total ${secs()} s`);
	// 4. The fallback: a snapshot meta that points at a missing file.
	await page.close().catch(() => {});
	const page2 = await lib.openPage("android-restore-fallback", { shots: outDir });
	await page2.goto(`${base}/?image=/image/android-home.ext4&snapshot=/image/missing.kwsnap.json`);
	for (let i = 0; i < 100 && !(await page2.evaluate("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await page2.evaluate("document.querySelector('[data-start]').click()");
	let fb = {};
	for (let i = 0; i < 60; i++) {
		fb = JSON.parse(await page2.evaluate(`JSON.stringify({ stage: androidPage.stage, path: androidPage.path ?? null, restoreError: androidPage.restoreError ?? null })`));
		if (["booting", "booted", "ready", "error"].includes(fb.stage)) break;
		await sleep(2000);
	}
	step("a snapshot that cannot be used falls back to the cold boot, saying why", fb.path === "cold" && !!fb.restoreError && ["booting", "booted", "ready"].includes(fb.stage), JSON.stringify(fb).slice(0, 300));
	await page2.close().catch(() => {});
} catch (e) {
	step("scenario", false, String(e));
	try { await page.shot("q1-error.png"); } catch {}
}
vite.kill();
const bad = results.filter((r) => !r).length;
console.log(`[restore] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length}), total ${secs()} s`);
process.exit(bad ? 1 : 0);
