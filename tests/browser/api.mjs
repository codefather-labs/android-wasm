#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// W2 (journal#277): the AI router window.androidEmu in the page, driven the
// way an agent does it, through page.evaluate (Playwright's path, spec
// journal#8), on a booted page.
//   node tests/browser/api.mjs OUTDIR APK
// APK: an app to install from base64 (e.g. apks/org.billthefarmer.editor_198.apk).
// Starts the page's dev server and headless Chrome like boot.mjs.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", apkFile] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const calls = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[w2] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);

const port = 19000 + Math.floor(Math.random() * 1000);
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
for (let i = 0; i < 100; i++) {
	try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break; } catch {}
	await sleep(300);
}
const page = await lib.openPage("android-api", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
/** androidEmu.call as an agent makes it; every call and result goes to the log. */
async function call(name, params = {}) {
	const t = Date.now();
	const r = await ev(`androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)}).then((r) => JSON.stringify(r))`).then(JSON.parse);
	const shown = JSON.stringify(r, (k, v) => (typeof v === "string" && v.length > 200 ? `${v.slice(0, 60)}…(${v.length} chars)` : v));
	calls.push(`${name} ${JSON.stringify(params).slice(0, 200)} → ${shown.slice(0, 600)} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
	return r;
}

try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 1600, deviceScaleFactor: 1, mobile: false });
	await page.goto(`http://127.0.0.1:${port}`);
	// The embed boots only when Start is pressed (S2, journal#337).
	for (let i = 0; i < 100 && !(await page.evaluate("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await page.evaluate("document.querySelector('[data-start]').click()");
	// The API is there from the kernel's start; wait for the page to call Android ready.
	for (let i = 0; ; i++) {
		const st = await ev("JSON.stringify({ stage: globalThis.androidPage?.stage, api: typeof globalThis.androidEmu })").then(JSON.parse).catch(() => ({}));
		if (st.stage === "error") throw new Error("page error");
		if (st.stage === "ready" && st.api === "object") break;
		if (secs() > 3600) throw new Error(`not ready: ${JSON.stringify(st)}`);
		await sleep(10000);
	}
	console.log(`[w2] page ready at ${secs()} s`);
	// (1) describe()
	const all = JSON.parse(await ev("JSON.stringify(androidEmu.describe())"));
	step("describe() lists every method with params and result schemas", all.length >= 25 && all.every((m) => m.params?.type === "object" && m.result && m.description),
		`${all.length} methods: ${all.map((m) => m.name).join(", ")}`);
	// (2) status
	const st = await call("status");
	step("status is JSON with the stage and the preset's model", st.stage === "ready" && st.model === "SM-S948B" && st.uptimeS > 0, JSON.stringify(st));
	// (3) screenshot
	const shot = await call("screenshot");
	const png = shot.png ? Buffer.from(shot.png, "base64") : Buffer.alloc(0);
	if (png.length) writeFileSync(path.join(outDir, "w2-screenshot.png"), png);
	step("screenshot is a base64 PNG of 1440x3120", png.subarray(1, 4).toString() === "PNG" && png.readUInt32BE(16) === 1440 && png.readUInt32BE(20) === 3120, `${shot.width}x${shot.height}, ${png.length} bytes`);
	// (4) input: home, swipe to the app list, tap Settings
	await call("home");
	let list = null, icon = null;
	for (let i = 0; i < 6 && !icon; i++) {
		await call("swipe", { x1: 720, y1: 2800, x2: 720, y2: 900, ms: 500 });
		const nodes = await call("uiDump");
		if (Array.isArray(nodes)) {
			list = nodes.find((n) => /^(Search apps|Поиск приложений)$/.test((n.text || n.desc).trim()) && n.w > 0) ?? list;
			icon = nodes.find((n) => /^(Settings|Настройки)$/.test(n.text || n.desc) && n.w > 0 && n.y > 300);
		}
	}
	step("swipe + uiDump: the app list is open", !!list, list ? `search field at ${list.x},${list.y}` : "not seen");
	if (icon) await call("tap", { x: icon.x, y: icon.y });
	const found = icon ? await call("waitForText", { text: "/Сеть и интернет|Network & internet|Подключенные устройства|Connected devices/", timeoutS: 300 }) : { error: { message: "no Настройки icon" } };
	step("tap opens Settings (waitForText finds a Settings item)", !found.error, found.error ? found.error.message : `"${found.text || found.desc}" at ${found.x},${found.y}`);
	await page.shot("w2-settings.png");
	// (5) apps: install from base64, launch, uninstall
	if (apkFile) {
		const b64 = readFileSync(apkFile).toString("base64");
		const inst = await call("apps.install", { apk: b64 });
		step("apps.install from base64", !inst.error && !!inst.package, JSON.stringify(inst));
		const pkg = inst.package;
		const listed = pkg ? await call("apps.list") : [];
		step("the installed app is listed", Array.isArray(listed) && listed.includes(pkg), `${pkg} among ${listed.length ?? 0}`);
		const la = pkg ? await call("apps.launch", { package: pkg }) : { error: { message: "nothing installed" } };
		step("apps.launch shows it", !la.error && !!la.activity, JSON.stringify(la));
		await page.shot("w2-app.png");
		const un = pkg ? await call("apps.uninstall", { package: pkg }) : { error: {} };
		const after = await call("apps.list");
		step("apps.uninstall removes it", !un.error && Array.isArray(after) && !after.includes(pkg), JSON.stringify(un));
	}
	// (6) system
	const sh = await call("shell", { cmd: "getprop ro.product.model" });
	step("shell runs as root and returns output", sh.output?.trim() === "SM-S948B", JSON.stringify(sh));
	const set = await call("settings", { namespace: "system", key: "screen_off_timeout" });
	step("settings reads the preset's timeout", set.value === "60000", JSON.stringify(set));
	const lc = await call("logcat", { lines: 5, grep: "ActivityTaskManager" });
	step("logcat returns lines", Array.isArray(lc.lines) && lc.lines.length > 0, `${lc.lines?.length} lines`);
	const dev = await call("device");
	step("device describes the preset", dev.model === "SM-S948B" && dev.display?.width === 1440, JSON.stringify(dev).slice(0, 200));
	// (7) errors, not exceptions
	const u = await call("nope");
	const b = await call("tap", { x: "here" });
	const inj = await call("getprop", { name: "x; reboot" });
	step("unknown methods and bad params return {error:{code,message}}", u.error?.code === "unknown_method" && b.error?.code === "bad_params" && inj.error?.code === "bad_params",
		[u, b, inj].map((x) => x.error?.message).join(" | "));
	// (8) extensibility
	const reg = await ev(`androidEmu.register("echo", { description: "Echo back.", params: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, result: { type: "object" } }, async (p) => ({ echo: p.text }))`);
	const listed2 = JSON.parse(await ev("JSON.stringify(androidEmu.describe().map((m) => m.name))"));
	const echo = await call("echo", { text: "привет" });
	step("register() adds a method that describe() lists and call() runs", reg === true && listed2.includes("echo") && echo.echo === "привет", JSON.stringify(echo));
} catch (e) {
	step("scenario", false, String(e));
	try { await page.shot("w2-error.png"); } catch {}
	try { writeFileSync(path.join(outDir, "w2-error-console.txt"), await ev("androidPage.log.join('')")); } catch {}
}
writeFileSync(path.join(outDir, "w2-calls.log"), calls.join("\n") + "\n");
await page.close().catch(() => {});
vite.kill();
const bad = results.filter((r) => !r).length;
console.log(`[w2] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length}), ${calls.length} calls in w2-calls.log, total ${secs()} s`);
process.exit(bad ? 1 : 0);
