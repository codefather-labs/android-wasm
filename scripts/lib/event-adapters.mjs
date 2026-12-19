// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Pluggable callback transport adapters for headless Android event streaming
// and reactive control (journal#847, HEV-2 journal#849):
//   - webhook : HTTP POST callbacks with HMAC-SHA256, retry, & inline reactive actions
//   - sse     : Server-Sent Events (GET /events/stream) with Last-Event-ID replay
//   - ws      : Zero-dependency RFC 6455 bidirectional WebSocket (GET /events/ws)
//
// Selected at startup via `--events-adapter webhook|sse|ws|all` (comma-separated).

import { createHash, createHmac, randomUUID } from "node:crypto";
import { compileFilter } from "./events.mjs";
import { executeBatch } from "./router.mjs";

export { executeBatch };

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Parse `--events-adapter` spec ("all", "none", or comma-separated subset of
 * webhook, sse, ws) into `{ webhook: boolean, sse: boolean, ws: boolean }`.
 */
export function parseAdapterList(spec = "all") {
	const raw = String(spec ?? "all").trim().toLowerCase();
	if (!raw || raw === "all") return { webhook: true, sse: true, ws: true };
	if (raw === "none" || raw === "off") return { webhook: false, sse: false, ws: false };
	const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
	const out = { webhook: false, sse: false, ws: false };
	for (const p of parts) {
		if (p === "all") return { webhook: true, sse: true, ws: true };
		if (p === "webhook" || p === "webhooks") out.webhook = true;
		else if (p === "sse") out.sse = true;
		else if (p === "ws" || p === "websocket") out.ws = true;
		else throw new Error(`unknown events adapter: ${JSON.stringify(p)} (expected webhook, sse, ws, all, or none)`);
	}
	return out;
}

/**
 * HTTP Webhook adapter: delivers matching events as JSON POSTs with optional
 * HMAC-SHA256 signature (`X-Android-Wasm-Signature: sha256=<hex>`), exponential
 * backoff retry on 5xx/network failures, and optional inline reactive actions
 * returned by the webhook receiver (`200 OK` JSON `{ actions: [...] }`).
 */
