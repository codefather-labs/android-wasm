// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The plain emulator page (W1, journal#276): the embed (embed.mjs) filling
// the window. URL parameters: ?image=URL (default /image/android.ext4),
// ?preset=URL, ?autostart=1 to boot without waiting for the Start button.
import { mountAndroid } from "./embed.mjs";

const q = new URLSearchParams(location.search);
mountAndroid(document.getElementById("device"), {
	image: q.get("image") ?? "/image/android.ext4",
	preset: q.get("preset") ?? undefined,
	autostart: q.get("autostart") === "1",
});
