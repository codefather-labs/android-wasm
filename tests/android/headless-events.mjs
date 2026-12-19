#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Live headless Android E2E test for reactive event callbacks (HEV-4, journal#847, #851):
//   node tests/android/headless-events.mjs IMAGE.ext4 [SNAP.kwsnap]
//
// Verifies on real headless Android:
//   1. Startup with `--events-adapter all --webhook ... --webhook-secret ... --webhook-inline-actions`
//   2. Bidirectional WebSocket `/events/ws` subscription + HMAC-signed HTTP webhook receiver
//   3. Reactive chain:
//        apps.launch(com.android.settings)
//          -> real Android activity.* callback arrives on webhook & WS
//          -> webhook responds with inline action: browser.open("https://example.com/")
//          -> headless-server launches org.chromium.chrome & emits activity.*/browser.* callback
//   4. Bidirectional WS control: sms.receive & battery.set over WS -> telephony.sms_received & battery.* callbacks
//   5. events.history, notifications.list, POST /batch, and 0 unexpected crashes
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [image, snap] = process.argv.slice(2);
if (!image) { console.error("usage: headless-events.mjs IMAGE.ext4 [SNAP.kwsnap]"); process.exit(2); }

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const port = 18800 + Math.floor(Math.random() * 400);
const token = "hev4-e2e-token";
const webhookSecret = "hev4-hmac-secret";
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[hev4-e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

const webhookEvents = [];
let badHmacCount = 0;
let inlineTriggered = false;
const hookWaiters = [];
const notifyHook = (ev) => {
	webhookEvents.push(ev);
	for (let i = hookWaiters.length - 1; i >= 0; i--) {
		if (hookWaiters[i].pred(ev)) {
			const w = hookWaiters.splice(i, 1)[0];
			clearTimeout(w.timer);
			w.resolve(ev);
		}
	}
};
const waitHookEvent = (pred, timeoutMs, label) => {
	const existing = webhookEvents.find(pred);
	if (existing) return Promise.resolve(existing);
	return new Promise((resolve, reject) => {
		const entry = { pred, resolve, timer: null };
		entry.timer = setTimeout(() => {
			const idx = hookWaiters.indexOf(entry);
			if (idx >= 0) hookWaiters.splice(idx, 1);
			reject(new Error(`timeout waiting for webhook event: ${label}`));
		}, timeoutMs);
		hookWaiters.push(entry);
	});
};

// Local HTTP webhook receiver with HMAC-SHA256 verification and inline reactive action
const hookSrv = createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const raw = Buffer.concat(chunks).toString("utf8");
	const expectedSig = `sha256=${createHmac("sha256", webhookSecret).update(raw).digest("hex")}`;
	if (req.headers["x-android-wasm-signature"] !== expectedSig) badHmacCount++;
	let body;
	try { body = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
	const ev = body.event;
	notifyHook(ev);

	// Reactive inline action: when Settings opens, immediately open https://example.com/ in Chromium
	if (!inlineTriggered && ev?.category === "activity" && ev?.package === "com.android.settings") {
		inlineTriggered = true;
		console.log(`[hev4-e2e] webhook triggered inline reactive action browser.open on ${ev.type} (${ev.package})`);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			actions: [{ name: "browser.open", params: { url: "https://example.com/" } }],
		}));
		return;
	}
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end("{}");
});

await new Promise((r) => hookSrv.listen(0, "127.0.0.1", r));
const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/webhook`;

const args = [
	path.join(repo, "scripts/headless-server.mjs"),
	"--image", image,
	"--port", String(port),
	"--token", token,
	"--events-adapter", "all",
	"--webhook", hookUrl,
	"--webhook-secret", webhookSecret,
	"--webhook-inline-actions",
];
if (snap) args.push("--restore", snap);

const srv = spawn(process.execPath, args, { cwd: repo, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
srv.stderr.on("data", (d) => process.stderr.write(d));
process.on("exit", () => { try { srv.kill("SIGTERM"); } catch {} });

const base = `http://127.0.0.1:${port}`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const call = async (name, params = {}) => (await fetch(`${base}/call`, { method: "POST", headers, body: JSON.stringify({ name, params }) })).json();

