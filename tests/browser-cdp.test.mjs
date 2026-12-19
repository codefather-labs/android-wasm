// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Unit tests for pure-JS Chrome DevTools Protocol client over AF_VSOCK (AIR-1, journal#860, #861).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CDP_PORT, createBrowserCdp } from "../scripts/lib/browser-cdp.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeServerWsText(obj) {
	const payload = Buffer.from(JSON.stringify(obj), "utf8");
	let hdr;
	if (payload.length < 126) {
		hdr = Buffer.from([0x81, payload.length]);
	} else {
		hdr = Buffer.alloc(4);
		hdr[0] = 0x81;
		hdr[1] = 126;
		hdr.writeUInt16BE(payload.length, 2);
	}
	return Buffer.concat([hdr, payload]);
}

function decodeMaskedClientFrames(buf) {
	const frames = [];
	let off = 0;
	while (off + 2 <= buf.length) {
		const opcode = buf[off] & 0x0f;
		const masked = (buf[off + 1] & 0x80) !== 0;
		let len = buf[off + 1] & 0x7f;
		off += 2;
		if (len === 126) { len = buf.readUInt16BE(off); off += 2; }
		else if (len === 127) { len = Number(buf.readBigUInt64BE(off)); off += 8; }
		const mask = masked ? buf.subarray(off, off + 4) : null;
		if (masked) off += 4;
		if (off + len > buf.length) break;
		const payload = Buffer.from(buf.subarray(off, off + len));
		if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
		off += len;
		frames.push({ opcode, payload });
	}
	return { frames, rest: buf.subarray(off) };
}

