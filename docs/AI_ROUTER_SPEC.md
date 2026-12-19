<!--
SPDX-License-Identifier: AGPL-3.0-only
SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
-->

# AI-First Android & Browser API Router Specification

This specification defines the **AI-First Control Router**, the **Guest Browser CDP Bridge**, and the **Headless Reactive Pipeline** in `android-wasm`.

Every control surface — browser (`window.androidEmu`), headless HTTP/SSE/WebSocket/Webhook server (`scripts/headless-server.mjs`), and MCP stdio server (`scripts/mcp-server.mjs`) — shares the exact same self-describing router (`scripts/lib/router.mjs` + `scripts/lib/methods.mjs`) with zero duplicated business logic.

---

## 1. Architecture Overview

```mermaid
flowchart LR
  subgraph Agents["AI Agents & Clients"]
    MCP["MCP Client<br/>(Claude / Antigravity / Codex)"]
    HTTP["HTTP / Batch Client"]
    WS["Bidirectional WebSocket"]
    SSE["SSE Stream Consumer"]
    WH["Webhook Receiver<br/>(HMAC + inline actions)"]
    PAGE["Browser Agent<br/>(window.androidEmu)"]
  end

  subgraph Host["Host Runtime (Node Headless or Browser)"]
    SRV["headless-server.mjs<br/>/describe /call /batch /events/* /webhooks"]
    RTR["Router Registry<br/>(router.mjs + methods.mjs)<br/>83 methods + JSON Schema"]
    BUS["EventBus<br/>(events.mjs)<br/>Ring Buffer + Dedup + Filter"]
    CDP["browser-cdp.mjs<br/>(Pure JS HTTP + WS CDP)"]
    HAL["Virtual HAL Mocks<br/>(bt, wifi, radio, gnss, sensors, vibrator, camera, battery)"]
  end

  subgraph Guest["Android 16 Guest (unkernel.wasm)"]
    KWEV["kwevents (vsock:7070)<br/>+ kwevpipe (vsock:7079)"]
    SH["Root Shell / am / pm / settings / dumpsys"]
    KWCDP["kwcdp (vsock:7080)<br/>↔ @chrome_devtools_remote"]
    CHR["Chromium (org.chromium.chrome)"]
  end

  MCP --> SRV
  HTTP --> SRV
  WS <--> SRV
  SSE <-- SRV
  WH <--> SRV
  PAGE --> RTR

  SRV --> RTR
  SRV <--> BUS
  RTR --> SH
  RTR --> HAL
  RTR --> CDP
  RTR <--> BUS

  CDP <--> KWCDP
  KWCDP <--> CHR
  KWEV --> BUS
  HAL --> BUS
```

### Design Invariants

1. **Single Registry, Multiple Surfaces:** All methods are registered once via `registerDeviceMethods()` in `scripts/lib/methods.mjs` and discovered dynamically via `describe()`.
2. **Browser-Safe Core:** `scripts/lib/router.mjs`, `scripts/lib/methods.mjs`, and `scripts/lib/browser-cdp.mjs` use pure JavaScript / Web APIs with zero Node-only imports so `web/src/embed.mjs` bundles cleanly.
3. **Never-Throw Error Contract:** `router.call(name, params)` validates `params` against JSON Schema (including regex guards against shell injection) and always resolves to either a JSON-serializable result object or `{ error: { code, message } }`.
4. **Zero-Rebuild Guest Integration:** `kwevpipe` (extended logcat stream) and `kwcdp` (Chromium DevTools proxy) work on existing `.ext4` images and `.kwsnap` snapshots without rebuilding the image (`kwcdp` auto-deploys to `/data/local/tmp/kwcdp` when `/vendor/bin/kwcdp` is absent).

---

## 2. Core Router Contract (`scripts/lib/router.mjs`)

### 2.1 Interface

```ts
interface Router {
  register(name: string, spec: MethodSpec, handler: (params: object) => Promise<any>): Router;
  describe(): MethodDescriptor[];
  call(name: string, params?: object): Promise<any | { error: { code: string; message: string } }>;
}

interface MethodDescriptor {
  name: string;        // /^[a-zA-Z][\w.]*$/ (e.g. "browser.snapshot", "config.locale")
  description: string;
  group: string;       // lifecycle | input | screen | apps | browser | config | system | hardware | network | events | control | device | about | custom
  params: JsonSchema;  // object schema validated by checkSchema()
  result: JsonSchema;
}
```

### 2.2 Batch Execution (`executeBatch`)

