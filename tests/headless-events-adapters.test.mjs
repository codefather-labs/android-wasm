#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Mocked integration tests for pluggable callback adapters (HEV-2, journal#849):
// webhook (HMAC-SHA256, retry, inline reactive actions), SSE (Last-Event-ID replay),
// and zero-dependency RFC 6455 bidirectional WebSocket.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { createSseAdapter, createWebhookAdapter, createWsAdapter, parseAdapterList } from "../scripts/lib/event-adapters.mjs";
import { createEventBus } from "../scripts/lib/events.mjs";
import { createRouter } from "../scripts/lib/router.mjs";

async function emitCb(label, text) {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
	}).catch(() => {});
}

function makeMockRouter() {
	const router = createRouter();
	const log = [];
	router.register("browser.open", {
		group: "browser",
		description: "Open URL",
		params: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
	}, async ({ url }) => {
		log.push({ name: "browser.open", url });
		return { ok: true, url };
	});
	router.register("battery.set", {
		group: "hardware",
		description: "Set battery",
		params: { type: "object", properties: { level: { type: "integer" } }, required: ["level"], additionalProperties: false },
	}, async ({ level }) => {
		log.push({ name: "battery.set", level });
		return { level };
	});
	return { router, log };
}

test("parseAdapterList handles all, none, subsets, and rejects unknown names", () => {
	assert.deepEqual(parseAdapterList("all"), { webhook: true, sse: true, ws: true });
	assert.deepEqual(parseAdapterList("none"), { webhook: false, sse: false, ws: false });
	assert.deepEqual(parseAdapterList("webhook,ws"), { webhook: true, sse: false, ws: true });
	assert.deepEqual(parseAdapterList("sse"), { webhook: false, sse: true, ws: false });
	assert.throws(() => parseAdapterList("grpc"), /unknown events adapter/);
});

test("webhook adapter signs HMAC-SHA256, retries 503, and executes inline reactive actions", async () => {
	const bus = createEventBus();
	const { router, log } = makeMockRouter();
	const secret = "test-hmac-secret";
	const received = [];
	let attempts = 0;

	const receiver = createServer((req, res) => {
		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			attempts++;
			const raw = Buffer.concat(chunks).toString("utf8");
			if (attempts === 1) {
				res.writeHead(503);
				res.end("try again");
				return;
			}
			const sig = req.headers["x-android-wasm-signature"];
			const expected = "sha256=" + createHmac("sha256", secret).update(raw).digest("hex");
			received.push({ sig, expected, eventType: req.headers["x-android-wasm-event"], body: JSON.parse(raw) });
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({
				actions: [
					{ name: "browser.open", params: { url: "https://example.com/" } },
					{ name: "battery.set", params: { level: 55 } },
				],
			}));
		});
	});
	await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
	const port = receiver.address().port;

	const webhooks = createWebhookAdapter({ bus, router, inlineActions: true, baseRetryMs: 30, maxRetries: 3 });
	const hook = webhooks.add({
		url: `http://127.0.0.1:${port}/cb`,
		secret,
		filter: { categories: ["activity"] },
	});

	// Non-matching event should be ignored
	bus.publishHal("battery", "battery.level", { level: 80 });
	// Matching event should trigger retry (503 -> 200) and inline actions
	bus.publishLogcat({ t: 300.1, pid: 475, level: "I", tag: "wm_on_resume_called", msg: "[0,1,com.android.settings/.Settings,RESUME]" });
	await webhooks.flush();

	assert.equal(attempts, 2, "must retry once after transient 503");
	assert.equal(received.length, 1);
	assert.equal(received[0].sig, received[0].expected);
	assert.equal(received[0].eventType, "activity.resumed");
	assert.equal(received[0].body.event.package, "com.android.settings");
	assert.deepEqual(log, [
		{ name: "browser.open", url: "https://example.com/" },
		{ name: "battery.set", level: 55 },
	]);
	const stats = webhooks.list().find((h) => h.id === hook.id).stats;
	assert.equal(stats.delivered, 1);
	assert.equal(stats.inlineActionsExecuted, 2);

	webhooks.close();
	receiver.close();
});