export function createWebhookAdapter({
	bus,
	router = null,
	inlineActions = false,
	maxRetries = 3,
	baseRetryMs = 150,
	timeoutMs = 10000,
	maxInlineDepth = 2,
	log = () => {},
} = {}) {
	const hooks = new Map();
	let inlineDepth = 0;

	const deliver = async (hook, ev) => {
		const deliveryId = randomUUID();
		const payload = JSON.stringify({ deliveryId, webhookId: hook.id, event: ev });
		const headers = {
			"Content-Type": "application/json; charset=utf-8",
			"X-Android-Wasm-Event": ev.type,
			"X-Android-Wasm-Category": ev.category,
			"X-Android-Wasm-Seq": String(ev.seq),
			"X-Android-Wasm-Delivery": deliveryId,
		};
		if (hook.secret) {
			const sig = createHmac("sha256", hook.secret).update(payload).digest("hex");
			headers["X-Android-Wasm-Signature"] = `sha256=${sig}`;
		}
		if (hook.headers && typeof hook.headers === "object") {
			for (const [k, v] of Object.entries(hook.headers)) headers[k] = String(v);
		}

		let lastErr = null;
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(), timeoutMs);
			try {
				const resp = await fetch(hook.url, { method: "POST", headers, body: payload, signal: ac.signal });
				clearTimeout(timer);
				if (resp.status >= 500 && attempt < maxRetries) {
					lastErr = `HTTP ${resp.status}`;
					await sleep(baseRetryMs * (2 ** (attempt - 1)));
					continue;
				}
				if (!resp.ok) {
					hook.stats.failed++;
					hook.stats.lastStatus = resp.status;
					hook.stats.lastError = `HTTP ${resp.status}`;
					return;
				}
				hook.stats.delivered++;
				hook.stats.lastStatus = resp.status;
				hook.stats.lastError = null;
				hook.stats.lastDeliveryAt = Date.now();

				const allowInline = hook.inlineActions ?? inlineActions;
				if (allowInline && router && inlineDepth < maxInlineDepth) {
					const ct = resp.headers.get("content-type") || "";
					if (ct.includes("application/json")) {
						const body = await resp.json().catch(() => null);
						if (body && Array.isArray(body.actions) && body.actions.length > 0) {
							inlineDepth++;
							try {
								const batchRes = await executeBatch(router, body.actions, { stopOnError: !!body.stopOnError });
								hook.stats.inlineActionsExecuted += batchRes.count;
								hook.stats.lastInlineResult = batchRes;
							} finally {
								inlineDepth--;
							}
						}
					}
				}
				return;
			} catch (e) {
				clearTimeout(timer);
				lastErr = String(e?.message ?? e);
				if (attempt < maxRetries) {
					await sleep(baseRetryMs * (2 ** (attempt - 1)));
					continue;
				}
			}
		}
		hook.stats.failed++;
		hook.stats.lastError = lastErr;
		log(`[webhook:${hook.id}] delivery failed (${hook.url}): ${lastErr}`);
	};

	const add = ({ url, filter = {}, secret = "", inlineActions: hookInline, headers = {} } = {}) => {
		if (!url || !/^https?:\/\//i.test(String(url))) {
			throw Object.assign(new Error("webhook url (http:// or https://) is required"), { status: 400, code: "bad_params" });
		}
		const id = randomUUID().slice(0, 12);
		const hook = {
			id,
			url: String(url),
			filter,
			secret: String(secret || ""),
			inlineActions: hookInline !== undefined ? !!hookInline : undefined,
			headers,
			createdAt: Date.now(),
			stats: { delivered: 0, failed: 0, inlineActionsExecuted: 0, lastStatus: null, lastError: null, lastDeliveryAt: null, lastInlineResult: null },
			_queue: Promise.resolve(),
			_unsub: null,
		};
		hook._unsub = bus.subscribe(filter, (ev) => {
			hook._queue = hook._queue.then(() => deliver(hook, ev), () => deliver(hook, ev));
		});
		hooks.set(id, hook);
		return summarize(hook);
	};

	const summarize = (h) => ({
		id: h.id,
		url: h.url,
		filter: h.filter,
		hasSecret: !!h.secret,
		inlineActions: h.inlineActions ?? inlineActions,
		createdAt: h.createdAt,
		stats: { ...h.stats },
	});

	const remove = (id) => {
		const h = hooks.get(id);
		if (!h) return false;
		h._unsub?.();
		hooks.delete(id);
		return true;
	};

	const list = () => [...hooks.values()].map(summarize);
	const flush = () => Promise.all([...hooks.values()].map((h) => h._queue));
	const close = () => { for (const h of hooks.values()) h._unsub?.(); hooks.clear(); };

	return { add, remove, list, flush, close };
}

/** Parse query string parameters into an event filter + sinceSeq. */
export function filterFromSearchParams(searchParams, lastEventId = null) {
	const get = (k) => searchParams.get(k) || undefined;
	const sinceRaw = get("sinceSeq") ?? lastEventId;
	const sinceSeq = sinceRaw !== undefined && sinceRaw !== null && /^\d+$/.test(String(sinceRaw)) ? Number(sinceRaw) : 0;
	const limitRaw = get("limit");
	const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 200;
	return {
		sinceSeq,
		limit,
		filter: {
			categories: get("categories") ?? get("category"),
			types: get("types") ?? get("type"),
			packages: get("packages") ?? get("package"),
			tags: get("tags") ?? get("tag"),
			grep: get("grep"),
		},
	};
}

/**
 * Server-Sent Events adapter (`GET /events/stream`).
 */