Shared by router method `batch`, HTTP `POST /batch`, WebSocket `batch`, and webhook inline `actions`:

```json
// Request
{
  "actions": [
    { "name": "battery.set", "params": { "level": 80, "plugged": "ac" } },
    { "name": "apps.launch", "params": { "package": "com.android.settings" } }
  ],
  "stopOnError": false
}

// Response
{
  "ok": true,
  "count": 2,
  "results": [
    { "index": 0, "name": "battery.set", "ok": true, "result": { "...": "..." } },
    { "index": 1, "name": "apps.launch", "ok": true, "result": { "...": "..." } }
  ]
}
```

### 2.3 Structured Error Codes

| Code | Source | Meaning |
|---|---|---|
| `unknown_method` | `router.call` | Method name is not registered in `describe()` |
| `bad_params` | `router.call` / HTTP | JSON Schema validation failed or malformed request body |
| `unsupported` | Method handler | Operation unavailable in current mode (e.g. `screenshot` in headless mode) |
| `failed` | Method handler | Execution error inside guest shell, HAL, or CDP |
| `unauthorized` | HTTP / WS | Missing or invalid `Authorization: Bearer <token>` / `?token=` |
| `adapter_disabled` | HTTP | Event transport endpoint disabled by `--events-adapter` |
| `not_found` | HTTP | Unknown route or unknown webhook ID |
| `server_error` | HTTP | Unexpected server error (`500`) |

---

## 3. Headless Pipeline (`scripts/headless-server.mjs`)

### 3.1 Lifecycle & Zero-Display Execution

1. **`loading`:** Server initializes `EventBus`, virtual hardware mocks (unless `--no-hw`), and network backend (`wisp` or `direct`, optionally with `hostLoopback: true`).
2. **`booting`:** Boots Android via `bootAndroid({ headless: true })`:
   - **Cold boot:** mounts a minimal `64x64` virtual framebuffer (16 KiB) so `SurfaceFlinger` and `hwcomposer` initialize cleanly, waits for `sys.boot_completed=1`.
   - **Snapshot restore (`--restore`):** restores the `.kwsnap` state in ~10–15 s and waits for console readiness.
   - Calls `enterHeadless()`: sets `window_animation_scale`, `transition_animation_scale`, and `animator_duration_scale` to `0`, sends `KEYCODE_SLEEP`, and performs **0 frame reads**.
3. **Extended Event Stream:** Starts `startAndroidEventStream()` on `vsock:7079` via `/vendor/bin/kwevpipe` (unless `--no-extended-events`).
4. **Router Registration:** Registers all device, hardware, config, event, and browser CDP methods (`kwcdpBytes` loaded from `vendor/build/kwcdp/kwcdp` for automatic guest deployment).
5. **`ready`:** Binds HTTP/WS server, publishes `lifecycle.stage_changed` (`{ stage: "ready", port, methods }`), which can immediately trigger reactive webhooks or WebSocket agents.
6. **`stopping`:** On `SIGINT`/`SIGTERM`, emits `lifecycle.stage_changed` (`stage: "stopping"`), stops extended event stream, closes all adapters and VM.

### 3.2 CLI Flags & Environment Variables

| CLI Flag | Env Variable | Default | Description |
|---|---|---|---|
| `--image <path>` | `ANDROID_IMAGE` (Docker/MCP) | *(required)* | Path to Android `.ext4` disk image |
| `--restore <path>` | `ANDROID_RESTORE` (Docker/MCP) | `null` | Path to `.kwsnap` snapshot to restore |
| `--persist` | — | `false` (`true` with `--restore`) | Persist disk writes to image |
| `--host <ip>` | — | `127.0.0.1` | HTTP/WS bind address |
| `--port <num>` | — | `8765` | HTTP/WS listen port |
| `--token <secret>` | `ANDROID_HEADLESS_TOKEN` | `""` (open) | Bearer token for HTTP/WS endpoints |
| `--wisp <url>` | `ANDROID_WISP` (MCP) | `null` | Outbound Wisp v1 relay URL (`wss://...`) |
| `--host-loopback` | `ANDROID_HOST_LOOPBACK=1` | `false` | Allow guest `10.0.2.2` to reach host `127.0.0.1` on `direct` net |
| `--no-hw` | — | `false` | Disable virtual Bluetooth/camera/audio/net mocks |
| `--events-adapter <list>` | `ANDROID_EVENTS_ADAPTER` | `all` | Comma-separated: `webhook`, `sse`, `ws`, `all`, or `none` |
| `--webhook <url>` | — | `[]` | Repeatable startup webhook destination URL |
| `--webhook-secret <str>` | `ANDROID_WEBHOOK_SECRET` | `""` | HMAC-SHA256 signing secret for startup webhooks |
| `--webhook-events <spec>` | `ANDROID_WEBHOOK_EVENTS` | `""` (all) | Comma-separated categories or `type` patterns (e.g. `activity,telephony`) |
| `--webhook-inline-actions` | `ANDROID_WEBHOOK_INLINE_ACTIONS=1` | `false` | Execute `{ actions: [...] }` returned by webhook `200 OK` JSON responses |
| `--no-extended-events` | — | `false` | Disable extended `vsock:7079` logcat stream (keep `kwevents` + HAL) |

