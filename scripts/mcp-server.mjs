#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 stdio server for android-wasm
// (T7, journal#19, #801, #803). Dynamically maps every method from describe() to an MCP tool.
//
// Backends:
//   --cdp <port|wsUrl>                      Drive a live browser tab's window.androidEmu over CDP
//   --http <url> [--token <secret>]         Drive scripts/headless-server.mjs over HTTP
//   --headless --image IMG [--restore SNAP] Boot an in-process headless Android VM
//
// MCP stdout is reserved strictly for JSON-RPC 2.0 lines; all diagnostics go to stderr.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

// Redirect console.log to stderr so no imported module can corrupt MCP stdio.
console.log = (...a) => console.error(...a);

const argv = process.argv.slice(2);
const opt = (name, def = null) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};
const flag = (name) => argv.includes(`--${name}`);

const cdpArg = opt("cdp", process.env.ANDROID_MCP_CDP ?? null);
const cdpMatch = opt("cdp-match", process.env.ANDROID_MCP_CDP_MATCH ?? null);
const httpArg = opt("http", process.env.ANDROID_MCP_HTTP ?? null);
const httpToken = opt("token", process.env.ANDROID_MCP_TOKEN ?? null);
const headlessFlag = flag("headless");
const imageArg = opt("image", process.env.ANDROID_IMAGE ?? null);
const restoreArg = opt("restore", process.env.ANDROID_RESTORE ?? null);
const presetArg = opt("preset", null);
const wispArg = opt("wisp", process.env.ANDROID_WISP ?? null);
const callbackUrl = process.env.HARNESS_CALLBACK ?? null;

function notifyCallback(label, text) {
	if (!callbackUrl) return;
	fetch(callbackUrl, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
	}).catch(() => {});
}

// --- Backend 1: HTTP (scripts/headless-server.mjs) ---
function createHttpBackend(baseUrl, token) {
	const base = baseUrl.replace(/\/+$/, "");
	const headers = { "Content-Type": "application/json" };
	if (token) headers.Authorization = `Bearer ${token}`;
	return {
		kind: "http",
		async describe() {
			const res = await fetch(`${base}/describe`, { headers });
			if (!res.ok) throw new Error(`HTTP /describe failed (${res.status}): ${await res.text()}`);
			const data = await res.json();
			return data.methods ?? data;
		},
		async call(name, params = {}) {
			const res = await fetch(`${base}/call`, {
				method: "POST",
				headers,
				body: JSON.stringify({ name, params }),
			});
			const data = await res.json().catch(() => ({ error: { code: "http_error", message: `HTTP ${res.status}` } }));
			return data;
		},
		async close() {},
	};
}

