#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Live browser E2E test for scripts/mcp-server.mjs --cdp (AG-1, journal#19, #803):
//   node tests/browser/mcp-e2e.mjs [URL=https://android-wasm.dev/] [OUTDIR=.harness/proofs/ag-1]
// Opens a live android-wasm page in headless Chromium, boots/restores to Ready,
// spawns scripts/mcp-server.mjs --cdp <port>, and drives the phone strictly via MCP stdio:
//   initialize -> tools/list -> apps_install (kwble.apk) -> apps_launch -> screenshot (PNG) -> apps_uninstall -> 0 crashes.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [targetUrl = "https://android-wasm.dev/", outDirArg] = process.argv.slice(2);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const outDir = path.resolve(outDirArg ?? path.join(repo, ".harness/proofs/ag-1"));
mkdirSync(outDir, { recursive: true });
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[mcp-e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);

function spawnMcp(args) {
	const child = spawn(process.execPath, [path.join(repo, "scripts/mcp-server.mjs"), ...args], {
		cwd: repo,
		env: process.env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stderr.on("data", (d) => process.stderr.write(d));
	const rl = createInterface({ input: child.stdout });
	const pending = new Map();
	rl.on("line", (line) => {
		const msg = JSON.parse(line);
		if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
			const res = pending.get(msg.id);
			pending.delete(msg.id);
			res(msg);
		}
	});
	let id = 1;
	return {
		request(method, params = {}, timeoutMs = 180000) {
			const myId = id++;
			return new Promise((resolve, reject) => {
				const t = setTimeout(() => reject(new Error(`MCP timeout (${timeoutMs}ms) on ${method}`)), timeoutMs);
				pending.set(myId, (msg) => { clearTimeout(t); resolve(msg); });
				child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
			});
		},
		notify(method, params = {}) {
			child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
		},
		async close() {
			child.stdin.end();
			await new Promise((r) => child.once("exit", r));
		},
	};
}

const page = await lib.openPage("android-mcp-e2e", { shots: outDir });
const cdpPort = new URL(page.ws.url).port;
const ev = (expr) => page.evaluate(expr);
let mcp = null;

try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(targetUrl);
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	// Choose CPU mode if the GPU toggle is present, for fast deterministic snapshot restore in headless Chrome.
	await ev(`(() => { const cb = document.querySelector('input[type="checkbox"][data-gpu]'); if (cb && cb.checked) cb.click(); })()`).catch(() => {});
	await ev("document.querySelector('[data-start]').click()");

	let how = null;
	for (;;) {
		const s = await ev(`JSON.stringify({ stage: globalThis.androidPage?.stage, api: typeof globalThis.androidEmu, path: globalThis.androidPage?.path, error: globalThis.androidPage?.error })`).then(JSON.parse).catch(() => ({}));
		if (s.stage === "error") throw new Error(`page error: ${s.error}`);
		if (s.stage === "ready" && s.api === "object") { how = s; break; }
		if (secs() > 900) throw new Error(`timeout waiting for ready: ${JSON.stringify(s)}`);
		await sleep(3000);
	}
	step("live android-wasm page booted to ready", true, `at ${secs()} s (path=${how.path}, cdpPort=${cdpPort})`);

	// Drive the live browser page strictly via MCP stdio over CDP
	mcp = spawnMcp(["--cdp", cdpPort]);
	const init = await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mcp-e2e", version: "1.0" } });
	mcp.notify("notifications/initialized");
	step("MCP initialize succeeded", init.result?.serverInfo?.name === "android-wasm-mcp", init.result?.serverInfo);

	const listed = await mcp.request("tools/list");
	const tools = listed.result?.tools ?? [];
	const names = tools.map((t) => t.name);
	step("MCP tools/list exposes full control API",
		tools.length >= 40 && names.includes("apps_install") && names.includes("apps_launch") && names.includes("screenshot") && names.includes("apps_uninstall"),
		{ count: tools.length });

	// Install kwble.apk via MCP
	const apkB64 = readFileSync(path.join(repo, "vendor/build/apps/kwble.apk")).toString("base64");
	const inst = await mcp.request("tools/call", { name: "apps_install", arguments: { apk: apkB64 } });
	const instJson = JSON.parse(inst.result?.content?.[0]?.text ?? "{}");
	step("MCP apps_install installs kwble.apk", !inst.result?.isError && instJson.package === "dev.codefather.kwble", instJson);

	// Launch Settings via MCP (kwble.apk is a headless test helper without a launcher activity)
	const launch = await mcp.request("tools/call", { name: "apps_launch", arguments: { package: "com.android.settings" } });
	const launchJson = JSON.parse(launch.result?.content?.[0]?.text ?? "{}");
	step("MCP apps_launch starts com.android.settings", !launch.result?.isError && /com\.android\.settings/.test(launchJson.activity ?? ""), launchJson);

	// Screenshot via MCP -> native image block with valid PNG
	const shot = await mcp.request("tools/call", { name: "screenshot", arguments: {} });
	const imgBlock = shot.result?.content?.find((c) => c.type === "image");
	const png = imgBlock?.data ? Buffer.from(imgBlock.data, "base64") : Buffer.alloc(0);
	const isPng = png.length > 100 && png.subarray(1, 4).toString() === "PNG";
	const w = isPng ? png.readUInt32BE(16) : 0;
	const h = isPng ? png.readUInt32BE(20) : 0;
	if (isPng) writeFileSync(path.join(outDir, "mcp-screenshot.png"), png);
	step("MCP screenshot returns valid PNG image block", !shot.result?.isError && imgBlock?.mimeType === "image/png" && isPng && w > 0 && h > 0, { width: w, height: h, bytes: png.length });

	// Uninstall kwble via MCP
	const uninst = await mcp.request("tools/call", { name: "apps_uninstall", arguments: { package: "dev.codefather.kwble" } });
	step("MCP apps_uninstall removes dev.codefather.kwble", !uninst.result?.isError, uninst.result?.content?.[0]?.text);

	// Crash check via MCP shell
	const crashRes = await mcp.request("tools/call", { name: "shell", arguments: { cmd: "logcat -b crash -d 2>/dev/null" } });
	const rawCrash = JSON.parse(crashRes.result?.content?.[0]?.text ?? "{}").output ?? "";
	const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
	const unexpected = crashBlocks.filter((b) => !(how.path === "snapshot" && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
	step("no crashes after MCP session", unexpected.length === 0, { unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 500));
} finally {
	if (mcp) await mcp.close().catch(() => {});
	await page.close().catch(() => {});
}

const ok = results.length > 0 && results.every(Boolean);
console.log(`[mcp-e2e] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length}), total ${secs()} s`);
process.exit(ok ? 0 : 1);
