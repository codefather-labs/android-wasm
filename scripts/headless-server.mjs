#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Headless Android HTTP router + reactive event callbacks server
// (journal#284, #290, #801, #802, #847, #850):
// runs Android in Node with zero GPU / frame-polling overhead and exposes the
// exact same control-API registry (router.mjs + methods.mjs) plus pluggable
// event callback adapters (`--events-adapter webhook|sse|ws|all`):
//   GET    /health         -> { ok, headless, stage, adapters, events }
//   GET    /describe       -> { methods: [...] }
//   POST   /call           -> { name, params } => JSON result or { error }
//   POST   /batch          -> { actions: [{ name, params }], stopOnError? }
//   GET    /events         -> { seq, events: [...] }
//   GET    /events/stream  -> Server-Sent Events (when sse adapter enabled)
//   GET    /events/ws      -> RFC 6455 bidirectional WebSocket (when ws enabled)
//   GET    /webhooks       -> list registered webhooks (when webhook enabled)
//   POST   /webhooks       -> register webhook { url, secret?, filter?, inlineActions? }
//   DELETE /webhooks/:id   -> remove webhook
//
// Usage:
//   node scripts/headless-server.mjs --image /path/to/android.ext4 \
//     [--restore /path/to/android-home.kwsnap] [--persist] \
//     [--host 127.0.0.1] [--port 8765] [--token SECRET] [--wisp wss://...] \
//     [--events-adapter webhook|sse|ws|all] [--webhook https://...] \
//     [--webhook-secret SECRET] [--webhook-events activity,notification] \
//     [--webhook-inline-actions] [--no-extended-events]
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootAndroid } from "./lib/android-vm.mjs";
import { mockBluetooth } from "./lib/bt-mock.mjs";
import { mockCamera } from "./lib/camera-mock.mjs";
import {
	createSseAdapter,
	createWebhookAdapter,
	createWsAdapter,
	filterFromSearchParams,
	parseAdapterList,
} from "./lib/event-adapters.mjs";
import { createEventBus, EVENT_CATEGORIES, startAndroidEventStream } from "./lib/events.mjs";
import { registerDeviceMethods } from "./lib/methods.mjs";
import { createRouter, executeBatch } from "./lib/router.mjs";

const MAX_BODY = 64 * 1024 * 1024; // 64 MiB (base64 APKs)
const CATEGORY_SET = new Set(EVENT_CATEGORIES);

function parseWebhookEventsFilter(spec) {
	if (!spec) return {};
	const parts = String(spec).split(",").map((s) => s.trim()).filter(Boolean);
	if (!parts.length) return {};
	const categories = [];
	const types = [];
	for (const p of parts) {
		if (p.includes(".") || p.includes("*")) types.push(p);
		else if (CATEGORY_SET.has(p)) categories.push(p);
		else types.push(p);
	}
	const out = {};
	if (categories.length) out.categories = categories;
	if (types.length) out.types = types;
	return out;
}

async function postCallback(url, label, text) {
	if (!url) return;
	try {
		await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
		});
	} catch {}
}

function readJsonBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on("data", (c) => {
			size += c.length;
			if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
			chunks.push(c);
		});
		req.on("end", () => {
			try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
			catch { reject(Object.assign(new Error("invalid JSON body"), { status: 400 })); }
		});
		req.on("error", reject);
	});
}

function sendJson(res, status, data) {
	const body = JSON.stringify(data);
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
	res.end(body);
}

/**
 * Create the HTTP server over an existing `router`. Exported for mocked
 * integration tests (tests/headless-server.test.mjs) with zero duplicated logic.
 */