export function createSseAdapter({ bus, heartbeatMs = 15000 } = {}) {
	const clients = new Set();

	const handleRequest = (req, res, searchParams) => {
		const { sinceSeq, filter } = filterFromSearchParams(searchParams, req.headers["last-event-id"]);
		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		});
		res.write(`: connected seq=${bus.currentSeq()}\n\n`);

		const sendEvent = (ev) => {
			if (res.writableEnded) return;
			res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
		};

		let lastSent = sinceSeq;
		if (sinceSeq > 0) {
			for (const ev of bus.history({ sinceSeq, limit: 2000, ...filter })) {
				sendEvent(ev);
				lastSent = Math.max(lastSent, ev.seq);
			}
		}

		const unsub = bus.subscribe(filter, (ev) => {
			if (ev.seq <= lastSent) return;
			lastSent = ev.seq;
			sendEvent(ev);
		});
		const hb = setInterval(() => {
			if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
		}, heartbeatMs);
		hb.unref?.();

		const cleanup = () => {
			clearInterval(hb);
			unsub();
			clients.delete(cleanup);
		};
		clients.add(cleanup);
		req.on("close", cleanup);
		req.on("error", cleanup);
	};

	const close = () => {
		for (const fn of [...clients]) fn();
		clients.clear();
	};

	return { handleRequest, clientCount: () => clients.size, close };
}

/** Encode a single unmasked RFC 6455 frame (server -> client). */
function encodeWsFrame(opcode, payloadBuf) {
	const len = payloadBuf.length;
	let header;
	if (len < 126) {
		header = Buffer.alloc(2);
		header[0] = 0x80 | opcode;
		header[1] = len;
	} else if (len < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, payloadBuf]);
}

/**
 * Zero-dependency RFC 6455 bidirectional WebSocket adapter (`GET /events/ws`).
 * Protocol (JSON text frames):
 *   Server -> Client:
 *     { kind: "hello", seq, methods }
 *     { kind: "subscribed", id, replayed }
 *     { kind: "event", event }
 *     { kind: "result", id, ok, result?, error? }
 *   Client -> Server:
 *     { id?, kind: "subscribe", filter?, sinceSeq? }
 *     { id?, kind: "unsubscribe" }
 *     { id, kind: "call", name, params? }
 *     { id, kind: "batch", actions, stopOnError? }
 *     { id?, kind: "ping" }
 */
