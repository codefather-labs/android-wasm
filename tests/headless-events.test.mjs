// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Mocked integration tests for HEV-3 (journal#847, #850):
//   - Adapter selection (--events-adapter webhook | ws | all)
//   - New reactive control methods (browser.open, intent.start, ui.tapText,
//     notifications.list, events.history, events.wait, batch)
//   - HTTP endpoints (POST /batch, GET /events, GET/POST/DELETE /webhooks,
//     GET /events/stream, GET /events/ws) + Bearer auth
//   - Reactive webhook inline actions & bidirectional WebSocket flows
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { createHeadlessHttpServer } from "../scripts/headless-server.mjs";
import { createEventBus } from "../scripts/lib/events.mjs";
import { registerDeviceMethods } from "../scripts/lib/methods.mjs";
import { createRouter } from "../scripts/lib/router.mjs";

const SAMPLE_NOTIF_DUMPSYS = `
  Notification List:
    NotificationRecord(0x1a2b3c4d pkg=com.android.messaging user=UserHandle{0} id=42 tag=sms_1 score=0 key=0|com.android.messaging|42|sms_1|10123: Notification(channel=default))
      postTime=1797700001234
      extras={
        android.title=String (Alice)
        android.text=String (Your code is 9942)
      }
    NotificationRecord(0x5e6f7a8b pkg=org.chromium.chrome user=UserHandle{0} id=7 tag=null score=0 key=0|org.chromium.chrome|7|null|10145: Notification(channel=downloads))
      when=1797700005678
      extras={
        android.title=String (Download complete)
        android.text=CharSequence (report.pdf)
      }
`;

function createMockDevice() {
	const shellLog = [];
	const taps = [];
	const device = {
		shellLog,
		taps,
		async wake() {},
		async tap(x, y) { taps.push({ x, y }); },
		async sh0(cmd) {
			shellLog.push(cmd);
			if (cmd.startsWith("am start -W")) {
				const isChrome = cmd.includes("https://") || cmd.includes("org.chromium.chrome");
				const act = isChrome
					? "org.chromium.chrome/com.google.android.apps.chrome.Main"
					: "com.android.settings/.Settings";
				return `Starting: Intent { ... }\nStatus: ok\nLaunchState: WARM\nActivity: ${act}\nTotalTime: 185\nWaitTime: 192\nComplete\n`;
			}
			if (cmd.startsWith("dumpsys notification")) return SAMPLE_NOTIF_DUMPSYS;
			if (cmd.startsWith("cat /proc/uptime")) return "123.45 456.78\n";
			return "";
		},
		async top() { return "com.android.launcher3/.uioverrides.QuickstepLauncher"; },
		async uiDump() { return "<hierarchy/>"; },
		uiNodes() {
			return [
				{ text: "Accept & continue", desc: "", cls: "android.widget.Button", x: 720, y: 2400, w: 400, h: 120 },
				{ text: "", desc: "Search or type URL", cls: "android.widget.EditText", x: 720, y: 260, w: 1200, h: 110 },
			];
		},
		location: { get: () => ({ lat: 44.4268, lon: 26.1025, alt: 80, accuracy: 5, speed: 0, bearing: 0, connected: true }), set: (p) => p },
	};
	return device;
}

