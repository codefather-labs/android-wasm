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
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { mockCamera } from "../../scripts/lib/camera-mock.mjs";

const CSS = `
.aw { --aw-accent: #3ddc84; display: flex; flex-direction: column; align-items: center; gap: 10px; height: 100%; min-height: 0; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #c9d1d9; }
.aw-phone { position: relative; flex: 1; min-height: 0; max-width: 100%; aspect-ratio: var(--aw-aspect, 1440 / 3120); border-radius: 34px; padding: 10px 10px 30px; box-sizing: border-box;
  background: linear-gradient(145deg, #2a2f36, #14171b); box-shadow: 0 0 0 1px #3a4048, 0 30px 80px -20px rgba(0,0,0,.8), inset 0 0 0 1px rgba(255,255,255,.04); }
.aw-phone.aw-land { flex: 0 1 auto; width: min(100%, calc((100vh - 80px) * var(--aw-aspect-num, 2.1667))); max-height: calc(100% - 34px); margin: auto 0; }
.aw-screen { position: relative; width: 100%; height: 100%; border-radius: 26px; overflow: hidden; background: #000; container-type: size; }
.aw-screen canvas { width: 100%; height: 100%; display: block; touch-action: none; }
.aw-phone[data-rotation="90"] .aw-screen canvas { position: absolute; top: 50%; left: 50%; width: 100cqh; height: 100cqw; transform: translate(-50%, -50%) rotate(-90deg); }
.aw-phone[data-rotation="180"] .aw-screen canvas { transform: rotate(180deg); }
.aw-phone[data-rotation="270"] .aw-screen canvas { position: absolute; top: 50%; left: 50%; width: 100cqh; height: 100cqw; transform: translate(-50%, -50%) rotate(90deg); }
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
.aw-modes { display: inline-flex; border: 1px solid #3a4048; border-radius: 999px; padding: 2px; gap: 2px; }
.aw-modes[hidden] { display: none; }
.aw-modes button { font: inherit; font-size: 12px; color: #8b949e; background: none; border: 0; border-radius: 999px; padding: 3px 14px; cursor: pointer; }
.aw-modes button[aria-checked="true"] { background: var(--aw-accent); color: #0b0f14; font-weight: 600; }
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
.aw-side { position: absolute; left: -5px; width: 5px; height: 6%; border: 0; padding: 0; border-radius: 3px 0 0 3px; background: #3a4048; cursor: pointer; }
.aw-side:hover, .aw-side:focus-visible { background: #8b949e; outline: none; }
.aw-side[aria-pressed="true"] { background: var(--aw-accent); }
.aw-side[hidden] { display: none; }
.aw-mute { top: 20%; }
.aw-mic { top: 28%; }
.aw-sleep { position: absolute; left: 50%; bottom: 14%; transform: translateX(-50%); padding: 8px 14px; border-radius: 999px; background: rgba(20,24,28,.85); border: 1px solid rgba(255,255,255,.12);
  color: #e6edf3; font-size: 12.5px; white-space: nowrap; pointer-events: none; }
.aw-sleep[hidden] { display: none; }
.aw-credit { position: absolute; left: 0; right: 0; bottom: 7px; text-align: center; font-size: 11.5px; line-height: 16px; color: #8b949e; opacity: 1; visibility: visible; white-space: nowrap; overflow: hidden; }
.aw-credit[hidden] { display: none; }
.aw-credit a { color: #c9d1d9; text-decoration: underline; text-underline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .aw-start, .aw-bar > i, .aw-tip { transition: none; } .aw-bar > i::after { animation: none; display: none; } }
`;

// Android's graphics services in GPU mode (the image's init .rc files), stopped
// before a way-D GPU snapshot and started again after its restore (G6).
export const GRAPHICS_STOP = "stop zygote; stop surfaceflinger; stop vendor.hwcomposer-2-1; stop vendor.gralloc-2-0";
export const GRAPHICS_START = "start vendor.gralloc-2-0; start vendor.hwcomposer-2-1; start surfaceflinger; start zygote";

