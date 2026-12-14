#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
"""Zero-dependency Python 3.14 asyncio device-fidelity audit server.

Serves a realistic reactive mobile SPA with REST API (/api/feed, /api/action,
/api/telemetry, /api/sessions, /api/report/latest) and RFC 6455 WebSocket (/ws),
capturing exact HTTP header order/values, Accept-CH Client Hints, cookie roundtrip,
WebSocket RTT/jitter, and full client-side device telemetry.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import mimetypes
import secrets
import signal
import ssl
import struct
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

from scorecard import evaluate_session, format_scorecard, load_reference

STATIC_DIR = Path(__file__).with_name("static")
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

ACCEPT_CH = (
    "Sec-CH-UA, Sec-CH-UA-Mobile, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, "
    "Sec-CH-UA-Model, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Arch, Sec-CH-UA-Bitness, "
    "Sec-CH-UA-Form-Factors, Device-Memory, DPR, Viewport-Width, Width"
)
CRITICAL_CH = "Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List"


class AuditStore:
    def __init__(self) -> None:
        self.sessions: dict[str, dict[str, Any]] = {}
        self.latest_sid: str | None = None
        self.reference = load_reference()

    def get_or_create(self, sid: str | None) -> tuple[str, dict[str, Any], bool]:
        if sid and sid in self.sessions:
            return sid, self.sessions[sid], False
        new_sid = sid if sid else secrets.token_hex(8)
        now = time.time()
        sess: dict[str, Any] = {
            "sid": new_sid,
            "created_at": now,
            "http_requests": [],
            "actions": [],
            "websocket": {
                "connected": False,
                "headers": [],
                "messages_in": 0,
                "pongs": 0,
                "rtts_ms": [],
                "avg_rtt_ms": None,
            },
            "telemetry": None,
            "telemetry_received_at": None,
        }
        self.sessions[new_sid] = sess
        self.latest_sid = new_sid
        return new_sid, sess, True

    def build_report(self, sid: str | None = None) -> dict[str, Any] | None:
        target = sid or self.latest_sid
        if not target or target not in self.sessions:
            return None
        sess = self.sessions[target]
        sc = evaluate_session(sess, self.reference)
        return {
            "session": sess,
            "scorecard": sc,
            "scorecard_text": format_scorecard(sc),
        }


def parse_cookies(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for part in raw.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


async def read_http_request(reader: asyncio.StreamReader) -> dict[str, Any] | None:
    try:
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=15.0)
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionResetError, asyncio.LimitOverrunError):
        return None
    head_text = raw_head.decode("iso-8859-1")
    lines = head_text.split("\r\n")
    if not lines or not lines[0]:
        return None
    parts = lines[0].split(" ", 2)
    if len(parts) != 3:
        return None
    method, target, version = parts
    headers: list[list[str]] = []
    hdr_lower: dict[str, str] = {}
    for line in lines[1:]:
        if not line:
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            k = k.strip()
            v = v.strip()
            headers.append([k, v])
            hdr_lower[k.lower()] = v
    cl = int(hdr_lower.get("content-length", "0") or "0")
    if cl > 4 * 1024 * 1024:
        return {"error": 413}
    body = b""
    if cl > 0:
        try:
            body = await asyncio.wait_for(reader.readexactly(cl), timeout=15.0)
        except (asyncio.IncompleteReadError, asyncio.TimeoutError):
            return None
    sp = urlsplit(target)
    return {
        "method": method,
        "target": target,
        "path": sp.path,
        "query": parse_qs(sp.query),
        "version": version,
        "headers": headers,
        "headers_lower": hdr_lower,
        "body": body,
    }


def build_http_response(
    status: int,
    reason: str,
    body: bytes,
    content_type: str = "application/octet-stream",
    extra_headers: list[tuple[str, str]] | None = None,
) -> bytes:
    lines = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
        f"Accept-CH: {ACCEPT_CH}",
        f"Critical-CH: {CRITICAL_CH}",
        "Cache-Control: no-store",
        "Connection: close",
    ]
    if extra_headers:
        for k, v in extra_headers:
            lines.append(f"{k}: {v}")
    return ("\r\n".join(lines) + "\r\n\r\n").encode("iso-8859-1") + body


def ws_encode_frame(opcode: int, payload: bytes) -> bytes:
    n = len(payload)
    first = 0x80 | (opcode & 0x0F)
    if n < 126:
        hdr = bytes([first, n])
    elif n <= 0xFFFF:
        hdr = struct.pack("!BBH", first, 126, n)
    else:
        hdr = struct.pack("!BBQ", first, 127, n)
    return hdr + payload


async def ws_read_frame(reader: asyncio.StreamReader) -> tuple[int, bytes] | None:
    try:
        hdr = await asyncio.wait_for(reader.readexactly(2), timeout=30.0)
    except (asyncio.IncompleteReadError, asyncio.TimeoutError, ConnectionResetError):
        return None
    opcode = hdr[0] & 0x0F
    masked = (hdr[1] & 0x80) != 0
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    elif length == 127:
        length = struct.unpack("!Q", await reader.readexactly(8))[0]
    if length > 1024 * 1024:
        return None
    mask = await reader.readexactly(4) if masked else b""
    data = await reader.readexactly(length) if length else b""
    if masked:
        data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
    return opcode, data


class AuditServer:
    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 18080,
        ssl_context: ssl.SSLContext | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.ssl_context = ssl_context
        self.store = AuditStore()
        self.server: asyncio.AbstractServer | None = None

    async def start(self) -> int:
        self.server = await asyncio.start_server(
            self.handle_client, self.host, self.port, ssl=self.ssl_context
        )
        sock = self.server.sockets[0]
        self.port = sock.getsockname()[1]
        return self.port

    async def close(self) -> None:
        if self.server:
            self.server.close()
            await self.server.wait_closed()

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            req = await read_http_request(reader)
            if not req:
                return
            if req.get("error") == 413:
                writer.write(build_http_response(413, "Payload Too Large", b"too large\n", "text/plain"))
                await writer.drain()
                return

            hdrs = req["headers_lower"]
            path = req["path"]
            method = req["method"]
            cookies = parse_cookies(hdrs.get("cookie", ""))
            q_sid = req["query"].get("sid", [None])[0]
            incoming_sid = cookies.get("audit_sid") or q_sid

            # WebSocket upgrade on /ws
            if path == "/ws" and hdrs.get("upgrade", "").lower() == "websocket":
                await self._handle_ws(reader, writer, req, incoming_sid)
                return

            # Health check
            if path == "/healthz":
                writer.write(build_http_response(200, "OK", b"ok\n", "text/plain"))
                await writer.drain()
                return

            # Admin / report read endpoints (do not pollute session request log)
            if path == "/api/sessions" and method == "GET":
                payload = json.dumps({
                    "latest": self.store.latest_sid,
                    "sessions": list(self.store.sessions.keys()),
                }, indent=2).encode("utf-8")
                writer.write(build_http_response(200, "OK", payload, "application/json; charset=utf-8"))
                await writer.drain()
                return

            if path == "/api/report/latest" and method == "GET":
                rep = self.store.build_report(q_sid)
                if not rep:
                    writer.write(build_http_response(404, "Not Found", b'{"error":"no sessions yet"}\n', "application/json"))
                    await writer.drain()
                    return
                fmt = req["query"].get("format", ["json"])[0]
                if fmt == "text":
                    writer.write(build_http_response(200, "OK", rep["scorecard_text"].encode("utf-8"), "text/plain; charset=utf-8"))
                else:
                    writer.write(build_http_response(200, "OK", json.dumps(rep, indent=2).encode("utf-8"), "application/json; charset=utf-8"))
                await writer.drain()
                return

            # Session-tracked endpoints
            sid, sess, created = self.store.get_or_create(incoming_sid)
            extra_headers: list[tuple[str, str]] = []
            if created or cookies.get("audit_sid") != sid:
                extra_headers.append(("Set-Cookie", f"audit_sid={sid}; Path=/; SameSite=Lax"))

            sess["http_requests"].append({
                "ts": time.time(),
                "method": method,
                "path": path,
                "cookie_present": cookies.get("audit_sid") == sid,
                "headers": req["headers"],
            })

            if path == "/api/feed" and method == "GET":
                feed = {
                    "sid": sid,
                    "serverTimeMs": int(time.time() * 1000),
                    "items": [
                        {"id": 1, "title": "Mobile Reactive Feed", "tag": "live", "likes": 12},
                        {"id": 2, "title": "WebSocket Telemetry Stream", "tag": "ws", "likes": 27},
                        {"id": 3, "title": "Client Hints & Graphics Probe", "tag": "audit", "likes": 41},
                    ],
                }
                writer.write(build_http_response(200, "OK", json.dumps(feed).encode("utf-8"), "application/json; charset=utf-8", extra_headers))
                await writer.drain()
                return

            if path == "/api/action" and method == "POST":
                data = json.loads(req["body"].decode("utf-8") or "{}")
                sess["actions"].append({"ts": time.time(), "payload": data})
                resp = {"ok": True, "sid": sid, "actionCount": len(sess["actions"]), "serverTimeMs": int(time.time() * 1000)}
                writer.write(build_http_response(200, "OK", json.dumps(resp).encode("utf-8"), "application/json; charset=utf-8", extra_headers))
                await writer.drain()
                return

            if path == "/api/telemetry" and method == "POST":
                data = json.loads(req["body"].decode("utf-8") or "{}")
                sess["telemetry"] = data
                sess["telemetry_received_at"] = time.time()
                sc = evaluate_session(sess, self.store.reference)
                resp = {"ok": True, "sid": sid, "summary": sc["summary"], "scorecard": sc}
                writer.write(build_http_response(200, "OK", json.dumps(resp).encode("utf-8"), "application/json; charset=utf-8", extra_headers))
                await writer.drain()
                return

            # Static files
            rel = "index.html" if path in ("/", "") else path.lstrip("/")
            if ".." in Path(rel).parts:
                writer.write(build_http_response(403, "Forbidden", b"forbidden\n", "text/plain"))
                await writer.drain()
                return
            fpath = STATIC_DIR / rel
            if fpath.is_file():
                ctype, _ = mimetypes.guess_type(str(fpath))
                if fpath.suffix == ".js":
                    ctype = "application/javascript; charset=utf-8"
                elif fpath.suffix == ".css":
                    ctype = "text/css; charset=utf-8"
                elif fpath.suffix == ".html":
                    ctype = "text/html; charset=utf-8"
                writer.write(build_http_response(200, "OK", fpath.read_bytes(), ctype or "application/octet-stream", extra_headers))
                await writer.drain()
                return

            writer.write(build_http_response(404, "Not Found", b"not found\n", "text/plain"))
            await writer.drain()
        except Exception:
            pass
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def _handle_ws(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        req: dict[str, Any],
        incoming_sid: str | None,
    ) -> None:
        key = req["headers_lower"].get("sec-websocket-key", "")
        if not key:
            writer.write(build_http_response(400, "Bad Request", b"missing ws key\n", "text/plain"))
            await writer.drain()
            return
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        handshake = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
        ).encode("iso-8859-1")
        writer.write(handshake)
        await writer.drain()

        sid, sess, _ = self.store.get_or_create(incoming_sid)
        ws_state = sess["websocket"]
        ws_state["connected"] = True
        ws_state["headers"] = req["headers"]

        # Send welcome event with server timestamp
        welcome = json.dumps({"type": "welcome", "sid": sid, "serverTimeMs": int(time.time() * 1000)}).encode("utf-8")
        writer.write(ws_encode_frame(0x1, welcome))
        await writer.drain()

        while True:
            frame = await ws_read_frame(reader)
            if frame is None:
                break
            opcode, data = frame
            if opcode == 0x8:  # close
                writer.write(ws_encode_frame(0x8, b""))
                await writer.drain()
                break
            if opcode == 0x9:  # ping
                writer.write(ws_encode_frame(0xA, data))
                await writer.drain()
                continue
            if opcode == 0x1:  # text
                ws_state["messages_in"] += 1
                try:
                    msg = json.loads(data.decode("utf-8"))
                except Exception:
                    msg = {"raw": data.decode("utf-8", "replace")}
                if msg.get("type") == "ping":
                    ws_state["pongs"] += 1
                    rtt = msg.get("lastRttMs")
                    if isinstance(rtt, (int, float)) and rtt >= 0:
                        ws_state["rtts_ms"].append(round(float(rtt), 2))
                        ws_state["avg_rtt_ms"] = round(sum(ws_state["rtts_ms"]) / len(ws_state["rtts_ms"]), 2)
                    reply = json.dumps({
                        "type": "pong",
                        "seq": msg.get("seq", 0),
                        "clientSentMs": msg.get("clientSentMs"),
                        "serverTimeMs": int(time.time() * 1000),
                    }).encode("utf-8")
                    writer.write(ws_encode_frame(0x1, reply))
                    await writer.drain()
                elif msg.get("type") == "rtt_report":
                    rtts = [round(float(x), 2) for x in msg.get("rttsMs", []) if isinstance(x, (int, float))]
                    if rtts:
                        ws_state["rtts_ms"] = rtts
                        ws_state["avg_rtt_ms"] = round(sum(rtts) / len(rtts), 2)


async def run_cli() -> None:
    ap = argparse.ArgumentParser(description="android-wasm local Python device-fidelity audit site")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=18080)
    ap.add_argument("--tls-cert", default=None, help="Path to PEM certificate for HTTPS + WSS")
    ap.add_argument("--tls-key", default=None, help="Path to PEM private key for HTTPS + WSS")
    args = ap.parse_args()

    ssl_ctx: ssl.SSLContext | None = None
    if args.tls_cert or args.tls_key:
        if not (args.tls_cert and args.tls_key):
            ap.error("--tls-cert and --tls-key must both be provided")
        ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_ctx.load_cert_chain(certfile=args.tls_cert, keyfile=args.tls_key)

    srv = AuditServer(args.host, args.port, ssl_context=ssl_ctx)
    port = await srv.start()
    scheme = "https" if ssl_ctx else "http"
    print(f"[audit-site] listening on {scheme}://{args.host}:{port}/", flush=True)

    stop_ev = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop_ev.set)
    await stop_ev.wait()
    await srv.close()


if __name__ == "__main__":
    asyncio.run(run_cli())
