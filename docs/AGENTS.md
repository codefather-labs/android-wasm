<!--
SPDX-License-Identifier: AGPL-3.0-only
SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
-->

# Agent Access & Headless Mode

`android-wasm` exposes the same self-describing control router (`describe()` + `call(name, params)`) across three surfaces:

1. **In-browser JavaScript API** (`window.androidEmu`) — for browser extensions, DevTools, and Playwright/Puppeteer agents.
2. **MCP stdio server** (`scripts/mcp-server.mjs`) — zero-dependency Model Context Protocol (JSON-RPC 2.0) server for Claude Code, Antigravity, Codex, and any MCP client.
3. **Headless HTTP router & Docker** (`scripts/headless-server.mjs`, `Dockerfile.headless`) — for CI, server-side automation, and background agents without a display or browser.

---

## 1. Browser JavaScript API (`window.androidEmu`)

Once the emulator page loads (for example on [https://android-wasm.dev](https://android-wasm.dev) or a self-hosted embed), `window.androidEmu` is exposed globally:

```js
// Discover every method, its description, and JSON Schema for params/result
const methods = window.androidEmu.describe();

// Read emulator status
const st = await window.androidEmu.call("status");

// Take a PNG screenshot (base64)
const { png, width, height } = await window.androidEmu.call("screenshot");

// Install & launch an APK, interact with UI, inspect virtual hardware
await window.androidEmu.call("apps.install", { apk: base64Apk });
await window.androidEmu.call("apps.launch", { package: "com.android.settings" });
const bat = await window.androidEmu.call("battery.get");
```

Errors are returned as structured objects `{ error: { code, message } }` rather than thrown.

### Playwright Example

```js
import { chromium } from "playwright";

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("https://android-wasm.dev/");
await page.click("[data-start]");
await page.waitForFunction(() => window.androidPage?.stage === "ready", null, { timeout: 300_000 });

const methods = await page.evaluate(() => window.androidEmu.describe());
const status = await page.evaluate(() => window.androidEmu.call("status"));
console.log(methods.length, status);
```

---

## 2. MCP Server (`scripts/mcp-server.mjs`)

`scripts/mcp-server.mjs` is a zero-dependency Node.js (v22+) MCP stdio server. It calls `describe()` dynamically and exposes every control-router method as an MCP tool:

- Dotted names are mapped to MCP-safe names (`apps.install` → `apps_install`, `battery.get` → `battery_get`).
- Parameter JSON Schemas are passed through as `inputSchema`.
- `screenshot` returns a native MCP `image` content block (`mimeType: "image/png"`).
- Structured router errors (`{ error: { code, message } }`) return `isError: true`.

### Three Backends

| Backend | Flags | Use case |
|---|---|---|
| **Browser (CDP)** | `--cdp <port\|wsUrl>` | Drive a live Chrome/Chromium tab opened with `--remote-debugging-port=9222` |
| **Headless HTTP** | `--http <url> [--token <secret>]` | Drive a running `scripts/headless-server.mjs` (local or Docker) |
| **In-process Headless** | `--headless --image <ext4> [--restore <kwsnap>]` | Boot/restore an Android VM directly inside the MCP server process |

Environment variables `ANDROID_MCP_CDP`, `ANDROID_MCP_HTTP`, `ANDROID_MCP_TOKEN`, `ANDROID_IMAGE`, `ANDROID_RESTORE`, and `ANDROID_WISP` are also supported.

### Claude Code

```bash
claude mcp add android-wasm -- node /path/to/android-wasm/scripts/mcp-server.mjs --cdp 9222
```

Or against a headless HTTP server:

```bash
claude mcp add android-wasm -- node /path/to/android-wasm/scripts/mcp-server.mjs --http http://127.0.0.1:8765 --token "$TOKEN"
```

### Antigravity / Cursor / Claude Desktop (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "android-wasm": {
      "command": "node",
      "args": [
        "/path/to/android-wasm/scripts/mcp-server.mjs",
        "--cdp",
        "9222"
      ]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.android_wasm]
command = "node"
args = ["/path/to/android-wasm/scripts/mcp-server.mjs", "--http", "http://127.0.0.1:8765"]
```

---

## 3. Headless HTTP Router & Docker

`scripts/headless-server.mjs` runs Android without a display or browser:

- **Cold boot:** uses a minimal `64x64` virtual framebuffer (16 KiB vs 18 MiB at `1440x3120`, required so Android 16's `vendor.hwcomposer-2-1` and `SurfaceFlinger` initialize cleanly), then disables animations (`scale 0`), puts the screen to sleep (`KEYCODE_SLEEP`), and never reads frames.
- **Snapshot restore:** restores the snapshot's saved device set, disables window/transition/animator animations (`scale 0`), puts the screen to sleep (`KEYCODE_SLEEP`), and never reads frames.
- `screenshot` returns `{ error: { code: "unsupported", message: "headless mode has no display" } }` with 0 frame reads.

### Running Locally

```bash
# Restore from a home-screen snapshot (~10-15 s to ready)
node scripts/headless-server.mjs \
  --image /path/to/android-home.ext4 \
  --restore /path/to/android-home.kwsnap \
  --port 8765 \
  --token my-secret
```

HTTP endpoints:

- `GET /health` — `{ ok: true, headless: true, stage: "ready", adapters: ["webhook","sse","ws"], events: { ... } }` (no auth required)
- `GET /describe` — `{ methods: [...] }` (requires `Authorization: Bearer <token>` when `--token` is set)
- `POST /call` — body `{ "name": "battery.get", "params": {} }`
- `POST /batch` — body `{ "actions": [{ "name": "...", "params": {} }], "stopOnError": false }`
- `GET /events` — query recent normalized events (`?sinceSeq=&category=&type=&package=&tag=&grep=&limit=`)
- `GET /events/stream` — Server-Sent Events stream with `Last-Event-ID` replay (when `sse` adapter is enabled)
- `GET /events/ws` — bidirectional RFC 6455 WebSocket for events + RPC (when `ws` adapter is enabled)
- `GET /webhooks`, `POST /webhooks`, `DELETE /webhooks/:id` — manage HTTP webhook subscriptions (when `webhook` adapter is enabled)

Example with `curl`:

```bash
curl -s http://127.0.0.1:8765/health
curl -s -H "Authorization: Bearer my-secret" http://127.0.0.1:8765/describe | jq '.methods | length'
curl -s -H "Authorization: Bearer my-secret" -H "Content-Type: application/json" \
  -d '{"name":"shell","params":{"cmd":"getprop ro.product.model"}}' \
  http://127.0.0.1:8765/call
```

### Docker (`Dockerfile.headless`)

```bash
docker build -f Dockerfile.headless -t android-wasm-headless .
docker run --rm -p 8765:8765 \
  -v /path/to/images:/data \
  -e ANDROID_IMAGE=/data/android-home.ext4 \
  -e ANDROID_RESTORE=/data/android-home.kwsnap \
  -e ANDROID_HEADLESS_TOKEN=my-secret \
  android-wasm-headless
```

---

## 4. Headless Event Callbacks & Reactive Control

`scripts/headless-server.mjs` streams normalized Android events in real time from three sources into a single `EventBus` (ring buffer + deduplication):

1. **Guest `kwevents` bridge** (vsock `7070`) — boot progress, activity launches, crashes/ANRs.
2. **Extended Android logcat stream** (vsock `7079` via `/vendor/bin/kwevpipe`, automatic on all existing images/snapshots; disable with `--no-extended-events`) — activity resume/pause/focus/task, notifications, battery, Wi-Fi/connectivity, package installs, processes, screen/window/input, and Chromium events.
3. **Host virtual HAL hooks & lifecycle** — `vibrator`, `radio` (incoming/outgoing SMS, calls, SIM, signal, data), `wifi`, `location`, `sensors`, and headless lifecycle stage transitions.

### Normalized Event Schema

Every event delivered over any adapter has the same JSON shape:

```json
{
  "seq": 42,
  "id": "uuid-v4",
  "ts": 1797700001.234,
  "guestTs": 572.11,
  "source": "logcat",
  "category": "activity",
  "type": "activity.resumed",
  "package": "com.android.settings",
  "component": "com.android.settings/.Settings",
  "pid": 2104,
  "tag": "wm_on_resume_called",
  "data": { "activity": "com.android.settings/.Settings" },
  "raw": "[0,12345,com.android.settings/.Settings,RESUME_ACTIVITY]"
}
```

Supported categories: `lifecycle`, `activity`, `process`, `window`, `notification`, `input`, `network`, `battery`, `telephony`, `hardware`, `browser`, `package`, `crash`, `system`.

### Selecting Callback Transport Adapters (`--events-adapter`)

Choose one or more transport adapters at startup via `--events-adapter` or `ANDROID_EVENTS_ADAPTER` (default `all`). Disabled adapters return `404` (`adapter_disabled`).

| Adapter | Flag value | Transport | Best for |
|---|---|---|---|
| **HTTP Webhooks** | `webhook` | `POST` to external URLs with HMAC-SHA256, retry, & inline `actions` | Stateless workers, serverless agents, automation platforms |
| **Server-Sent Events** | `sse` | `GET /events/stream` with `Last-Event-ID` replay | Simple streaming consumers + HTTP `/call` & `/batch` |
| **WebSocket** | `ws` | `GET /events/ws` (zero-dependency RFC 6455 bidirectional) | Low-latency stateful agents (subscribe + `call`/`batch` on one socket) |
| **All / None** | `all` / `none` | Enable all three or disable event transport endpoints | Mixed deployments or pure polling |

Examples:

```bash
# Webhook-only with HMAC signing and inline reactive actions
node scripts/headless-server.mjs \
  --image android-home.ext4 --restore android-home.kwsnap \
  --events-adapter webhook \
  --webhook http://127.0.0.1:9000/android-events \
  --webhook-secret "$WEBHOOK_SECRET" \
  --webhook-events activity,notification,telephony \
  --webhook-inline-actions

# WebSocket + SSE only (no outbound webhooks)
node scripts/headless-server.mjs \
  --image android-home.ext4 --restore android-home.kwsnap \
  --events-adapter ws,sse
```

### Webhook Inline Reactive Actions

Each webhook POST includes `X-Android-Wasm-Event`, `X-Android-Wasm-Category`, `X-Android-Wasm-Seq`, `X-Android-Wasm-Delivery`, and (when a secret is set) `X-Android-Wasm-Signature: sha256=<hmac-hex>`. Failed `5xx`/network deliveries retry with exponential backoff.

When `--webhook-inline-actions` (or `inlineActions: true` in `POST /webhooks`) is enabled, your webhook handler can return a `200 OK` JSON response containing `actions` to immediately mutate Android's state:

```json
{
  "actions": [
    { "name": "browser.open", "params": { "url": "https://example.com/" } }
  ]
}
```

Webhooks can also be managed dynamically at runtime:

```bash
# Register a filtered webhook
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"url":"http://127.0.0.1:9000/hook","secret":"s3cr3t","filter":{"categories":["activity","telephony"]},"inlineActions":true}' \
  http://127.0.0.1:8765/webhooks
