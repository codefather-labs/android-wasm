// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The device's start-up progress, part of the engine rather than of any page
// (the user, 2026-12-03: "прогресс бар должен быть нативным для всего wasm
// девайса"). One model for every front: the embed draws it, the node driver
// logs it, the API's status returns it, a headless runner can print it.
// No DOM and no node APIs.
//
//   const p = createProgress({ onChange: (s) => … });
//   p.stage("check");                  // the host's steps before Android
//   p.stage("boot_progress_start");    // Android's own, from the event bridge
//   p.snapshot();                      // { key, step, percent, elapsedS, typical, tip }

/**
 * The steps, in order, with where each puts the bar and what it says. The
 * first three are the host's (checking the browser, loading and starting the
 * kernel); the rest are Android's boot_progress_* events and the bridge's
 * boot_completed; "ready" is the launcher on screen. The long stretch is
 * pms_ready → ams_ready.
 */
export const STAGES = Object.freeze([
	// [key, percent at its start, what it says, typical seconds until the next step, optional pinned note]
	["check", 2, "Checking this browser", 2],
	["kernel", 4, "Loading the Linux kernel (15 MB)", 10],
	["kernel-up", 9, "Starting the kernel", 30],
	["boot_progress_start", 14, "Android: init and zygote", 5],
	["boot_progress_preload_start", 18, "Android: preloading classes", 15],
	["boot_progress_preload_end", 26, "Android: preloading done", 3],
	["boot_progress_system_run", 30, "Android: starting system services", 10],
	["boot_progress_pms_start", 34, "Android: scanning packages", 25],
	["boot_progress_pms_ready", 42, "Android: starting the activity manager (the longest step)", 420,
		"Heads-up: this is the marathon step. Android wakes up dozens of system services one by one, on your CPU, and it can take 5 to 15 minutes. A slow bar here is normal and does not mean anything broke. Stretch, sip something; Android has got this."],
	["boot_progress_ams_ready", 76, "Android: starting the UI", 30],
	["boot_progress_enable_screen", 84, "Android: turning the screen on", 10],
	["boot_completed", 90, "Android booted; drawing the home screen", 120],
	["ready", 100, "Ready", 0],
].map(Object.freeze));
const COLD = STAGES;

/**
 * How long a cold start takes, Start to home screen, in seconds: measured in
 * headless Chrome on a desktop CPU (journal#294: 13 min with a quiet host;
 * W2 runs: 17.5 min under heavy load; boot_completed alone 8 min, journal#303).
 */
export const TYPICAL_START_S = Object.freeze({ low: 600, high: 900 });

/**
 * The quick start (journal#360): a saved home screen, downloaded and resumed.
 * The download step's share of the bar follows the bytes (`bytes()`), not
 * time. Its typical time is an estimate until the spike measures it
 * (journal#361); most of it is the download, so a fast line is quicker.
 */
export const SNAP_STAGES = Object.freeze([
	["check", 2, "Checking this browser", 2],
	["snap-download", 6, "Downloading the saved phone", 60],
	["snap-unpack", 82, "Unpacking the saved phone", 8],
	["snap-restore", 90, "Resuming Android", 10],
	["ready", 100, "Ready", 0],
].map(Object.freeze));
export const TYPICAL_QUICK_S = Object.freeze({ low: 30, high: 120 });

/**
 * The GPU quick start (G6, journal#516, #522): a GPU snapshot saved with
 * Android's graphics stopped, so after the resume Android restarts them on
 * the GPU (its boot_progress_* events again, without boot_completed). The
 * download is small (~80 MB); most of the time is the restart.
 */
export const GPU_SNAP_STAGES = Object.freeze([
	["check", 2, "Checking this browser", 2],
	["snap-download", 5, "Downloading the saved phone", 20],
	["snap-unpack", 20, "Unpacking the saved phone", 3],
	["snap-restore", 24, "Resuming Android", 5],
	["graphics", 28, "Restarting Android's graphics on your GPU", 10],
	["boot_progress_start", 32, "Android: init and zygote", 8],
	["boot_progress_preload_start", 36, "Android: preloading classes", 15],
	["boot_progress_preload_end", 44, "Android: preloading done", 3],
	["boot_progress_system_run", 48, "Android: starting system services", 10],
	["boot_progress_pms_start", 52, "Android: scanning packages", 15],
	["boot_progress_pms_ready", 58, "Android: starting the activity manager (the longest step)", 120],
	["boot_progress_ams_ready", 82, "Android: starting the UI", 20],
	["boot_progress_enable_screen", 90, "Android: turning the screen on", 15],
	["ready", 100, "Ready", 0],
].map(Object.freeze));
/** Measured locally: 172 s from Start to the home screen (journal#522), under load. */
export const TYPICAL_GPU_QUICK_S = Object.freeze({ low: 120, high: 300 });

/** Things to read while it boots: why it is slow, that slow is not broken, some fun. */
export const TIPS = Object.freeze([
	"Your browser is running a whole phone: a Linux kernel, Android and every system service, on the CPU alone. That takes a while.",
	"Slow is expected. A real phone boots on silicon built for Android; this one is interpreted in WebAssembly.",
	"If the bar crawls, it is still working. The longest step, the activity manager, can take several minutes on its own.",
	"Nothing runs on a server. Every instruction of this Android executes on your computer, in this tab.",
	"Teaching ARM64 instructions to speak WebAssembly, one opcode at a time…",
	"Asking binder politely to pass a message between two processes. It agreed.",
	"Android is scanning its packages. It is very thorough, and a little proud of it.",
	"No GPU was harmed in the making of this screen: every pixel is drawn in software.",
	"Fun fact: the screen is a native 1440×3120. That is a lot of pixels to paint with a CPU.",
	"Still with us? Good. Once it is up, it stays up; only the first start is long.",
	"Warming up the ART runtime. Compiled Java does not grow on trees.",
	"Making a cup of tea is a fine use of this minute. We will keep booting.",
	"An AI agent can drive this device too: androidEmu.describe() lists everything it can do.",
	"Counting the cores you lent us: thank you, each of them is busy right now.",
	"Reading Android from the server only as it needs it, so the download overlaps with the boot.",
	"Almost there is a relative term in emulation, but we are getting closer.",
]);

