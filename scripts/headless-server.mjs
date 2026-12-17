#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Headless Android HTTP router server (journal#284, #290, #801, #802):
// runs Android in Node with zero GPU / frame-polling overhead and exposes the
// exact same control-API registry (router.mjs + methods.mjs) over HTTP:
//   GET  /health    -> { ok, headless, stage }
//   GET  /describe  -> { methods: [...] }
//   POST /call      -> { name, params } => JSON result or { error: { code, message } }
//
// Usage:
//   node scripts/headless-server.mjs --image /path/to/android.ext4 \
//     [--restore /path/to/android-home.kwsnap] [--persist] \
//     [--host 127.0.0.1] [--port 8765] [--token SECRET] [--wisp wss://...]
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bootAndroid } from "./lib/android-vm.mjs";
import { mockBluetooth } from "./lib/bt-mock.mjs";
import { mockCamera } from "./lib/camera-mock.mjs";
import { registerDeviceMethods } from "./lib/methods.mjs";
import { createRouter } from "./lib/router.mjs";

const MAX_BODY = 64 * 1024 * 1024; // 64 MiB (base64 APKs)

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
	getStage = () => "ready",
	token = process.env.ANDROID_HEADLESS_TOKEN || "",
	debugMode = process.env.MULTITOOL_DEBUG_MODE === "1",
	stepDebug = process.env.MULTITOOL_STEP_DEBUG === "1",
	debugToken = process.env.MULTITOOL_DEBUG_TOKEN || "",
	callbackUrl = process.env.HARNESS_CALLBACK || "",
} = {}) {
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
	const checkAuth = (req, expected) => {
		if (!expected) return true;
		return req.headers.authorization === `Bearer ${expected}`;
	};

	const server = createServer(async (req, res) => {
		const url = (req.url ?? "/").split("?")[0];
		try {
			if (req.method === "GET" && url === "/health") {
				return sendJson(res, 200, { ok: true, headless: true, stage: getStage() });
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
			if (!checkAuth(req, token)) {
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
			return sendJson(res, 404, { error: { code: "not_found", message: `${req.method} ${url}` } });
		} catch (e) {
			return sendJson(res, e?.status ?? 500, { error: { code: "server_error", message: String(e?.message ?? e) } });
		}
	});
	return server;
}

function parseArgs(argv) {
	const opts = { host: "127.0.0.1", port: 8765, persist: false, noHw: false, wisp: null, image: null, restore: null, token: process.env.ANDROID_HEADLESS_TOKEN || "" };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--image") opts.image = argv[++i];
		else if (a === "--restore") opts.restore = argv[++i];
		else if (a === "--host") opts.host = argv[++i];
		else if (a === "--port") opts.port = Number(argv[++i]);
		else if (a === "--token") opts.token = argv[++i];
		else if (a === "--wisp") opts.wisp = argv[++i];
		else if (a === "--persist") opts.persist = true;
		else if (a === "--no-hw") opts.noHw = true;
		else if (a === "--help" || a === "-h") {
			console.log("usage: node scripts/headless-server.mjs --image IMG.ext4 [--restore SNAP.kwsnap] [--persist] [--host 127.0.0.1] [--port 8765] [--token SECRET] [--wisp wss://...] [--no-hw]");
			process.exit(0);
		}
	}
	return opts;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	if (!opts.image) { console.error("error: --image is required"); process.exit(2); }
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	let stage = "loading";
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
		} else if (opts.restore) {
			// Snapshots saved with WITH_NET=1 require a network device on restore.
			devices.net = { kind: "net", backend: { kind: "direct" } };
		}
	}
	const router = createRouter();
	const server = createHeadlessHttpServer({ router, getStage: () => stage, token: opts.token });

	const a = await bootAndroid({
		image: opts.image,
		restore: opts.restore || undefined,
		persist: opts.persist || !!opts.restore,
		headless: true,
		devices,
		log: (m) => console.error(m),
	});
	stage = "booting";
	if (opts.restore) {
		await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 300, what: "restored console" });
	} else {
		await a.waitBoot(900);
	}
	await a.enterHeadless();
	stage = "ready";

	registerDeviceMethods(router, a, {
		headless: true,
		status: () => ({ stage, headless: true, memoryMiB: a.preset?.preset?.hardware?.memory_mib ?? 3072, path: opts.restore ? "snapshot" : "cold" }),
		preset: a.preset,
		bluetooth: bt,
		camera: cam,
		wisp: opts.wisp ? [opts.wisp] : [],
		fetchBytes: async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
	});

	await new Promise((resolve) => server.listen(opts.port, opts.host, resolve));
	const addr = server.address();
	console.log(`[headless] listening http://${opts.host}:${addr.port} (stage=${stage}, methods=${router.describe().length})`);

	const shutdown = async () => {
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
