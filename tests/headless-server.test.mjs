#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Unit + mocked integration test for scripts/headless-server.mjs (HD-1, journal#802).
import assert from "node:assert/strict";
import { createHeadlessHttpServer } from "../scripts/headless-server.mjs";
import { registerDeviceMethods } from "../scripts/lib/methods.mjs";
import { createRouter } from "../scripts/lib/router.mjs";

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[headless-test] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

// Mocked Android device (zero frame reads expected in headless mode).
let frameReads = 0;
const mockDevice = {
	sh0: async (cmd) => {
		if (cmd.includes("cat /proc/uptime")) return "42.50 10.00\n";
		if (cmd.includes("dumpsys battery")) return "  present: true\n  level: 80\n  AC powered: false\n  USB powered: false\n  status: 3\n  health: 2\n  voltage: 3850\n  temperature: 280\n";
		if (cmd.includes("echo hello")) return "hello\n";
		return "";
	},
	top: async () => "com.android.launcher3/.uioverrides.QuickstepLauncher",
	rawFrame: async () => { frameReads++; return { width: 10, height: 10, data: new Uint8ClampedArray(400) }; },
	progress: { snapshot: () => ({ key: "ready", step: "Ready", percent: 100, done: true }) },
};

const router = createRouter();
registerDeviceMethods(router, mockDevice, {
	headless: true,
	status: () => ({ stage: "ready", headless: true, memoryMiB: 3072 }),
	preset: { preset: { build: { model: "SM-S948B" } } },
});

const server = createHeadlessHttpServer({
	router,
	getStage: () => "ready",
	token: "test-secret",
	debugMode: true,
	stepDebug: true,
	debugToken: "dbg-secret",
	callbackUrl: process.env.HARNESS_CALLBACK || "",
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const auth = { Authorization: "Bearer test-secret" };
const dbgAuth = { Authorization: "Bearer dbg-secret" };

try {
	// 1. /health (no auth required)
	const h = await (await fetch(`${base}/health`)).json();
	step("GET /health returns ok & headless:true", h.ok === true && h.headless === true && h.stage === "ready", h);

	// 2. Auth enforcement on /describe
	const unauth = await fetch(`${base}/describe`);
	step("GET /describe without token returns 401", unauth.status === 401, { status: unauth.status });

	// 3. GET /describe with token (fires planned callback: headless-http-describe)
	const desc = await (await fetch(`${base}/describe`, { headers: auth })).json();
	step("GET /describe returns registered methods", Array.isArray(desc.methods) && desc.methods.length >= 20, { count: desc.methods?.length });

	// 4. Env-gated debug router + step breakpoint on POST /call (fires headless-http-call)
	const callP = fetch(`${base}/call`, {
		method: "POST",
		headers: { ...auth, "Content-Type": "application/json" },
		body: JSON.stringify({ name: "shell", params: { cmd: "echo hello" } }),
	});
	// Wait briefly for server to pause at step breakpoint
	let dbgStatus;
	for (let i = 0; i < 20; i++) {
		dbgStatus = await (await fetch(`${base}/debug/status`, { headers: dbgAuth })).json();
		if (dbgStatus.waiting === "shell") break;
		await new Promise((r) => setTimeout(r, 25));
	}
	step("GET /debug/status shows paused step breakpoint on shell", dbgStatus.debugMode === true && dbgStatus.waiting === "shell", dbgStatus);

	const appr = await (await fetch(`${base}/debug/approve`, { method: "POST", headers: dbgAuth })).json();
	step("POST /debug/approve releases step breakpoint", appr.ok === true && appr.approved === true && appr.tag === "shell", appr);

	const shellRes = await (await callP).json();
	step("POST /call shell returns mocked output", shellRes.output === "hello\n", shellRes);

	// 5. screenshot in headless mode returns unsupported without reading frame (fires headless-unsupported-screen)
	const scrP = fetch(`${base}/call`, {
		method: "POST",
		headers: { ...auth, "Content-Type": "application/json" },
		body: JSON.stringify({ name: "screenshot", params: {} }),
	});
	for (let i = 0; i < 20; i++) {
		const st = await (await fetch(`${base}/debug/status`, { headers: dbgAuth })).json();
		if (st.waiting === "screenshot") break;
		await new Promise((r) => setTimeout(r, 25));
	}
	await fetch(`${base}/debug/approve`, { method: "POST", headers: dbgAuth });
	const scrRes = await (await scrP).json();
	step("POST /call screenshot returns unsupported with 0 frame reads", scrRes?.error?.code === "unsupported" && frameReads === 0, { scrRes, frameReads });

	// 6. Debug endpoints disabled when debugMode: false
	const prodServer = createHeadlessHttpServer({ router, debugMode: false });
	await new Promise((r) => prodServer.listen(0, "127.0.0.1", r));
	const prodDbg = await fetch(`http://127.0.0.1:${prodServer.address().port}/debug/status`);
	prodServer.close();
	step("debug router is 404 when MULTITOOL_DEBUG_MODE is off", prodDbg.status === 404, { status: prodDbg.status });
} finally {
	server.close();
}

const ok = results.length > 0 && results.every(Boolean);
console.log(`[headless-test] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
assert.equal(ok, true);