/** Mount the emulator into `el`. Returns { start() } ; window.androidEmu appears once the kernel runs. */
export function mountAndroid(el, opts = {}) {
	const o = { image: "/image/android.ext4", preset: null, snapshot: null, autostart: false, apps: [], width: 1440, height: 3120, gpu: null, ...opts };
	// `gpu: "virgl"` (docs/GPU.md, spec journal#431, spike G1 journal#441):
	// unkernel's virtio-gpu with virglrenderer on this page's WebGL2, and
	// Android in redroid's host GPU mode (Mesa virgl). Cold boot only: a
	// snapshot cannot hold 3D state (journal#438).
	if (o.gpu !== "virgl") o.gpu = null;
	// The CPU/GPU choice before Start (G3, journal#454): `gpuChoice: true`
	// shows it when this browser has a real GPU; remembered in localStorage.
	// GPU mode boots cold from a clean image (`gpuImage`; the quick start's
	// post-boot disk does not boot cold, journal#407).
	const cpuSetup = { image: o.image, snapshot: o.snapshot, preset: o.preset };
	const gpuInfo = o.gpuChoice ? detectGpu() : null;
	const fellBack = sessionStorage.getItem("aw-gpu-fallback");
	if (gpuInfo?.real && !o.gpu && !fellBack && localStorage.getItem("aw-gpu") === "gpu") o.gpu = "virgl";
	const applyGpu = (on) => {
		o.gpu = on ? "virgl" : null;
		// A GPU start resumes `gpuSnapshot` when given (G6, spec journal#516); its restore
		// uses the snapshot's own disk (meta.image), and a failed restore falls back to a
		// cold boot of the clean gpuImage (a post-boot disk may not boot cold, journal#407).
		Object.assign(o, on ? { image: o.gpuImage ?? "/image/android.ext4", snapshot: o.gpuSnapshot ?? null, preset: cpuSetup.preset } : cpuSetup);
		o.preset = (on ? null : cpuSetup.preset) ?? `${o.image}.preset.json`;
	};
	applyGpu(!!o.gpu);
	if (!document.getElementById("aw-style")) {
		const st = document.createElement("style");
		st.id = "aw-style";
		st.textContent = CSS;
		document.head.append(st);
	}
	el.classList.add("aw");
	el.innerHTML = `
	<div class="aw-phone" style="--aw-aspect: ${o.width} / ${o.height}">
		<button class="aw-power" type="button" title="Power button" aria-label="Power button" hidden></button>
		<button class="aw-side aw-mute" type="button" title="Sound off" aria-label="Sound off" aria-pressed="false" hidden></button>
		<button class="aw-side aw-mic" type="button" title="Use your microphone" aria-label="Use your microphone" aria-pressed="false" hidden></button>
		<div class="aw-credit" data-attribution hidden>${LICENSE.attribution.text.replace("codefather.dev", "")}<a href="${LICENSE.attribution.url}" target="_blank" rel="noopener">codefather.dev</a></div>
		<div class="aw-screen">
			<canvas width="${o.width}" height="${o.height}" aria-label="Android screen"></canvas>
			<div class="aw-sleep" role="status" hidden>Screen off · tap it to wake</div>
			<div class="aw-cover">
				<div class="aw-logo" aria-hidden="true">▶</div>
				<button class="aw-start" type="button" data-start>Start Android</button>
				<div class="aw-modes" role="radiogroup" aria-label="Run on" hidden><button type="button" role="radio" data-run="cpu" title="Software graphics on your CPU: the quick start">CPU</button><button type="button" role="radio" data-run="gpu" title="">GPU</button></div>
				<div class="aw-note"></div>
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
	<div class="aw-status" role="status"></div>
`;
	const canvas = el.querySelector("canvas");
	const cover = el.querySelector(".aw-cover");
	const button = el.querySelector("[data-start]");
	const statusEl = el.querySelector(".aw-status");
	const page = (globalThis.androidPage = { stage: "idle", events: [], log: [] });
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
				: s.path === "gpu-snapshot"
				? `Usually ready in ${s.typical.low / 60}–${s.typical.high / 60} min: a saved phone is resumed, then Android restarts its graphics on your GPU.`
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
	const noteEl = el.querySelector(".aw-note"), runEl = el.querySelector(".aw-modes");
	const showRun = () => {
		page.gpu = o.gpu ?? "cpu";
		runEl.querySelectorAll("button").forEach((b) => b.setAttribute("aria-checked", String((b.dataset.run === "gpu") === !!o.gpu)));
		noteEl.textContent = o.gpu
			? o.snapshot
				? `GPU (${gpuInfo?.name ?? "WebGL2"}): a saved phone is resumed (a small download), then Android restarts its graphics on your graphics card, usually in 2–5 minutes. Experimental.`
				: `GPU (${gpuInfo?.name ?? "WebGL2"}): Android draws on your graphics card. A full start, a few minutes; then apps open several times faster. Experimental.`
			: o.snapshot
				? "Quick start: downloads a saved phone (about 360 MB) and resumes it, usually in under a minute or two. Needs desktop Chrome or Edge."
				: "Usually ready in 10–15 minutes on a desktop. Downloads about 1.3 GB, all in this tab. Needs desktop Chrome or Edge.";
	};
	if (gpuInfo?.real) {
		runEl.hidden = false;
		runEl.querySelector('[data-run="gpu"]').title = `Hardware graphics on ${gpuInfo.name}`;
		runEl.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
			if (started) return;
			applyGpu(b.dataset.run === "gpu");
			localStorage.setItem("aw-gpu", o.gpu ? "gpu" : "cpu");
			showRun();
		}));
	}
	showRun();
	if (fellBack) { say(`GPU start failed (${fellBack}); running on the CPU.`); sessionStorage.removeItem("aw-gpu-fallback"); }
	async function start() {
		if (started) return;
		started = true;
		button.disabled = true;
		button.hidden = true;
		el.querySelector(".aw-note").hidden = true;
		runEl.hidden = true;
		el.querySelector(".aw-logo").hidden = true;
		errEl.hidden = true;
		prog.hidden = false;
		progress.stage("check");
		tick = setInterval(() => progress.tick(), 500);
		try {
			await boot();
		} catch (e) {
			// A GPU start that fails falls back to the CPU (spec journal#431 item 2):
			// the choice is reset and the page reloads on the CPU, saying why.
			if (o.gpu && o.gpuChoice) {
				sessionStorage.setItem("aw-gpu-fallback", String(e).slice(0, 160));
				localStorage.setItem("aw-gpu", "cpu");
				location.reload();
				return;
			}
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
		progress.setGpu(!!o.gpu); // a GPU start shows no tips that say it all runs on the CPU
		say("Checking this browser…");
		// The SDK (about 0.4 MB of JS, then the 15 MB kernel) loads only now:
		// the page before Start stays light (S3's budget, journal#342).
		const { checkSupport, createKernel, decodeSnapshot, encodeSnapshot, createAudioOut, createAudioIn, createCamera } = await import("unkernel");
		const support = typeof checkSupport === "function" ? await checkSupport() : null;
		if (support && support.ok === false) throw new Error(`this browser cannot run it: ${JSON.stringify(support)}`);
		// The preset the image was built with (build-android-image.sh --preset).
		const preset = await (await fetch(o.preset)).json().catch(() => null);
		const p = preset?.preset;
		const width = p?.display.width ?? o.width, height = p?.display.height ?? o.height;
		const dpi = p?.display.density ?? 600, cpus = p?.hardware.cpus ?? 2;
		canvas.width = width;
		canvas.height = height;
		page.rotation = 0;
		const phoneEl = el.querySelector(".aw-phone");
		phoneEl.style.setProperty("--aw-aspect", `${width} / ${height}`);
		phoneEl.style.setProperty("--aw-aspect-num", String(height / width));
		phoneEl.dataset.rotation = "0";
		page.preset = preset;
		const con = consoleSink({ onText: (t) => { page.log.push(t); if (page.log.length > 2000) page.log.splice(0, 1000); } });
		const kopts = {
			worker: true, cpus, initrd: null, cmdline: androidCmdline(dpi, o.gpu ? `androidboot.redroid_width=${width} androidboot.redroid_height=${height}` : "", o.gpu ? "host" : "guest", o.gpuHwc === "kwdrm" ? "kwdrm" : "redroid"),
			// A build names the renderer's own copy (web/vite.config.mjs, journal#501).
			...(o.gpu ? { gl: typeof __AW_GL_MODULE__ === "string" ? { module: new URL(__AW_GL_MODULE__, location.href) } : true, gpu: true } : {}),
			vsock: true, display: { width, height },
			// diskPersist (G6a, journal#517): the overlay in IndexedDB under that name, so a
			// snapshot of this machine is possible (an in-memory overlay with writes is not).
			disks: [{ kind: "http", url: new URL(o.image, location.href).href, ...(o.diskPersist ? { persist: o.diskPersist } : {}) }],
			onOutput: con.feed,
		};
		// Sound (HW-A2, journal#625, spec journal#627): the guest's sound card plays
		// through Web Audio (the Start click is the gesture it needs), muted if the
		// visitor muted it before; the microphone is a mock (silence) until asked
		// for. Every boot and restore has the card, so snapshots match (journal#623).
		if (o.sound !== false && typeof createAudioOut === "function") {
			page.audio = {
				out: createAudioOut({ muted: localStorage.getItem("aw-muted") === "1", holdSeconds: 2, log: (s) => console.log(`[audio] ${s}`) }),
				mic: micSource(createAudioIn),
			};
			Object.assign(kopts, { sound: page.audio.out, soundIn: page.audio.mic });
		}
		// Bluetooth (HW-BT, journal#629, spec journal#627): unkernel's emulated controller with
		// mock BLE devices nearby (scripts/lib/bt-mock.mjs); Android's HAL (hal/kwbt) drives it.
		// bluetooth:false / ?bluetooth=0 keeps the controller with no mock peers nearby so Android
		// still has Bluetooth hardware and 0 crash-loops (journal#659, #790).
		if (typeof createKernel === "function") {
			const sdk = await import("unkernel");
			if (sdk.VirtualLeController && sdk.FakeGattCentral) {
				const devices = o.bluetooth === false ? [] : undefined;
				page.bluetooth = mockBluetooth(sdk, { ...(devices ? { devices } : {}), log: (s) => console.log(s) });
				kopts.bluetooth = page.bluetooth.option;
			}
		}
		// Camera (HW-C2, journal#697, #699, spec journal#627): mock SMPTE pattern by default
		// (zero permissions asked at load/boot); camera.source("webcam") switches to createCamera().
		if (o.camera !== false) {
			page.camera = mockCamera({ createCamera, log: (s) => console.log(s) });
			kopts.camera = page.camera.option;
		}
		// Network (T6, journal#18, #717): Wisp v1 relay over WebSocket.
		// Only attached when `wisp` is configured (and `net !== false`), so existing
		// snapshots saved without "network" keep restoring cleanly.
		const wispUrls = (o.net !== false && o.wisp)
			? (Array.isArray(o.wisp) ? o.wisp : [o.wisp]).filter(Boolean).map((u) => {
				const resolved = new URL(u, location.href);
				if (resolved.protocol === "http:") resolved.protocol = "ws:";
				else if (resolved.protocol === "https:") resolved.protocol = "wss:";
				return resolved.href;
			})
			: [];
		if (wispUrls.length) kopts.net = { kind: "net", backend: { kind: "wisp", servers: wispUrls } };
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
		// GPU mode needs the renderer: load it now, so that one that cannot load
		// (journal#499: a .mjs served with the wrong type) fails the start and
		// the GPU choice falls back to the CPU, instead of Android looping
		// without a GPU.
		if (o.gpu) await vm.gl?.load().catch((e) => { throw new Error(`the GPU renderer did not load: ${e?.message ?? e}`); });
		progress.stage("kernel-up");
		page.memoryMiB = memoryMiB;
		page.memoryFallback = memoryMiB !== (p?.hardware.memory_mib ?? 3072);
		let rotController = null;
		const ready = (why) => {
			if (page.stage === "ready") return;
			page.stage = "ready";
			page.readyBy = why;
			progress.stage("ready");
			clearInterval(tick);
			// The loader shows the attribution while it boots; from here the
			// phone's bezel does (LICENSE-ATTRIBUTION.md): always one on screen.
			setTimeout(() => { cover.hidden = true; el.querySelector("[data-attribution]").hidden = false; }, 600);
			installApps().catch((e) => console.warn(`[page] apps: ${e}`));
			rotController?.check();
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
				if (e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed ") && page.stage === "ready") rotController?.schedule();
			},
			log: (s) => console.log(s),
		});
		page.device = d;
		// The AI router (spec journal#8 + journal#226, W2 journal#277).
		const router = registerDeviceMethods(createRouter(), d, {
			preset,
			status: () => ({ stage: page.stage, gpu: o.gpu ?? "cpu", memoryMiB: page.memoryMiB, memoryFallback: page.memoryFallback, readyBy: page.readyBy ?? null, error: page.error ?? null }),
			encodePng,
			bluetooth: page.bluetooth,
			camera: page.camera,
			wisp: wispUrls,
			fetchBytes: async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer()),
		});
		router.register("touch", { group: "input", description: "One raw touch point in display pixels: down/move with down true, lift with down false (the page's canvas uses it).",
			params: { type: "object", properties: { x: { type: "integer" }, y: { type: "integer" }, down: { type: "boolean" }, slot: { type: "integer", minimum: 0, maximum: 9 } }, required: ["x", "y", "down"], additionalProperties: false },
			result: { type: "object" } },
		async ({ x, y, down, slot = 0 }) => { d.touch(slot, x, y, down); });
		if (page.audio) registerAudioMethods(router, page.audio);
		if (d.sensors) registerSensorSource(router, d);
		rotController = wireRotation(phoneEl, d, page, width, height);
		globalThis.androidEmu = { describe: () => router.describe(), call: (name, params) => router.call(name, params), register: (name, spec, handler) => { router.register(name, spec, handler); return true; } };
		page.router = router;
		if (o.testHooks) Object.assign(page, { vm, sdk: { encodeSnapshot } }); // G6a's save script only
		if (page.path === "snapshot" && page.snapshotMeta?.graphics === "stopped") {
			// Way D (journal#515, #517): the GPU snapshot was saved with Android's
			// graphics stopped (no 3D state can be saved). Start them again; the
			// launcher's Displayed event then makes the page ready (onEvent above).
			d.sh("su 0 dmesg -n 1", 120).catch(() => {});
			say("Restarting Android's graphics on your GPU…");
			progress.stage("graphics");
			d.sh("echo restored", 300)
				.then(() => d.sh0(GRAPHICS_START, 120))
				.then(() => { page.graphicsStartedAt = Date.now(); })
				.catch((e) => console.warn(`[page] after restore: ${e}`));
		} else if (page.path === "snapshot") {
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
		const touch = (c) => wireTouch(c, width, height, { el, d, isReady: () => page.stage === "ready", getRotation: () => page.rotation ?? 0 });
		draw(vm, canvas, page, { gpu: !!o.gpu, force2d: o.draw === "2d", onCanvas: touch });
		touch(canvas);
		if (page.audio) wireAudioButtons(el, router, page.audio);
	}

	/**
	 * Download the snapshot (meta JSON, then its .gz with a byte count),
	 * unpack it into one buffer of the raw size, decode it and resume it on
	 * the image it was rebound to, with an in-memory overlay.
	 */
	async function restoreSnapshot(metaUrl, { createKernel, decodeSnapshot, kopts }) {
		progress.usePath("snapshot");
		progress.stage("check");
		const mres = await fetch(metaUrl, { cache: "no-cache" });
		if (!mres.ok) throw new Error(`${metaUrl}: HTTP ${mres.status}`);
		const meta = await mres.json();
		// A GPU snapshot saved with the graphics stopped has its own steps (G6, journal#528).
		if (meta.graphics === "stopped") { progress.usePath("gpu-snapshot"); progress.stage("check"); }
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
		page.snapshotMeta = { ...meta };
		progress.stage("snap-restore");
		say("Resuming Android…");
		return createKernel({
			worker: true, restore: snap, transferRestore: true, cpus: snap.cpus,
			vsock: kopts.vsock, display: kopts.display, onOutput: kopts.onOutput,
			// A GPU snapshot (G6, journal#516) was saved with virtio-gpu and the GL renderer: the
			// restore must offer the same devices (snapshotDeviceMismatch).
			...(kopts.gpu ? { gl: kopts.gl, gpu: true } : {}),
			// The sound card, as at boot (a snapshot saved without it does not restore: cold boot).
			...(kopts.sound ? { sound: kopts.sound, soundIn: kopts.soundIn } : {}),
			...(kopts.bluetooth ? { bluetooth: kopts.bluetooth } : {}),
			...(kopts.camera ? { camera: kopts.camera } : {}),
			...(kopts.net ? { net: kopts.net } : {}),
			disks: [{ kind: "http", url: meta.image }],
		});
	}

	button.addEventListener("click", start);
	if (o.autostart) start();
	return { start };
}

