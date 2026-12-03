// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The embeddable emulator (S2, journal#337): a phone frame with a Start
// button that boots the preset image in this tab on unkernel's browser SDK.
// Nothing is downloaded before Start: a cold boot reads about 1.3 GB of the
// image (journal#330). The frame draws the attribution the licence requires
// (LICENSE-ATTRIBUTION.md, journal#343); keep it visible.
//
//   import { mountAndroid } from "./embed.mjs";
//   mountAndroid(document.getElementById("device"), {
//     image: "/image/android.ext4",          // any static host with Range + CORS/CORP
//     preset: "/image/android.ext4.preset.json",
//     autostart: false,
//   });
//
// The hosting page must be cross-origin isolated (COOP same-origin, COEP
// require-corp): the kernel's CPUs are workers sharing memory.
// The device (shell, input, events, uiautomator) is scripts/lib/device.mjs
// and the API is scripts/lib/router.mjs + methods.mjs, the code the node
// tests run (journal#275).
import { androidCmdline, consoleSink, makeDevice } from "../../scripts/lib/device.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { LICENSE, registerDeviceMethods } from "../../scripts/lib/methods.mjs";
import { createProgress } from "../../scripts/lib/progress.mjs";
import { layout as biosLayout } from "./bios.mjs";

const CSS = `
.aw { --aw-accent: #3ddc84; display: flex; flex-direction: column; align-items: center; gap: 10px; height: 100%; min-height: 0; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #c9d1d9; }
.aw-phone { position: relative; flex: 1; min-height: 0; max-width: 100%; aspect-ratio: var(--aw-aspect, 1440 / 3120); border-radius: 34px; padding: 10px 10px 30px; box-sizing: border-box;
  background: linear-gradient(145deg, #2a2f36, #14171b); box-shadow: 0 0 0 1px #3a4048, 0 30px 80px -20px rgba(0,0,0,.8), inset 0 0 0 1px rgba(255,255,255,.04); }
.aw-screen { position: relative; width: 100%; height: 100%; border-radius: 26px; overflow: hidden; background: #000; }
.aw-screen canvas { width: 100%; height: 100%; display: block; touch-action: none; }
.aw-cover { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 22px; text-align: center;
  background: radial-gradient(120% 80% at 50% 0%, #17321f 0%, #0b0f0d 60%, #050706 100%); }
.aw-cover[hidden] { display: none; }
.aw-cover [hidden] { display: none !important; }
.aw-logo { width: 54px; height: 54px; border-radius: 16px; display: grid; place-items: center; background: rgba(61,220,132,.12); color: var(--aw-accent); font-size: 26px; }
.aw-start { appearance: none; border: 0; border-radius: 999px; padding: 12px 22px; font-family: inherit; font-size: 15px; font-weight: 600; line-height: 1; color: #04110a; background: var(--aw-accent); cursor: pointer;
  box-shadow: 0 8px 24px -8px rgba(61,220,132,.6); transition: transform .15s ease, box-shadow .15s ease; }
.aw-start:hover { transform: translateY(-1px); box-shadow: 0 12px 28px -8px rgba(61,220,132,.7); }
.aw-start:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }
.aw-start:disabled { opacity: .6; cursor: default; transform: none; }
.aw-note { font-size: 12px; color: #8b949e; max-width: 26ch; }
.aw-cover.aw-glass { background: linear-gradient(180deg, rgba(5,7,6,.25), rgba(5,7,6,.82) 70%); justify-content: flex-end; padding-bottom: 12%; }
.aw-progress { width: min(82%, 260px); display: flex; flex-direction: column; gap: 8px; }
.aw-progress[hidden] { display: none; }
.aw-bar { height: 6px; border-radius: 99px; background: rgba(255,255,255,.1); overflow: hidden; }
.aw-bar > i { display: block; height: 100%; width: 0%; border-radius: inherit; background: linear-gradient(90deg, var(--aw-accent), #7ee0ff); transition: width .6s ease; }
.aw-bar > i { position: relative; overflow: hidden; }
.aw-bar > i::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgba(255,255,255,.55), transparent); transform: translateX(-100%); animation: aw-shimmer 1.8s ease-in-out infinite; }
@keyframes aw-shimmer { to { transform: translateX(100%); } }
.aw-step { font-size: 13px; color: #e6edf3; min-height: 1.4em; }
.aw-meta { display: flex; justify-content: space-between; font: 11.5px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; color: #8b949e; }
.aw-pin { font-size: 12.5px; line-height: 1.45; color: #e6edf3; padding: 8px 10px; border-radius: 10px; border: 1px solid rgba(61,220,132,.35); background: rgba(61,220,132,.08); }
.aw-pin[hidden] { display: none; }
.aw-tip { font-size: 12.5px; line-height: 1.45; color: #c9d1d9; min-height: 4.4em; transition: opacity .4s ease; }
.aw-tip.aw-fade { opacity: 0; }
.aw-eta { font-size: 11.5px; color: #8b949e; }
.aw-err { color: #ff9b9b; font-size: 13px; max-width: 30ch; }
.aw-err[hidden] { display: none; }
.aw-status { font-size: 12.5px; color: #8b949e; text-align: center; min-height: 1.4em; }
.aw-sign { position: absolute; left: 0; right: 0; bottom: 4.5%; display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 0 16px; text-align: center; }
.aw-sign-by { font-size: 12.5px; color: #c9d1d9; }
.aw-sign-by a, .aw-sign-hire a { color: inherit; text-underline-offset: 2px; }
.aw-sign-hire { font-size: 12px; color: #8b949e; }
.aw-sign-hire a { color: var(--aw-accent); font-weight: 600; text-decoration: none; white-space: nowrap; }
.aw-sign-hire a:hover { text-decoration: underline; }
.aw-power { position: absolute; right: -5px; top: 22%; width: 5px; height: 9%; border: 0; padding: 0; border-radius: 0 3px 3px 0; background: #3a4048; cursor: pointer; }
.aw-power:hover, .aw-power:focus-visible { background: var(--aw-accent); outline: none; }
.aw-power[hidden] { display: none; }
.aw-sleep { position: absolute; left: 50%; bottom: 14%; transform: translateX(-50%); padding: 8px 14px; border-radius: 999px; background: rgba(20,24,28,.85); border: 1px solid rgba(255,255,255,.12);
  color: #e6edf3; font-size: 12.5px; white-space: nowrap; pointer-events: none; }
.aw-sleep[hidden] { display: none; }
.aw[data-mode="8bit"] .aw-screen canvas { image-rendering: pixelated; }
.aw-bios { position: absolute; inset: 0; background: #0000a8; color: #c0c0c0; font-family: ui-monospace, "DejaVu Sans Mono", Consolas, monospace; line-height: 1.15; display: flex; flex-direction: column; overflow: hidden; }
.aw-bios[hidden] { display: none; }
.aw-bios pre { margin: 0; padding: 0; white-space: pre; font: inherit; flex: 1; overflow: hidden; }
.aw-bios .aw-hit { color: #ffff55; cursor: pointer; }
.aw-bios .aw-hit:hover, .aw-bios .aw-hit:focus-visible { background: #c0c0c0; color: #0000a8; outline: none; }
.aw-bios-bar { display: flex; justify-content: space-between; gap: 8px; background: #c0c0c0; color: #0000a8; padding: 0 1ch; white-space: nowrap; }
.aw-bios-bar button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
/* Under the phone, never on the bezel: the attribution has the bezel to itself (journal#397). */
.aw-tools { display: flex; justify-content: center; gap: 8px; min-height: 20px; }
.aw-view, .aw-remode { font-size: 11px; line-height: 18px; padding: 0 8px; border-radius: 4px; border: 1px solid #3a4048; background: none; color: #8b949e; cursor: pointer; font-family: ui-monospace, monospace; }
.aw-view:hover, .aw-view:focus-visible, .aw-remode:hover, .aw-remode:focus-visible { color: var(--aw-accent); border-color: var(--aw-accent); outline: none; }
.aw-view[hidden], .aw-remode[hidden] { display: none; }
.aw-modes { display: inline-flex; border: 1px solid #3a4048; border-radius: 999px; padding: 2px; gap: 2px; }
.aw-modes[hidden] { display: none; }
.aw-modes button { font: inherit; font-size: 12px; color: #8b949e; background: none; border: 0; border-radius: 999px; padding: 3px 12px; cursor: pointer; }
.aw-modes button[aria-checked="true"] { background: var(--aw-accent); color: #0b0f14; font-weight: 600; }
.aw-credit { position: absolute; left: 0; right: 0; bottom: 7px; text-align: center; font-size: 11.5px; line-height: 16px; color: #8b949e; opacity: 1; visibility: visible; white-space: nowrap; overflow: hidden; }
.aw-credit[hidden] { display: none; }
.aw-credit a { color: #c9d1d9; text-decoration: underline; text-underline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .aw-start, .aw-bar > i, .aw-tip { transition: none; } .aw-bar > i::after { animation: none; display: none; } }
`;