export function createWsAdapter({ bus, router } = {}) {
	const sockets = new Set();

	const handleUpgrade = (req, socket, head) => {
		const key = req.headers["sec-websocket-key"];
		if (!key) {
			socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
		);
		socket.setNoDelay?.(true);

		const sendJson = (obj) => {
			if (socket.destroyed) return;
			socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8")));
		};

		let unsub = null;
		let lastSent = 0;
		const setSubscription = (filter = {}, sinceSeq = null) => {
			unsub?.();
			unsub = null;
			let replayed = 0;
			if (sinceSeq !== null && sinceSeq !== undefined && Number.isFinite(Number(sinceSeq))) {
				const s = Number(sinceSeq);
				lastSent = s;
				for (const ev of bus.history({ sinceSeq: s, limit: 2000, ...filter })) {
					sendJson({ kind: "event", event: ev });
					lastSent = Math.max(lastSent, ev.seq);
					replayed++;
				}
			}
			const pred = compileFilter(filter);
			unsub = bus.subscribe({}, (ev) => {
				if (ev.seq <= lastSent || !pred(ev)) return;
				lastSent = ev.seq;
				sendJson({ kind: "event", event: ev });
			});
			return replayed;
		};

		// Auto-subscribe if query params are present on the upgrade URL.
		const urlObj = new URL(req.url ?? "/events/ws", "http://localhost");
		if (urlObj.searchParams.has("category") || urlObj.searchParams.has("categories") || urlObj.searchParams.has("type") || urlObj.searchParams.has("package") || urlObj.searchParams.has("sinceSeq") || urlObj.searchParams.get("auto") === "1") {
			const { sinceSeq, filter } = filterFromSearchParams(urlObj.searchParams);
			setSubscription(filter, urlObj.searchParams.has("sinceSeq") ? sinceSeq : null);
		}

		sendJson({ kind: "hello", seq: bus.currentSeq(), methods: router?.describe?.().length ?? 0 });

		const handleMessage = async (text) => {
			let msg;
			try { msg = JSON.parse(text); }
			catch { sendJson({ kind: "result", id: null, ok: false, error: { code: "bad_json", message: "invalid JSON" } }); return; }
			const id = msg?.id ?? null;
			const kind = msg?.kind;

			if (kind === "ping") {
				sendJson({ kind: "pong", id, ts: Date.now() });
			} else if (kind === "subscribe") {
				const replayed = setSubscription(msg.filter ?? {}, msg.sinceSeq ?? null);
				sendJson({ kind: "subscribed", id, replayed, seq: bus.currentSeq() });
			} else if (kind === "unsubscribe") {
				unsub?.();
				unsub = null;
				sendJson({ kind: "unsubscribed", id });
			} else if (kind === "call") {
				if (!router) {
					sendJson({ kind: "result", id, ok: false, error: { code: "unavailable", message: "router not attached" } });
					return;
				}
				if (typeof msg.name !== "string") {
					sendJson({ kind: "result", id, ok: false, error: { code: "bad_params", message: "name (string) is required" } });
					return;
				}
				const res = await router.call(msg.name, msg.params ?? {});
				const ok = !res?.error;
				sendJson({ kind: "result", id, ok, ...(ok ? { result: res } : { error: res.error }) });
			} else if (kind === "batch") {
				if (!router) {
					sendJson({ kind: "result", id, ok: false, error: { code: "unavailable", message: "router not attached" } });
					return;
				}
				try {
					const batchRes = await executeBatch(router, msg.actions, { stopOnError: !!msg.stopOnError });
					sendJson({ kind: "result", id, ok: batchRes.ok, result: batchRes });
				} catch (e) {
					sendJson({ kind: "result", id, ok: false, error: { code: e?.code ?? "bad_params", message: String(e?.message ?? e) } });
				}
			} else {
				sendJson({ kind: "result", id, ok: false, error: { code: "unknown_kind", message: `unknown message kind: ${JSON.stringify(kind)}` } });
			}
		};

		let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
		let fragOpcode = null;
		let fragChunks = [];

		const drain = () => {
			while (buf.length >= 2) {
				const b0 = buf[0];
				const b1 = buf[1];
				const fin = (b0 & 0x80) !== 0;
				const opcode = b0 & 0x0f;
				const masked = (b1 & 0x80) !== 0;
				let len = b1 & 0x7f;
				let off = 2;
				if (len === 126) {
					if (buf.length < 4) return;
					len = buf.readUInt16BE(2);
					off = 4;
				} else if (len === 127) {
					if (buf.length < 10) return;
					len = Number(buf.readBigUInt64BE(2));
					off = 10;
				}
				const maskLen = masked ? 4 : 0;
				if (buf.length < off + maskLen + len) return;
				const payload = Buffer.alloc(len);
				if (masked) {
					const mask = buf.subarray(off, off + 4);
					off += 4;
					for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i & 3];
				} else {
					buf.copy(payload, 0, off, off + len);
				}
				buf = buf.subarray(off + len);

				if (opcode === 0x8) { // close
					try { socket.write(encodeWsFrame(0x8, payload.subarray(0, 2))); } catch {}
					socket.end();
					return;
				}
				if (opcode === 0x9) { // ping -> pong
					try { socket.write(encodeWsFrame(0xA, payload)); } catch {}
					continue;
				}
				if (opcode === 0xA) continue; // pong

				if (opcode === 0x1 || opcode === 0x2) {
					if (fin) {
						if (opcode === 0x1) void handleMessage(payload.toString("utf8"));
					} else {
						fragOpcode = opcode;
						fragChunks = [payload];
					}
				} else if (opcode === 0x0 && fragOpcode !== null) {
					fragChunks.push(payload);
					if (fin) {
						const full = Buffer.concat(fragChunks);
						const op = fragOpcode;
						fragOpcode = null;
						fragChunks = [];
						if (op === 0x1) void handleMessage(full.toString("utf8"));
					}
				}
			}
		};

		const cleanup = () => {
			unsub?.();
			unsub = null;
			sockets.delete(socket);
		};
		sockets.add(socket);
		socket.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drain(); });
		socket.on("close", cleanup);
		socket.on("error", cleanup);
		if (buf.length) drain();
	};

	const close = () => {
		for (const s of [...sockets]) { try { s.destroy(); } catch {} }
		sockets.clear();
	};

	return { handleUpgrade, clientCount: () => sockets.size, close };
}
