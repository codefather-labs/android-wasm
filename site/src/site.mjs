// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// android-wasm.dev (S3, journal#342): the slider and the emulator. The
// emulator (web/src/embed.mjs) downloads nothing until Start (journal#335).
import { mountAndroid } from "../../web/src/embed.mjs";

const q = new URLSearchParams(location.search);
const emu = mountAndroid(document.getElementById("device"), {
	// The quick start (journal#360): a saved home screen and the disk it was
	// saved with (named by its meta); a cold boot (?snapshot=none, or the
	// fallback) starts from the image with all virtual hardware modules
	// (sound, GPS, Bluetooth, 11 sensors, Wi-Fi, mobile network, camera,
	// vibrator) and open-source Chromium arm64 (journal#727, journal#773).
	image: q.get("image") ?? "/image/android-hwv-098f7028.ext4",
	snapshot: q.get("snapshot") === "none" ? null : (q.get("snapshot") ?? "/image/android-home.kwsnap.json"),
	autostart: q.get("autostart") === "1",
	// G5d (journal#467, #496): CPU / GPU on the start screen when the browser
	// has a real GPU; a GPU start boots cold from its own versioned image,
	// which carries our composer (hwcomposer.kwdrm, the picture on the page).
	gpuChoice: q.get("gpu") !== "off",
	gpuImage: q.get("gpuImage") ?? "/image/android-hwv-098f7028.ext4",
	// G6 (journal#516): a GPU start resumes this snapshot (saved with Android's graphics
	// stopped; they restart on the visitor's GPU); ?gpuSnapshot=none boots the GPU cold.
	gpuSnapshot: q.get("gpuSnapshot") === "none" ? undefined : (q.get("gpuSnapshot") ?? "/image/android-gpu-home.kwsnap.json"),
	gpuHwc: "kwdrm",
	// T6 + CHR-2 (journal#18, #717, #729): Wisp v1 relay enabled by default; ?net=0 disables it.
	wisp: q.get("net") === "0" ? undefined : (q.get("wisp") ?? "/wisp/"),
});
document.getElementById("go").addEventListener("click", () => {
	document.querySelector(".device").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "center" });
	emu.start();
});

// The slider: buttons, dots, arrow keys and swipe, and it advances by
// itself every 7 s, pausing while hovered or focused, with a pause button;
// with reduced motion it starts paused (WCAG 2.2.2).
const track = document.getElementById("track");
const slides = [...track.children];
const dots = document.getElementById("dots");
let at = 0;
slides.forEach((s, i) => {
	const b = document.createElement("button");
	b.type = "button";
	b.setAttribute("role", "tab");
	b.setAttribute("aria-label", `Slide ${i + 1}: ${s.querySelector("h2").textContent.replace(/^\d+/, "")}`);
	b.addEventListener("click", () => go(i));
	dots.append(b);
});
function go(i) {
	at = (i + slides.length) % slides.length;
	track.style.transform = `translateX(${-100 * at}%)`;
	slides.forEach((s, j) => { s.setAttribute("aria-hidden", String(j !== at)); s.inert = j !== at; });
	[...dots.children].forEach((d, j) => { d.setAttribute("aria-current", String(j === at)); d.setAttribute("aria-selected", String(j === at)); });
}
document.getElementById("prev").addEventListener("click", () => go(at - 1));
document.getElementById("next").addEventListener("click", () => go(at + 1));
const slider = track.parentElement;
slider.addEventListener("keydown", (e) => {
	if (e.key === "ArrowRight") { go(at + 1); e.preventDefault(); }
	if (e.key === "ArrowLeft") { go(at - 1); e.preventDefault(); }
});
// Swipe on the whole slider frame (not the moving track, whose hidden
// slides are inert mid-transition), except on its buttons.
let x0 = null;
slider.addEventListener("pointerdown", (e) => {
	if (e.target.closest("button, a")) return;
	x0 = e.clientX;
	slider.setPointerCapture?.(e.pointerId);
});
const endSwipe = (e) => {
	if (x0 === null) return;
	const dx = e.clientX - x0;
	x0 = null;
	if (Math.abs(dx) > 40) { go(at + (dx < 0 ? 1 : -1)); schedule(); }
};
slider.addEventListener("pointerup", endSwipe);
slider.addEventListener("pointercancel", () => { x0 = null; });
go(0);

const playBtn = document.getElementById("play");
let playing = !matchMedia("(prefers-reduced-motion: reduce)").matches, held = false, timer = null;
function schedule() {
	clearInterval(timer);
	timer = playing ? setInterval(() => { if (!held && document.visibilityState === "visible") go(at + 1); }, 7000) : null;
	playBtn.textContent = playing ? "❚❚" : "▶";
	playBtn.setAttribute("aria-label", playing ? "Pause the slides" : "Play the slides");
}
playBtn.addEventListener("click", () => { playing = !playing; schedule(); });
slider.addEventListener("mouseenter", () => { held = true; });
slider.addEventListener("mouseleave", () => { held = false; });
slider.addEventListener("focusin", () => { held = true; });
slider.addEventListener("focusout", () => { held = false; });
// A manual move restarts the 7 s.
for (const id of ["prev", "next"]) document.getElementById(id).addEventListener("click", schedule);
dots.addEventListener("click", schedule);
schedule();
globalThis.androidSite = { go, at: () => at, playing: () => playing };
