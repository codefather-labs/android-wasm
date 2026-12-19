// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Pure-JS Chrome DevTools Protocol (CDP) client over unkernel AF_VSOCK
// (AIR-1, journal#860, #861). Zero Node-only imports: works identically in
// headless Node (scripts/headless-server.mjs) and browser (web/src/embed.mjs).
//
// Talks to guest Chromium through `kwcdp` (AF_VSOCK:7080 <-> @chrome_devtools_remote).

export const CDP_PORT = 7080;

const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (code, message) => Object.assign(new Error(message), { code });

function concatBytes(a, b) {
	if (!a.length) return b;
	if (!b.length) return a;
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function indexOfBytes(hay, needle) {
	outer: for (let i = 0; i <= hay.length - needle.length; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (hay[i + j] !== needle[j]) continue outer;
		}
		return i;
	}
	return -1;
}

/** Buffered reader over a Web Streams ReadableStream<Uint8Array>. */
class ByteReader {
	constructor(readable) {
		this.reader = readable.getReader();
		this.buf = new Uint8Array(0);
		this.eof = false;
	}

	async fill() {
		if (this.eof) return false;
		const { value, done } = await this.reader.read();
		if (done || !value) { this.eof = true; return false; }
		this.buf = concatBytes(this.buf, value instanceof Uint8Array ? value : new Uint8Array(value));
		return true;
	}

	async readExact(n) {
		while (this.buf.length < n) {
			if (!(await this.fill())) throw fail("cdp_eof", `unexpected EOF reading ${n} bytes (got ${this.buf.length})`);
		}
		const out = this.buf.slice(0, n);
		this.buf = this.buf.slice(n);
		return out;
	}

	async readUntil(needle) {
		for (;;) {
			const idx = indexOfBytes(this.buf, needle);
			if (idx >= 0) {
				const out = this.buf.slice(0, idx);
				this.buf = this.buf.slice(idx + needle.length);
				return out;
			}
			if (!(await this.fill())) throw fail("cdp_eof", "unexpected EOF before header delimiter");
		}
	}

	async readAll() {
		while (await this.fill()) {}
		const out = this.buf;
		this.buf = new Uint8Array(0);
		return out;
	}

	cancel() {
		try { this.reader.cancel().catch(() => {}); } catch {}
	}
}

const CRLF2 = enc.encode("\r\n\r\n");
const CRLF = enc.encode("\r\n");

function decodeChunked(bytes) {
	const chunks = [];
	let off = 0;
	while (off < bytes.length) {
		const idx = indexOfBytes(bytes.subarray(off), CRLF);
		if (idx < 0) break;
		const sizeHex = dec.decode(bytes.subarray(off, off + idx)).split(";")[0].trim();
		const size = parseInt(sizeHex, 16);
		off += idx + 2;
		if (!Number.isFinite(size) || size === 0) break;
		chunks.push(bytes.subarray(off, off + size));
		off += size + 2;
	}
	let total = 0;
	for (const c of chunks) total += c.length;
	const out = new Uint8Array(total);
	let pos = 0;
	for (const c of chunks) { out.set(c, pos); pos += c.length; }
	return out;
}

/** Encode a masked RFC 6455 client->server frame. */
export function encodeClientWsFrame(opcode, payloadBytes) {
	const len = payloadBytes.length;
	const mask = new Uint8Array(4);
	crypto.getRandomValues(mask);
	let hdrLen = 2;
	if (len >= 126 && len < 65536) hdrLen = 4;
	else if (len >= 65536) hdrLen = 10;

	const frame = new Uint8Array(hdrLen + 4 + len);
	frame[0] = 0x80 | (opcode & 0x0f);
	if (len < 126) {
		frame[1] = 0x80 | len;
	} else if (len < 65536) {
		frame[1] = 0x80 | 126;
		frame[2] = (len >> 8) & 0xff;
		frame[3] = len & 0xff;
	} else {
		frame[1] = 0x80 | 127;
		const big = BigInt(len);
		for (let i = 0; i < 8; i++) frame[2 + i] = Number((big >> BigInt(56 - i * 8)) & 0xffn);
	}
	frame.set(mask, hdrLen);
	const bodyOff = hdrLen + 4;
	for (let i = 0; i < len; i++) frame[bodyOff + i] = payloadBytes[i] ^ mask[i & 3];
	return frame;
}