#### Debug Pipeline Gate (Off by Default in Production)

| Env Variable | Default | Description |
|---|---|---|
| `MULTITOOL_DEBUG_MODE` | `0` | When `"1"`, enables `/debug/status` and `/debug/approve` |
| `MULTITOOL_STEP_DEBUG` | `0` | When `"1"` (with `DEBUG_MODE=1`), pauses `/call` & `/batch` until `/debug/approve` |
| `MULTITOOL_DEBUG_TOKEN` | `""` | Bearer token for `/debug/*` endpoints |
| `HARNESS_CALLBACK` | `""` | Optional callback URL for debug pipeline notifications |

### 3.3 HTTP Endpoints

All endpoints except `GET /health` and `/debug/*` require `Authorization: Bearer <token>` (or `?token=<token>`) when `--token` is configured. Request body limit is **64 MiB** (to accommodate base64 APKs).

| Method & Path | Adapter Gate | Request / Query | Response |
|---|---|---|---|
| `GET /health` | always | — | `{ ok, headless, stage, adapters, events }` |
| `GET /describe` | always | — | `{ methods: MethodDescriptor[] }` |
| `POST /call` | always | `{ name, params? }` | Method result or `{ error }` |
| `POST /batch` | always | `{ actions: [{ name, params }], stopOnError? }` | `{ ok, count, results }` |
| `GET /events` | always | `?sinceSeq=&category=&type=&package=&tag=&grep=&limit=` | `{ seq, events: NormalizedEvent[] }` |
| `GET /events/stream` | `sse` | Query filters + optional `Last-Event-ID` header | `text/event-stream` (`id: <seq>`, `event: <type>`, `data: <json>`) |
| `GET /events/ws` | `ws` | WebSocket upgrade (`Authorization` or `?token=`) | Bidirectional RFC 6455 JSON protocol |
| `GET /webhooks` | `webhook` | — | `{ webhooks: WebhookInfo[] }` |
| `POST /webhooks` | `webhook` | `{ url, secret?, headers?, filter?, inlineActions? }` | `201 Created` `{ id, url, filter, inlineActions, stats }` |
| `DELETE /webhooks/:id` | `webhook` | — | `{ ok: true, id }` |
| `GET /debug/status` | `MULTITOOL_DEBUG_MODE=1` | Debug bearer auth | `{ ok, debugMode, stepDebug, waiting, calls, callbacksSent }` |
| `POST /debug/approve` | `MULTITOOL_DEBUG_MODE=1` | Debug bearer auth | `{ ok, approved, tag }` |

---

## 4. Event Pipeline & Transport Adapters

### 4.1 Normalized Event Schema (`scripts/lib/events.mjs`)

Every event from `kwevents` (`vsock:7070`), extended logcat (`vsock:7079`), host virtual HALs, and headless lifecycle transitions is normalized into:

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

**14 Event Categories (`EVENT_CATEGORIES`):**
`lifecycle`, `activity`, `process`, `window`, `notification`, `input`, `network`, `battery`, `telephony`, `hardware`, `browser`, `package`, `crash`, `system`.

**Filter Object** (used by `GET /events`, `GET /events/stream`, `POST /webhooks`, WS `subscribe`, `events.history`, `events.wait`):
- `categories`: `string[]` (e.g. `["activity", "browser", "telephony"]`)
- `types`: `string[]` (exact or `*`-wildcard, e.g. `["activity.*", "telephony.sms_received"]`)
- `packages`: `string[]` (e.g. `["org.chromium.chrome"]`)
- `tags`: `string[]`
- `grep`: `string` (substring or regex match against serialized event)

### 4.2 Webhook Adapter (`--events-adapter webhook`)

