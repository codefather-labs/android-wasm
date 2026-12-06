<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev> -->

# Using the visitor's GPU

> Status: GPU mode works and is measured (journal#455); the picture on the page is
> in progress (G5, journal#464). The choice is off on android-wasm.dev until then.

## Why

By default everything runs on the CPU. Android draws with ANGLE on SwiftShader,
Google's software Vulkan driver. When an app opens, the screen compositor
(SurfaceFlinger) takes 59–68% of the guest CPU composing the 1440x3120 screen in
software, and the app gets the rest. Settings takes about 20 s to open. Measured
three ways in journal#413, #420 and #421. Software tuning (animations off, Skia on
Vulkan, lower refresh rate, layer caching) did not help by 25% or more
(journal#436).

## How

When the browser offers a real GPU (WebGL2), the start screen lets the visitor
choose **GPU** or **CPU** before Start. The choice is remembered. CPU stays
available everywhere, and a GPU start that fails falls back to CPU and says why.

The first GPU path to try (G1) reuses what unkernel already has: a virtio-gpu
device with virglrenderer running on WebGL2. Android then boots in redroid's
"host" GPU mode: Mesa's virgl driver, gbm buffers. Both its own drawing and the
composition go to the browser's GPU. The guest sees OpenGL ES 3.0, the WebGL2
level. Whether Android 16 runs on that is what the first spike checks.

If it does not, the fallback (G2) is a custom hardware composer. It hands the
screen's layers to the page, which composes them with WebGL2, while apps keep
drawing in software.

## Costs and limits (to be confirmed)

- GPU mode cannot start from the saved home screen yet: unkernel cannot snapshot
  GPU state. At first a GPU start is a full boot (minutes); the CPU mode keeps the
  one-minute quick start.
- Browsers without WebGL2, or with a software WebGL (SwiftShader, llvmpipe), get
  the CPU mode only.
- Everything still runs in the visitor's browser: no server computes anything.

## Measured (journal#455)

Same browser and host (AMD Radeon 780M), 1440x3120: a cold boot took 173 s on
the GPU against 1,039 s on the CPU; Settings opened in a median of 3.9 s against
35.6 s. One run each.

## The picture

redroid's own hardware composer is a stub, so in GPU mode Android draws but
nothing reaches the page. The fix is a small composer module of our own,
`hwcomposer.kwdrm.so`, built with the Android NDK and loaded by the image's
existing composer service. SurfaceFlinger composes on the GPU, and the module
shows the result on the virtual GPU's screen, which the page draws as the
renderer's finished frame once per animation frame (no read-back).

State (journal#486, #489): it works. On the Radeon 780M, `tests/browser/g1.mjs`
with `G1_HWC=kwdrm` passes 10/10: the composer service loads the module,
vsync is 60 Hz, the page canvas matches Android's own screenshot (100% of
28,800 sampled pixels), Settings opens on the canvas, and the page goes black
and comes back with Android's screen. A hang at the first frame is fixed
(journal#473–#475). Showing every frame has a cost not yet measured on a quiet
host: Settings opened in 7–9 s against 3.9 s with redroid's stub (journal#487).

android-wasm.dev offers it (G5d, journal#467): with a real GPU the start
screen shows CPU / GPU, and a GPU start boots `/image/android-gpu-<hash>.ext4`,
an image with the module, to ready in about 9 minutes from the VPS on a
Radeon 780M (the CPU cold boot is 10–15). In the embed it is opt-in
(`gpuHwc: "kwdrm"`, dev page `?gpuHwc=kwdrm`) and needs an image that carries
the module. Build one with
`scripts/build-android-image.sh … --kwdrm`, which runs `hal/kwdrm/build.sh`;
that needs the Android NDK r30 and the libdrm and AOSP header sources under
`vendor/` named at the top of `hal/kwdrm/build.sh`. The CPU mode never loads
the module, so one image serves both modes. Without `gpuHwc` GPU mode uses
redroid's composer (renders, no picture on the page).

A built page must ship the renderer as a pair: `virgl.mjs` loads `virgl.wasm`
from its own directory, which Vite does not see. `web/vite.config.mjs` emits
both into `assets/virgl-<hash>/` and the embed passes that `virgl.mjs` as
`gl.module`. The host must serve `.mjs` as `application/javascript`
(DEPLOY.md). If the renderer still cannot load, the GPU start falls back to
the CPU and says why.

## A quick start for the GPU mode (G6)

unkernel cannot save the GPU's own state: it refuses a snapshot while the
guest holds 3D resources, and the renderer's WebGL objects are never in one
(journal#515). So the GPU snapshot is saved with Android's graphics stopped
(zygote, surfaceflinger and the composer and allocator HALs), and after the
restore the page starts them again: the kernel and init are skipped and the
download is small (81 MB), but Android's framework starts again on the GPU.

Measured: locally ready in 139–172 s against a 343 s cold GPU boot
(journal#522, #536); live on android-wasm.dev 287 s against 560 s
(journal#543), both at a host load of ~20. Saving Android's GPU state itself,
so it resumes in about a minute like the CPU path, was sized at 25–40 days of
unkernel work (journal#520) and is not done.

A failed GPU restore falls back to a GPU cold boot from the clean image, and
that to the CPU (journal#516).

### Making one

A GPU snapshot can only be saved in a browser (Node has no WebGL2), and the
disk's writes must become a published image. `tests/browser/g6a.mjs` does it
against the dev server:

1. a GPU boot with the disk's overlay in IndexedDB (`diskPersist`), to ready;
2. Android's graphics stopped (`GRAPHICS_STOP` in `web/src/embed.mjs`), then
   `vm.snapshot()`; the page uploads the snapshot and the overlay's blocks to
   the dev server (`/__upload/…`, dev only);
3. `scripts/overlay-apply.mjs BASE OUT BLOCKS` writes the blocks into a copy
   of the image: the disk to publish;
4. `scripts/snapshot-rebind.mjs SNAP DISK URL OUT --versioned` binds the
   snapshot to that disk's public URL; add `"graphics": "stopped"` to the
   `.json` it writes.

Publish the disk first, then rebind against its live URL, then the `.gz`, and
the `.json` last.

## Using it

`mountAndroid(el, { gpuChoice: true })` shows CPU / GPU on the start screen when
the browser has a real GPU; `gpu: "virgl"` forces GPU mode; `gpuImage` names the
image a GPU start boots (default `/image/android.ext4`); `gpuHwc: "kwdrm"`
uses our composer, so the page shows the picture (the image must carry it);
`gpuSnapshot` names a GPU snapshot's `.json`, resumed instead of the cold
boot when it can be.