test("SSE adapter replays via Last-Event-ID and streams filtered live events", async () => {
	const bus = createEventBus();
	const sse = createSseAdapter({ bus, heartbeatMs: 60000 });
	const srv = createServer((req, res) => {
		const u = new URL(req.url, "http://127.0.0.1");
		sse.handleRequest(req, res, u.searchParams);
	});
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	const port = srv.address().port;

	const e1 = bus.publishHal("telephony", "telephony.sms_received", { from: "+1", text: "first" });
	bus.publishHal("telephony", "telephony.sms_received", { from: "+2", text: "second" });
	bus.publishHal("hardware", "hardware.vibration", { durationMs: 50 });

	const ac = new AbortController();
	const resp = await fetch(`http://127.0.0.1:${port}/events/stream?category=telephony`, {
		headers: { "Last-Event-ID": String(e1.seq) },
		signal: ac.signal,
	});
	assert.equal(resp.status, 200);
	const reader = resp.body.getReader();
	const dec = new TextDecoder();
	let buf = "";

	// Publish a 3rd telephony event after connecting
	setTimeout(() => bus.publishHal("telephony", "telephony.call_incoming", { from: "+3" }), 40);

	const events = [];
	const deadline = Date.now() + 3000;
	while (events.length < 2 && Date.now() < deadline) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += dec.decode(value, { stream: true });
		let idx;
		while ((idx = buf.indexOf("\n\n")) >= 0) {
			const block = buf.slice(0, idx);
			buf = buf.slice(idx + 2);
			const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
			if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
		}
	}
	ac.abort();
	assert.equal(events.length, 2);
	assert.equal(events[0].data.text, "second");
	assert.equal(events[1].type, "telephony.call_incoming");

	sse.close();
	srv.close();
});

test("WebSocket adapter supports bidirectional subscribe, event push, call, and batch", async () => {
	const bus = createEventBus();
	const { router, log } = makeMockRouter();
	const wsAdapter = createWsAdapter({ bus, router });
	const srv = createServer();
	srv.on("upgrade", (req, socket, head) => wsAdapter.handleUpgrade(req, socket, head));
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	const port = srv.address().port;

	const e1 = bus.publishHal("notification", "notification.enqueue", { title: "Missed call" });

	const ws = new WebSocket(`ws://127.0.0.1:${port}/events/ws`);
	const inbox = [];
	const waiters = [];
	ws.addEventListener("message", (ev) => {
		const m = JSON.parse(ev.data);
		const wi = waiters.findIndex((w) => w.pred(m));
		if (wi >= 0) {
			const w = waiters.splice(wi, 1)[0];
			clearTimeout(w.timer);
			w.resolve(m);
		} else {
			inbox.push(m);
		}
	});
	const waitMsg = (pred, timeoutMs = 3000) => new Promise((resolve, reject) => {
		const hit = inbox.findIndex(pred);
		if (hit >= 0) return resolve(inbox.splice(hit, 1)[0]);
		const entry = { pred, resolve, timer: null };
		entry.timer = setTimeout(() => {
			const i = waiters.indexOf(entry);
			if (i >= 0) waiters.splice(i, 1);
			reject(new Error(`ws timeout (inbox=${JSON.stringify(inbox)})`));
		}, timeoutMs);
		waiters.push(entry);
	});

	await new Promise((r) => ws.addEventListener("open", r, { once: true }));
	const hello = await waitMsg((m) => m.kind === "hello");
	assert.equal(hello.methods, 2);

	// Subscribe with replay from seq 0
	ws.send(JSON.stringify({ id: "sub1", kind: "subscribe", filter: { categories: ["notification", "browser"] }, sinceSeq: 0 }));
	const replayed = await waitMsg((m) => m.kind === "event" && m.event.seq === e1.seq);
	assert.equal(replayed.event.type, "notification.enqueue");
	const subAck = await waitMsg((m) => m.kind === "subscribed" && m.id === "sub1");
	assert.equal(subAck.replayed, 1);

	// Push live event & react with call + batch over the same WebSocket
	bus.publishHal("browser", "browser.intent", { url: "https://codefather.dev/" });
	const live = await waitMsg((m) => m.kind === "event" && m.event.type === "browser.intent");
	assert.equal(live.event.data.url, "https://codefather.dev/");

	ws.send(JSON.stringify({ id: "c1", kind: "call", name: "browser.open", params: { url: "https://android-wasm.dev/" } }));
	const c1 = await waitMsg((m) => m.kind === "result" && m.id === "c1");
	assert.equal(c1.ok, true);
	assert.equal(c1.result.url, "https://android-wasm.dev/");

	ws.send(JSON.stringify({
		id: "b1",
		kind: "batch",
		actions: [
			{ name: "battery.set", params: { level: 99 } },
			{ name: "browser.open", params: { url: "https://example.com/" } },
		],
	}));
	const b1 = await waitMsg((m) => m.kind === "result" && m.id === "b1");
	assert.equal(b1.ok, true);
	assert.equal(b1.result.count, 2);
	assert.equal(log.length, 3);

	ws.close();
	wsAdapter.close();
	srv.close();

	await emitCb("hev2-adapters-integration", "4/4 tests passed (parseAdapterList, webhook HMAC+retry+inline, SSE replay, WS bidirectional)");
});
