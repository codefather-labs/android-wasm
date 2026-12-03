<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- SPDX-FileCopyrightText: 2026 codefather.dev -->

# Display modes: HD, 8-bit, and the BIOS view

> Status: in progress (spec journal#391; work items journal#385–#388). This page describes
> the behaviour being built; it becomes the reference once E1–E4 are verified.

The emulator draws everything on the CPU (no GPU, by design). How much it draws
is the main cost, so the embed offers two display modes and an optional text view.

## Modes (chosen before Start)

| Mode | Android's display | Density | What you see |
|---|---|---|---|
| `hd` | 1440×3120 (the Galaxy S26 Ultra panel) | 600 | the phone at full resolution, every frame |
| `8bit` | 360×780 (1/16 of the pixels) | 150 | the same layout (384 dp wide), scaled up pixel by pixel, at most 10 frames a second, no animations |

Android itself runs on the smaller display in `8bit`, so the saving is in the
guest's own drawing, not only in the page. The layout in dp is the same, so apps
look the same, just coarser.

The display size is fixed when the kernel starts, so switching mode restarts the
emulator. Each mode has its own quick-start snapshot
(`android-home.kwsnap.json` for `hd`, `android-home-8bit.kwsnap.json` for `8bit`).

In `8bit` the page turns animations off after every start, cold or restored
(`settings put global window_animation_scale 0`, `transition_animation_scale 0`,
`animator_duration_scale 0`). The device preset itself is unchanged.

```js
mountAndroid(el, { image, snapshot, mode: "8bit" });
```

On android-wasm.dev: `?mode=8bit` or `?mode=hd`.

## The BIOS view (a toggle, any mode, no restart)

The page stops drawing frames and shows the screen's view tree as text instead:
buttons as `[labels]` at their places, text as text, in a retro palette. Click a
label to tap that element. The view refreshes after each tap and on Refresh, not
on a timer, because reading the view tree costs the guest CPU.

## The API

- `status` reports `mode` (`hd`/`8bit`) and `view` (`screen`/`bios`).
- `view({ view: "bios" | "screen" })` switches the view live.

The attribution "Android on WebAssembly by codefather.dev" stays visible in every
mode and view (LICENSE-ATTRIBUTION.md).