/** A frame { width, height, data: RGBA } as base64 PNG (the API's screenshot). */
/**
 * The guest's microphone (HW-A2, spec journal#627): a SoundSource that is a mock
 * (silence) until enable(true), then forwards to unkernel's createAudioIn(),
 * which asks the browser for the microphone when the guest records. The
 * stream's last state is handed on, so the switch works while a recording runs. Nothing is asked for at load or at boot.
 */
function micSource(createAudioIn) {
	// The capture ring is the only path in worker mode (read() is not called there:
	// journal#637). Root cause of the 99.9% zeros bug (journal#635, journal#636) was
	// tinyalsa v2.0.0 pcm_state() resetting appl_ptr on sync_ptr devices, fixed in hal/kwaudio.
	let ring = null, last = null, real = null;
	return {
		onRing(r) { ring = r; real?.onRing?.(r); },
		onState(state, ev) { last = [state, ev]; real?.onState?.(state, ev); },
		read(out, rate) { return real?.read ? real.read(out, rate) : 0; },
		get on() { return !!real; },
		get state() { return real ? real.state : "mock"; },
		async enable(on) {
			if (on && !real && typeof createAudioIn === "function") {
				// Raw, as a phone's microphone: Android and its apps apply their own processing
				// (VOICE_COMMUNICATION and the like); the browser's would apply it twice.
				real = createAudioIn({ constraints: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
					log: (s) => console.log(`[mic] ${s}`), onChange: (st) => console.log(`[mic] state ${st}`) });
				if (ring) real.onRing?.(ring);
				if (last) real.onState?.(...last);
				real.retry?.();
			} else if (!on && real) {
				const r = real;
				real = null;
				await r.close?.();
			}
			return !!real;
		},
	};
}