```

### Bidirectional WebSocket Protocol (`/events/ws`)

Authenticate with `Authorization: Bearer <token>` or `?token=<token>`:

```js
const ws = new WebSocket("ws://127.0.0.1:8765/events/ws?token=my-secret");
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  if (msg.kind === "hello") {
    ws.send(JSON.stringify({ id: "sub1", kind: "subscribe", filter: { categories: ["activity", "telephony"] }, sinceSeq: 0 }));
  } else if (msg.kind === "event" && msg.event.type === "telephony.sms_received") {
    ws.send(JSON.stringify({ id: "open1", kind: "call", name: "browser.open", params: { url: "https://example.com/" } }));
  }
};
```

Supported client frames: `subscribe` (`{ filter, sinceSeq }`), `unsubscribe`, `call` (`{ id, name, params }`), `batch` (`{ id, actions, stopOnError }`), `ping`.

### High-Level Reactive Control Methods

Registered in `scripts/lib/methods.mjs` (available across HTTP `/call`, `/batch`, WebSocket, webhook inline `actions`, browser `window.androidEmu`, and MCP):

| Method | Parameters | Description |
|---|---|---|
| `browser.open` | `{ url, package? }` | Open an `http://` or `https://` URL in Android's browser via `am start -W` |
| `intent.start` | `{ action?, data?, component?, package?, category?, flags?, extras? }` | Launch any Android Intent or deep link with typed extras (`--es`/`--ez`/`--ei`/`--ef`) |
| `ui.tapText` | `{ text, timeoutS? }` | Find a UI node matching text or content-desc (exact or `/regex/flags`) and tap its center |
| `notifications.list` | `{}` | Parse active Android notifications (`dumpsys notification --noredact`) |
| `events.history` | `{ sinceSeq?, category?, type?, package?, tag?, grep?, limit? }` | Query the normalized event ring buffer |
| `events.wait` | `{ category?, type?, package?, tag?, grep?, sinceSeq?, timeoutS? }` | Block until a matching Android event arrives |
| `batch` | `{ actions: [{ name, params }], stopOnError? }` | Execute an ordered sequence of control API calls |

---

## 5. License & Attribution

`android-wasm` is licensed under **AGPL-3.0-only** with the attribution term in [LICENSE-ATTRIBUTION.md](../LICENSE-ATTRIBUTION.md). Agents can inspect the active license and attribution notice at runtime:

```js
await window.androidEmu.call("license");
```

Wherever the emulated device is displayed to users, the attribution **"Android on WebAssembly by codefather.dev"** with a link to `https://codefather.dev` must remain visible.