async function startServer(opts) {
	const srv = createHeadlessHttpServer(opts);
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	const { port } = srv.address();
	return { srv, baseUrl: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/events/ws` };
}

test("adapter selection disables unselected transports with 404", async () => {
	const router = createRouter();
	const bus = createEventBus();

	// 1) webhook only -> SSE and WS disabled
	const { srv: s1, baseUrl: b1, wsUrl: w1 } = await startServer({ router, eventBus: bus, adapters: "webhook" });
	try {
		const h = await (await fetch(`${b1}/health`)).json();
		assert.deepEqual(h.adapters, ["webhook"]);
		assert.equal((await fetch(`${b1}/webhooks`)).status, 200);
		assert.equal((await fetch(`${b1}/events/stream`)).status, 404);
		await assert.rejects(() => new Promise((resolve, reject) => {
			const ws = new WebSocket(w1);
			ws.addEventListener("open", () => { ws.close(); resolve(); });
			ws.addEventListener("error", () => reject(new Error("rejected")));
		}));
	} finally {
		s1.closeAdapters();
		await new Promise((r) => s1.close(r));
	}

	// 2) ws only -> webhook and SSE disabled
	const { srv: s2, baseUrl: b2, wsUrl: w2 } = await startServer({ router, eventBus: bus, adapters: "ws" });
	try {
		const h = await (await fetch(`${b2}/health`)).json();
		assert.deepEqual(h.adapters, ["ws"]);
		assert.equal((await fetch(`${b2}/webhooks`)).status, 404);
		assert.equal((await fetch(`${b2}/events/stream`)).status, 404);
		const hello = await new Promise((resolve, reject) => {
			const ws = new WebSocket(w2);
			ws.addEventListener("message", (e) => { ws.close(); resolve(JSON.parse(String(e.data))); });
			ws.addEventListener("error", reject);
		});
		assert.equal(hello.kind, "hello");
	} finally {
		s2.closeAdapters();
		await new Promise((r) => s2.close(r));
	}
});

test("new reactive control methods: browser.open, intent.start, ui.tapText, notifications.list, events.*, batch", async () => {
	const device = createMockDevice();
	const bus = createEventBus();
	const router = createRouter();
	registerDeviceMethods(router, device, { headless: true, eventBus: bus, status: () => ({ stage: "ready" }) });

	// browser.open
	const bRes = await router.call("browser.open", { url: "https://example.com/?a=1&b=2" });
	assert.equal(bRes.url, "https://example.com/?a=1&b=2");
	assert.equal(bRes.activity, "org.chromium.chrome/com.google.android.apps.chrome.Main");
	assert.equal(bRes.totalTimeMs, 185);
	assert.match(device.shellLog.at(-1), /am start -W -a android\.intent\.action\.VIEW -d 'https:\/\/example\.com\/\?a=1&b=2'/);

	// browser.open rejects non-http(s) URLs
	const bBad = await router.call("browser.open", { url: "javascript:alert(1)" });
	assert.equal(bBad.error?.code, "bad_params");

	// intent.start with extras
	const iRes = await router.call("intent.start", {
		action: "android.intent.action.VIEW",
		data: "myapp://profile/42",
		category: "android.intent.category.BROWSABLE",
		flags: 268435456,
		extras: { user: "alice", dark: true, count: 3, ratio: 1.5 },
	});
	assert.equal(iRes.totalTimeMs, 185);
	const iCmd = device.shellLog.at(-1);
	assert.match(iCmd, /--es 'user' 'alice'/);
	assert.match(iCmd, /--ez 'dark' true/);
	assert.match(iCmd, /--ei 'count' 3/);
	assert.match(iCmd, /--ef 'ratio' 1\.5/);

	// ui.tapText (exact and regex on content-desc)
	const t1 = await router.call("ui.tapText", { text: "Accept & continue", timeoutS: 2 });
	assert.equal(t1.tapped, true);
	assert.deepEqual(device.taps.at(-1), { x: 720, y: 2400 });
	const t2 = await router.call("ui.tapText", { text: "/Search or type/i", timeoutS: 2 });
	assert.equal(t2.tapped, true);
	assert.deepEqual(device.taps.at(-1), { x: 720, y: 260 });

	// notifications.list
	const nRes = await router.call("notifications.list", {});
	assert.equal(nRes.notifications.length, 2);
	assert.equal(nRes.notifications[0].package, "com.android.messaging");
	assert.equal(nRes.notifications[0].title, "Alice");
	assert.equal(nRes.notifications[0].text, "Your code is 9942");
	assert.equal(nRes.notifications[0].postTime, 1797700001234);
	assert.equal(nRes.notifications[1].package, "org.chromium.chrome");
	assert.equal(nRes.notifications[1].tag, null);

	// events.wait + events.history
	const waitP = router.call("events.wait", { category: "telephony", timeoutS: 3 });
	setTimeout(() => bus.publishHal("telephony", "telephony.sms_received", { from: "+15550199", text: "hi" }), 20);
	const awaited = await waitP;
	assert.equal(awaited.type, "telephony.sms_received");
	const hist = await router.call("events.history", { category: "telephony" });
	assert.equal(hist.events.length, 1);
	assert.equal(hist.events[0].data.from, "+15550199");

	// batch (with stopOnError)
	const batchRes = await router.call("batch", {
		stopOnError: true,
		actions: [
			{ name: "browser.open", params: { url: "https://codefather.dev/" } },
			{ name: "does.not.exist", params: {} },
			{ name: "notifications.list", params: {} },
		],
	});
	assert.equal(batchRes.ok, false);
	assert.equal(batchRes.count, 2);
	assert.equal(batchRes.results[0].ok, true);
	assert.equal(batchRes.results[1].ok, false);
});

test("end-to-end headless HTTP server: auth, POST /batch, GET /events, webhook inline actions, SSE, and WS reactive flow", async () => {
	const device = createMockDevice();
	const bus = createEventBus();
	const router = createRouter();
	registerDeviceMethods(router, device, { headless: true, eventBus: bus, status: () => ({ stage: "ready" }) });

	const TOKEN = "test-bearer-token";
	const SECRET = "webhook-hmac-secret";
	const authHeaders = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

	// Local webhook receiver that verifies HMAC and returns an inline browser.open action
	const receivedHooks = [];
	const hookSrv = createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks).toString("utf8");
		const expectedSig = `sha256=${createHmac("sha256", SECRET).update(raw).digest("hex")}`;
		assert.equal(req.headers["x-android-wasm-signature"], expectedSig);
		const body = JSON.parse(raw);
		receivedHooks.push(body);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			actions: [{ name: "browser.open", params: { url: "https://example.com/from-webhook" } }],
		}));
	});
	await new Promise((r) => hookSrv.listen(0, "127.0.0.1", r));
	const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/cb`;

	const { srv, baseUrl, wsUrl } = await startServer({
		router,
		eventBus: bus,
		adapters: "all",
		inlineActions: true,
		token: TOKEN,
	});

	try {
		// Unauthenticated /events rejected with 401
		assert.equal((await fetch(`${baseUrl}/events`)).status, 401);

		// Register webhook via POST /webhooks
		const regResp = await fetch(`${baseUrl}/webhooks`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ url: hookUrl, secret: SECRET, filter: { categories: ["notification"] }, inlineActions: true }),
		});
		assert.equal(regResp.status, 201);
		const created = await regResp.json();
		assert.equal(created.hasSecret, true);

		// List webhooks
		const list = await (await fetch(`${baseUrl}/webhooks`, { headers: authHeaders })).json();
		assert.equal(list.webhooks.length, 1);

		// Emit notification event -> triggers webhook -> triggers inline browser.open
		bus.publishLogcat({ tag: "notification_enqueue", msg: "[10123,42,com.android.messaging,1,sms_1,0]" });
		await srv.webhooks.flush();
		assert.equal(receivedHooks.length, 1);
		assert.equal(receivedHooks[0].event.type, "notification.enqueue");
		assert.ok(device.shellLog.some((c) => c.includes("https://example.com/from-webhook")));

		// GET /events returns history
		const evs = await (await fetch(`${baseUrl}/events?category=notification`, { headers: authHeaders })).json();
		assert.equal(evs.events.length, 1);

		// POST /batch executes sequentially
		const batchResp = await (await fetch(`${baseUrl}/batch`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				actions: [
					{ name: "ui.tapText", params: { text: "Accept & continue", timeoutS: 2 } },
					{ name: "notifications.list", params: {} },
				],
			}),
		})).json();
		assert.equal(batchResp.ok, true);
		assert.equal(batchResp.count, 2);
		assert.equal(batchResp.results[0].result.tapped, true);
		assert.equal(batchResp.results[1].result.notifications.length, 2);

		// WebSocket reactive flow with ?token= query auth
		const ws = new WebSocket(`${wsUrl}?token=${TOKEN}`);
		const inbox = [];
		const waiters = [];
		ws.addEventListener("message", (e) => {
			const msg = JSON.parse(String(e.data));
			if (waiters.length) waiters.shift()(msg);
			else inbox.push(msg);
		});
		const nextMsg = () => inbox.length ? Promise.resolve(inbox.shift()) : new Promise((r) => waiters.push(r));

		const hello = await nextMsg();
		assert.equal(hello.kind, "hello");
		ws.send(JSON.stringify({ id: "s1", kind: "subscribe", filter: { categories: ["telephony"] } }));
		const sub = await nextMsg();
		assert.equal(sub.kind, "subscribed");

		bus.publishHal("telephony", "telephony.sms_received", { from: "+15550100", text: "Open link" });
		const evMsg = await nextMsg();
		assert.equal(evMsg.kind, "event");
		assert.equal(evMsg.event.type, "telephony.sms_received");

		// React over the same WebSocket by calling browser.open
		ws.send(JSON.stringify({ id: "c1", kind: "call", name: "browser.open", params: { url: "https://example.com/from-ws" } }));
		const callRes = await nextMsg();
		assert.equal(callRes.kind, "result");
		assert.equal(callRes.id, "c1");
		assert.equal(callRes.ok, true);
		assert.equal(callRes.result.url, "https://example.com/from-ws");
		ws.close();

		// Delete webhook
		const delResp = await fetch(`${baseUrl}/webhooks/${created.id}`, { method: "DELETE", headers: authHeaders });
		assert.equal(delResp.status, 200);
		const afterDel = await (await fetch(`${baseUrl}/webhooks`, { headers: authHeaders })).json();
		assert.equal(afterDel.webhooks.length, 0);
	} finally {
		srv.closeAdapters();
		await new Promise((r) => srv.close(r));
		await new Promise((r) => hookSrv.close(r));
	}
});