/** Create an in-memory mock `device` with a `vm.vsock.connect` speaking HTTP + RFC 6455 CDP. */
function createMockCdpDevice({ failFirstConnect = false, cdpHandler }) {
	let connects = 0;
	let pushed = null;
	const shellCmds = [];
	const tabsList = [
		{ id: "tab-1", type: "page", title: "Demo App", url: "http://10.0.2.2:8080/", webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/tab-1" },
		{ id: "sw-1", type: "service_worker", title: "SW", url: "http://10.0.2.2:8080/sw.js" },
	];

	const vm = {
		vsock: {
			async connect(port) {
				assert.equal(port, CDP_PORT);
				connects++;
				if (failFirstConnect && connects === 1) {
					throw Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
				}
				let ctrl;
				const readable = new ReadableStream({ start(c) { ctrl = c; } });
				let reqBuf = Buffer.alloc(0);
				let upgraded = false;

				const writable = new WritableStream({
					write(chunk) {
						reqBuf = Buffer.concat([reqBuf, Buffer.from(chunk)]);
						if (!upgraded) {
							const idx = reqBuf.indexOf("\r\n\r\n");
							if (idx < 0) return;
							const hdr = reqBuf.subarray(0, idx).toString("utf8");
							reqBuf = reqBuf.subarray(idx + 4);
							const firstLine = hdr.split("\r\n")[0];
							if (/Upgrade: websocket/i.test(hdr)) {
								upgraded = true;
								const key = hdr.match(/Sec-WebSocket-Key:\s*(\S+)/i)[1];
								const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
								ctrl.enqueue(Buffer.from(
									"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
									`Sec-WebSocket-Accept: ${accept}\r\n\r\n`
								));
							} else if (firstLine.startsWith("GET /json/list ")) {
								const body = JSON.stringify(tabsList);
								ctrl.enqueue(Buffer.from(
									`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
								));
								ctrl.close();
							}
						}
						if (upgraded && reqBuf.length) {
							const { frames, rest } = decodeMaskedClientFrames(reqBuf);
							reqBuf = rest;
							for (const f of frames) {
								if (f.opcode === 0x8) { try { ctrl.close(); } catch {} return; }
								if (f.opcode === 0x1) {
									const msg = JSON.parse(f.payload.toString("utf8"));
									// Inject an async CDP event before the RPC response to verify id correlation
									ctrl.enqueue(encodeServerWsText({ method: "Runtime.consoleAPICalled", params: { type: "log" } }));
									const res = cdpHandler(msg);
									ctrl.enqueue(encodeServerWsText({ id: msg.id, ...res }));
								}
							}
						}
					},
				});
				return { readable, writable };
			},
		},
	};

	return {
		vm,
		get connects() { return connects; },
		get pushed() { return pushed; },
		shellCmds,
		async sh0(cmd) {
			shellCmds.push(cmd);
			if (cmd.includes("/vendor/bin/kwcdp")) return "NO\n";
			if (cmd.includes("/data/local/tmp/kwcdp")) return "NO\n";
			return "";
		},
		async pushBytes(bytes, dest) { pushed = { len: bytes.length, dest }; },
	};
}

test("createBrowserCdp auto-deploys kwcdp on ECONNREFUSED and lists page tabs", async () => {
	const dev = createMockCdpDevice({
		failFirstConnect: true,
		cdpHandler: () => ({ result: {} }),
	});
	const cdp = createBrowserCdp(dev, { binaryBytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46]) });
	const list = await cdp.tabs();
	assert.equal(list.length, 1);
	assert.equal(list[0].id, "tab-1");
	assert.equal(list[0].wsPath, "/devtools/page/tab-1");
	assert.deepEqual(dev.pushed, { len: 4, dest: "/data/local/tmp/kwcdp" });
	assert.ok(dev.shellCmds.some((c) => c.includes("nohup /data/local/tmp/kwcdp 7080")));
});

test("createBrowserCdp supports eval (expression + statement fallback), snapshot, click, fill, select, waitFor, navigate, cookies", async () => {
	const calls = [];
	const dev = createMockCdpDevice({
		cdpHandler(msg) {
			calls.push(msg);
			if (msg.method === "Runtime.evaluate") {
				const expr = msg.params.expression;
				if (expr.includes("const a = 2; return a * 3") && expr.startsWith("(async () => (")) {
					return { result: { exceptionDetails: { text: "SyntaxError", exception: { description: "SyntaxError: Unexpected token 'const'" } } } };
				}
				if (expr.includes("const a = 2; return a * 3")) {
					return { result: { result: { type: "number", value: 6 } } };
				}
				if (expr.includes("document.title") && expr.includes("readyState")) {
					return { result: { result: { type: "object", value: { url: "http://10.0.2.2:8080/", title: "Demo App", readyState: "complete", mode: "tree", truncated: false, content: "[e1] <input #name>", elements: [{ ref: "e1", tag: "input", id: "name" }] } } } };
				}
				if (expr.includes("el.click()")) {
					return { result: { result: { type: "object", value: { clicked: true, tag: "button", id: "submit-btn", text: "Submit", url: "http://10.0.2.2:8080/" } } } };
				}
				if (expr.includes("HTMLTextAreaElement")) {
					return { result: { result: { type: "object", value: { filled: true, tag: "input", id: "name", name: "name", value: "Ada" } } } };
				}
				if (expr.includes("select element not found")) {
					return { result: { result: { type: "object", value: { selected: true, id: "plan", value: "enterprise", text: "Enterprise" } } } };
				}
				if (expr.includes("hasSel:")) {
					return { result: { result: { type: "object", value: { url: "http://10.0.2.2:8080/", title: "Demo App", hasSel: true, bodyText: "Welcome, Ada" } } } };
				}
				return { result: { result: { type: "string", value: "Demo App" } } };
			}
			if (msg.method === "Page.navigate") return { result: { frameId: "F1" } };
			if (msg.method === "Page.reload") return { result: {} };
			if (msg.method === "Network.getCookies") return { result: { cookies: [{ name: "sid", value: "abc" }] } };
			if (msg.method === "Network.setCookie") return { result: { success: true } };
			if (msg.method === "Network.clearBrowserCookies") return { result: {} };
			return { result: {} };
		},
	});
	const cdp = createBrowserCdp(dev, { ensureBridge: false });

	assert.equal(await cdp.eval("document.title"), "Demo App");
	assert.equal(await cdp.eval("const a = 2; return a * 3;"), 6);

	const snap = await cdp.snapshot({ mode: "tree" });
	assert.equal(snap.elements[0].ref, "e1");

	const filled = await cdp.fill({ ref: "e1", value: "Ada" });
	assert.equal(filled.filled, true);
	assert.equal(filled.value, "Ada");

	const sel = await cdp.select({ selector: "#plan", value: "enterprise" });
	assert.equal(sel.selected, true);

	const clk = await cdp.click({ text: "Submit" });
	assert.equal(clk.clicked, true);

	const waited = await cdp.waitFor({ selector: "#result", text: "Welcome, Ada", timeoutS: 2 });
	assert.equal(waited.matched, true);

	const nav = await cdp.navigate({ action: "goto", url: "http://10.0.2.2:8080/dashboard" });
	assert.equal(nav.frameId, "F1");
	assert.equal((await cdp.navigate({ action: "back" })).ok, true);
	assert.equal((await cdp.navigate({ action: "reload" })).ok, true);

	const ckGet = await cdp.cookies({ action: "get" });
	assert.equal(ckGet.cookies[0].name, "sid");
	const ckSet = await cdp.cookies({ action: "set", name: "theme", value: "dark" });
	assert.equal(ckSet.set, true);
	const ckClr = await cdp.cookies({ action: "clear" });
	assert.equal(ckClr.cleared, true);
});