export function createHeadlessHttpServer({
	router,
	eventBus = createEventBus(),
	adapters = process.env.ANDROID_EVENTS_ADAPTER || "all",
	inlineActions = false,
	initialWebhooks = [],
	getStage = () => "ready",
	token = process.env.ANDROID_HEADLESS_TOKEN || "",
	debugMode = process.env.MULTITOOL_DEBUG_MODE === "1",
	stepDebug = process.env.MULTITOOL_STEP_DEBUG === "1",
	debugToken = process.env.MULTITOOL_DEBUG_TOKEN || "",
	callbackUrl = process.env.HARNESS_CALLBACK || "",
	log = () => {},
} = {}) {
	const enabled = typeof adapters === "object" && adapters !== null ? { webhook: !!adapters.webhook, sse: !!adapters.sse, ws: !!adapters.ws } : parseAdapterList(adapters);
	const enabledList = Object.entries(enabled).filter(([, v]) => v).map(([k]) => k);
	const webhookAdapter = enabled.webhook ? createWebhookAdapter({ bus: eventBus, router, inlineActions, log }) : null;
	const sseAdapter = enabled.sse ? createSseAdapter({ bus: eventBus }) : null;
	const wsAdapter = enabled.ws ? createWsAdapter({ bus: eventBus, router }) : null;
	if (webhookAdapter && Array.isArray(initialWebhooks)) {
		for (const wh of initialWebhooks) webhookAdapter.add(wh);
	}

	let calls = 0;
	let callbacksSent = 0;
	let pendingApprove = null;
	const emit = async (label, text) => {
		if (!callbackUrl) return;
		callbacksSent++;
		await postCallback(callbackUrl, label, text);
	};
	const waitIfStepDebug = async (tag) => {
		if (!debugMode || !stepDebug) return;
		await new Promise((resolve) => { pendingApprove = { tag, resolve }; });
	};
	const checkAuth = (req, expected, searchParams = null) => {
		if (!expected) return true;
		if (req.headers.authorization === `Bearer ${expected}`) return true;
		if (searchParams && searchParams.get("token") === expected) return true;
		return false;
	};

	const server = createServer(async (req, res) => {
		const urlObj = new URL(req.url ?? "/", "http://localhost");
		const url = urlObj.pathname;
		try {
			if (req.method === "GET" && url === "/health") {
				return sendJson(res, 200, {
					ok: true,
					headless: true,
					stage: getStage(),
					adapters: enabledList,
					events: eventBus.stats(),
				});
			}
			// Env-gated debug router (Debug Pipeline only, default-off in production).
			if (debugMode && url === "/debug/status" && req.method === "GET") {
				if (!checkAuth(req, debugToken)) return sendJson(res, 401, { error: { code: "unauthorized", message: "invalid debug token" } });
				return sendJson(res, 200, { ok: true, debugMode: true, stepDebug, waiting: pendingApprove?.tag ?? null, calls, callbacksSent });
			}
			if (debugMode && url === "/debug/approve" && req.method === "POST") {
				if (!checkAuth(req, debugToken)) return sendJson(res, 401, { error: { code: "unauthorized", message: "invalid debug token" } });
				const p = pendingApprove;
				pendingApprove = null;
				p?.resolve();
				return sendJson(res, 200, { ok: true, approved: !!p, tag: p?.tag ?? null });
			}
			if (!checkAuth(req, token, urlObj.searchParams)) {
				return sendJson(res, 401, { error: { code: "unauthorized", message: "missing or invalid Bearer token" } });
			}
			if (req.method === "GET" && url === "/describe") {
				const methods = router.describe();
				await emit("headless-http-describe", `describe returned ${methods.length} methods`);
				return sendJson(res, 200, { methods });
			}
			if (req.method === "POST" && url === "/call") {
				const body = await readJsonBody(req);
				if (!body || typeof body.name !== "string") {
					return sendJson(res, 400, { error: { code: "bad_params", message: "body.name (string) is required" } });
				}
				await waitIfStepDebug(body.name);
				calls++;
				const result = await router.call(body.name, body.params ?? {});
				if (body.name === "screenshot" && result?.error?.code === "unsupported") {
					await emit("headless-unsupported-screen", `screenshot -> ${result.error.code}: ${result.error.message}`);
				} else {
					await emit("headless-http-call", `call ${body.name} -> ${result?.error ? `error:${result.error.code}` : "ok"}`);
				}
				return sendJson(res, 200, result);
			}
			if (req.method === "POST" && url === "/batch") {
				const body = await readJsonBody(req);
				if (!body || !Array.isArray(body.actions)) {
					return sendJson(res, 400, { error: { code: "bad_params", message: "body.actions (array) is required" } });
				}
				await waitIfStepDebug("batch");
				calls += body.actions.length;
				const result = await executeBatch(router, body.actions, { stopOnError: !!body.stopOnError });
				return sendJson(res, 200, result);
			}
			if (req.method === "GET" && url === "/events") {
				const { sinceSeq, limit, filter } = filterFromSearchParams(urlObj.searchParams);
				return sendJson(res, 200, {
					seq: eventBus.currentSeq(),
					events: eventBus.history({ sinceSeq, limit, ...filter }),
				});
			}
			if (req.method === "GET" && url === "/events/stream") {
				if (!sseAdapter) {
					return sendJson(res, 404, { error: { code: "adapter_disabled", message: "sse adapter is disabled" } });
				}
				sseAdapter.handleRequest(req, res, urlObj.searchParams);
				return;
			}
			if (url === "/webhooks" && req.method === "GET") {
				if (!webhookAdapter) {
					return sendJson(res, 404, { error: { code: "adapter_disabled", message: "webhook adapter is disabled" } });
				}
				return sendJson(res, 200, { webhooks: webhookAdapter.list() });
			}
			if (url === "/webhooks" && req.method === "POST") {
				if (!webhookAdapter) {
					return sendJson(res, 404, { error: { code: "adapter_disabled", message: "webhook adapter is disabled" } });
				}
				const body = await readJsonBody(req);
				try {
					const created = webhookAdapter.add(body);
					return sendJson(res, 201, created);
				} catch (e) {
					return sendJson(res, 400, { error: { code: "bad_params", message: String(e?.message ?? e) } });
				}
			}
			if (url.startsWith("/webhooks/") && req.method === "DELETE") {
				if (!webhookAdapter) {
					return sendJson(res, 404, { error: { code: "adapter_disabled", message: "webhook adapter is disabled" } });
				}
				const id = decodeURIComponent(url.slice("/webhooks/".length));
				if (!webhookAdapter.remove(id)) {
					return sendJson(res, 404, { error: { code: "not_found", message: `webhook ${JSON.stringify(id)} not found` } });
				}
				return sendJson(res, 200, { ok: true, id });
			}
			return sendJson(res, 404, { error: { code: "not_found", message: `${req.method} ${url}` } });
		} catch (e) {
			return sendJson(res, e?.status ?? 500, { error: { code: "server_error", message: String(e?.message ?? e) } });
		}
	});

	server.on("upgrade", (req, socket, head) => {
		const urlObj = new URL(req.url ?? "/", "http://localhost");
		if (urlObj.pathname !== "/events/ws" || !wsAdapter) {
			socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		if (!checkAuth(req, token, urlObj.searchParams)) {
			socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		wsAdapter.handleUpgrade(req, socket, head);
	});

	server.eventBus = eventBus;
	server.webhooks = webhookAdapter;
	server.closeAdapters = () => {
		webhookAdapter?.close();
		sseAdapter?.close();
		wsAdapter?.close();
	};
	return server;
}

function parseArgs(argv) {
	const opts = {
		host: "127.0.0.1",
		port: 8765,
		persist: false,
		noHw: false,
		wisp: null,
		image: null,
		restore: null,
		token: process.env.ANDROID_HEADLESS_TOKEN || "",
		eventsAdapter: process.env.ANDROID_EVENTS_ADAPTER || "all",
		webhooks: [],
		webhookSecret: process.env.ANDROID_WEBHOOK_SECRET || "",
		webhookEvents: process.env.ANDROID_WEBHOOK_EVENTS || "",
		webhookInlineActions: process.env.ANDROID_WEBHOOK_INLINE_ACTIONS === "1",
		hostLoopback: process.env.ANDROID_HOST_LOOPBACK === "1",
		extendedEvents: true,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--image") opts.image = argv[++i];
		else if (a === "--restore") opts.restore = argv[++i];
		else if (a === "--host") opts.host = argv[++i];
		else if (a === "--port") opts.port = Number(argv[++i]);
		else if (a === "--token") opts.token = argv[++i];
		else if (a === "--wisp") opts.wisp = argv[++i];
		else if (a === "--host-loopback") opts.hostLoopback = true;
		else if (a === "--persist") opts.persist = true;
		else if (a === "--no-hw") opts.noHw = true;
		else if (a === "--events-adapter") opts.eventsAdapter = argv[++i];
		else if (a === "--webhook") opts.webhooks.push(argv[++i]);
		else if (a === "--webhook-secret") opts.webhookSecret = argv[++i];
		else if (a === "--webhook-events") opts.webhookEvents = argv[++i];
		else if (a === "--webhook-inline-actions") opts.webhookInlineActions = true;
		else if (a === "--no-extended-events") opts.extendedEvents = false;
		else if (a === "--help" || a === "-h") {
			console.log(
				"usage: node scripts/headless-server.mjs --image IMG.ext4 [--restore SNAP.kwsnap] [--persist] " +
				"[--host 127.0.0.1] [--port 8765] [--token SECRET] [--wisp wss://...] [--no-hw] " +
				"[--events-adapter webhook|sse|ws|all] [--webhook URL]... [--webhook-secret SECRET] " +
				"[--webhook-events FILTER] [--webhook-inline-actions] [--no-extended-events]"
			);
			process.exit(0);
		}
	}
	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (!opts.image) { console.error("error: --image is required"); process.exit(2); }
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	const eventBus = createEventBus();
	let stage = "loading";
	const setStage = (next, extra = {}) => {
		stage = next;
		eventBus.publish({ category: "lifecycle", type: "lifecycle.stage_changed", tag: "headless", data: { stage: next, ...extra } });
	};
	setStage("loading");

	let bt = null, cam = null;
	const devices = {};
	if (!opts.noHw) {
		const sdk = await import(path.join(unk, "js/core/index.ts"));
		bt = mockBluetooth(sdk);
		cam = mockCamera();
		devices.sound = { onChunk() {} };
		devices.soundIn = { read(buf) { buf.fill(0); return buf.length; } };
		devices.bluetooth = bt.option;
		devices.camera = cam.option;
		if (opts.wisp) {
			devices.net = { kind: "net", backend: { kind: "wisp", servers: [opts.wisp] } };
		} else if (opts.restore || opts.hostLoopback) {
			// Snapshots saved with WITH_NET=1 require a network device on restore.
			devices.net = { kind: "net", backend: { kind: "direct" }, ...(opts.hostLoopback ? { hostLoopback: true } : {}) };
		}
	}
	const router = createRouter();
	const whFilter = parseWebhookEventsFilter(opts.webhookEvents);
	const initialWebhooks = opts.webhooks.map((url) => ({
		url,
		secret: opts.webhookSecret || undefined,
		filter: whFilter,
		inlineActions: opts.webhookInlineActions,
	}));
	const server = createHeadlessHttpServer({
		router,
		eventBus,
		adapters: opts.eventsAdapter,
		inlineActions: opts.webhookInlineActions,
		initialWebhooks,
		getStage: () => stage,
		token: opts.token,
		log: (m) => console.error(m),
	});

	const a = await bootAndroid({
		image: opts.image,
		restore: opts.restore || undefined,
		persist: opts.persist || !!opts.restore,
		headless: true,
		devices,
		onEvent: (e) => eventBus.publishLogcat(e),
		onHalEvent: (cat, type, data) => eventBus.publishHal(cat, type, data),
		log: (m) => console.error(m),
	});
	setStage("booting");
	if (opts.restore) {
		await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 300, what: "restored console" });
	} else {
		await a.waitBoot(900);
	}
	await a.enterHeadless();

	let extStream = null;
	if (opts.extendedEvents) {
		try {
			extStream = await startAndroidEventStream(a, eventBus, { log: (m) => console.error(m) });
		} catch (e) {
			console.error(`[headless] extended event stream unavailable (using kwevents + HAL only): ${e?.message ?? e}`);
		}
	}

	const kwcdpPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../vendor/build/kwcdp/kwcdp");
	const kwcdpBytes = existsSync(kwcdpPath) ? new Uint8Array(readFileSync(kwcdpPath)) : null;

	registerDeviceMethods(router, a, {
		headless: true,
		eventBus,
		kwcdpBytes,
		status: () => ({ stage, headless: true, memoryMiB: a.preset?.preset?.hardware?.memory_mib ?? 3072, path: opts.restore ? "snapshot" : "cold" }),
		preset: a.preset,
		bluetooth: bt,
		camera: cam,
		wisp: opts.wisp ? [opts.wisp] : [],
		fetchBytes: async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
	});

	await new Promise((resolve) => server.listen(opts.port, opts.host, resolve));
	const addr = server.address();
	setStage("ready", { port: addr.port, methods: router.describe().length });
	console.log(`[headless] listening http://${opts.host}:${addr.port} (stage=${stage}, methods=${router.describe().length}, adapters=${opts.eventsAdapter})`);

	const shutdown = async () => {
		setStage("stopping");
		try { await extStream?.stop(); } catch {}
		server.closeAdapters();
		server.close();
		try { await a.stop?.(); } catch {}
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	main().catch((e) => { console.error(e); process.exit(1); });
}
