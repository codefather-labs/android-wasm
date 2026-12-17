# android-wasm

Android, running entirely in a browser tab on WebAssembly, on the Linux
kernel of [unkernel](https://github.com/pithings/unkernel) rebuilt with
binder — and drivable by an AI agent through an open JavaScript API on the
page.

Status: early spike. See the project journal for the full plan and the
decisions behind it; `docs/` in the codefather.dev repo has the feature
write-up.

## Layout

- `vendor/unkernel` — upstream unkernel, pinned as a submodule.
- `kernel/kw_android.config` — the kernel options Android needs (binder,
  binderfs, dma-buf heaps), added on top of unkernel's defconfig.
- `scripts/apply-unkernel.sh` — copies that fragment into a unkernel
  checkout and wires it into the build; then `UNKERNEL_ANDROID=1 ./setup.sh`.
- `scripts/boot-android-spike.sh` — boots an Android ext4 image on the
  binder kernel, headless.
- `devices/` — hardware presets, one TOML per device, validated against
  `devices/schema.json`. First preset: `galaxy-s26-ultra.toml`.
- `scripts/headless-server.mjs` & `Dockerfile.headless` — headless HTTP control
  router for running Android without a display or browser.
- `scripts/mcp-server.mjs` — zero-dependency MCP (Model Context Protocol) stdio
  server for Claude Code, Antigravity, Codex, and other agents (`--cdp`,
  `--http`, `--headless`).
- `docs/AGENTS.md` — guide to driving `android-wasm` from AI agents (browser
  `window.androidEmu`, MCP server setup, headless HTTP router, Docker).
- `tests/binder/binder_ping.c` — proves binder IPC works in the guest.

## What works

- The unkernel kernel builds with binder on `arch/wasm`, with no regression
  in unkernel's own test suite.
- binder IPC works in the wasm guest: a two-process ping/pong over
  `/dev/binderfs/binder`, on 1 and 4 CPUs.

## Known blocker

Android's `init` faults immediately because bionic uses top-byte tagged
pointers and unkernel's CPU emulator has no top-byte-ignore. The fix is to
add TBI to the emulator; see the journal.

## License

android-wasm is free software under the **GNU AGPL-3.0** ([LICENSE](LICENSE))
with one additional term ([LICENSE-ATTRIBUTION.md](LICENSE-ATTRIBUTION.md)):
anywhere the emulated device is shown, the attribution **"Android on
WebAssembly by [codefather.dev](https://codefather.dev)"** stays visible next
to it. The embed draws it for you. A commercial licence without the
attribution is available: see [COMMERCIAL.md](COMMERCIAL.md).

- The kernel changes (`kernel/`) and the kernel-side tests are
  **GPL-2.0-only**, as unkernel's Linux kernel is.
- [unkernel](https://github.com/pithings/unkernel) itself is GPL-2.0 (kernel)
  and MIT (SDK); Android is AOSP under its own licences.
- Every file names its licence (SPDX); the repository is
  [REUSE](https://reuse.software)-compliant (`uvx reuse lint`).

Copyright © 2026 Vladislav Benkovskiy, [codefather.dev](https://codefather.dev).