- **Request:** `POST <url>` with body `{ deliveryId, webhookId, event }`.
- **Headers:**
  - `Content-Type: application/json; charset=utf-8`
  - `X-Android-Wasm-Event: <event.type>`
  - `X-Android-Wasm-Category: <event.category>`
  - `X-Android-Wasm-Seq: <event.seq>`
  - `X-Android-Wasm-Delivery: <deliveryId>`
  - `X-Android-Wasm-Signature: sha256=<hmac-sha256-hex>` (when `secret` is set)
- **Retries:** Up to 3 attempts with exponential backoff (`150 ms * 2^(attempt-1)`) on HTTP `5xx` or network errors; `10 s` per-request timeout.
- **Inline Reactive Actions:** When `inlineActions` is enabled and the receiver responds `200 OK` with `Content-Type: application/json` containing `{ "actions": [{ "name": "...", "params": {} }], "stopOnError": false }`, the server immediately runs `executeBatch(router, actions)` (recursion-guarded to `maxInlineDepth = 2`).

### 4.3 SSE Adapter (`--events-adapter sse`)

- `GET /events/stream` streams matching events in real time with `15 s` heartbeat comments (`: keepalive`).
- Supports replay from the ring buffer via `Last-Event-ID` header or `?sinceSeq=<n>`.

### 4.4 Bidirectional WebSocket Adapter (`--events-adapter ws`)

Zero-dependency RFC 6455 server on `GET /events/ws`.

| Direction | Frame `kind` | Payload |
|---|---|---|
| Server → Client | `hello` | `{ kind: "hello", seq, methods: number, categories: string[] }` |
| Client → Server | `subscribe` | `{ id?, kind: "subscribe", filter?, sinceSeq? }` → Server replies `subscribed` + replays missed events |
| Client → Server | `unsubscribe` | `{ id?, kind: "unsubscribe" }` |
| Server → Client | `event` | `{ kind: "event", event: NormalizedEvent }` |
| Client → Server | `call` | `{ id, kind: "call", name, params? }` → Server replies `{ id, kind: "result", result }` |
| Client → Server | `batch` | `{ id, kind: "batch", actions, stopOnError? }` → Server replies `{ id, kind: "result", result }` |
| Client → Server | `ping` | `{ id?, kind: "ping" }` → Server replies `{ id?, kind: "pong", ts }` |

---

## 5. Guest Browser CDP Pipeline (`kwcdp` + `browser-cdp.mjs`)

1. **Guest Proxy (`overlay/redroid/src/kwcdp.c`):**
   - Listens on `AF_VSOCK` (`VMADDR_CID_ANY`, port `7080`).
   - On each connection, probes in order:
     1. Abstract Unix socket `\0chrome_devtools_remote`
     2. Active `@chrome_devtools_remote*` / `@webview_devtools_remote*` sockets discovered from `/proc/net/unix`
     3. TCP `127.0.0.1:9222`
   - Relays raw bytes bidirectionally with `poll()` (zero framing overhead).
   - Installed into newly built images as `/vendor/bin/kwcdp` + `/vendor/etc/init/kwcdp.rc` by `scripts/build-android-image.sh`; auto-deployed to `/data/local/tmp/kwcdp` on existing images/snapshots by `scripts/lib/browser-cdp.mjs`.
2. **Host Client (`scripts/lib/browser-cdp.mjs`):**
   - Pure-JS HTTP/1.1 client (for `/json/list`) + RFC 6455 masked WebSocket client (for `Runtime.evaluate`, `Page.navigate`, `Network.getCookies`, `Network.setCookie`, `Network.clearBrowserCookies`) over `vm.vsock.connect(7080)`.
   - `browser.snapshot({ mode: "tree" })` tags interactive DOM elements with `data-kw-ref="e1"`..`"eN"` and returns a compact LLM-friendly outline (`[e1] input#name ...`), so subsequent `browser.fill`, `browser.select`, and `browser.click` calls can target elements directly by `ref: "e1"` without fragile XPaths.

---

## 6. MCP Server Surface (`scripts/mcp-server.mjs`)

`scripts/mcp-server.mjs` exposes the router over JSON-RPC 2.0 stdio (`protocolVersion: "2024-11-05"`):

- **Tool Name Mapping:** Dots become underscores (`browser.snapshot` → `browser_snapshot`, `config.locale` → `config_locale`).
- **Backends:**
  - `--cdp <port|wsUrl>` — connects to a browser tab running `window.androidEmu`
  - `--http <url> [--token <secret>]` — connects to `scripts/headless-server.mjs`
  - `--headless --image <ext4> [--restore <kwsnap>]` — boots Android in-process