let ws = null;
try {
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("headless server startup timeout")), 600000);
		let buf = "";
		srv.stdout.on("data", (d) => {
			buf += d.toString();
			process.stdout.write(d);
			if (buf.includes("[headless] listening")) { clearTimeout(timer); resolve(); }
		});
		srv.on("exit", (code) => { clearTimeout(timer); reject(new Error(`headless server exited early (${code})`)); });
	});

	// 1. Health & adapters check
	const health = await (await fetch(`${base}/health`)).json();
	step("GET /health reports ready, headless & all adapters",
		health.ok === true && health.headless === true && health.stage === "ready" &&
		Array.isArray(health.adapters) && health.adapters.includes("webhook") && health.adapters.includes("sse") && health.adapters.includes("ws"),
		health);

	// 2. Connect bidirectional WebSocket
	ws = new WebSocket(`ws://127.0.0.1:${port}/events/ws?token=${token}`);
	const wsEvents = [];
	const wsEventWaiters = [];
	const wsRpcWaiters = new Map();
	let helloMsg = null;
	let helloResolve = null;
	const helloP = new Promise((r) => { helloResolve = r; });

	ws.addEventListener("message", (e) => {
		const msg = JSON.parse(String(e.data));
		if (msg.kind === "hello") { helloMsg = msg; helloResolve?.(msg); return; }
		if (msg.kind === "event") {
			wsEvents.push(msg.event);
			for (let i = wsEventWaiters.length - 1; i >= 0; i--) {
				if (wsEventWaiters[i].pred(msg.event)) {
					const w = wsEventWaiters.splice(i, 1)[0];
					clearTimeout(w.timer);
					w.resolve(msg.event);
				}
			}
			return;
		}
		if (msg.id && wsRpcWaiters.has(msg.id)) {
			const w = wsRpcWaiters.get(msg.id);
			wsRpcWaiters.delete(msg.id);
			clearTimeout(w.timer);
			w.resolve(msg);
		}
	});

	const wsRpc = (payload, timeoutMs = 120000) => new Promise((resolve, reject) => {
		const id = payload.id;
		const timer = setTimeout(() => { wsRpcWaiters.delete(id); reject(new Error(`WS RPC timeout: ${id}`)); }, timeoutMs);
		wsRpcWaiters.set(id, { resolve, timer });
		ws.send(JSON.stringify(payload));
	});
	const waitWsEvent = (pred, timeoutMs, label) => {
		const existing = wsEvents.find(pred);
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve, reject) => {
			const entry = { pred, resolve, timer: null };
			entry.timer = setTimeout(() => {
				const idx = wsEventWaiters.indexOf(entry);
				if (idx >= 0) wsEventWaiters.splice(idx, 1);
				reject(new Error(`timeout waiting for WS event: ${label}`));
			}, timeoutMs);
			wsEventWaiters.push(entry);
		});
	};

	await helloP;
	const subRes = await wsRpc({ id: "sub-1", kind: "subscribe", filter: {}, sinceSeq: 0 }, 15000);
	step("WebSocket /events/ws connects and subscribes",
		helloMsg?.kind === "hello" && subRes?.kind === "subscribed",
		{ methods: helloMsg?.methods, replayed: subRes?.replayed });

	// 3. Reactive chain: launch Settings -> webhook receives activity.* -> returns inline browser.open -> Chromium opens!
	const launchRes = await call("apps.launch", { package: "com.android.settings" });
	step("apps.launch com.android.settings succeeds", !launchRes.error, launchRes);

	const [hookSettingsEv, wsSettingsEv] = await Promise.all([
		waitHookEvent((e) => e.category === "activity" && e.package === "com.android.settings", 45000, "Settings activity on webhook"),
		waitWsEvent((e) => e.category === "activity" && e.package === "com.android.settings", 45000, "Settings activity on WS"),
	]);
	step("Settings launch emitted real activity.* callback to both webhook & WS",
		!!hookSettingsEv && !!wsSettingsEv && inlineTriggered,
		{ webhookType: hookSettingsEv?.type, wsType: wsSettingsEv?.type, inlineTriggered });

	const [hookChromeEv, wsChromeEv] = await Promise.all([
		waitHookEvent((e) => (e.category === "activity" || e.category === "browser") && e.package === "org.chromium.chrome", 90000, "Chromium activity/browser on webhook"),
		waitWsEvent((e) => (e.category === "activity" || e.category === "browser") && e.package === "org.chromium.chrome", 90000, "Chromium activity/browser on WS"),
	]);
	const stAfter = await call("status");
	step("webhook inline action browser.open opened Chromium and emitted org.chromium.chrome callback",
		!!hookChromeEv && !!wsChromeEv && String(stAfter.top ?? "").includes("org.chromium.chrome"),
		{ webhookType: hookChromeEv?.type, wsType: wsChromeEv?.type, top: stAfter.top });

	// 4. Bidirectional WS control: sms.receive & battery.set -> real HAL & Android callbacks
	const smsCall = await wsRpc({ id: "ws-sms", kind: "call", name: "sms.receive", params: { from: "+15550199", text: "HEV4 reactive check" } }, 30000);
	const [hookSmsEv, wsSmsEv] = await Promise.all([
		waitHookEvent((e) => e.type === "telephony.sms_received", 20000, "telephony.sms_received on webhook"),
		waitWsEvent((e) => e.type === "telephony.sms_received", 20000, "telephony.sms_received on WS"),
	]);
	step("WS call sms.receive emitted telephony.sms_received to webhook & WS",
		smsCall.ok === true && !!hookSmsEv && !!wsSmsEv,
		{ from: wsSmsEv?.data?.from, text: wsSmsEv?.data?.text });

	const batCall = await wsRpc({ id: "ws-bat", kind: "call", name: "battery.set", params: { level: 77, plugged: "usb" } }, 30000);
	const wsBatEv = await waitWsEvent((e) => e.category === "battery", 30000, "battery.* on WS");
	step("WS call battery.set emitted real Android battery.* event",
		batCall.ok === true && batCall.result?.level === 77 && !!wsBatEv,
		{ level: batCall.result?.level, type: wsBatEv?.type, data: wsBatEv?.data });

	// 5. events.history, notifications.list, POST /batch, HMAC verification
	const hist = await call("events.history", { limit: 100 });
	const hasAct = hist.events?.some((e) => e.category === "activity");
	const hasSms = hist.events?.some((e) => e.type === "telephony.sms_received");
	step("events.history returns normalized event log", Array.isArray(hist.events) && hist.events.length > 0 && hasAct && hasSms,
		{ seq: hist.seq, count: hist.events?.length });

	const notifs = await call("notifications.list");
	step("notifications.list parses active Android notifications", Array.isArray(notifs.notifications),
		{ count: notifs.notifications?.length });

	const batch = await (await fetch(`${base}/batch`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			actions: [
				{ name: "battery.get", params: {} },
				{ name: "events.history", params: { category: "telephony", limit: 10 } },
			],
		}),
	})).json();
	step("POST /batch executes actions sequentially",
		batch.ok === true && batch.count === 2 && batch.results[0].result?.level === 77 && batch.results[1].result?.events?.length >= 1,
		{ count: batch.count, level: batch.results?.[0]?.result?.level });

	step("all webhook deliveries had valid HMAC-SHA256 signatures",
		webhookEvents.length >= 3 && badHmacCount === 0,
		{ deliveries: webhookEvents.length, badHmacCount });

	// 6. Crash check
	const rawCrash = (await call("shell", { cmd: "logcat -b crash -d 2>/dev/null" })).output ?? "";
	const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
	const unexpected = crashBlocks.filter((b) => !(snap && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
	step("no unexpected crashes", unexpected.length === 0, { unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	try { ws?.close(); } catch {}
	srv.kill("SIGTERM");
	await new Promise((r) => hookSrv.close(r));
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[hev4-e2e] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