/** audio.get / audio.mute / audio.mic on the page's router (HW-A2, journal#625). */
function registerAudioMethods(router, audio) {
	const state = () => ({ playing: !!audio.out.playing, muted: !!audio.out.muted, output: audio.out.state, mic: audio.mic.on ? "microphone" : "mock", micState: audio.mic.state, stats: audio.out.stats?.() ?? null });
	const result = { type: "object", properties: { playing: { type: "boolean" }, muted: { type: "boolean" }, output: { type: "string" }, mic: { type: "string", description: "mock (silence) or microphone" }, micState: { type: "string" }, stats: { type: "object" } } };
	router.register("audio.get", { group: "hardware", description: "Sound: whether Android plays something now, whether the page mutes it, and the microphone's source (a mock of silence, or the visitor's microphone).",
		params: { type: "object", properties: {}, additionalProperties: false }, result }, async () => state());
	router.register("audio.mute", { group: "hardware", description: "Mute or unmute Android's sound in this page (remembered in this browser). Android's own volume is not changed.",
		params: { type: "object", properties: { muted: { type: "boolean" } }, required: ["muted"], additionalProperties: false }, result },
	async ({ muted }) => {
		audio.out.muted = muted;
		if (!muted) audio.out.resume?.();
		localStorage.setItem("aw-muted", muted ? "1" : "0");
		audio.onChange?.();
		return state();
	});
	router.register("audio.mic", { group: "hardware", description: "Feed Android's microphone from the visitor's real microphone (on: the browser asks for permission when Android records) or from the mock, silence (off, the default).",
		params: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"], additionalProperties: false }, result },
	async ({ on }) => { await audio.mic.enable(on); audio.onChange?.(); return state(); });
}

/** The frame's side buttons for sound: mute and the microphone. */
function wireAudioButtons(el, router, audio) {
	const mute = el.querySelector(".aw-mute"), mic = el.querySelector(".aw-mic");
	const show = async () => {
		const s = await router.call("audio.get");
		mute.setAttribute("aria-pressed", String(!!s.muted));
		mute.title = mute.ariaLabel = s.muted ? "Sound on" : "Sound off";
		mic.setAttribute("aria-pressed", String(s.mic === "microphone"));
		mic.title = mic.ariaLabel = s.mic === "microphone" ? "Stop using your microphone" : "Use your microphone";
	};
	mute.hidden = mic.hidden = false;
	audio.onChange = show; // the API (audio.mute / audio.mic) changes them too
	mute.addEventListener("click", async () => { const s = await router.call("audio.get"); await router.call("audio.mute", { muted: !s.muted }); show(); });
	mic.addEventListener("click", async () => { const s = await router.call("audio.get"); await router.call("audio.mic", { on: s.mic !== "microphone" }); show(); });
	show();
}

async function encodePng(f) {
	const c = new OffscreenCanvas(f.width, f.height);
	c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
	const buf = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
	let bin = "";
	for (let i = 0; i < buf.length; i += 32768) bin += String.fromCharCode(...buf.subarray(i, i + 32768));
	return btoa(bin);
}

/**
 * This browser's WebGL2 renderer, and whether it is a real GPU: SwiftShader,
 * llvmpipe, softpipe, lavapipe and WARP are software (journal#454).
 */
function detectGpu() {
	try {
		const g = document.createElement("canvas").getContext("webgl2");
		if (!g) return { real: false, name: null };
		const ext = g.getExtension("WEBGL_debug_renderer_info");
		const name = String(g.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : g.RENDERER));
		g.getExtension("WEBGL_lose_context")?.loseContext();
		const real = !/swiftshader|llvmpipe|softpipe|lavapipe|warp|basic render/i.test(name);
		const short = name.replace(/^ANGLE \(([^,]+), (.+?)(?: \(0x[0-9a-f]+\))?(?:,.*)?\)$/i, "$2").replace(/ Direct3D.*$| \(.*$/i, "").trim();
		return { real, name: short || name };
	} catch {
		return { real: false, name: null };
	}
}

/**
 * Frames to the canvas as they come (readFrame waits for a fresh one). In GPU
 * mode, once a 3D resource is on virtio-gpu's scanout (hwcomposer.kwdrm,
 * journal#466), the presented frame is drawn as the renderer's ImageBitmap,
 * once per animation frame: no 18 MB readback per frame (journal#473).
 */
async function draw(vm, canvas, page, { gpu: gpuMode = false, force2d = false, onCanvas = () => {} } = {}) {
	// CPU mode (G4, spec journal#550): the raw XRGB frame goes into a WebGL2
	// texture and a shader orders the colours, so the page does no per-pixel
	// work; the 2D path (RGBA from readFrame, putImageData) is the fallback.
	let gld = !gpuMode && !force2d && typeof vm.readRawFrame === "function" ? glDrawer(canvas) : null;
	let ctx = gld ? null : canvas.getContext("2d");
	page.drawPath = gld ? "webgl2" : "2d";
	let scanoutWait = null; // one pending nextFrame(), shared by the reads until it comes
	for (;;) {
		try {
			if (gld) {
				if (gld.lostMs() > 5000) {
					// Lost for good: a canvas cannot change its context, so a fresh 2D one
					// takes its place (touch wired again); never a blank screen.
					console.warn("[page] WebGL2 context lost; drawing in 2D");
					const c2 = canvas.cloneNode(false);
					canvas.replaceWith(c2);
					canvas = c2;
					onCanvas(c2);
					gld = null;
					ctx = c2.getContext("2d");
					page.drawPath = "2d (WebGL2 lost)";
					continue;
				}
				if (gld.lostMs() > 0) { await new Promise((r) => setTimeout(r, 100)); continue; }
				// At most one frame per display refresh: wait for it first, then take the
				// freshest frame and draw it in the task it arrives in (the raw view is
				// valid only until the next frame is taken).
				await new Promise((r) => requestAnimationFrame(r));
				const f = await vm.readRawFrame();
				if (f) {
					gld.draw(f);
					page.frames = (page.frames ?? 0) + 1;
					if (gld.copied && page.drawPath === "webgl2") page.drawPath = "webgl2 (copied)";
				} else await new Promise((r) => setTimeout(r, 100));
				continue;
			}
			const gpu = vm.gl?.gpu;
			if (gpu) page.gpuStats = gpu.stats; // presents, reads, errors… (read-only, for tests)
			if (gpu?.scanout) {
				await new Promise((r) => requestAnimationFrame(r));
				if (gpu.drawFrame(ctx)) page.frames = (page.frames ?? 0) + 1;
				continue;
			}
			// A scanout that appears meanwhile ends the wait (the fb0 read may not come).
			if (gpu) scanoutWait ??= gpu.nextFrame().then(() => { scanoutWait = null; return null; });
			const f = await (gpu ? Promise.race([vm.readFrame(), scanoutWait]) : vm.readFrame());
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

/**
 * Draws raw XRGB8888 frames (bytes B, G, R, X) on a WebGL2 canvas: one
 * texture of the frame's size, filled with texSubImage2D, and a full-screen
 * triangle whose shader fetches each pixel exactly (texelFetch, the canvas is
 * the frame's size) and swaps red and blue. Null without WebGL2. A shared
 * buffer view that the browser refuses to upload is copied first
 * (journal#549: Chromium takes it as [AllowShared]; Safari has had trouble).
 */
function glDrawer(canvas) {
	const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
	if (!gl) return null;
	let lostAt = 0, prog = null, tex = null, tw = 0, th = 0, copy = null;
	const self = { copied: false };
	const build = () => {
		const sh = (type, src) => { const x = gl.createShader(type); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x) ?? "shader"); return x; };
		prog = gl.createProgram();
		gl.attachShader(prog, sh(gl.VERTEX_SHADER, "#version 300 es\nvoid main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }"));
		gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; precision highp sampler2D; uniform sampler2D t; out vec4 o;\nvoid main() { ivec2 s = textureSize(t, 0); ivec2 c = ivec2(gl_FragCoord.xy); o = vec4(texelFetch(t, ivec2(c.x, s.y - 1 - c.y), 0).bgr, 1.0); }"));
		gl.linkProgram(prog);
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
		gl.useProgram(prog);
		gl.bindVertexArray(gl.createVertexArray());
		tex = null; tw = th = 0;
	};
	canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); lostAt = performance.now(); });
	canvas.addEventListener("webglcontextrestored", () => { lostAt = 0; build(); });
	build();
	self.lostMs = () => (lostAt ? performance.now() - lostAt || 1 : 0);
	self.draw = ({ width: w, height: h, data }) => {
		if (w !== tw || h !== th) {
			if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
			if (tex) gl.deleteTexture(tex);
			tex = gl.createTexture();
			gl.bindTexture(gl.TEXTURE_2D, tex);
			gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.viewport(0, 0, w, h);
			tw = w; th = h;
		}
		let src = data.subarray(0, w * h * 4);
		if (self.copied) { if (copy?.length !== src.length) copy = new Uint8Array(src.length); copy.set(src); src = copy; }
		try {
			gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, src);
		} catch (e) {
			if (self.copied || !(e instanceof TypeError)) throw e;
			self.copied = true; // a shared view refused: copy from now on
			return self.draw({ width: w, height: h, data });
		}
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	};
	return self;
}