// --- Backend 2: CDP (live browser window.androidEmu over WebSocket) ---
function createCdpBackend(target, urlMatch) {
	let ws = null;
	let nextId = 1;
	const pending = new Map();

	async function resolveWsUrl() {
		if (/^wss?:\/\//i.test(target)) return target;
		const base = /^https?:\/\//i.test(target) ? target.replace(/\/+$/, "") : `http://127.0.0.1:${target}`;
		const res = await fetch(`${base}/json/list`);
		if (!res.ok) throw new Error(`CDP /json/list failed (${res.status})`);
		const list = await res.json();
		const pages = list.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && !String(t.url).startsWith("devtools://"));
		if (!pages.length) throw new Error(`no debuggable page targets at ${base}/json/list`);
		let chosen = urlMatch ? pages.find((p) => String(p.url).includes(urlMatch)) : null;
		if (!chosen) chosen = pages.find((p) => /android/i.test(String(p.url)) || /android/i.test(String(p.title))) ?? pages[0];
		return chosen.webSocketDebuggerUrl;
	}

	async function ensureConnected() {
		if (ws && ws.readyState === WebSocket.OPEN) return;
		const wsUrl = await resolveWsUrl();
		ws = new WebSocket(wsUrl);
		await new Promise((resolve, reject) => {
			ws.onopen = resolve;
			ws.onerror = (e) => reject(new Error(`CDP WebSocket error: ${e?.message ?? e}`));
		});
		ws.onmessage = (ev) => {
			let msg;
			try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString()); } catch { return; }
			if (msg.id && pending.has(msg.id)) {
				const { resolve, reject } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
				else resolve(msg.result);
			}
		};
		ws.onclose = () => {
			for (const [, p] of pending) p.reject(new Error("CDP connection closed"));
			pending.clear();
			ws = null;
		};
	}

	async function cdpSend(method, params = {}) {
		await ensureConnected();
		const id = nextId++;
		return new Promise((resolve, reject) => {
			pending.set(id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	}

	async function evalJson(expression) {
		const res = await cdpSend("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (res?.exceptionDetails) {
			const desc = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "Runtime.evaluate exception";
			throw new Error(desc);
		}
		if (res?.result?.value === undefined) return null;
		return typeof res.result.value === "string" ? JSON.parse(res.result.value) : res.result.value;
	}

	return {
		kind: "cdp",
		async describe() {
			const out = await evalJson(`(() => {
				if (!globalThis.androidEmu) throw new Error("window.androidEmu is not available on this page");
				return JSON.stringify(globalThis.androidEmu.describe());
			})()`);
			return Array.isArray(out) ? out : [];
		},
		async call(name, params = {}) {
			return evalJson(`(async () => {
				if (!globalThis.androidEmu) return JSON.stringify({ error: { code: "not_ready", message: "window.androidEmu is not available" } });
				const r = await globalThis.androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)});
				return JSON.stringify(r ?? { ok: true });
			})()`);
		},
		async close() {
			try { ws?.close(); } catch {}
			ws = null;
		},
	};
}

// --- Backend 3: In-process Headless Android VM ---
function createHeadlessBackend() {
	let readyPromise = null;
	let dev = null;

	async function ensureBooted() {
		if (readyPromise) return readyPromise;
		readyPromise = (async () => {
			if (!imageArg) throw new Error("--headless requires --image PATH");
			const [{ existsSync, readFileSync }, pathMod, urlMod, { bootAndroid }, { createRouter }, { registerDeviceMethods }] = await Promise.all([
				import("node:fs"),
				import("node:path"),
				import("node:url"),
				import("./lib/android-vm.mjs"),
				import("./lib/router.mjs"),
				import("./lib/methods.mjs"),
			]);
			const router = createRouter();
			const extra = {};
			if (wispArg) extra.net = { kind: "net", backend: { kind: "wisp", servers: [wispArg] } };
			else if (restoreArg) extra.net = { kind: "net", backend: { kind: "direct" } };
			dev = await bootAndroid({
				image: imageArg,
				preset: presetArg,
				restore: restoreArg,
				headless: true,
				devices: extra,
			});
			const kwcdpPath = pathMod.resolve(pathMod.dirname(urlMod.fileURLToPath(import.meta.url)), "../vendor/build/kwcdp/kwcdp");
			const kwcdpBytes = existsSync(kwcdpPath) ? new Uint8Array(readFileSync(kwcdpPath)) : null;
			const env = {
				status: () => ({ stage: "ready", headless: true, memoryMiB: dev.preset?.preset?.hardware?.memory_mib ?? 3072, path: restoreArg ? "snapshot" : "cold" }),
				preset: dev.preset,
				kwcdpBytes,
				headless: true,
			};
			registerDeviceMethods(router, dev, env);
			if (restoreArg && dev.enterHeadless) await dev.enterHeadless();
			return router;
		})();
		return readyPromise;
	}

	return {
		kind: "headless",
		async describe() {
			const router = await ensureBooted();
			return router.describe();
		},
		async call(name, params = {}) {
			const router = await ensureBooted();
			return router.call(name, params);
		},
		async close() {
			try { await dev?.close(); } catch {}
		},
	};
}

function createBackend() {
	if (httpArg) return createHttpBackend(httpArg, httpToken);
	if (cdpArg) return createCdpBackend(cdpArg, cdpMatch);
	if (headlessFlag) return createHeadlessBackend();
	throw new Error("usage: mcp-server.mjs (--cdp <port|wsUrl> | --http <url> [--token T] | --headless --image IMG [--restore SNAP])");
}

// --- Tool Name Mapping & MCP JSON-RPC 2.0 Core ---
export function toMcpToolName(routerName) {
	return String(routerName).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function toInputSchema(params) {
	if (params && typeof params === "object" && params.type === "object") return params;
	return { type: "object", properties: {}, additionalProperties: false };
}

function sendJsonRpc(msg) {
	process.stdout.write(JSON.stringify(msg) + "\n");
}

async function main() {
	const backend = createBackend();
	const nameMap = new Map(); // mcpName -> routerName

	async function refreshTools() {
		const methods = await backend.describe();
		nameMap.clear();
		const tools = methods.map((m) => {
			const mcpName = toMcpToolName(m.name);
			nameMap.set(mcpName, m.name);
			return {
				name: mcpName,
				description: m.group ? `[${m.group}] ${m.description ?? ""}`.trim() : (m.description ?? m.name),
				inputSchema: toInputSchema(m.params),
			};
		});
		return tools;
	}

	async function handleRequest(req) {
		const { id, method, params } = req;
		// Notifications have no id and expect no response.
		if (id === undefined || id === null) return;

		try {
			if (method === "initialize") {
				const protocolVersion = params?.protocolVersion ?? "2024-11-05";
				notifyCallback("mcp-init", `initialize (${backend.kind}) protocol=${protocolVersion}`);
				sendJsonRpc({
					jsonrpc: "2.0",
					id,
					result: {
						protocolVersion,
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: "android-wasm-mcp", version: "1.0.0" },
					},
				});
				return;
			}

			if (method === "ping") {
				sendJsonRpc({ jsonrpc: "2.0", id, result: {} });
				return;
			}

			if (method === "tools/list") {
				const tools = await refreshTools();
				notifyCallback("mcp-tools-list", `tools/list (${backend.kind}) -> ${tools.length} tools`);
				sendJsonRpc({ jsonrpc: "2.0", id, result: { tools } });
				return;
			}

			if (method === "tools/call") {
				const requested = params?.name;
				if (!requested || typeof requested !== "string") {
					sendJsonRpc({ jsonrpc: "2.0", id, error: { code: -32602, message: "tools/call requires params.name" } });
					return;
				}
				if (nameMap.size === 0) await refreshTools().catch(() => {});
				const routerName = nameMap.get(requested) ?? requested;
				const callArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
				const res = await backend.call(routerName, callArgs);
				const isErr = !!(res && typeof res === "object" && res.error);
				notifyCallback("mcp-tools-call", `tools/call ${requested} (${routerName}) -> ${isErr ? "error:" + (res.error.code ?? "err") : "ok"}`);

				if (isErr) {
					sendJsonRpc({
						jsonrpc: "2.0",
						id,
						result: {
							content: [{ type: "text", text: JSON.stringify(res) }],
							isError: true,
						},
					});
					return;
				}

				if (routerName === "screenshot" && res && typeof res.png === "string") {
					notifyCallback("mcp-screenshot-image", `screenshot image ${res.width ?? "?"}x${res.height ?? "?"} (${res.png.length} b64 chars)`);
					sendJsonRpc({
						jsonrpc: "2.0",
						id,
						result: {
							content: [
								{ type: "image", data: res.png, mimeType: "image/png" },
								{ type: "text", text: JSON.stringify({ width: res.width ?? null, height: res.height ?? null }) },
							],
						},
					});
					return;
				}

				sendJsonRpc({
					jsonrpc: "2.0",
					id,
					result: {
						content: [{ type: "text", text: JSON.stringify(res ?? { ok: true }) }],
					},
				});
				return;
			}

			sendJsonRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
		} catch (e) {
			sendJsonRpc({
				jsonrpc: "2.0",
				id,
				error: { code: -32000, message: e?.message ?? String(e) },
			});
		}
	}

	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	// Serialize requests in order to avoid interleaving stdout or CDP state.
	let chain = Promise.resolve();
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		chain = chain.then(async () => {
			let msg;
			try {
				msg = JSON.parse(trimmed);
			} catch {
				sendJsonRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
				return;
			}
			await handleRequest(msg);
		});
	});

	const shutdown = async () => {
		await backend.close();
		process.exit(0);
	};
	rl.on("close", () => { chain.finally(shutdown); });
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

const isEntry = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""));
if (isEntry) {
	main().catch((e) => {
		console.error(`[mcp] fatal: ${e?.stack ?? e}`);
		process.exit(1);
	});
}