- **Media & Errors:** `screenshot` returns a native MCP `image` content block (`image/png`); router `{ error }` results return `isError: true`.

---

## 7. Complete Router Method Reference

### 7.1 Lifecycle, Control & Metadata

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `status` | — | Boot stage, progress, preset, memory, guest uptime, top resumed activity |
| `device` | — | Active device preset (identity, display, hardware, locale, UI defaults) |
| `batch` | `actions*`, `stopOnError` | Execute an ordered list of `{ name, params }` router calls sequentially |
| `license` | — | AGPL-3.0-only license and attribution terms |

### 7.2 Input, Screen & Native Android UI

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `tap` | `x*`, `y*` | Tap display pixel coordinates |
| `longPress` | `x*`, `y*`, `ms` | Press and hold at display pixels |
| `swipe` | `x1*`, `y1*`, `x2*`, `y2*`, `ms` | Swipe gesture across display pixels |
| `touch` | *(browser surface)* | Raw touch point down/move/lift in display pixels |
| `text` | `text*` | Type text into currently focused Android field |
| `key` | `key*` | Press Android key by `KEYCODE_` name (e.g. `ENTER`, `VOLUME_UP`) |
| `home` / `back` / `recents` / `wake` | — | Standard navigation & wake hardware keys |
| `screenshot` | — | Base64 PNG screenshot (`unsupported` in headless mode) |
| `uiDump` | — | Dump Android accessibility view hierarchy (`uiautomator`) with bounds & centers |
| `waitForText` | `text*`, `timeoutS` | Wait until native UI node matching text/content-desc appears |
| `ui.tapText` | `text*`, `timeoutS` | Find native UI node by text/content-desc (exact or `/regex/`) and tap its center |
| `ui.fillText` | `target*`, `text*`, `timeoutS` | Find native UI input node by text/content-desc, tap it, and type text |

### 7.3 Apps & Intents

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `apps.list` | `all` | List installed packages (`all: true` includes system packages) |
| `apps.install` | `apk` or `url` | Install APK from base64 string or HTTP(S) URL |
| `apps.launch` | `package*` | Launch app's launcher activity and wait until displayed |
| `apps.stop` | `package*` | Force-stop package (`am force-stop`) |
| `apps.uninstall` | `package*` | Uninstall package |
| `apps.clearData` | `package*` | Clear package data (`pm clear`) |
| `intent.start` | `action`, `data`, `component`, `package`, `category`, `flags`, `extras` | Start any Android Intent or deep link safely via `am start -W` |

### 7.4 AI-First Browser Automation (`browser.*`)

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `browser.open` | `url*`, `package` | Open `http://`/`https://` URL in Chromium (or specified package) via `am start -W` |
| `browser.tabs` | — | List open Chromium DevTools page tabs (`id`, `title`, `url`) |
| `browser.snapshot` | `mode`, `selector`, `maxChars`, `tabId` | Read active tab as interactive DOM `tree` with `[e1]..[eN]` refs (default), `text`, or `html` |
| `browser.click` | `ref`, `selector`, `text`, `tabId` | Click web element by snapshot `ref`, CSS `selector`, or visible `text` |
| `browser.fill` | `ref`, `selector`, `value*`, `submit`, `tabId` | Fill `<input>`/`<textarea>`/`contenteditable` (dispatches `input` + `change`; optional `submit`) |
| `browser.select` | `ref`, `selector`, `value*`, `tabId` | Select `<option>` in `<select>` by value or visible label |
| `browser.eval` | `script*`, `tabId` | Evaluate JS expression or async statement in active tab and return JSON result |
| `browser.waitFor` | `selector`, `text`, `url`, `timeoutS`, `tabId` | Poll until CSS selector, text (substring or `/regex/`), or URL matches |
| `browser.navigate` | `action*` (`goto`\|`back`\|`forward`\|`reload`), `url`, `tabId` | Navigate active tab via CDP |
| `browser.cookies` | `action` (`get`\|`set`\|`clear`), `name`, `value`, `domain`, `path`, `url`, `tabId` | Read, set, or clear browser cookies via CDP |