/** Read one RFC 6455 frame from a ByteReader. */
async function readWsFrame(br) {
	const hdr = await br.readExact(2);
	const fin = (hdr[0] & 0x80) !== 0;
	const opcode = hdr[0] & 0x0f;
	const masked = (hdr[1] & 0x80) !== 0;
	let len = hdr[1] & 0x7f;
	if (len === 126) {
		const ext = await br.readExact(2);
		len = (ext[0] << 8) | ext[1];
	} else if (len === 127) {
		const ext = await br.readExact(8);
		let big = 0n;
		for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(ext[i]);
		len = Number(big);
	}
	const mask = masked ? await br.readExact(4) : null;
	const payload = len ? await br.readExact(len) : new Uint8Array(0);
	if (mask) {
		for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
	}
	return { fin, opcode, payload };
}

function randomWsKey() {
	const b = new Uint8Array(16);
	crypto.getRandomValues(b);
	let s = "";
	for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
	return btoa(s);
}

function parseWsPath(wsUrl) {
	if (!wsUrl) return null;
	try {
		const u = new URL(wsUrl);
		return u.pathname + u.search;
	} catch {
		return wsUrl.startsWith("/") ? wsUrl : null;
	}
}

/**
 * Create a CDP client bound to an Android `device` (device.mjs).
 * `binaryBytes` (optional Uint8Array) enables auto-deploying `kwcdp` to
 * `/data/local/tmp/kwcdp` on existing images that do not have `/vendor/bin/kwcdp`.
 */
