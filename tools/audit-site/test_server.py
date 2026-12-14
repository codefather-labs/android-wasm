# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)

from __future__ import annotations

import asyncio
import base64
import json
import os
import ssl
import struct
import subprocess
import tempfile
import unittest

from scorecard import evaluate_session, format_scorecard
from server import AuditServer


async def raw_http(
    port: int, raw_req: bytes, ssl_ctx: ssl.SSLContext | None = None
) -> tuple[int, dict[str, str], bytes]:
    reader, writer = await asyncio.open_connection("127.0.0.1", port, ssl=ssl_ctx)
    writer.write(raw_req)
    await writer.drain()
    raw = await reader.read()
    writer.close()
    await writer.wait_closed()
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("iso-8859-1").split("\r\n")
    status = int(lines[0].split(" ")[1])
    hdrs: dict[str, str] = {}
    for ln in lines[1:]:
        if ":" in ln:
            k, v = ln.split(":", 1)
            hdrs[k.strip().lower()] = v.strip()
    return status, hdrs, body


def mask_ws_text(text: str) -> bytes:
    payload = text.encode("utf-8")
    mask = os.urandom(4)
    n = len(payload)
    if n < 126:
        hdr = bytes([0x81, 0x80 | n])
    else:
        hdr = struct.pack("!BBH", 0x81, 0x80 | 126, n)
    masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    return hdr + mask + masked


async def read_ws_text(reader: asyncio.StreamReader) -> str:
    hdr = await reader.readexactly(2)
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", await reader.readexactly(2))[0]
    data = await reader.readexactly(length)
    return data.decode("utf-8")


class AuditSiteTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.srv = AuditServer("127.0.0.1", 0)
        self.port = await self.srv.start()

    async def asyncTearDown(self) -> None:
        await self.srv.close()

    async def test_full_http_rest_ws_telemetry_and_scorecard(self) -> None:
        # 1. GET / -> HTML + Accept-CH + Set-Cookie + exact header order captured
        st, hdrs, body = await raw_http(
            self.port,
            (
                "GET / HTTP/1.1\r\n"
                f"Host: 127.0.0.1:{self.port}\r\n"
                "User-Agent: Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36\r\n"
                "Sec-CH-UA-Mobile: ?1\r\n"
                'Sec-CH-UA-Platform: "Android"\r\n'
                'Sec-CH-UA-Model: "SM-S948B"\r\n'
                "\r\n"
            ).encode("iso-8859-1"),
        )
        self.assertEqual(st, 200)
        self.assertIn(b"Device Fidelity Audit", body)
        self.assertIn("Sec-CH-UA-Model", hdrs.get("accept-ch", ""))
        cookie = hdrs["set-cookie"].split(";")[0]
        self.assertTrue(cookie.startswith("audit_sid="))

        # 2. REST API: GET /api/feed and POST /api/action with cookie
        st2, _, body2 = await raw_http(
            self.port,
            f"GET /api/feed HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nCookie: {cookie}\r\n\r\n".encode("iso-8859-1"),
        )
        self.assertEqual(st2, 200)
        self.assertEqual(len(json.loads(body2)["items"]), 3)

        act_body = json.dumps({"action": "like", "likes": 1}).encode("utf-8")
        st3, _, body3 = await raw_http(
            self.port,
            (
                f"POST /api/action HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                f"Cookie: {cookie}\r\nContent-Length: {len(act_body)}\r\n\r\n"
            ).encode("iso-8859-1") + act_body,
        )
        self.assertEqual(st3, 200)
        self.assertEqual(json.loads(body3)["actionCount"], 1)

        # 3. RFC 6455 WebSocket handshake + 2 ping/pong roundtrips
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        writer.write(
            (
                f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                f"Cookie: {cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {ws_key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ).encode("iso-8859-1")
        )
        await writer.drain()
        hs = await reader.readuntil(b"\r\n\r\n")
        self.assertIn(b"101 Switching Protocols", hs)
        welcome = json.loads(await read_ws_text(reader))
        self.assertEqual(welcome["type"], "welcome")

        for seq in (1, 2):
            writer.write(mask_ws_text(json.dumps({"type": "ping", "seq": seq, "lastRttMs": 12.5})))
            await writer.drain()
            pong = json.loads(await read_ws_text(reader))
            self.assertEqual(pong["type"], "pong")
            self.assertEqual(pong["seq"], seq)
        writer.close()
        await writer.wait_closed()

        # 4. POST /api/telemetry with realistic + one intentional DIFF (SwiftShader GPU)
        telemetry = {
            "navigator": {
                "userAgent": "Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Mobile Safari/537.36",
                "platform": "Linux armv81",
                "hardwareConcurrency": 4,
                "deviceMemory": 4,
                "maxTouchPoints": 5,
            },
            "userAgentData": {"highEntropy": {"model": "SM-S948B"}},
            "screen": {"width": 384, "height": 832, "devicePixelRatio": 3.75},
            "mediaQueries": {"pointerCoarse": True, "hoverNone": True},
            "webgl": {"unmaskedVendor": "Google Inc.", "unmaskedRenderer": "ANGLE (Google, SwiftShader)"},
            "canvas": {"hash": "deadbeef12345678"},
            "audio": {"sampleRate": 48000},
            "battery": {"level": 0.8, "charging": False, "dischargingTime": 23040},
            "mediaDevices": {"videoinput": 2, "audioinput": 1},
            "environment": {"timeZone": "Europe/Bucharest", "locale": "en-US"},
            "automation": {"webdriver": False, "cdcProps": []},
            "interactions": {"pointerTypes": ["touch"], "touchEvents": 1},
        }
        t_body = json.dumps(telemetry).encode("utf-8")
        st4, _, body4 = await raw_http(
            self.port,
            (
                f"POST /api/telemetry HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
                f"Cookie: {cookie}\r\nContent-Length: {len(t_body)}\r\n\r\n"
            ).encode("iso-8859-1") + t_body,
        )
        self.assertEqual(st4, 200)
        res4 = json.loads(body4)
        self.assertTrue(res4["ok"])

        # 5. GET /api/report/latest -> verify scorecard caught SwiftShader DIFF and passed everything else
        st5, _, body5 = await raw_http(
            self.port,
            f"GET /api/report/latest HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n\r\n".encode("iso-8859-1"),
        )
        self.assertEqual(st5, 200)
        rep = json.loads(body5)
        checks_by_name = {c["name"]: c for c in rep["scorecard"]["checks"]}
        self.assertEqual(checks_by_name["WebGL UNMASKED_RENDERER"]["status"], "DIFF")
        self.assertEqual(checks_by_name["WebSocket bidirectional echo + RTT"]["status"], "PASS")
        self.assertEqual(checks_by_name["REST API /api/feed + /api/action roundtrip"]["status"], "PASS")
        self.assertEqual(checks_by_name["Session cookie roundtrip"]["status"], "PASS")
        self.assertIn("Device Fidelity Scorecard", format_scorecard(rep["scorecard"]))

    async def test_https_and_wss_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cert = os.path.join(td, "cert.pem")
            key = os.path.join(td, "key.pem")
            subprocess.run(
                [
                    "openssl", "req", "-x509", "-newkey", "ec",
                    "-pkeyopt", "ec_paramgen_curve:prime256v1",
                    "-keyout", key, "-out", cert,
                    "-days", "1", "-nodes",
                    "-subj", "/CN=127.0.0.1",
                    "-addext", "subjectAltName=IP:127.0.0.1,DNS:127.0.0.1.nip.io",
                ],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            server_ctx.load_cert_chain(certfile=cert, keyfile=key)
            tls_srv = AuditServer("127.0.0.1", 0, ssl_context=server_ctx)
            tls_port = await tls_srv.start()
            try:
                client_ctx = ssl.create_default_context(cafile=cert)
                st, hdrs, body = await raw_http(
                    tls_port,
                    f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{tls_port}\r\n\r\n".encode("iso-8859-1"),
                    ssl_ctx=client_ctx,
                )
                self.assertEqual(st, 200)
                self.assertIn(b"Device Fidelity Audit", body)
                cookie = hdrs["set-cookie"].split(";")[0]

                reader, writer = await asyncio.open_connection("127.0.0.1", tls_port, ssl=client_ctx)
                ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
                writer.write(
                    (
                        f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{tls_port}\r\n"
                        f"Cookie: {cookie}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                        f"Sec-WebSocket-Key: {ws_key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
                    ).encode("iso-8859-1")
                )
                await writer.drain()
                hs = await reader.readuntil(b"\r\n\r\n")
                self.assertIn(b"101 Switching Protocols", hs)
                welcome = json.loads(await read_ws_text(reader))
                self.assertEqual(welcome["type"], "welcome")
                writer.write(mask_ws_text(json.dumps({"type": "ping", "seq": 1, "lastRttMs": 5.0})))
                await writer.drain()
                pong = json.loads(await read_ws_text(reader))
                self.assertEqual(pong["type"], "pong")
                writer.close()
                await writer.wait_closed()
            finally:
                await tls_srv.close()


if __name__ == "__main__":
    unittest.main()
