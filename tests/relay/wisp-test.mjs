#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// T6-1 / T6-3 (journal#18, #718, #720): Wisp v1 relay protocol, abuse-policy,
// Origin check, and 20-parallel-session load test.
//   node tests/relay/wisp-test.mjs
//   WISP_URL=wss://android-wasm.dev/wisp/ WISP_ORIGIN=https://android-wasm.dev node tests/relay/wisp-test.mjs
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder();
const dec = new TextDecoder();

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[wisp-test] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};

function makePkt(type, id, payload = new Uint8Array(0)) {
	const b = new Uint8Array(5 + payload.length);
	b[0] = type;
	new DataView(b.buffer).setUint32(1, id, true);
	b.set(payload, 5);
	return b;
}

function connectPkt(id, host, port, proto = 1) {
	const h = enc.encode(host);
	const p = new Uint8Array(3 + h.length);
	p[0] = proto;
	new DataView(p.buffer).setUint16(1, port, true);
	p.set(h, 3);
	return makePkt(0x01, id, p);
}

function openWisp(url, origin) {
	return new Promise((resolve, reject) => {
		const init = origin ? { headers: { Origin: origin } } : undefined;
		const ws = new WebSocket(url, init);
		ws.binaryType = "arraybuffer";
		const queue = [];
		const waiters = [];
		const push = (pkt) => {
			if (waiters.length) waiters.shift()(pkt);
			else queue.push(pkt);
		};
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) { settled = true; ws.close(); reject(new Error("handshake timeout")); }
		}, 10000);
		ws.onerror = () => {};
		ws.onclose = (ev) => {
			if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`closed before handshake (code=${ev.code})`)); }
			while (waiters.length) waiters.shift()(null);
		};
		ws.onmessage = (e) => {
			const m = new Uint8Array(e.data);
			if (!settled) {
				if (m.length >= 9 && m[0] === 0x03 && new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(1, true) === 0) {
					settled = true;
					clearTimeout(timer);
					const credit = new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(5, true);
					resolve({
						ws,
						credit,
						send: (b) => ws.send(b),
						next: (ms = 8000) => new Promise((res, rej) => {
							if (queue.length) return res(queue.shift());
							const t = setTimeout(() => rej(new Error("read timeout")), ms);
							waiters.push((v) => { clearTimeout(t); res(v); });
						}),
						close: () => { try { ws.close(); } catch {} },
					});
				}
				return;
			}
			push(m);
		};
	});
}

let proc = null;
let wispUrl = process.env.WISP_URL || "";
const origin = process.env.WISP_ORIGIN || "https://android-wasm.dev";
const targetHost = process.env.WISP_TEST_HOST || "android-wasm.dev";
const targetPort = Number(process.env.WISP_TEST_PORT || 80);

try {
	if (!wispUrl) {
		const bin = path.join("/tmp", `wisp-relay-test-${process.pid}`);
		execFileSync("go", ["build", "-o", bin, "."], { cwd: path.join(repo, "relay/wisp"), stdio: "inherit" });
		const port = 19800 + Math.floor(Math.random() * 1000);
		proc = spawn(bin, [
			"--listen", `127.0.0.1:${port}`,
			"--path", "/wisp/",
			"--allowed-origins", origin,
			"--max-sessions-per-ip", "32",
		], { stdio: ["ignore", "pipe", "pipe"] });
		proc.stderr.on("data", (d) => process.stderr.write(d));
		process.on("exit", () => { try { proc.kill(); } catch {} });
		for (let i = 0; i < 50; i++) {
			try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {}
			await sleep(100);
		}
		wispUrl = `ws://127.0.0.1:${port}/wisp/`;
	}

	// 1. Wrong Origin must be rejected (HTTP 403 / handshake failure).
	let badOriginRejected = false;
	try {
		const s = await openWisp(wispUrl, "https://evil.example");
		s.close();
	} catch {
		badOriginRejected = true;
	}
	step("wrong Origin is rejected", badOriginRejected, wispUrl);

	// 2. Valid Origin handshake + real outbound HTTP/TCP request through Wisp.
	const sess = await openWisp(wispUrl, origin);
	sess.send(connectPkt(1, targetHost, targetPort));
	sess.send(makePkt(0x02, 1, enc.encode(`HEAD / HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`)));
	let respText = "";
	for (let i = 0; i < 16; i++) {
		const m = await sess.next(10000);
		if (!m) break;
		const id = new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(1, true);
		if (id !== 1) continue;
		if (m[0] === 0x02) {
			respText += dec.decode(m.subarray(5));
			if (respText.includes("\r\n")) break;
		} else if (m[0] === 0x04) {
			break;
		}
	}
	const firstLine = respText.split("\r\n")[0] || "";
	step(`real outbound TCP/HTTP reaches ${targetHost}:${targetPort}`, /^HTTP\/1\.[01] (200|301|302|308)/.test(firstLine), firstLine);

	// 3. Abuse policy: refuse 10.0.0.1:80, 127.0.0.1:80, 169.254.169.254:80, [::1]:80, and port 25 with CLOSE 0x48.
	const blocked = [
		[10, "10.0.0.1", 80],
		[11, "127.0.0.1", 80],
		[12, "169.254.169.254", 80],
		[13, "::1", 80],
		[14, "1.1.1.1", 25],
		[15, "1.1.1.1", 587],
	];
	let blockedOk = true;
	const blockedDetails = [];
	for (const [id, host, port] of blocked) {
		sess.send(connectPkt(id, host, port));
		let reason = null;
		for (let i = 0; i < 8; i++) {
			const m = await sess.next(5000);
			if (!m) break;
			const mid = new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(1, true);
			if (mid === id && m[0] === 0x04) { reason = m[5]; break; }
		}
		if (reason !== 0x48) blockedOk = false;
		blockedDetails.push(`${host}:${port}->0x${(reason ?? 0).toString(16)}`);
	}
	step("relay refuses internal ranges and SMTP ports with CLOSE 0x48", blockedOk, blockedDetails.join(", "));
	sess.close();

	// 4. 20 parallel sessions simultaneously performing real outbound requests.
	const N = 20;
	const parallel = await Promise.all(Array.from({ length: N }, async (_, idx) => {
		const s = await openWisp(wispUrl, origin);
		try {
			s.send(connectPkt(1, targetHost, targetPort));
			s.send(makePkt(0x02, 1, enc.encode(`HEAD / HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`)));
			let txt = "";
			for (let i = 0; i < 16; i++) {
				const m = await s.next(10000);
				if (!m) break;
				if (m[0] === 0x02) {
					txt += dec.decode(m.subarray(5));
					if (txt.includes("\r\n")) break;
				} else if (m[0] === 0x04) {
					break;
				}
			}
			return /^HTTP\/1\.[01] (200|301|302|308)/.test(txt.split("\r\n")[0] || "");
		} finally {
			s.close();
		}
	}));
	const passCount = parallel.filter(Boolean).length;
	step(`relay sustains ${N} parallel sessions`, passCount === N, `${passCount}/${N} ok`);
} catch (e) {
	step("run", false, String(e?.stack ?? e));
} finally {
	if (proc) try { proc.kill(); } catch {}
	const bad = results.filter((r) => !r).length;
	console.log(`[wisp-test] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
	process.exit(bad ? 1 : 0);
}