/** Mount the emulator into `el`. Returns { start() } ; window.androidEmu appears once the kernel runs. */
export function mountAndroid(el, opts = {}) {
	const o = { image: "/image/android.ext4", preset: null, snapshot: null, autostart: false, apps: [], width: 1440, height: 3120, mode: "hd", ...opts };
	if (o.mode !== "8bit") o.mode = "hd";
	// `modes` (docs/MODES.md): per mode { image, snapshot, preset, snapshotMB };
	// given, the start screen offers HD / 8-bit and the bezel a restart in
	// the other mode (onModeSwitch, or ?mode= and a reload).
	const fixedPreset = o.preset;
	const applyMode = (m) => {
		o.mode = m === "8bit" ? "8bit" : "hd";
		if (o.modes?.[o.mode]) Object.assign(o, o.modes[o.mode]);
		o.preset = o.modes?.[o.mode]?.preset ?? fixedPreset ?? `${o.image}.preset.json`;
	};
	applyMode(o.mode);
	const note = () => o.snapshot
		? `Quick start${o.mode === "8bit" ? " in 8-bit" : ""}: downloads a saved phone${o.snapshotMB ? ` (about ${o.snapshotMB} MB)` : ""} and resumes it, usually in under a minute or two. Needs desktop Chrome or Edge.`
		: "Usually ready in 10–15 minutes on a desktop. Downloads about 1.3 GB, all in this tab. Needs desktop Chrome or Edge.";
	if (!document.getElementById("aw-style")) {
		const st = document.createElement("style");
		st.id = "aw-style";
		st.textContent = CSS;
		document.head.append(st);
	}
	el.classList.add("aw");
	el.dataset.mode = o.mode;
	el.innerHTML = `
	<div class="aw-phone" style="--aw-aspect: ${o.width} / ${o.height}">
		<button class="aw-power" type="button" title="Power button" aria-label="Power button" hidden></button>
		<div class="aw-credit" data-attribution hidden>${LICENSE.attribution.text.replace("codefather.dev", "")}<a href="${LICENSE.attribution.url}" target="_blank" rel="noopener">codefather.dev</a></div>
		<div class="aw-screen">
			<canvas width="${o.width}" height="${o.height}" aria-label="Android screen"></canvas>
			<div class="aw-sleep" role="status" hidden>Screen off · tap it to wake</div>
			<div class="aw-bios" hidden><pre aria-label="The screen as text"></pre><div class="aw-bios-bar"><button type="button" data-bios-refresh>F5 Refresh</button><span data-bios-state></span><button type="button" data-bios-exit>ESC Screen</button></div></div>
			<div class="aw-cover">
				<div class="aw-logo" aria-hidden="true">▶</div>
				<button class="aw-start" type="button" data-start>Start Android</button>
				<div class="aw-modes" role="radiogroup" aria-label="Display mode" ${o.modes ? "" : "hidden"}><button type="button" role="radio" data-mode="hd" title="The phone's own 1440x3120 screen">HD</button><button type="button" role="radio" data-mode="8bit" title="A 360x780 screen, pixel by pixel, no animations: much less work for your CPU">8-bit</button></div>
				<div class="aw-note">${note()}</div>
				<div class="aw-progress" hidden role="progressbar" aria-label="Starting Android" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
					<div class="aw-step">Starting…</div>
					<div class="aw-bar"><i></i></div>
					<div class="aw-meta"><span data-pct>0%</span><span data-time>0:00</span></div>
					<div class="aw-eta">Usually ready in 10–15 min. Slow is normal here; it is not stuck.</div>
					<div class="aw-pin" hidden></div>
					<div class="aw-tip" aria-live="off"></div>
				</div>
				<div class="aw-err" hidden></div>
				<div class="aw-sign">
					<div class="aw-sign-by" data-attribution-loader>${LICENSE.attribution.text.replace("codefather.dev", "")}<a href="${LICENSE.attribution.url}" target="_blank" rel="noopener">codefather.dev</a></div>
					<div class="aw-sign-hire">Need an engineer for something this hard? <a href="${LICENSE.attribution.url}" target="_blank" rel="noopener">Hire me →</a></div>
				</div>
			</div>
		</div>
	</div>
	<div class="aw-tools"><button class="aw-view" type="button" title="Switch to the BIOS text view (no screen drawing)" hidden>BIOS</button><button class="aw-remode" type="button" hidden></button></div>
	<div class="aw-status" role="status"></div>
`;
	const canvas = el.querySelector("canvas");
	const cover = el.querySelector(".aw-cover");
	const button = el.querySelector("[data-start]");
	const statusEl = el.querySelector(".aw-status");
	const page = (globalThis.androidPage = { stage: "idle", events: [], log: [], mode: o.mode, view: "screen" });
	const say = (s) => { statusEl.textContent = s; console.log(`[page] ${s}`); };
	// The start-up progress is the engine's (scripts/lib/progress.mjs): the
	// same model the node driver logs and the API's status returns. This
	// only draws it: step, bar, percent, time, typical time and the tips.
	const prog = el.querySelector(".aw-progress"), bar = prog.querySelector(".aw-bar > i"), stepEl = prog.querySelector(".aw-step");
	const pctEl = prog.querySelector("[data-pct]"), timeEl = prog.querySelector("[data-time]"), errEl = el.querySelector(".aw-err");
	const etaEl = prog.querySelector(".aw-eta"), tipEl = prog.querySelector(".aw-tip"), pinEl = prog.querySelector(".aw-pin");
	const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
	const progress = createProgress();
	let tick = null, shownTip = null;
	progress.subscribe((s) => {
		stepEl.textContent = s.step;
		bar.style.width = `${s.percent}%`;
		pctEl.textContent = `${s.percent}%`;
		prog.setAttribute("aria-valuenow", String(s.percent));
		timeEl.textContent = fmt(s.elapsedS);
		etaEl.textContent = s.elapsedS > s.typical.high
			? "Taking longer than usual: slower CPUs and busy machines need more time. It is still working."
			: s.path === "snapshot"
				? `Usually ready in under ${Math.ceil(s.typical.high / 60)} min: a saved phone is downloaded, then resumed.`
				: `Usually ready in ${s.typical.low / 60}–${s.typical.high / 60} min. Slow is normal here; it is not stuck.`;
		// The step's pinned note (the longest step says that slow is normal).
		pinEl.hidden = !s.note;
		if (s.note && pinEl.textContent !== s.note) pinEl.textContent = s.note;
		if (s.tip !== shownTip) {
			shownTip = s.tip;
			tipEl.classList.add("aw-fade");
			setTimeout(() => { tipEl.textContent = s.tip; tipEl.classList.remove("aw-fade"); }, shownTip === null ? 0 : 400);
		}
	});
	page.progress = progress;
	let started = false;
	const modeButtons = [...el.querySelectorAll(".aw-modes button")];
	const showMode = () => {
		el.dataset.mode = page.mode = o.mode;
		modeButtons.forEach((b) => b.setAttribute("aria-checked", String(b.dataset.mode === o.mode)));
		el.querySelector(".aw-note").textContent = note();
	};
	modeButtons.forEach((b) => b.addEventListener("click", () => { if (!started) { applyMode(b.dataset.mode); showMode(); } }));
	showMode();
	if (o.modes) {
		const other = o.mode === "8bit" ? "hd" : "8bit", re = el.querySelector(".aw-remode");
		re.textContent = other === "8bit" ? "8-BIT" : "HD";
		re.title = `Restart in ${other === "8bit" ? "8-bit" : "HD"} mode`;
		re.addEventListener("click", () => {
			const m = o.mode === "8bit" ? "hd" : "8bit";
			if (o.onModeSwitch) return o.onModeSwitch(m);
			const u = new URL(location.href);
			u.searchParams.set("mode", m);
			u.searchParams.set("autostart", "1");
			location.assign(u.href);
		});
	}
	async function start() {
		if (started) return;
		started = true;
		button.disabled = true;
		button.hidden = true;
		el.querySelector(".aw-note").hidden = true;
		el.querySelector(".aw-modes").hidden = true;
		el.querySelector(".aw-logo").hidden = true;
		errEl.hidden = true;
		prog.hidden = false;
		progress.stage("check");
		tick = setInterval(() => progress.tick(), 500);
		try {
			await boot();
		} catch (e) {
			clearInterval(tick);
			page.stage = "error";
			page.error = String(e);
			say(`Error: ${e}`);
			console.error(e);
			cover.hidden = false;
			cover.classList.remove("aw-glass");
			prog.hidden = true;
			errEl.hidden = false;
			errEl.textContent = /HTTP 404/.test(String(e)) ? "The Android image is not on this server yet (HTTP 404). Try again in a few minutes." : `Could not start: ${String(e).slice(0, 200)}`;
			button.hidden = false;
			button.disabled = false;
			button.textContent = "Try again";
			button.onclick = () => location.reload();
		}
	}

	async function boot() {
		page.stage = "loading";
		say("Checking this browser…");
		// The SDK (about 0.4 MB of JS, then the 15 MB kernel) loads only now:
		// the page before Start stays light (S3's budget, journal#342).
		const { checkSupport, createKernel, decodeSnapshot } = await import("unkernel");
		const support = typeof checkSupport === "function" ? await checkSupport() : null;
		if (support && support.ok === false) throw new Error(`this browser cannot run it: ${JSON.stringify(support)}`);
		// The preset the image was built with (build-android-image.sh --preset).
		const preset = await (await fetch(o.preset)).json().catch(() => null);
		const p = preset?.preset;
		// 8bit (docs/MODES.md, spec journal#383): Android itself runs on a
		// display a quarter as wide and high, with the same layout in dp.
		const scale = o.mode === "8bit" ? 4 : 1;
		const width = (p?.display.width ?? o.width) / scale, height = (p?.display.height ?? o.height) / scale;
		const dpi = (p?.display.density ?? 600) / scale, cpus = p?.hardware.cpus ?? 2;
		canvas.width = width;
		canvas.height = height;
		el.querySelector(".aw-phone").style.setProperty("--aw-aspect", `${width} / ${height}`);
		page.preset = preset;
		const con = consoleSink({ onText: (t) => { page.log.push(t); if (page.log.length > 2000) page.log.splice(0, 1000); } });
		const kopts = {
			worker: true, cpus, initrd: null, cmdline: androidCmdline(dpi),
			vsock: true, display: { width, height },
			disks: [{ kind: "http", url: new URL(o.image, location.href).href }],
			onOutput: con.feed,
		};
		// The quick start (journal#360, #361): a home-screen snapshot saved in
		// node and rebound to the image it was saved with (published as
		// meta.image). Anything that does not fit falls back to the cold boot.
		let vm = null, memoryMiB = p?.hardware.memory_mib ?? 3072;
		page.path = "cold";
		if (o.snapshot) {
			try {
				vm = await restoreSnapshot(new URL(o.snapshot, location.href).href, { createKernel, decodeSnapshot, kopts });
				page.path = "snapshot";
			} catch (e) {
				page.restoreError = String(e);
				progress.usePath("cold");
				console.warn(`[page] quick start: ${e}`);
				say(`Quick start not possible (${String(e).slice(0, 120)}); booting from scratch…`);
				vm = null;
			}
		}
		// The preset's memory, or 2048 MiB if this tab cannot get that much
		// (wasm32: at most 4 GiB; design journal#275 item 5).
		for (const mib of vm ? [] : [memoryMiB, 2048]) {
			try {
				progress.stage("kernel");
				say(`Starting the kernel: ${cpus} CPUs, ${mib} MiB…`);
				vm = await createKernel({ ...kopts, memoryMiB: mib });
				memoryMiB = mib;
				break;
			} catch (e) {
				console.warn(`[page] createKernel with ${mib} MiB: ${e}`);
				if (mib === 2048) throw e;
			}
		}
		progress.stage("kernel-up");
		page.memoryMiB = memoryMiB;
		page.memoryFallback = memoryMiB !== (p?.hardware.memory_mib ?? 3072);
		const ready = (why) => {
			if (page.stage === "ready") return;
			page.stage = "ready";
			page.readyBy = why;
			progress.stage("ready");
			clearInterval(tick);
			// The loader shows the attribution while it boots; from here the
			// phone's bezel does (LICENSE-ATTRIBUTION.md): always one on screen.
			setTimeout(() => { cover.hidden = true; el.querySelector("[data-attribution]").hidden = false; }, 600);
			el.querySelector(".aw-view").hidden = false;
			el.querySelector(".aw-remode").hidden = !o.modes;
			if (o.mode === "8bit") {
				// No animations (spec journal#383 item 2): a runtime switch of this
				// mode; the 8bit snapshot already has it, setting it again is cheap.
				d.sh0("settings put global window_animation_scale 0; settings put global transition_animation_scale 0; settings put global animator_duration_scale 0", 300)
					.then(() => { page.animationsOff = true; }).catch((e) => console.warn(`[page] animations: ${e}`));
			}
			installApps().catch((e) => console.warn(`[page] apps: ${e}`));
			say(`${p ? `${p.build.manufacturer} ${p.build.model}` : "Android"} is ready`);
		};
		const d = makeDevice(vm, con, {
			width, height, progress,
			onEvent: (e) => {
				page.events.push(e);
				if (/^boot_progress_/.test(e.tag)) {
					say(`Booting Android: ${e.tag.replace("boot_progress_", "")}…`);
					// From here Android draws: let it show through.
					if (e.tag === "boot_progress_enable_screen") cover.classList.add("aw-glass");
				}
				if (e.tag === "kwevents" && /boot_completed/.test(e.msg)) {
					page.stage = "booted";
					cover.classList.add("aw-glass");
					// Kernel messages on the console would mix into every command's
					// output (journal#294); the node driver does the same in waitBoot().
					d.sh("su 0 dmesg -n 1", 300).catch(() => {});
					say("Android is up; drawing the home screen…");
					// Keep the screen awake until the launcher is drawn (journal#280);
					// "ready" is its Displayed or its labelled icons (journal#283, #285).
					d.waitHome().then((h) => ready(h.by === "displayed" ? h.event.msg : `the launcher shows ${h.icons.slice(0, 4).join(", ")}`)).catch((e) => console.warn(`[page] waitHome: ${e}`));
				}
				if (e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3")) ready(e.msg);
			},
			log: (s) => console.log(s),
		});
		page.device = d;
		// The AI router (spec journal#8 + journal#226, W2 journal#277).
		const router = registerDeviceMethods(createRouter(), d, {
			preset,
			status: () => ({ stage: page.stage, mode: page.mode, view: page.view, memoryMiB: page.memoryMiB, memoryFallback: page.memoryFallback, readyBy: page.readyBy ?? null, error: page.error ?? null }),
			encodePng,
			fetchBytes: async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
		});
		router.register("touch", { group: "input", description: "One raw touch point in display pixels: down/move with down true, lift with down false (the page's canvas uses it).",
			params: { type: "object", properties: { x: { type: "integer" }, y: { type: "integer" }, down: { type: "boolean" }, slot: { type: "integer", minimum: 0, maximum: 9 } }, required: ["x", "y", "down"], additionalProperties: false },
			result: { type: "object" } },
		async ({ x, y, down, slot = 0 }) => { d.touch(slot, x, y, down); });
		const bios = wireBios(el, { width, height, d, page, router });
		router.register("view", { group: "screen", description: "Show the screen as pixels (\"screen\") or as the BIOS text view (\"bios\": the view tree as characters, no screen drawing). The display mode (hd/8bit) is chosen before start and is in status.",
			params: { type: "object", properties: { view: { type: "string", enum: ["screen", "bios"] } }, required: ["view"], additionalProperties: false },
			result: { type: "object", properties: { view: { type: "string" } } } },
		async ({ view }) => { await bios.set(view); return { view: page.view }; });
		globalThis.androidEmu = { describe: () => router.describe(), call: (name, params) => router.call(name, params), register: (name, spec, handler) => { router.register(name, spec, handler); return true; } };
		page.router = router;
		if (page.path === "snapshot") {
			// The snapshot is the home screen already: ready once the
			// console answers (the restored shell is the saved one).
			d.sh("su 0 dmesg -n 1", 120).catch(() => {});
			// The restored screen shows nothing until Android draws again (it may
			// have been off in the saved state, journal#375): wake it first.
			d.sh("echo restored", 300)
				.then(() => d.sh0("input keyevent KEYCODE_WAKEUP", 120))
				.then(() => ready("restored from the home-screen snapshot"))
				.catch((e) => console.warn(`[page] after restore: ${e}`));
		}
		// The embedder's own apps (EMBED.md): installed, and started if asked, once Android is ready.
		async function installApps() {
			for (const a of o.apps ?? []) {
				say(`Installing ${a.url.split("/").pop()}…`);
				const r = await router.call("apps.install", { url: new URL(a.url, location.href).href });
				if (r.error) { say(`Could not install ${a.url}: ${r.error.message}`); continue; }
				if (a.launch !== false) await router.call("apps.launch", { package: r.package });
			}
			if (o.apps?.length) say("Ready");
		}
		page.stage = "booting";
		say("Booting Android…");
		draw(vm, canvas, page, { minGapMs: o.mode === "8bit" ? 100 : 0 });
		wireTouch(canvas, width, height, { el, d, isReady: () => page.stage === "ready" });
	}

	/**
	 * Download the snapshot (meta JSON, then its .gz with a byte count),
	 * unpack it into one buffer of the raw size, decode it and resume it on
	 * the image it was rebound to, with an in-memory overlay.
	 */
	async function restoreSnapshot(metaUrl, { createKernel, decodeSnapshot, kopts }) {
		progress.usePath("snapshot");
		progress.stage("check");
		const meta = await (await fetch(metaUrl, { cache: "no-cache" })).json();
		progress.stage("snap-download");
		const gzUrl = new URL(meta.snapshot, metaUrl).href;
		const res = await fetch(gzUrl);
		if (!res.ok) throw new Error(`${gzUrl}: HTTP ${res.status}`);
		const total = meta.gzBytes;
		let got = 0, last = 0;
		const counted = res.body.pipeThrough(new TransformStream({ transform(chunk, c) {
			got += chunk.byteLength;
			progress.bytes(got, total);
			if (got - last > 4 << 20) { last = got; say(`Downloading the saved phone: ${Math.floor((got / total) * 100)}% of ${(total / 1048576).toFixed(0)} MB…`); }
			c.enqueue(chunk);
		} }));
		const raw = new Uint8Array(meta.rawBytes);
		let at = 0;
		const rd = counted.pipeThrough(new DecompressionStream("gzip")).getReader();
		for (;;) {
			const { value, done } = await rd.read();
			if (done) break;
			if (at + value.byteLength > raw.byteLength) throw new Error("the snapshot is larger than its meta says");
			raw.set(value, at);
			at += value.byteLength;
		}
		if (at !== raw.byteLength) throw new Error(`the snapshot is ${at} bytes, its meta says ${raw.byteLength}`);
		page.snapshotBytes = { gz: got, raw: at };
		progress.stage("snap-unpack");
		say("Unpacking the saved phone…");
		const snap = decodeSnapshot(raw);
		progress.stage("snap-restore");
		say("Resuming Android…");
		return createKernel({
			worker: true, restore: snap, transferRestore: true, cpus: snap.cpus,
			vsock: kopts.vsock, display: kopts.display, onOutput: kopts.onOutput,
			disks: [{ kind: "http", url: meta.image }],
		});
	}

	button.addEventListener("click", start);
	if (o.autostart) start();
	return { start };
}

/** A frame { width, height, data: RGBA } as base64 PNG (the API's screenshot). */
async function encodePng(f) {
	const c = new OffscreenCanvas(f.width, f.height);
	c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
	const buf = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
	let bin = "";
	for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
	return btoa(bin);
}

/**
 * The BIOS view (spec journal#383 item 3): the view tree as characters over
 * the screen. Refreshed on entering, after each tap (1.5 s later) and on
 * Refresh; never on a timer, as each dump costs the guest CPU.
 */
function wireBios(el, { width, height, d, page, router }) {
	const box = el.querySelector(".aw-bios"), pre = box.querySelector("pre"), state = box.querySelector("[data-bios-state]");
	const btn = el.querySelector(".aw-view"), canvas = el.querySelector("canvas");
	let busy = null, again = false;
	const render = (xml) => {
		// The font's own advance and line height, measured at 100 px
		// (journal#397: a guessed 0.6 em let the grid overflow).
		const r = box.getBoundingClientRect();
		const probe = document.createElement("span");
		probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre;font-size:100px;line-height:inherit";
		probe.textContent = "═".repeat(20);
		box.append(probe);
		const adv = probe.getBoundingClientRect().width / 20 / 100, lh = probe.getBoundingClientRect().height / 100;
		probe.remove();
		const cols = 36, fs = Math.floor((r.width / ((cols + 2) * adv)) * 100) / 100;
		pre.style.fontSize = box.style.fontSize = `${fs}px`;
		// The bar is one line; the grid has a border line above and below.
		const rows = Math.max(8, Math.floor(r.height / (fs * lh)) - 3);
		const g = biosLayout(xml, { width, height, cols, rows, title: "ANDROID · BIOS VIEW" });
		pre.textContent = "";
		const byRow = new Map();
		for (const h of g.hits) byRow.set(h.row, [...(byRow.get(h.row) ?? []), h]);
		g.lines.forEach((line, i) => {
			let at = 0;
			for (const h of (byRow.get(i) ?? []).sort((a, b) => a.col - b.col)) {
				pre.append(line.slice(at, h.col));
				const s = document.createElement("span");
				s.className = "aw-hit";
				s.tabIndex = 0;
				s.textContent = line.slice(h.col, h.col + h.len);
				s.title = `Tap ${h.label}`;
				const go = () => tap(h);
				s.addEventListener("click", go);
				s.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
				pre.append(s);
				at = h.col + h.len;
			}
			pre.append(`${line.slice(at)}\n`);
		});
		page.bios = { hits: g.hits.length, lines: g.lines };
	};
	const refresh = () => {
		if (busy) { again = true; return busy; }
		state.textContent = "reading…";
		busy = d.uiDump({ tries: 2, everyS: 3 }).then(render, (e) => render(`${e}`))
			.finally(() => { busy = null; state.textContent = ""; if (again && page.view === "bios") { again = false; refresh(); } });
		return busy;
	};
	const tap = async (h) => {
		state.textContent = `tap ${h.label}`;
		await router.call("tap", { x: h.x, y: h.y });
		setTimeout(refresh, 1500);
	};
	const set = async (view) => {
		page.view = view === "bios" ? "bios" : "screen";
		box.hidden = page.view !== "bios";
		canvas.style.visibility = page.view === "bios" ? "hidden" : "";
		btn.textContent = page.view === "bios" ? "SCREEN" : "BIOS";
		btn.title = page.view === "bios" ? "Back to the screen" : "Switch to the BIOS text view (no screen drawing)";
		if (page.view === "bios") await refresh();
	};
	btn.addEventListener("click", () => set(page.view === "bios" ? "screen" : "bios"));
	box.querySelector("[data-bios-refresh]").addEventListener("click", () => refresh());
	box.querySelector("[data-bios-exit]").addEventListener("click", () => set("screen"));
	box.addEventListener("keydown", (e) => { if (e.key === "F5") { e.preventDefault(); refresh(); } if (e.key === "Escape") set("screen"); });
	return { set, refresh };
}

/** Frames to the canvas as they come (readFrame waits for a fresh one). */
async function draw(vm, canvas, page, { minGapMs = 0 } = {}) {
	const ctx = canvas.getContext("2d");
	let last = 0;
	for (;;) {
		try {
			// The BIOS view shows no pixels: no frames are read or drawn.
			if (page.view === "bios") { await new Promise((r) => setTimeout(r, 250)); continue; }
			// 8bit: at most one frame per minGapMs (10 per second).
			const wait = last + minGapMs - performance.now();
			if (wait > 0) await new Promise((r) => setTimeout(r, wait));
			last = performance.now();
			const f = await vm.readFrame();
			if (f) {
				const data = f.data instanceof Uint8ClampedArray ? f.data : new Uint8ClampedArray(f.data.buffer ?? f.data, f.data.byteOffset ?? 0, f.width * f.height * 4);
				ctx.putImageData(new ImageData(data, f.width, f.height), 0, 0);
				page.frames = (page.frames ?? 0) + 1;
			} else await new Promise((r) => setTimeout(r, 100));
		} catch (e) {
			console.warn(`[page] frame: ${e}`);
			await new Promise((r) => setTimeout(r, 500));
		}
	}
}

/** Pointer on the canvas → the evdev touchscreen, one finger, in device pixels; through the API (spec journal#8). */
function wireTouch(canvas, width, height, { el, d, isReady }) {
	const at = (e) => {
		const r = canvas.getBoundingClientRect();
		return [Math.round(((e.clientX - r.left) / r.width) * width), Math.round(((e.clientY - r.top) / r.height) * height)];
	};
	// The preset's screen sleeps after 60 s without input, as on the phone
	// (journal#371): a visitor has no power button, so a touch after a pause
	// wakes the screen first, a hint says so while it is likely off, and
	// the frame has a power button.
	const SLEEP_AFTER_MS = 60000, WAKE_IF_IDLE_MS = 50000;
	let last = Date.now(), chain = Promise.resolve(), down = false;
	const hint = el.querySelector(".aw-sleep"), power = el.querySelector(".aw-power");
	const send = (x, y, isDown) => { chain = chain.then(() => globalThis.androidEmu.call("touch", { x, y, down: isDown })); };
	canvas.style.cursor = "pointer";
	canvas.addEventListener("pointerdown", (e) => {
		down = true;
		canvas.setPointerCapture(e.pointerId);
		const idle = Date.now() - last;
		last = Date.now();
		hint.hidden = true;
		if (idle > WAKE_IF_IDLE_MS) chain = chain.then(() => d.sh0("input keyevent KEYCODE_WAKEUP", 120)).catch(() => {});
		send(...at(e), true);
	});
	canvas.addEventListener("pointermove", (e) => { if (down) { last = Date.now(); send(...at(e), true); } });
	const up = () => { if (down) { down = false; last = Date.now(); send(0, 0, false); } };
	canvas.addEventListener("pointerup", up);
	canvas.addEventListener("pointercancel", up);
	power.hidden = false;
	power.addEventListener("click", () => {
		last = Date.now();
		hint.hidden = true;
		chain = chain.then(() => d.sh0("input keyevent KEYCODE_POWER", 120)).catch(() => {});
	});
	setInterval(() => { if (isReady() && Date.now() - last > SLEEP_AFTER_MS) hint.hidden = false; }, 2000);
}