/** Tips that are only true on the CPU path: not shown on a GPU start (spec journal#516 item 5). */
const CPU_ONLY_TIPS = new Set(TIPS.filter((t) => /\bCPU\b|in software/.test(t)));

/**
 * A progress tracker. `stage(key)` moves to a step (never back); between
 * steps the percentage creeps towards the next one without reaching it, as
 * time passes (call `tick()` or read `snapshot()`). `onChange(snapshot)` is
 * called on every step change and every tick that changes the rounded value.
 */
export function createProgress({ onChange, now = () => Date.now(), tipEveryS = 9 } = {}) {
	let idx = -1, shown = 0, base = 0, t0 = null, tStage = 0, tipAt = Math.floor(Math.random() * TIPS.length), tipT = 0;
	let path = "cold", STAGES = COLD, typical = TYPICAL_START_S, byteFrac = null, tips = TIPS;
	const listeners = new Set(onChange ? [onChange] : []);
	const p = {
		/**
		 * Which way it starts: "snapshot" (the quick start's steps) or "cold".
		 * Switching to "cold" after a failed quick start goes on from the
		 * cold boot's steps; the bar does not jump back past what it showed.
		 */
		usePath(which) {
			if (which === path) return;
			path = which === "snapshot" || which === "gpu-snapshot" ? which : "cold";
			STAGES = path === "snapshot" ? SNAP_STAGES : path === "gpu-snapshot" ? GPU_SNAP_STAGES : COLD;
			typical = path === "snapshot" ? TYPICAL_QUICK_S : path === "gpu-snapshot" ? TYPICAL_GPU_QUICK_S : TYPICAL_START_S;
			idx = -1;
			byteFrac = null;
			emit();
		},
		/** A GPU start: leave out the tips that say everything is drawn on the CPU. */
		setGpu(on) {
			tips = on ? TIPS.filter((t) => !CPU_ONLY_TIPS.has(t)) : TIPS;
			tipAt %= tips.length;
			emit();
		},
		/** The download's share of its step, from bytes received (the quick start). */
		bytes(got, total) {
			if (!(total > 0)) return;
			byteFrac = Math.min(1, got / total);
			const next = STAGES[idx + 1];
			if (next) shown = Math.max(shown, base + (next[1] - 0.5 - base) * byteFrac);
			emit();
		},
		/** Move to the step `key` of the path's steps (unknown keys and steps already passed are ignored). Returns whether it moved. */
		stage(key) {
			const i = STAGES.findIndex((s) => s[0] === key);
			if (i <= idx) return false;
			t0 ??= now();
			idx = i;
			tStage = now();
			byteFrac = null;
			shown = base = Math.max(shown, STAGES[i][1]);
			emit();
			return true;
		},
		/** Advance the creep and the tip by the time passed; call it every ~0.5 s from a UI. */
		tick() {
			if (t0 === null || idx >= STAGES.length - 1) return;
			// Fill the span to the next step along this step's typical time:
			// 63% of it at the typical time, 86% at twice, never all of it.
			// Measured from this boot's logs (boot_progress_* times, journal#153,
			// #157, #303); a slow machine just fills it more slowly.
			const next = STAGES[idx + 1];
			if (next && byteFrac === null) {
				const tau = Math.max(1, STAGES[idx][3]);
				const f = 1 - Math.exp(-(now() - tStage) / 1000 / tau);
				shown = Math.max(shown, base + (next[1] - 0.5 - base) * f);
			}
			const el = (now() - t0) / 1000;
			if (el - tipT >= tipEveryS) { tipT = el; tipAt = (tipAt + 1) % tips.length; }
			emit(); // every tick: the elapsed time moves even when the percentage does not
		},
		/** { key, step, percent, elapsedS, typical: {low, high} seconds, path ("cold"|"snapshot"|"gpu-snapshot"), tip, note (the step's pinned note, or null), done } */
		snapshot() {
			const s = STAGES[idx];
			return {
				key: s?.[0] ?? null, step: s?.[2] ?? "Not started", percent: Math.floor(shown),
				elapsedS: t0 === null ? 0 : Math.round((now() - t0) / 1000), typical: { ...typical }, path,
				tip: tips[tipAt % tips.length], note: s?.[4] ?? null, done: s?.[0] === "ready",
			};
		},
		/** Listen for changes; returns an unsubscribe function. */
		subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
	};
	function emit() {
		const s = p.snapshot();
		for (const fn of listeners) { try { fn(s); } catch {} }
	}
	return p;
}

/** One line for a log or a terminal: "42% Android: starting the activity manager … (5:12, usually 10–15 min)". */
export function progressLine(s) {
	const m = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
	const usual = s.typical.high < 300 ? `${s.typical.low}–${s.typical.high} s` : `${s.typical.low / 60}–${s.typical.high / 60} min`;
	return `${String(s.percent).padStart(3)}% ${s.step} (${m(s.elapsedS)}, usually ${usual})`;
}
