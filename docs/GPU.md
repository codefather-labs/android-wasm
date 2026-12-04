<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev> -->

# Using the visitor's GPU

> Status: planned (spec journal#431, plan journal#439). This page describes
> what is being built and why; it becomes the reference once a GPU path passes.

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
