#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Unit + mocked integration test for scripts/mcp-server.mjs (AG-1, journal#19, #803).
// Tests both --http and --cdp backends over real MCP JSON-RPC 2.0 stdio with zero dependencies.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(repo, "scripts/mcp-server.mjs");

// 1x1 valid PNG (base64)
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const MOCK_METHODS = [
	{ name: "status", group: "system", description: "Emulator status.", params: { type: "object", properties: {}, additionalProperties: false } },
	{ name: "battery.get", group: "hardware", description: "Read virtual battery.", params: { type: "object", properties: {}, additionalProperties: false } },
	{ name: "screenshot", group: "screen", description: "Take a PNG screenshot.", params: { type: "object", properties: {}, additionalProperties: false } },
	{ name: "apps.install", group: "apps", description: "Install an APK.", params: { type: "object", properties: { apk: { type: "string" } }, required: ["apk"], additionalProperties: false } },
	{ name: "fail.test", group: "system", description: "Always errors.", params: { type: "object", properties: {}, additionalProperties: false } },
];

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[mcp-test] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

function spawnMcpClient(args) {
	const child = spawn(process.execPath, [serverPath, ...args], {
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
		request(method, params = {}) {
			const myId = id++;
			return new Promise((resolve, reject) => {
				const t = setTimeout(() => reject(new Error(`MCP timeout on ${method}`)), 10000);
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

// --- Mock 1: HTTP backend (headless-server.mjs contract) ---
function startMockHttp(token) {
	const seenCalls = [];
	const srv = http.createServer((req, res) => {
		if (req.headers.authorization !== `Bearer ${token}`) {
			res.writeHead(401, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ error: { code: "unauthorized", message: "bad token" } }));
		}
		if (req.method === "GET" && req.url === "/describe") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify({ methods: MOCK_METHODS }));
		}
		if (req.method === "POST" && req.url === "/call") {
			let body = "";
			req.on("data", (c) => { body += c; });
			req.on("end", () => {
				const { name, params } = JSON.parse(body);
				seenCalls.push({ name, params });
				res.writeHead(200, { "Content-Type": "application/json" });
				if (name === "battery.get") return res.end(JSON.stringify({ present: true, level: 80, temperatureC: 28 }));
				if (name === "screenshot") return res.end(JSON.stringify({ png: TINY_PNG_B64, width: 1, height: 1 }));
				if (name === "fail.test") return res.end(JSON.stringify({ error: { code: "boom", message: "simulated failure" } }));
				return res.end(JSON.stringify({ ok: true }));
			});
			return;
		}
		res.writeHead(404);
		res.end();
	});
	return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, port: srv.address().port, seenCalls })));
}

// --- Mock 2: CDP WebSocket server (minimal RFC 6455 text frames) ---
function wsSendText(socket, text) {
	const payload = Buffer.from(text, "utf8");
	let header;
	if (payload.length < 126) {
		header = Buffer.from([0x81, payload.length]);
	} else if (payload.length < 65536) {
		header = Buffer.alloc(4);
		header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
	}
	socket.write(Buffer.concat([header, payload]));
}