### 7.5 Android Configuration (`config.*`)

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `config.get` | — | Unified snapshot of device config & live state (model, SDK, display, locale/tz, airplane, battery, network, Wi-Fi, radio, location, clipboard) |
| `config.locale` | `locale`, `timezone` | Set Android locale (e.g. `en-US`) and/or IANA timezone (e.g. `UTC`, `Europe/Bucharest`) |
| `config.display` | `width`, `height`, `density`, `autoRotate`, `rotation`, `reset` | Override display resolution, DPI, auto-rotate, orientation (`0`/`90`/`180`/`270`), or reset |
| `config.permissions` | `package*`, `permission*`, `action*` (`grant`\|`revoke`) | Grant or revoke runtime Android permission via `pm grant`/`revoke` |
| `config.airplane` | `enabled*` | Toggle Android airplane mode |
| `config.clipboard` | `action*` (`get`\|`set`), `text` | Read or write Android clipboard (with `/data/local/tmp/.kwclipboard` fallback on headless Android 16) |
| `config.time` | `epochS`, `iso` | Set guest system clock (UTC epoch seconds or ISO-8601) |

### 7.6 System, Notifications & Events

| Method | Parameters (`*` = required) | Description |
|---|---|---|
| `shell` | `cmd*`, `timeoutS` | Execute root shell command in guest Android |
| `logcat` | `lines`, `grep` | Read recent logcat lines with optional `grep -E` filter |
| `getprop` | `name*` | Read Android system property |
| `settings` | `namespace*`, `key*`, `value` | Read or write Android `settings` (`system`/`secure`/`global`) |
| `notifications.list` | — | Parse active Android notifications from `dumpsys notification --noredact` |
| `events.history` | `sinceSeq`, `category`, `type`, `package`, `tag`, `grep`, `limit` | Query normalized events from the ring buffer |
| `events.wait` | `category`, `type`, `package`, `tag`, `grep`, `sinceSeq`, `timeoutS` | Block until a matching Android event arrives |

### 7.7 Virtual Hardware & Networking

| Group | Methods |
|---|---|
| **Battery** | `battery.get`, `battery.set(level, plugged, status, health, temperatureC)` |
| **GPS / GNSS** | `location.get`, `location.set(lat*, lon*, alt, accuracy, speed, bearing)`, `location.route(points*, speed, loop)` |
| **Sensors** | `sensors.list`, `sensors.get`, `sensors.set(accel, gyro, mag, light, prox, pressure)`, `sensors.rotate(pose*)`, `sensors.step(count)`, `sensors.motion`, `sensors.source` *(browser)* |
| **Vibrator** | `vibrator.get`, `vibrator.clear` |
| **Wi-Fi** | `wifi.get`, `wifi.networks.set(networks*)`, `wifi.connect(ssid*, passphrase)`, `wifi.disconnect` |
| **Cellular / Telephony** | `radio.get`, `sim.insert(operator, mcc, mnc, iccid, number)`, `sim.remove`, `signal.set(rsrpDbm*)`, `data.set(enabled*)`, `sms.receive(from*, text*)`, `sms.sent`, `call.incoming(from*)`, `call.hangup` |
| **Outbound Network** | `net.get`, `net.proxy.get`, `net.proxy.set(proxy*)` |
| **Bluetooth (BLE)** | `bt.devices.list`, `bt.devices.add(...)`, `bt.devices.remove(...)` |
| **Camera** | `camera.get`, `camera.set(scene, color, image)`, `camera.source(source*)` |
| **Audio** *(browser)* | `audio.get`, `audio.mute`, `audio.mic` |

---

## 8. Reference E2E Scenario

See [tests/android/ai-router-e2e.mjs](../tests/android/ai-router-e2e.mjs) for a complete 15-step live headless verification covering:

1. `GET /describe` (83 methods) and `config.get` unified state snapshot.
2. Device mutation (`config.clipboard`, `config.permissions`, `config.locale`, `battery.set`, `location.set`).
3. Reactive HMAC-signed webhook on `lifecycle.stage_changed(ready)` returning inline `browser.open` for a local multi-page web app over `--host-loopback` (`http://10.0.2.2:<port>/`).
4. Automatic `kwcdp` attach over `vsock:7080`: `browser.waitFor`, `browser.tabs`, `browser.snapshot(tree)` (`[e1]..[e5]`), `browser.fill`, `browser.select`, `browser.click` (form submit), `browser.eval` (`localStorage`), `browser.cookies`, multi-page navigation + authenticated API call, `browser.navigate(back)`.
5. `POST /batch` (`sms.receive` + `events.history`), 100% HMAC-SHA256 signature validation, and `0` unexpected crashes.
