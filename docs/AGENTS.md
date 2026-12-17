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

- `GET /health` — `{ ok: true, headless: true, stage: "ready" }` (no auth required)
- `GET /describe` — `{ methods: [...] }` (requires `Authorization: Bearer <token>` when `--token` is set)
- `POST /call` — body `{ "name": "battery.get", "params": {} }`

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

## 4. License & Attribution

`android-wasm` is licensed under **AGPL-3.0-only** with the attribution term in [LICENSE-ATTRIBUTION.md](../LICENSE-ATTRIBUTION.md). Agents can inspect the active license and attribution notice at runtime:

```js
await window.androidEmu.call("license");
```

Wherever the emulated device is displayed to users, the attribution **"Android on WebAssembly by codefather.dev"** with a link to `https://codefather.dev` must remain visible.