export function createBrowserCdp(device, { port = CDP_PORT, binaryBytes = null, ensureBridge = true, timeoutMs = 30000 } = {}) {
	let bridgeReady = false;

	const openVsock = async () => {
		if (!device?.vm?.vsock?.connect) throw fail("unsupported", "vm.vsock.connect is not available");
		return device.vm.vsock.connect(port);
	};

	const startBridge = async () => {
		if (!ensureBridge) return;
		const hasVendor = (await device.sh0("[ -x /vendor/bin/kwcdp ] && echo YES || echo NO", 30)).includes("YES");
		let bin = "/vendor/bin/kwcdp";
		if (!hasVendor) {
			bin = "/data/local/tmp/kwcdp";
			const hasTmp = (await device.sh0("[ -x /data/local/tmp/kwcdp ] && echo YES || echo NO", 30)).includes("YES");
			if (!hasTmp) {
				if (!binaryBytes || !binaryBytes.length) {
					throw fail("cdp_unavailable", "kwcdp binary not found in guest (/vendor/bin/kwcdp) and no binaryBytes provided");
				}
				await device.pushBytes(binaryBytes, bin);
				await device.sh0(`chmod 0755 ${bin}`, 30);
			}
		}
		await device.sh0(`pidof kwcdp >/dev/null 2>&1 || (nohup ${bin} ${port} </dev/null >/dev/null 2>&1 &)`, 30);
		await sleep(300);
		bridgeReady = true;
	};

	const connectWithBridge = async () => {
		try {
			const c = await openVsock();
			bridgeReady = true;
			return c;
		} catch (e) {
			if (!ensureBridge) throw e;
			await startBridge();
			return openVsock();
		}
	};

	const httpGet = async (reqPath) => {
		const conn = await connectWithBridge();
		const br = new ByteReader(conn.readable);
		const writer = conn.writable.getWriter();
		try {
			const req = `GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`;
			await writer.write(enc.encode(req));
			const hdrBytes = await br.readUntil(CRLF2);
			const hdrText = dec.decode(hdrBytes);
			const [statusLine, ...headerLines] = hdrText.split("\r\n");
			const status = Number(statusLine.match(/\s(\d{3})\b/)?.[1] ?? 0);
			const headers = {};
			for (const line of headerLines) {
				const idx = line.indexOf(":");
				if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
			}
			let bodyBytes;
			if (headers["content-length"]) {
				bodyBytes = await br.readExact(Number(headers["content-length"]));
			} else {
				const rest = await br.readAll();
				bodyBytes = /chunked/i.test(headers["transfer-encoding"] ?? "") ? decodeChunked(rest) : rest;
			}
			const text = dec.decode(bodyBytes);
			if (status === 503) throw fail("cdp_unavailable", text.trim() || "Chromium DevTools socket not available (is Chromium open?)");
			if (status < 200 || status >= 300) throw fail("cdp_http_error", `HTTP ${status}: ${text.trim()}`);
			return text;
		} finally {
			br.cancel();
			try { await writer.close(); } catch {}
		}
	};

	/** Open a one-shot CDP WebSocket session and run one or more CDP commands. */
	const withWs = async (wsPath, fn) => {
		const conn = await connectWithBridge();
		const br = new ByteReader(conn.readable);
		const writer = conn.writable.getWriter();
		let nextId = 1;
		try {
			const key = randomWsKey();
			const req =
				`GET ${wsPath} HTTP/1.1\r\n` +
				`Host: 127.0.0.1\r\n` +
				`Upgrade: websocket\r\n` +
				`Connection: Upgrade\r\n` +
				`Sec-WebSocket-Key: ${key}\r\n` +
				`Sec-WebSocket-Version: 13\r\n\r\n`;
			await writer.write(enc.encode(req));
			const hdrText = dec.decode(await br.readUntil(CRLF2));
			if (!/^HTTP\/1\.1 101\b/i.test(hdrText)) {
				throw fail("cdp_ws_failed", `WebSocket upgrade failed: ${hdrText.split("\r\n")[0]}`);
			}

			const send = async (method, params = {}) => {
				const id = nextId++;
				const payload = enc.encode(JSON.stringify({ id, method, params }));
				await writer.write(encodeClientWsFrame(0x1, payload));

				const deadline = Date.now() + timeoutMs;
				let fragChunks = [];
				let fragOpcode = null;
				for (;;) {
					if (Date.now() > deadline) throw fail("timeout", `CDP ${method} timed out after ${timeoutMs} ms`);
					const frame = await readWsFrame(br);
					if (frame.opcode === 0x8) throw fail("cdp_closed", `CDP WebSocket closed while waiting for ${method}`);
					if (frame.opcode === 0x9) {
						await writer.write(encodeClientWsFrame(0xA, frame.payload));
						continue;
					}
					if (frame.opcode === 0xA) continue;

					let fullPayload = null;
					if (frame.opcode === 0x1 || frame.opcode === 0x2) {
						if (frame.fin) fullPayload = frame.payload;
						else { fragOpcode = frame.opcode; fragChunks = [frame.payload]; }
					} else if (frame.opcode === 0x0 && fragOpcode !== null) {
						fragChunks.push(frame.payload);
						if (frame.fin) {
							let total = 0;
							for (const c of fragChunks) total += c.length;
							fullPayload = new Uint8Array(total);
							let off = 0;
							for (const c of fragChunks) { fullPayload.set(c, off); off += c.length; }
							fragChunks = [];
							fragOpcode = null;
						}
					}
					if (!fullPayload) continue;
					const msg = JSON.parse(dec.decode(fullPayload));
					if (msg.id !== id) continue; // skip async CDP events
					if (msg.error) throw fail("cdp_error", `${method}: ${msg.error.message ?? JSON.stringify(msg.error)}`);
					return msg.result ?? {};
				}
			};

			return await fn(send);
		} finally {
			try { await writer.write(encodeClientWsFrame(0x8, new Uint8Array(0))); } catch {}
			br.cancel();
			try { await writer.close(); } catch {}
		}
	};

	const tabs = async () => {
		const raw = await httpGet("/json/list");
		const list = JSON.parse(raw);
		return list
			.filter((t) => t.type === "page")
			.map((t) => ({
				id: t.id,
				title: t.title ?? "",
				url: t.url ?? "",
				type: t.type,
				wsPath: parseWsPath(t.webSocketDebuggerUrl),
			}));
	};

	const activeTab = async (tabId = null) => {
		const list = await tabs();
		if (!list.length) throw fail("no_tab", "no open Chromium page tabs found (call browser.open first)");
		if (tabId) {
			const hit = list.find((t) => t.id === tabId);
			if (!hit) throw fail("not_found", `tab ${JSON.stringify(tabId)} not found`);
			if (!hit.wsPath) throw fail("cdp_unavailable", `tab ${tabId} has no webSocketDebuggerUrl`);
			return hit;
		}
		const preferred = list.find((t) => t.wsPath && t.url && !t.url.startsWith("chrome://") && t.url !== "about:blank")
			?? list.find((t) => t.wsPath);
		if (!preferred) throw fail("cdp_unavailable", "no attachable Chromium tab found");
		return preferred;
	};

	const evalInTab = async (send, expression) => {
		const r = await send("Runtime.evaluate", {
			expression,
			awaitPromise: true,
			returnByValue: true,
		});
		if (r.exceptionDetails) {
			const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || "JavaScript exception";
			throw fail("js_error", msg);
		}
		return r.result?.value;
	};

	const evaluate = async (script, { tabId = null } = {}) => {
		const tab = await activeTab(tabId);
		return withWs(tab.wsPath, async (send) => {
			// Try as expression first (e.g. "document.title"), fall back to statement block.
			try {
				return await evalInTab(send, `(async () => (\n${script}\n))()`);
			} catch (e) {
				if (e?.code === "js_error" && /SyntaxError/i.test(e.message)) {
					return await evalInTab(send, `(async () => {\n${script}\n})()`);
				}
				throw e;
			}
		});
	};

	const snapshot = async ({ mode = "tree", selector = null, maxChars = 16000, tabId = null } = {}) => {
		const tab = await activeTab(tabId);
		const expr = `(() => {
			const mode = ${JSON.stringify(mode)};
			const sel = ${JSON.stringify(selector)};
			const maxChars = ${Number(maxChars) || 16000};
			const root = sel ? document.querySelector(sel) : document.body;
			if (!root) return { error: "selector not found: " + sel };
			const base = { url: location.href, title: document.title, readyState: document.readyState, mode };
			if (mode === "html") {
				const html = root.outerHTML || "";
				return { ...base, truncated: html.length > maxChars, content: html.slice(0, maxChars) };
			}
			if (mode === "text") {
				const text = (root.innerText || "").trim();
				return { ...base, truncated: text.length > maxChars, content: text.slice(0, maxChars) };
			}
			const INTERACTIVE = "a,button,input,select,textarea,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[onclick],summary";
			const elements = [];
			let refIdx = 0;
			const isVisible = (el) => {
				const st = getComputedStyle(el);
				if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 || r.height > 0 || el.tagName === "OPTION";
			};
			const lines = [];
			const walk = (node, depth) => {
				if (lines.length > 500) return;
				if (node.nodeType === 3) {
					const t = node.textContent.replace(/\\s+/g, " ").trim();
					if (t) lines.push("  ".repeat(Math.min(depth, 6)) + t);
					return;
				}
				if (node.nodeType !== 1) return;
				const tag = node.tagName.toLowerCase();
				if (tag === "script" || tag === "style" || tag === "noscript" || tag === "svg") return;
				if (!isVisible(node)) return;
				if (node.matches && node.matches(INTERACTIVE)) {
					const ref = "e" + (++refIdx);
					node.setAttribute("data-kw-ref", ref);
					const label = (node.innerText || node.getAttribute("aria-label") || node.getAttribute("placeholder") || node.getAttribute("title") || node.value || "").replace(/\\s+/g, " ").trim().slice(0, 120);
					const info = {
						ref,
						tag,
						type: node.getAttribute("type") || null,
						id: node.id || null,
						name: node.getAttribute("name") || null,
						text: label,
						value: "value" in node ? String(node.value ?? "") : null,
						href: tag === "a" ? (node.getAttribute("href") || null) : null,
						checked: (node.type === "checkbox" || node.type === "radio") ? !!node.checked : null,
						disabled: !!node.disabled,
					};
					elements.push(info);
					const attrs = [
						info.type ? "type=" + info.type : "",
						info.id ? "#" + info.id : "",
						info.name ? "name=" + info.name : "",
						info.checked !== null ? "checked=" + info.checked : "",
						info.value && tag !== "button" ? "val=" + JSON.stringify(info.value.slice(0, 40)) : "",
						info.href ? "href=" + info.href : "",
					].filter(Boolean).join(" ");
					lines.push("  ".repeat(Math.min(depth, 6)) + "[" + ref + "] <" + tag + (attrs ? " " + attrs : "") + "> " + (label ? JSON.stringify(label) : ""));
					return;
				}
				if (/^h[1-6]$/.test(tag)) {
					const t = (node.innerText || "").replace(/\\s+/g, " ").trim();
					if (t) lines.push("  ".repeat(Math.min(depth, 6)) + "<" + tag + "> " + t);
					return;
				}
				for (const ch of node.childNodes) walk(ch, depth + 1);
			};
			walk(root, 0);
			const content = lines.join("\\n");
			return { ...base, truncated: content.length > maxChars, content: content.slice(0, maxChars), elements };
		})()`;
		const res = await withWs(tab.wsPath, (send) => evalInTab(send, expr));
		if (res?.error) throw fail("not_found", res.error);
		return res;
	};

	const click = async ({ ref = null, selector = null, text = null, tabId = null } = {}) => {
		if (!ref && !selector && !text) throw fail("bad_params", "provide ref, selector, or text");
		const tab = await activeTab(tabId);
		const expr = `(() => {
			const ref = ${JSON.stringify(ref)};
			const sel = ${JSON.stringify(selector)};
			const txt = ${JSON.stringify(text)};
			let el = null;
			if (ref) el = document.querySelector('[data-kw-ref="' + CSS.escape(ref) + '"]');
			else if (sel) el = document.querySelector(sel);
			else if (txt) {
				const q = txt.trim().toLowerCase();
				const cands = [...document.querySelectorAll("a,button,input[type=submit],input[type=button],[role=button],[role=link],label,summary")];
				el = cands.find((c) => ((c.innerText || c.value || c.getAttribute("aria-label") || "").trim().toLowerCase()) === q)
					|| cands.find((c) => ((c.innerText || c.value || c.getAttribute("aria-label") || "").trim().toLowerCase()).includes(q));
			}
			if (!el) return { error: "element not found" };
			el.scrollIntoView?.({ block: "center", inline: "center" });
			el.focus?.();
			for (const ev of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
				el.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }));
			}
			el.click();
			return {
				clicked: true,
				tag: el.tagName.toLowerCase(),
				id: el.id || null,
				text: (el.innerText || el.value || "").trim().slice(0, 120),
				href: el.getAttribute("href") || null,
				checked: (el.type === "checkbox" || el.type === "radio") ? !!el.checked : null,
				url: location.href,
			};
		})()`;
		const res = await withWs(tab.wsPath, (send) => evalInTab(send, expr));
		if (res?.error) throw fail("not_found", res.error);
		return res;
	};

	const fill = async ({ ref = null, selector = null, value, submit = false, tabId = null } = {}) => {
		if (!ref && !selector) throw fail("bad_params", "provide ref or selector");
		const tab = await activeTab(tabId);
		const expr = `(() => {
			const ref = ${JSON.stringify(ref)};
			const sel = ${JSON.stringify(selector)};
			const val = ${JSON.stringify(String(value ?? ""))};
			const submit = ${Boolean(submit)};
			const el = ref ? document.querySelector('[data-kw-ref="' + CSS.escape(ref) + '"]') : document.querySelector(sel);
			if (!el) return { error: "element not found" };
			el.scrollIntoView?.({ block: "center" });
			el.focus?.();
			const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			if (setter) setter.call(el, val);
			else el.value = val;
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
			if (submit) {
				if (el.form) {
					if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
					else el.form.submit();
				} else {
					el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
					el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
				}
			}
			return { filled: true, tag: el.tagName.toLowerCase(), id: el.id || null, name: el.getAttribute("name") || null, value: String(el.value ?? "") };
		})()`;
		const res = await withWs(tab.wsPath, (send) => evalInTab(send, expr));
		if (res?.error) throw fail("not_found", res.error);
		return res;
	};

	const select = async ({ ref = null, selector = null, value, tabId = null } = {}) => {
		if (!ref && !selector) throw fail("bad_params", "provide ref or selector");
		const tab = await activeTab(tabId);
		const expr = `(() => {
			const ref = ${JSON.stringify(ref)};
			const sel = ${JSON.stringify(selector)};
			const val = ${JSON.stringify(String(value ?? ""))};
			const el = ref ? document.querySelector('[data-kw-ref="' + CSS.escape(ref) + '"]') : document.querySelector(sel);
			if (!el || el.tagName !== "SELECT") return { error: "select element not found" };
			const opts = [...el.options];
			const hit = opts.find((o) => o.value === val) || opts.find((o) => o.text.trim().toLowerCase() === val.trim().toLowerCase());
			if (!hit) return { error: "option not found: " + val };
			el.value = hit.value;
			el.dispatchEvent(new Event("input", { bubbles: true }));
			el.dispatchEvent(new Event("change", { bubbles: true }));
			return { selected: true, id: el.id || null, value: el.value, text: hit.text.trim() };
		})()`;
		const res = await withWs(tab.wsPath, (send) => evalInTab(send, expr));
		if (res?.error) throw fail("not_found", res.error);
		return res;
	};

	const waitFor = async ({ selector = null, text = null, url = null, timeoutS = 30, tabId = null } = {}) => {
		if (!selector && !text && !url) throw fail("bad_params", "provide selector, text, or url");
		const deadline = Date.now() + Math.round(timeoutS * 1000);
		const textReM = text ? text.match(/^\/(.+)\/([gimsuy]*)$/) : null;
		const urlReM = url ? url.match(/^\/(.+)\/([gimsuy]*)$/) : null;
		for (;;) {
			try {
				const tab = await activeTab(tabId);
				const probe = await withWs(tab.wsPath, (send) => evalInTab(send, `({
					url: location.href,
					title: document.title,
					hasSel: ${selector ? `!!document.querySelector(${JSON.stringify(selector)})` : "true"},
					bodyText: ${text ? `(document.body?.innerText || "")` : '""'}
				})`));
				const selOk = !selector || probe.hasSel;
				const textOk = !text || (textReM ? new RegExp(textReM[1], textReM[2]).test(probe.bodyText) : probe.bodyText.includes(text));
				const urlOk = !url || (urlReM ? new RegExp(urlReM[1], urlReM[2]).test(probe.url) : probe.url.includes(url));
				if (selOk && textOk && urlOk) return { matched: true, url: probe.url, title: probe.title };
			} catch {}
			if (Date.now() > deadline) throw fail("timeout", `browser.waitFor timed out after ${timeoutS} s`);
			await sleep(400);
		}
	};

	const navigate = async ({ action, url = null, tabId = null } = {}) => {
		const tab = await activeTab(tabId);
		return withWs(tab.wsPath, async (send) => {
			if (action === "goto") {
				if (!url) throw fail("bad_params", "url is required for action=goto");
				const res = await send("Page.navigate", { url });
				return { ok: true, action, url, frameId: res.frameId ?? null };
			}
			if (action === "reload") {
				await send("Page.reload", {});
				return { ok: true, action };
			}
			if (action === "back") {
				await evalInTab(send, "history.back()");
				return { ok: true, action };
			}
			if (action === "forward") {
				await evalInTab(send, "history.forward()");
				return { ok: true, action };
			}
			throw fail("bad_params", `unknown navigate action: ${action}`);
		});
	};

	const cookies = async ({ action = "get", name = null, value = null, domain = null, path = "/", url = null, tabId = null } = {}) => {
		const tab = await activeTab(tabId);
		return withWs(tab.wsPath, async (send) => {
			if (action === "get") {
				const r = await send("Network.getCookies", {});
				return { cookies: r.cookies ?? [] };
			}
			if (action === "clear") {
				await send("Network.clearBrowserCookies", {});
				return { cleared: true };
			}
			if (action === "set") {
				if (!name) throw fail("bad_params", "name is required for cookies action=set");
				const params = { name, value: String(value ?? ""), path };
				if (domain) params.domain = domain;
				else params.url = url || tab.url;
				const r = await send("Network.setCookie", params);
				return { set: !!r.success, name, value: String(value ?? "") };
			}
			throw fail("bad_params", `unknown cookies action: ${action}`);
		});
	};

	return {
		port,
		get bridgeReady() { return bridgeReady; },
		httpGet,
		tabs,
		activeTab,
		eval: evaluate,
		snapshot,
		click,
		fill,
		select,
		waitFor,
		navigate,
		cookies,
	};
}