/** Pointer on the canvas → the evdev touchscreen, one finger, in device pixels; through the API (spec journal#8). */
function wireTouch(canvas, width, height, { el, d, isReady, getRotation = () => 0 }) {
	const at = (e) => {
		const r = canvas.getBoundingClientRect();
		const u = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
		const v = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
		const rot = getRotation();
		// Map visual pointer (u, v) through the inverse of the CSS frame rotation
		// back into native portrait evdev coordinates (HW-S2, journal#674).
		let nx = u, ny = v;
		if (rot === 1) { nx = 1 - v; ny = u; }
		else if (rot === 2) { nx = 1 - u; ny = 1 - v; }
		else if (rot === 3) { nx = v; ny = 1 - u; }
		return [Math.round(nx * width), Math.round(ny * height)];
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

/**
 * Rotate a nominal Earth magnetic field (ENU: [0, 22, -40] µT) from Earth
 * frame to device frame using W3C DeviceOrientation Z-X'-Y'' Euler angles
 * (degrees). At (0, 0, 0) the phone lies flat facing North -> [0, 22, -40].
 */
function orientationToMag(alpha, beta, gamma) {
	const D = Math.PI / 180;
	const a = alpha * D, b = beta * D, g = gamma * D;
	const ca = Math.cos(a), sa = Math.sin(a);
	const cb = Math.cos(b), sb = Math.sin(b);
	const cg = Math.cos(g), sg = Math.sin(g);
	const Bn = 22, Bu = -40;
	return [
		(sa * cg + ca * sb * sg) * Bn + (-cb * sg) * Bu,
		(ca * cb) * Bn + sb * Bu,
		(sa * sg - ca * sb * cg) * Bn + (cb * cg) * Bu,
	];
}

/**
 * sensors.source("mock" | "device") on the page's router (HW-S2, journal#670,
 * spec journal#627). At load and at boot the source is "mock" and no browser
 * sensor listener or permission prompt is touched. Switching to "device" asks
 * iOS Safari for permission inside the call's user gesture, then forwards
 * DeviceMotionEvent (accel, gyro in rad/s) and DeviceOrientationEvent (mag) to
 * Android's sensors HAL. Switching back to "mock" removes the listeners.
 */
function registerSensorSource(router, d) {
	const RAD = Math.PI / 180;
	// iOS Safari negates accelerationIncludingGravity relative to W3C / Android.
	const iosSign = /iPad|iPhone|iPod/.test(navigator.userAgent) && !globalThis.MSStream ? -1 : 1;
	let active = false, lastMotion = 0, lastOrient = 0;
	const onMotion = (e) => {
		const now = performance.now();
		if (now - lastMotion < 30) return;
		const patch = {};
		const a = e.accelerationIncludingGravity;
		if (a && [a.x, a.y, a.z].every(Number.isFinite)) patch.accel = [iosSign * a.x, iosSign * a.y, iosSign * a.z];
		const r = e.rotationRate;
		if (r && [r.alpha, r.beta, r.gamma].every(Number.isFinite)) patch.gyro = [r.beta * RAD, r.gamma * RAD, r.alpha * RAD];
		if (patch.accel || patch.gyro) { lastMotion = now; d.sensors.set(patch); }
	};
	const onOrientation = (e) => {
		const now = performance.now();
		if (now - lastOrient < 30) return;
		if ([e.alpha, e.beta, e.gamma].every(Number.isFinite)) {
			lastOrient = now;
			d.sensors.set({ mag: orientationToMag(e.alpha, e.beta, e.gamma) });
		}
	};
	const stop = () => {
		if (!active) return;
		globalThis.removeEventListener("devicemotion", onMotion);
		globalThis.removeEventListener("deviceorientation", onOrientation);
		active = false;
	};
	router.register("sensors.source", {
		group: "hardware",
		description: "Switch the sensors' source between the mock (default; no browser permission asked) and this browser's motion and orientation sensors (asks for permission on iOS inside the call's user gesture).",
		params: { type: "object", properties: { source: { type: "string", enum: ["mock", "device"], description: "mock (default) or device" } }, required: ["source"], additionalProperties: false },
		result: { type: "object", properties: { source: { type: "string" }, permission: { type: "string" } } },
	}, async ({ source }) => {
		if (source === "mock") {
			stop();
			return { ...d.sensors.setSource("mock"), permission: "not-needed" };
		}
		let permission = "not-needed";
		if (typeof globalThis.DeviceMotionEvent?.requestPermission === "function") {
			permission = await globalThis.DeviceMotionEvent.requestPermission();
			if (permission !== "granted") return { ...d.sensors.get(), permission };
		}
		if (typeof globalThis.DeviceOrientationEvent?.requestPermission === "function") {
			const p2 = await globalThis.DeviceOrientationEvent.requestPermission();
			if (p2 !== "granted") return { ...d.sensors.get(), permission: p2 };
			permission = p2;
		}
		if (!active) {
			active = true;
			lastMotion = lastOrient = 0;
			globalThis.addEventListener("devicemotion", onMotion);
			globalThis.addEventListener("deviceorientation", onOrientation);
		}
		return { ...d.sensors.setSource("device"), permission };
	});
}

/**
 * Keep the phone frame rotated to match Android's display rotation (HW-S2,
 * option A, journal#674). Checks dumpsys window displays when gravity tilts
 * into a new quadrant or a new activity is displayed, never polling while idle.
 */
function wireRotation(phoneEl, d, page, width, height) {
	let checking = false, timers = [], lastAxis = "y+";
	const apply = (rot) => {
		const r = ((rot % 4) + 4) % 4;
		if (page.rotation === r) return false;
		page.rotation = r;
		const land = r === 1 || r === 3;
		phoneEl.dataset.rotation = String(r * 90);
		phoneEl.classList.toggle("aw-land", land);
		phoneEl.style.setProperty("--aw-aspect", land ? `${height} / ${width}` : `${width} / ${height}`);
		return true;
	};
	const parse = (out) => {
		const m = out.match(/mRotation=(\d)/);
		if (m) return Number(m[1]);
		const c = out.match(/ROTATION_(0|90|180|270)/);
		return c ? Number(c[1]) / 90 : null;
	};
	const check = async () => {
		if (checking || page.stage !== "ready") return false;
		checking = true;
		try {
			const out = await d.sh0("dumpsys window displays 2>/dev/null | grep -m1 -oE 'mRotation=[0-9]|mCurrentRotation=[A-Z_0-9]+'", 60);
			const r = parse(out);
			if (r !== null) return apply(r);
		} catch {}
		finally { checking = false; }
		return false;
	};
	const cancel = () => { for (const t of timers) clearTimeout(t); timers = []; };
	const schedule = () => {
		cancel();
		for (const ms of [1500, 4000, 8000, 14000]) {
			timers.push(setTimeout(async () => { if (await check()) cancel(); }, ms));
		}
	};
	const gravityAxis = (a) => {
		if (!Array.isArray(a) || a.length !== 3) return lastAxis;
		const [x, y, z] = a, ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
		if (ax >= ay && ax >= az && ax > 4) return x >= 0 ? "x+" : "x-";
		if (ay >= ax && ay >= az && ay > 4) return y >= 0 ? "y+" : "y-";
		if (az > 4) return z >= 0 ? "z+" : "z-";
		return lastAxis;
	};
	if (d.sensors) {
		d.sensors.onSet = (patch, all) => {
			if (!patch?.accel) return;
			const ax = gravityAxis(all.accel);
			if (ax !== lastAxis) { lastAxis = ax; schedule(); }
		};
	}
	return { check, schedule, apply };
}
