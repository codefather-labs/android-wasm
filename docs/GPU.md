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

## The picture (in progress)

redroid's own hardware composer is a stub, so in GPU mode Android draws but
nothing reaches the page. The fix is a small composer module of our own,
`hwcomposer.kwdrm.so`, built with the Android NDK and loaded by the image's
existing composer service. SurfaceFlinger composes on the GPU, and the module
shows the result on the virtual GPU's screen, which the page displays.

State (journal#469–#471): the module (`hal/kwdrm`, `hal/kwdrm/build.sh`) builds,
loads, opens the virtual GPU's screen at 1440x3120@60 and is used by
SurfaceFlinger. Its frames first failed on the pixel format (fixed: XRGB8888);
with that fixed, the page hung at the first frame, cause not found yet. It is
opt-in (`gpuHwc: "kwdrm"`, dev page `?gpuHwc=kwdrm`, and only in an image that
carries the module); GPU mode's default stays redroid's composer (renders, no
picture on the page).

## Using it

`mountAndroid(el, { gpuChoice: true })` shows CPU / GPU on the start screen when
the browser has a real GPU; `gpu: "virgl"` forces GPU mode; `gpuImage` names the
image a GPU start boots (default `/image/android.ext4`).
