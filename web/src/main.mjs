// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The plain emulator page (W1, journal#276): the embed (embed.mjs) filling
// the window. URL parameters: ?image=URL (default /image/android.ext4),
// ?preset=URL, ?snapshot=URL (the quick start's .kwsnap.json), ?autostart=1
// to boot without waiting for the Start button.
import { mountAndroid } from "./embed.mjs";

const q = new URLSearchParams(location.search);
mountAndroid(document.getElementById("device"), {
	image: q.get("image") ?? "/image/android.ext4",
	preset: q.get("preset") ?? undefined,
	snapshot: q.get("snapshot") ?? undefined, // the quick start's meta JSON (journal#361)
	// ?gpu=virgl: GPU mode; ?gpu=choice: the CPU/GPU choice on the start screen (docs/GPU.md, journal#454)
	gpu: q.get("gpu") === "virgl" ? "virgl" : undefined,
	gpuChoice: q.get("gpu") === "choice",
	gpuImage: q.get("gpuImage") ?? undefined,
	gpuSnapshot: q.get("gpuSnapshot") ?? undefined, // G6: a GPU snapshot's meta JSON
	gpuHwc: q.get("gpuHwc") ?? undefined, // "kwdrm": our composer (an image with hal/kwdrm), journal#464
	autostart: q.get("autostart") === "1",
	diskPersist: q.get("diskPersist") ?? undefined, // G6a: the disk overlay in IndexedDB under this name
	testHooks: q.get("testHooks") === "1", // G6a: page.vm and page.sdk for the save script
	draw: q.get("draw") ?? undefined, // G4: "2d" forces the 2D frame path (tests, comparison)
	sound: q.get("sound") !== "0", // HW-A2: ?sound=0 boots without the sound card (an old snapshot without one)
	bluetooth: q.get("bluetooth") !== "0", // HW-BT (#659): ?bluetooth=0 attaches the controller with no mock peers nearby
	camera: q.get("camera") !== "0", // HW-C2: ?camera=0 boots without the virtual camera
	wisp: q.get("net") === "0" ? undefined : (q.get("wisp") ?? undefined), // T6: ?wisp=ws://.../wisp/ enables outbound networking
});