function startMockCdp() {
	let port = 0;
	const seenEvals = [];
	const srv = http.createServer((req, res) => {
		if (req.url === "/json/list") {
			res.writeHead(200, { "Content-Type": "application/json" });
			return res.end(JSON.stringify([{
				id: "page-1",
				type: "page",
				title: "Android on WebAssembly",
				url: "http://127.0.0.1:19555/",
				webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
			}]));
		}
		res.writeHead(404);
		res.end();
	});
	srv.on("upgrade", (req, socket) => {
		const key = req.headers["sec-websocket-key"];
		const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
			"Upgrade: websocket\r\n" +
			"Connection: Upgrade\r\n" +
			`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
		);
		let buf = Buffer.alloc(0);
		socket.on("data", (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			while (buf.length >= 2) {
				const opcode = buf[0] & 0x0f;
				const masked = (buf[1] & 0x80) !== 0;
				let len = buf[1] & 0x7f;
				let off = 2;
				if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
				else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
				const maskLen = masked ? 4 : 0;
				if (buf.length < off + maskLen + len) return;
				const mask = masked ? buf.subarray(off, off + 4) : null;
				const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
				buf = buf.subarray(off + maskLen + len);
				if (masked) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
				if (opcode === 8) { socket.end(); return; }
				if (opcode !== 1) continue;
				const msg = JSON.parse(data.toString("utf8"));
				if (msg.method === "Runtime.evaluate") {
					const expr = msg.params.expression;
					seenEvals.push(expr);
					let value;
					if (expr.includes("androidEmu.describe()")) {
						value = JSON.stringify(MOCK_METHODS);
					} else if (expr.includes('"battery.get"')) {
						value = JSON.stringify({ present: true, level: 92, temperatureC: 27 });
					} else if (expr.includes('"screenshot"')) {
						value = JSON.stringify({ png: TINY_PNG_B64, width: 1440, height: 3120 });
					} else {
						value = JSON.stringify({ ok: true });
					}
					wsSendText(socket, JSON.stringify({ id: msg.id, result: { result: { type: "string", value } } }));
				}
			}
		});
	});
	return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => {
		port = srv.address().port;
		resolve({ srv, port, seenEvals });
	}));
}

const mockHttp = await startMockHttp("secret-mcp-token");
const mockCdp = await startMockCdp();

try {
	// --- Test suite A: --http backend ---
	const httpClient = spawnMcpClient(["--http", `http://127.0.0.1:${mockHttp.port}`, "--token", "secret-mcp-token"]);
	const init = await httpClient.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
	step("HTTP initialize returns serverInfo & tools capability", init.result?.serverInfo?.name === "android-wasm-mcp" && !!init.result?.capabilities?.tools, init.result);
	httpClient.notify("notifications/initialized");

	const ping = await httpClient.request("ping");
	step("HTTP ping returns empty object", ping.result && Object.keys(ping.result).length === 0, ping);

	const listed = await httpClient.request("tools/list");
	const toolNames = (listed.result?.tools ?? []).map((t) => t.name);
	step("HTTP tools/list maps dot names to underscores with valid schemas",
		toolNames.includes("battery_get") && toolNames.includes("apps_install") && toolNames.includes("screenshot") &&
		listed.result.tools.every((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name) && t.inputSchema?.type === "object"),
		{ count: toolNames.length, names: toolNames });

	const batRes = await httpClient.request("tools/call", { name: "battery_get", arguments: {} });
	const batJson = JSON.parse(batRes.result?.content?.[0]?.text ?? "{}");
	step("HTTP tools/call battery_get routes to battery.get",
		!batRes.result?.isError && batJson.level === 80 && mockHttp.seenCalls.some((c) => c.name === "battery.get"),
		batJson);

	const scrRes = await httpClient.request("tools/call", { name: "screenshot", arguments: {} });
	const imgBlock = scrRes.result?.content?.find((c) => c.type === "image");
	step("HTTP tools/call screenshot returns native MCP image block",
		imgBlock?.mimeType === "image/png" && imgBlock?.data === TINY_PNG_B64,
		{ types: scrRes.result?.content?.map((c) => c.type) });

	const errRes = await httpClient.request("tools/call", { name: "fail_test", arguments: {} });
	step("HTTP tools/call forwards structured router error with isError:true",
		errRes.result?.isError === true && /boom/.test(errRes.result?.content?.[0]?.text ?? ""),
		errRes.result);

	const unknownRes = await httpClient.request("nonexistent/method");
	step("unknown JSON-RPC method returns -32601", unknownRes.error?.code === -32601, unknownRes.error);
	await httpClient.close();

	// --- Test suite B: --cdp backend ---
	const cdpClient = spawnMcpClient(["--cdp", String(mockCdp.port)]);
	const cdpInit = await cdpClient.request("initialize", { protocolVersion: "2024-11-05" });
	step("CDP initialize succeeds", cdpInit.result?.serverInfo?.name === "android-wasm-mcp");
	const cdpList = await cdpClient.request("tools/list");
	step("CDP tools/list discovers target via /json/list & calls androidEmu.describe()",
		cdpList.result?.tools?.length === MOCK_METHODS.length,
		{ count: cdpList.result?.tools?.length });
	const cdpBat = await cdpClient.request("tools/call", { name: "battery_get", arguments: {} });
	const cdpBatJson = JSON.parse(cdpBat.result?.content?.[0]?.text ?? "{}");
	step("CDP tools/call battery_get evaluates androidEmu.call('battery.get')",
		cdpBatJson.level === 92, cdpBatJson);
	const cdpScr = await cdpClient.request("tools/call", { name: "screenshot", arguments: {} });
	const cdpImg = cdpScr.result?.content?.find((c) => c.type === "image");
	step("CDP tools/call screenshot returns native MCP image block (1440x3120)",
		cdpImg?.mimeType === "image/png" && cdpImg?.data === TINY_PNG_B64,
		cdpScr.result?.content?.[1]?.text);
	await cdpClient.close();
} finally {
	mockHttp.srv.close();
	mockCdp.srv.close();
}

const ok = results.length > 0 && results.every(Boolean);
console.log(`[mcp-test] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
