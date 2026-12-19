<div align="center">

<a href="https://android-wasm.dev">
  <img src="docs/assets/hero.jpg" alt="android-wasm — Android 16 on WebAssembly (Browser, Headless, AI Router, MCP)" width="100%" />
</a>

# android-wasm

**Full Android 16 (AOSP) running entirely in WebAssembly — in a browser tab or headless in Node/Docker — with an AI-first 83-method control router, guest Chromium CDP automation, reactive event callbacks, and MCP.**

[![Live Demo](https://img.shields.io/badge/Live%20Demo-android--wasm.dev-10B981?style=for-the-badge&logo=googlechrome&logoColor=white)](https://android-wasm.dev)
[![Release](https://img.shields.io/github/v/release/codefather-labs/android-wasm?style=for-the-badge&color=6366F1)](https://github.com/codefather-labs/android-wasm/releases)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0%20%2B%20Attribution-0EA5E9?style=for-the-badge)](LICENSE)
[![REUSE compliant](https://img.shields.io/badge/REUSE-compliant-22C55E?style=for-the-badge)](REUSE.toml)

[Live Demo](https://android-wasm.dev) · [AI Router Spec](docs/AI_ROUTER_SPEC.md) · [Agent & Headless Guide](docs/AGENTS.md) · [Virtual Hardware](docs/HARDWARE.md) · [Embed Guide](docs/EMBED.md) · [Deploy Guide](docs/DEPLOY.md)

</div>

---

## Why `android-wasm`?

`android-wasm` runs a real **Linux arm64 kernel** ([unkernel](https://github.com/pithings/unkernel) rebuilt with `binder`, `binderfs`, `eBPF`, `dma-buf`, and virtual hardware drivers) and **Android 16** completely inside WebAssembly — **zero server-side VM streaming**, every instruction executes locally in the visitor's browser or inside your headless Node/Docker container.

- **Two Rendering Paths in the Browser:** CPU mode (WebGL2 blit) and GPU mode (`hwcomposer.kwdrm` + virgl/Mesa over WebGL2), plus instant **home-screen snapshots** with pre-warmed open-source Chromium.
- **Real Virtual Hardware HALs:** Battery, Audio (48 kHz + mic), Bluetooth BLE, Wi-Fi (`cfg80211`/`virt_wifi` + `kwwifi`), Cellular Telephony (`kwradio` — SIM, signal, SMS, voice calls), GPS/GNSS (`kwgnss` + route playback), 11 Motion & Environment Sensors (`kwsensors`), Virtual Vibrator (`kwvibrator`), Virtual Camera (`kwcam` V4L2), and outbound internet via **Wisp v1 relay**.
- **AI-First Control Router (83 Methods):** One self-describing JSON-Schema registry (`describe()` + `call(name, params)` + `batch`) shared across **browser `window.androidEmu`**, **Headless HTTP/WS/SSE/Webhook server**, and **MCP stdio server**.
- **Guest Browser Automation (`browser.*`):** Built-in `kwcdp` (`AF_VSOCK:7080` ↔ `@chrome_devtools_remote`) lets AI agents inspect pages as interactive `[e1]..[eN]` DOM snapshots, fill React/Vue/HTML forms, select options, click buttons, manage cookies, and run JS inside Android's Chromium.
- **Headless Mode & Reactive Event Callbacks:** Run Android with zero display/GPU overhead, stream normalized events across 14 categories over pluggable adapters (`--events-adapter webhook|sse|ws|all`), and mutate Android's state inline from HMAC-signed webhooks or bidirectional WebSockets.

---

## Architecture

```mermaid
flowchart LR
  subgraph Surfaces["Control Surfaces (Zero Duplicated Logic)"]
    B["Browser Embed<br/>window.androidEmu"]
    M["MCP stdio Server<br/>Claude · Antigravity · Codex"]
    H["Headless Server<br/>HTTP · /batch · SSE · WS · Webhooks"]
  end

  subgraph Core["AI-First Router & Event Pipeline"]
    R["Router Registry<br/>83 methods + JSON Schema"]
    E["EventBus<br/>14 categories · Ring Buffer · Dedup"]
    C["Guest CDP Client<br/>browser.* (pure JS)"]
  end

  subgraph Guest["Android 16 on unkernel.wasm"]
    A["Android 16 Framework<br/>+ 11 Virtual Hardware HALs"]
    K["kwcdp (vsock:7080)<br/>↔ Chromium DevTools"]
    V["kwevents / kwevpipe<br/>(vsock:7070 / 7079)"]
  end

  B --> R
  M --> H
  H <--> R
  H <--> E
  R --> A
  R --> C --> K --> A
  V --> E
```

---

## Quick Start

### 1. Try It Live in Your Browser

Open **[https://android-wasm.dev](https://android-wasm.dev)**, click **Start**, and drive the running phone from DevTools or Playwright via `window.androidEmu`:

```js
// Discover all 83 methods with JSON Schemas
const methods = window.androidEmu.describe();

// Inspect device & virtual hardware
const cfg = await window.androidEmu.call("config.get");
await window.androidEmu.call("battery.set", { level: 85, plugged: "ac" });
await window.androidEmu.call("sms.receive", { from: "+15550199", text: "Hello from Wasm!" });

// Automate Android's Chromium via guest CDP
await window.androidEmu.call("browser.open", { url: "https://example.com/" });
const dom = await window.androidEmu.call("browser.snapshot", { mode: "tree" });
await window.androidEmu.call("browser.click", { ref: "e1" });
```

### 2. Headless Mode + Reactive Event Callbacks

Boot or restore an Android 16 snapshot in ~10–15 s with zero display overhead, and choose your callback transport at startup (`webhook`, `sse`, `ws`, `all`, or `none`):

```bash
node scripts/headless-server.mjs \
  --image /path/to/android-home.ext4 \
  --restore /path/to/android-home.kwsnap \
  --port 8765 \
  --token "$TOKEN" \
  --events-adapter all \
  --webhook https://your-agent.example/android-events \
  --webhook-secret "$WEBHOOK_SECRET" \
  --webhook-inline-actions
```

Call any method or batch over HTTP:

```bash
curl -s -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"config.get","params":{}}' \
  http://127.0.0.1:8765/call
```

Or react inline from a webhook response (`200 OK` JSON) whenever an Android event fires:

```json
{
  "actions": [
    { "name": "browser.open", "params": { "url": "https://example.com/" } },
    { "name": "browser.waitFor", "params": { "selector": "h1", "timeoutS": 20 } }
  ]
}
```

### 3. MCP Server (Claude Code, Antigravity, Codex, Cursor)

Zero-dependency JSON-RPC 2.0 MCP server supporting three backends (`--cdp`, `--http`, `--headless`):

```bash
# Against a running headless server
claude mcp add android-wasm -- \
  node /path/to/android-wasm/scripts/mcp-server.mjs \
  --http http://127.0.0.1:8765 --token "$TOKEN"

# Or against a live browser tab (--remote-debugging-port=9222)
claude mcp add android-wasm -- \
  node /path/to/android-wasm/scripts/mcp-server.mjs --cdp 9222
```

### 4. Docker (Headless)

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

## Router Capabilities at a Glance

| Domain | Methods |
|---|---|
| **Browser Automation (CDP)** | `browser.open`, `browser.tabs`, `browser.snapshot` (`[e1]..[eN]`), `browser.click`, `browser.fill`, `browser.select`, `browser.eval`, `browser.waitFor`, `browser.navigate`, `browser.cookies` |
| **Android Configuration** | `config.get`, `config.locale`, `config.display`, `config.permissions`, `config.airplane`, `config.clipboard`, `config.time` |
| **Native UI & Apps** | `tap`, `longPress`, `swipe`, `text`, `key`, `home`, `back`, `recents`, `wake`, `screenshot`, `uiDump`, `waitForText`, `ui.tapText`, `ui.fillText`, `apps.*`, `intent.start` |
| **Events & Batch** | `events.history`, `events.wait`, `notifications.list`, `batch`, `shell`, `logcat`, `getprop`, `settings` |
| **Virtual Hardware** | `battery.*`, `location.*` (`set`, `route`), `sensors.*` (11 sensors + `rotate`, `step`, `motion`), `vibrator.*`, `wifi.*`, `radio.get`, `sim.*`, `signal.set`, `data.set`, `sms.*`, `call.*`, `bt.devices.*`, `camera.*`, `audio.*`, `net.*` |

Full parameter schemas, event formats, and transport contracts: **[docs/AI_ROUTER_SPEC.md](docs/AI_ROUTER_SPEC.md)**.

---

## Documentation

| Guide | Contents |
|---|---|
| [docs/AI_ROUTER_SPEC.md](docs/AI_ROUTER_SPEC.md) | Formal specification of the AI-First Router, 83 methods, CDP bridge, and Headless Event Pipeline |
| [docs/AGENTS.md](docs/AGENTS.md) | Agent integration guide: `window.androidEmu`, MCP, Headless HTTP, Webhooks/SSE/WS, Docker |
| [docs/HARDWARE.md](docs/HARDWARE.md) | Virtual hardware HAL architecture (GNSS, BLE, Wi-Fi, Radio/Telephony, Sensors, Vibrator, Camera, Audio) |
| [docs/EMBED.md](docs/EMBED.md) | Embedding the emulator on your own website |
| [docs/DEPLOY.md](docs/DEPLOY.md) | Hosting images, snapshots, and Wisp relay on your own server |
| [docs/GPU.md](docs/GPU.md) | Browser GPU acceleration (`hwcomposer.kwdrm` + virgl/Mesa) |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | Cold boot, snapshot restore, and emulator benchmarks |

---

## Repository Layout

```text
android-wasm/
├── docs/                  # Architecture specs, AI Router spec, agent/embed/deploy guides
├── devices/               # Device hardware presets (TOML + JSON Schema, e.g. galaxy-s26-ultra.toml)
├── hal/                   # Custom NDK Android HALs (kwaudio, kwbt, kwcam, kwdrm, kwgnss, kwradio, kwsensors, kwvibrator, kwwifi)
├── kernel/                # Linux arm64/wasm kernel config & patches for unkernel
├── overlay/               # Guest init scripts & static vsock helpers (kwevpipe, kwcdp)
├── relay/                 # Go Wisp v1 outbound networking relay
├── scripts/               # Headless server, MCP server, router, CDP client, event bus/adapters, image builder
├── site/ & web/           # Public demo site (android-wasm.dev) & embeddable browser runtime
├── tests/                 # Unit, mocked integration, and live headless/browser E2E suites
├── Dockerfile.headless    # Containerized headless Android + AI router
└── vendor/unkernel        # Upstream unkernel submodule
```

---

## License & Attribution

`android-wasm` is free software licensed under **GNU AGPL-3.0-only** ([LICENSE](LICENSE)) with one additional attribution term ([LICENSE-ATTRIBUTION.md](LICENSE-ATTRIBUTION.md)):

> Wherever the emulated device is displayed to users, the attribution **"Android on WebAssembly by [codefather.dev](https://codefather.dev)"** must remain visible next to it. The embed renders it automatically.

- A commercial license without the attribution requirement is available — see [COMMERCIAL.md](COMMERCIAL.md).
- Kernel patches (`kernel/`) and kernel-side tests are **GPL-2.0-only**.
- [unkernel](https://github.com/pithings/unkernel) is GPL-2.0 (kernel) / MIT (SDK); Android is AOSP under its respective licenses.
- Every file carries SPDX metadata ([REUSE](https://reuse.software)-compliant).

Copyright © 2026 Vladislav Benkovskiy, [codefather.dev](https://codefather.dev).
