// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The Android device on an unkernel machine, for node and the browser alike
// (design journal#275 item 2, spec journal#226 item 3). No node APIs here:
// the node driver (android-vm.mjs) and the browser page (web/) both build on
// it, so what the node tests prove is what the page runs.
//
//   const con = consoleSink();                         // before createKernel
//   const vm = await createKernel({ ..., vsock: true, onOutput: con.feed });
//   const d = makeDevice(vm, con, { width, height });
//   await d.waitBoot(); await d.tap(720, 950);

import { createProgress } from "./progress.mjs";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The vsock port of the event bridge (kwevents.rc runs kwevpipe 7070). */
export const EVENT_PORT = 7070;
export const LOCATION_PORT = 7074; // the GNSS HAL (hal/kwgnss) reads its mock position here (HW-G)
export const SENSOR_PORT = 7075; // the sensors HAL (hal/kwsensors) reads its mock values here (HW-S1)
export const WIFI_PORT = 7076; // the Wi-Fi HAL (hal/kwwifi) reads its mock networks here (HW-W2)
export const RADIO_PORT = 7077; // the Radio HAL (hal/kwradio) reads mock SIM/signal/SMS/call commands here (HW-R2)
export const VIBRATOR_PORT = 7078; // the Vibrator HAL (hal/kwvibrator) streams vibration events here (HW-V1/V2)

/**
 * Linux key codes (include/uapi/linux/input-event-codes.h) for typeText():
 * letters by their QWERTY rows, digits, and a few named keys.
 */
export const KEY = (() => {
	const k = { ENTER: 28, BACKSPACE: 14, LEFTSHIFT: 42, SPACE: 57, MINUS: 12, DOT: 52, TAB: 15 };
	"1234567890".split("").forEach((c, i) => (k[c] = 2 + i));
	"qwertyuiop".split("").forEach((c, i) => (k[c] = 16 + i));
	"asdfghjkl".split("").forEach((c, i) => (k[c] = 30 + i));
	"zxcvbnm".split("").forEach((c, i) => (k[c] = 44 + i));
	return k;
})();

/**
 * A rectangle of a frame (RGBA), sampled every other pixel: the number of
 * distinct colours and the mean luma (0..255).
 */
export function region(f, x, y, w, h) {
	const seen = new Set();
	const d = f.data;
	let luma = 0, n = 0;
	for (let yy = Math.round(y); yy < y + h; yy += 2)
		for (let xx = Math.round(x); xx < x + w; xx += 2) {
			const i = (yy * f.width + xx) * 4;
			seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
			luma += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
			n++;
		}
	return { colours: seen.size, luma: n ? luma / n : 0 };
}

/**
 * One logcat line in `-v epoch` format, from the event, system, main or
 * crash buffer: "  1764509123.456  1234  1250 I tag: message" (the event
 * buffer prints its fields as the message). Null for other lines.
 */
export function parseEvent(line) {
	const m = line.match(/^\s*(\d+\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEF])\s+([^:]+?)\s*:\s?(.*)$/);
	if (!m) return null;
	return { t: Number(m[1]), pid: Number(m[2]), level: m[4], tag: m[5], msg: m[6] };
}

async function readEvents(conn, onEvent) {
	const dec = new TextDecoder();
	let buf = "";
	try {
		for await (const chunk of conn.readable) {
			buf += dec.decode(chunk, { stream: true });
			let i;
			while ((i = buf.indexOf("\n")) >= 0) {
				const e = parseEvent(buf.slice(0, i));
				buf = buf.slice(i + 1);
				if (e) onEvent(e);
			}
		}
	} catch {}
}

/** The nodes of a uiautomator dump: text, content-desc, class and the centre of their bounds. */
export function uiNodes(xml) {
	return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) => {
		const at = (k) => m[1].match(new RegExp(`${k}="([^"]*)"`))?.[1] ?? "";
		const b = at("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)?.slice(1).map(Number) ?? [0, 0, 0, 0];
		return { text: at("text"), desc: at("content-desc"), cls: at("class"), x: (b[0] + b[2]) >> 1, y: (b[1] + b[3]) >> 1, w: b[2] - b[0], h: b[3] - b[1] };
	});
}

/** Hex sha256 of bytes (WebCrypto: node and browsers). */
export async function sha256(bytes) {
	const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The guest console as text: pass `feed` as createKernel's onOutput. UTF-8,
 * streamed, so a character split across two chunks decodes whole (Latin-1
 * turned a ru-RU preset's "Настройки" into mojibake, journal#232). Keeps the
 * last 256 KiB; `onText` sees every piece (a console log file, a page view).
 */
export function consoleSink({ onText } = {}) {
	const dec = new TextDecoder("utf-8");
	// `base` is the absolute position of text[0] in everything ever fed: the
	// text is trimmed from the front, so positions are kept absolute
	// (journal#308).
	const s = {
		text: "",
		base: 0,
		feed(b) {
			const t = dec.decode(b instanceof Uint8Array ? b : new Uint8Array(b), { stream: true });
			s.text += t;
			if (s.text.length > 262144) {
				const drop = s.text.length - 262144;
				s.text = s.text.slice(drop);
				s.base += drop;
			}
			onText?.(t);
		},
		/** The absolute position just past the last character fed. */
		end: () => s.base + s.text.length,
	};
	return s;
}

/**
 * The commands of the kernel command line that boot the Android image
 * (root on the first disk, the console on hvc0, the preset's density).
 * devtmpfs.mount=0 for kernels built before CONFIG_DEVTMPFS_MOUNT was turned
 * off (journal#141).
 */
export function androidCmdline(dpi, extra = "", gpuMode = "guest", gpuHwc = "redroid") {
	// gpuMode: redroid's gpu_config.sh mode, "guest" (ANGLE on SwiftShader)
	// or "host" (Mesa on a DRM render node: virtio-gpu + virgl, journal#441).
	// Once only: ro.boot.* properties take their first value.
	// The virtual battery (CONFIG_TEST_POWER, HW-3b journal#615) starts as a phone in
	// hand: 80 %, no charger. A kernel without the driver ignores these.
	return "console=hvc0 root=/dev/wda rw init=/init devtmpfs.mount=0 " +
		"test_power.battery_capacity=80 test_power.battery_voltage=3850000 test_power.battery_charge_counter=4000000 test_power.battery_current=-500000 test_power.ac_online=off test_power.usb_online=off -- " +
		`androidboot.redroid_gpu_mode=${gpuMode === "host" ? "host" : "guest"} ` +
		// Host mode needs the render node named: without debugfs, redroid's
		// gpu_config.sh exits at `cd /sys/kernel/debug/dri` before choosing
		// Mesa (journal#449).
		(gpuMode === "host" ? "androidboot.redroid_gpu_node=/dev/dri/renderD128 " : "") +
		// …and a composer module: "redroid" (the image's own, a dummy: Android
		// renders but nothing reaches the page, journal#450) or "kwdrm" (ours,
		// hal/kwdrm, journal#464: presents to virtio-gpu's KMS scanout; only in
		// an image that carries it, and the page hangs on the first frame so
		// far, journal#471).
		(gpuMode === "host" ? `androidboot.hardware=${gpuHwc === "kwdrm" ? "kwdrm" : "redroid"} ` : "") +
		"androidboot.selinux=permissive androidboot.console=hvc0 " +
		`androidboot.redroid_dpi=${Number(dpi)}` + (extra ? ` ${extra}` : "");
}

/**
 * The device on `vm` (a kernel handle from createKernel with display, evdev
 * and vsock). `con` is the consoleSink fed by the kernel's output.
 * `onEvent(e)` sees every event of the bridge (the node driver forwards
 * milestones to the harness). `log(s)` reports progress.
 */
export function makeDevice(vm, con, { width, height, events = true, onEvent, onHalEvent, log = () => {}, progress = createProgress() } = {}) {
	const emitHal = (category, type, data) => { try { onHalEvent?.(category, type, data); } catch {} };
	const start = Date.now();
	let seq = 0;
	const evs = [];
	const evWaiters = new Set();
	if (events && vm.vsock) {
		vm.vsock.listen(EVENT_PORT, (conn) => void readEvents(conn, (e) => {
			e.h = Date.now() / 1000; // host receive time; e.t is the guest's (epoch s)
			evs.push(e);
			for (const w of [...evWaiters]) if (w.pred(e)) { evWaiters.delete(w); w.resolve(e); }
			// The engine's own start-up progress (progress.mjs): Android's boot stages.
			if (/^boot_progress_/.test(e.tag)) progress.stage(e.tag);
			if (e.tag === "kwevents" && /boot_completed/.test(e.msg)) progress.stage("boot_completed");
			onEvent?.(e);
		}));
	}
	// The mock GPS position (HW-G, journal#628, docs/HARDWARE.md): the guest's GNSS
	// HAL (hal/kwgnss) connects to this port and reads one "lat lon alt accuracy
	// speed bearing" line per change; it reports the last one to Android each second.
	const loc = { lat: 44.4268, lon: 26.1025, alt: 80, accuracy: 5, speed: 0, bearing: 0 };
	const locWriters = new Set();
	const locLine = () => new TextEncoder().encode(`${loc.lat} ${loc.lon} ${loc.alt} ${loc.accuracy} ${loc.speed} ${loc.bearing}\n`);
	const locSend = (w) => w.write(locLine()).catch(() => locWriters.delete(w));
	if (vm.vsock) vm.vsock.listen(LOCATION_PORT, (conn) => { const w = conn.writable.getWriter(); locWriters.add(w); locSend(w); });
	// The mock sensor values (HW-S1, journal#668, docs/HARDWARE.md): the guest's
	// sensors HAL (hal/kwsensors) connects to this port and reads "accel x y z",
	// "gyro x y z", "mag x y z", "light v", "prox v" and "pressure v" lines; it
	// reports the last values to Android at the rates apps ask for. The defaults
	// are the HAL's own: upright in portrait, still, a lit room, nothing near.
	const sens = { accel: [0, 9.80665, 0], gyro: [0, 0, 0], mag: [0, 22, -40], light: 250, prox: 5, pressure: 1013.25 };
	let sensSource = "mock";
	let sensSteps = 0;
	let shQ = Promise.resolve();
	const sensWriters = new Set();
	const sensLines = () => new TextEncoder().encode(Object.entries(sens).map(([k, v]) => `${k} ${[].concat(v).join(" ")}\n`).join(""));
	const sensSend = (w) => w.write(sensLines()).catch(() => sensWriters.delete(w));
	const sensSendLine = (line) => {
		const bytes = new TextEncoder().encode(line.endsWith("\n") ? line : line + "\n");
		for (const w of sensWriters) w.write(bytes).catch(() => sensWriters.delete(w));
	};
	if (vm.vsock) vm.vsock.listen(SENSOR_PORT, (conn) => { const w = conn.writable.getWriter(); sensWriters.add(w); sensSend(w); });
	// The mock Wi-Fi networks (HW-W2, journal#677, #679): hal/kwwifi connects to
	// port 7076 and mirrors the list into /sys/kernel/virt_wifi/networks.
	let wifiNets = [
		{ bssid: "02:42:ac:11:00:01", freq: 5240, signal: -48, secure: false, ssid: "Home-WiFi-5G" },
		{ bssid: "02:42:ac:11:00:02", freq: 5240, signal: -62, secure: true, ssid: "Office-5G" },
		{ bssid: "02:42:ac:11:00:03", freq: 2432, signal: -75, secure: false, ssid: "Cafe-Guest" },
	];
	const wifiWriters = new Set();
	const wifiBatch = () => new TextEncoder().encode(
		"clear\n" + wifiNets.map((n) => `net ${n.bssid} ${n.freq} ${n.signal} ${n.secure ? 1 : 0} ${n.ssid}\n`).join("") + "commit\n"
	);
	const wifiSend = (w, bytes = wifiBatch()) => w.write(bytes).catch(() => wifiWriters.delete(w));
	if (vm.vsock) vm.vsock.listen(WIFI_PORT, (conn) => { const w = conn.writable.getWriter(); wifiWriters.add(w); wifiSend(w); });
	// The mock cellular radio (HW-R2, journal#687, #689): hal/kwradio connects to
	// port 7077, receives SIM/signal/SMS/call commands, and reports outgoing SMS
	// back as "sent_sms <hex_pdu>" lines.
	const radio = {
		simPresent: true,
		iccid: "8901260000000000001",
		mcc: "310",
		mnc: "260",
		number: "+15550100",
		operator: "Android-Wasm",
		rsrpDbm: -85,
		dataEnabled: true,
	};
	const radioSentSms = [];
	const radioWriters = new Set();
	const radioStateBatch = () => {
		const simLine = radio.simPresent
			? `sim present ${radio.iccid} ${radio.mcc} ${radio.mnc} ${radio.number} ${radio.operator}\n`
			: "sim absent\n";
		return new TextEncoder().encode(simLine + `signal ${radio.rsrpDbm}\n`);
	};
	const radioWrite = (w, bytes) => w.write(bytes).catch(() => radioWriters.delete(w));
	const radioSendAll = (line) => {
		const bytes = new TextEncoder().encode(line.endsWith("\n") ? line : line + "\n");
		for (const w of radioWriters) radioWrite(w, bytes);
	};
	if (vm.vsock) vm.vsock.listen(RADIO_PORT, (conn) => {
		const w = conn.writable.getWriter();
		radioWriters.add(w);
		radioWrite(w, radioStateBatch());
		void (async () => {
			const dec = new TextDecoder();
			let buf = "";
			try {
				for await (const chunk of conn.readable) {
					buf += dec.decode(chunk, { stream: true });
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i).replace(/\r$/, "");
						buf = buf.slice(i + 1);
						if (line.startsWith("sent_sms ")) {
							const pdu = line.slice(9).trim();
							const item = { pdu, ts: Date.now() };
							radioSentSms.push(item);
							if (radioSentSms.length > 100) radioSentSms.shift();
							emitHal("telephony", "telephony.sms_sent", item);
						}
					}
				}
			} catch {} finally {
				radioWriters.delete(w);
			}
		})();
	});
	// The virtual vibrator (HW-V1/V2, journal#773, #775): hal/kwvibrator connects
	// to port 7078 and streams "on <ms> <amp>", "off", "amp <amp>", and
	// "effect <id> <strength> <ms>" lines as Android triggers haptics.
	const vibConns = new Set();
	const vibHistory = [];
	const vibState = { vibrating: false, amplitude: 1.0, lastEvent: null, count: 0 };
	let vibOffTimer = null;
	const pushVib = (ev) => {
		vibState.lastEvent = ev;
		vibState.count++;
		vibHistory.push(ev);
		if (vibHistory.length > 100) vibHistory.shift();
		emitHal("hardware", "hardware.vibration", ev);
	};
	if (vm.vsock) vm.vsock.listen(VIBRATOR_PORT, (conn) => {
		vibConns.add(conn);
		void (async () => {
			const dec = new TextDecoder();
			let buf = "";
			try {
				for await (const chunk of conn.readable) {
					buf += dec.decode(chunk, { stream: true });
					let i;
					while ((i = buf.indexOf("\n")) >= 0) {
						const line = buf.slice(0, i).replace(/\r$/, "").trim();
						buf = buf.slice(i + 1);
						if (!line) continue;
						const parts = line.split(/\s+/);
						const ts = Date.now();
						if (parts[0] === "on") {
							const durationMs = Number(parts[1]) || 0;
							const amplitude = Number.isFinite(Number(parts[2])) ? Number(parts[2]) : vibState.amplitude;
							vibState.vibrating = true;
							vibState.amplitude = amplitude;
							if (vibOffTimer) clearTimeout(vibOffTimer);
							if (durationMs > 0) vibOffTimer = setTimeout(() => { vibState.vibrating = false; }, durationMs);
							pushVib({ type: "on", durationMs, amplitude, ts });
						} else if (parts[0] === "off") {
							if (vibOffTimer) { clearTimeout(vibOffTimer); vibOffTimer = null; }
							vibState.vibrating = false;
							pushVib({ type: "off", ts });
						} else if (parts[0] === "amp") {
							const amplitude = Number(parts[1]);
							if (Number.isFinite(amplitude)) vibState.amplitude = amplitude;
							pushVib({ type: "amp", amplitude: vibState.amplitude, ts });
						} else if (parts[0] === "effect") {
							const effectId = Number(parts[1]) || 0;
							const strength = Number(parts[2]) || 0;
							const durationMs = Number(parts[3]) || 0;
							vibState.vibrating = true;
							if (vibOffTimer) clearTimeout(vibOffTimer);
							if (durationMs > 0) vibOffTimer = setTimeout(() => { vibState.vibrating = false; }, durationMs);
							pushVib({ type: "effect", effectId, strength, durationMs, ts });
						}
					}
				}
			} catch {} finally {
				vibConns.delete(conn);
			}
		})();
	});
	const d = {
		/** The mock GPS position the guest's GNSS HAL reports: get(), set({ lat, lon, alt, accuracy, speed, bearing }). */
		location: {
			get: () => ({ ...loc, connected: locWriters.size > 0 }),
			set(p) {
				for (const k of Object.keys(loc)) if (Number.isFinite(p?.[k])) loc[k] = p[k];
				for (const w of locWriters) locSend(w);
				const out = { ...loc, connected: locWriters.size > 0 };
				emitHal("hardware", "hardware.location_changed", out);
				return out;
			},
		},
		/** The mock sensor values the guest's sensors HAL reports: get(), set({ accel: [x,y,z], gyro, mag, light, prox, pressure }), step(count), motion(). */
		sensors: {
			get: () => ({ ...structuredClone(sens), steps: sensSteps, connected: sensWriters.size > 0, source: sensSource }),
			setSource(s) { sensSource = s; return d.sensors.get(); },
			onSet: null,
			set(p) {
				for (const k of ["accel", "gyro", "mag"]) if (Array.isArray(p?.[k]) && p[k].length === 3 && p[k].every(Number.isFinite)) sens[k] = [...p[k]];
				for (const k of ["light", "prox", "pressure"]) if (Number.isFinite(p?.[k])) sens[k] = p[k];
				for (const w of sensWriters) sensSend(w);
				d.sensors.onSet?.(p, sens);
				const out = d.sensors.get();
				emitHal("hardware", "hardware.sensors_changed", p ?? {});
				return out;
			},
			step(count = 1) {
				const n = Math.max(1, Math.min(10000, Math.round(Number(count) || 1)));
				sensSteps += n;
				sensSendLine(`step ${n}`);
				const out = d.sensors.get();
				emitHal("hardware", "hardware.sensors_step", { count: n, steps: sensSteps });
				return out;
			},
			motion() {
				sensSendLine("motion");
				const out = d.sensors.get();
				emitHal("hardware", "hardware.sensors_motion", {});
				return out;
			},
		},
		/** The virtual vibrator state & event history streamed from hal/kwvibrator (HW-V2). */
		vibrator: {
			get: () => ({ ...vibState, connected: vibConns.size > 0, history: structuredClone(vibHistory) }),
			clear() {
				if (vibOffTimer) { clearTimeout(vibOffTimer); vibOffTimer = null; }
				vibHistory.length = 0;
				vibState.vibrating = false;
				vibState.lastEvent = null;
				vibState.count = 0;
				return d.vibrator.get();
			},
		},
		/** The mock Wi-Fi networks the guest's Wi-Fi HAL advertises (HW-W2). */
		wifi: {
			get: () => ({ networks: structuredClone(wifiNets), connected: wifiWriters.size > 0 }),
			setNetworks(list) {
				wifiNets = (list ?? []).slice(0, 16).map((n, i) => ({
					bssid: /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(n.bssid ?? "") ? n.bssid.toLowerCase() : `02:42:ac:11:00:${(i + 1).toString(16).padStart(2, "0")}`,
					freq: Number.isFinite(n.freq) ? Math.round(n.freq) : 5240,
					signal: Number.isFinite(n.signal) ? Math.max(-100, Math.min(-10, Math.round(n.signal))) : -50,
					secure: !!n.secure,
					ssid: String(n.ssid ?? "").slice(0, 32),
				})).filter((n) => n.ssid.length > 0);
				const bytes = wifiBatch();
				for (const w of wifiWriters) wifiSend(w, bytes);
				const out = d.wifi.get();
				emitHal("network", "network.wifi_networks_changed", { count: wifiNets.length, ssids: wifiNets.map((n) => n.ssid) });
				return out;
			},
			disconnect() {
				const bytes = new TextEncoder().encode("disconnect\n");
				for (const w of wifiWriters) wifiSend(w, bytes);
				emitHal("network", "network.wifi_disconnected", {});
				return d.wifi.get();
			},
		},
		/** The mock cellular radio / SIM / SMS / voice calls (HW-R2, hal/kwradio). */
		radio: {
			get: () => ({ ...radio, connected: radioWriters.size > 0, sentSmsCount: radioSentSms.length }),
			insertSim(p = {}) {
				radio.simPresent = true;
				if (typeof p.iccid === "string" && /^\d{10,22}$/.test(p.iccid)) radio.iccid = p.iccid;
				if (typeof p.mcc === "string" && /^\d{3}$/.test(p.mcc)) radio.mcc = p.mcc;
				if (typeof p.mnc === "string" && /^\d{2,3}$/.test(p.mnc)) radio.mnc = p.mnc;
				if (typeof p.number === "string" && p.number.trim()) radio.number = p.number.trim().replace(/\s+/g, "");
				if (typeof p.operator === "string" && p.operator.trim()) radio.operator = p.operator.trim().replace(/[\r\n]+/g, " ");
				radioSendAll(`sim present ${radio.iccid} ${radio.mcc} ${radio.mnc} ${radio.number} ${radio.operator}`);
				const out = d.radio.get();
				emitHal("telephony", "telephony.sim_changed", { present: true, operator: radio.operator, mcc: radio.mcc, mnc: radio.mnc });
				return out;
			},
			removeSim() {
				radio.simPresent = false;
				radioSendAll("sim absent");
				emitHal("telephony", "telephony.sim_changed", { present: false });
				return d.radio.get();
			},
			setSignal(rsrpDbm) {
				if (Number.isFinite(rsrpDbm)) radio.rsrpDbm = Math.max(-140, Math.min(-44, Math.round(rsrpDbm)));
				radioSendAll(`signal ${radio.rsrpDbm}`);
				emitHal("telephony", "telephony.signal_changed", { rsrpDbm: radio.rsrpDbm });
				return d.radio.get();
			},
			setData(enabled) {
				radio.dataEnabled = !!enabled;
				emitHal("telephony", "telephony.data_changed", { enabled: radio.dataEnabled });
				return d.radio.get();
			},
			receiveSms(from, text) {
				const f = String(from ?? "+15550199").trim().replace(/\s+/g, "") || "+15550199";
				const t = String(text ?? "").replace(/[\r\n]+/g, " ");
				radioSendAll(`sms ${f} ${t}`);
				emitHal("telephony", "telephony.sms_received", { from: f, text: t });
				return { ok: true, from: f, text: t, connected: radioWriters.size > 0 };
			},
			sentSms() { return structuredClone(radioSentSms); },
			incomingCall(from) {
				const f = String(from ?? "+15550199").trim().replace(/\s+/g, "") || "+15550199";
				radioSendAll(`call ${f}`);
				emitHal("telephony", "telephony.call_incoming", { from: f });
				return { ok: true, from: f, connected: radioWriters.size > 0 };
			},
			hangup() {
				radioSendAll("hangup");
				emitHal("telephony", "telephony.call_hangup", {});
				return { ok: true, connected: radioWriters.size > 0 };
			},
		},
		vm, width, height,
		/** The start-up progress (progress.mjs): snapshot(), subscribe(fn). */
		progress,
		elapsed: () => Math.round((Date.now() - start) / 1000),
		/**
		 * Run a shell command on the console and return its output, waiting
		 * for an end marker (not a fixed time). Root with sh0(). Serialized
		 * so concurrent callers do not interleave on the single console.
		 */
		sh(cmd, timeoutS = 600) {
			const run = async () => {
				const m = `__END_${++seq}_${Date.now() % 100000}__`;
				// Absolute positions: the console text is trimmed from the front
				// (consoleSink), and relative ones went stale once it filled up, so
				// every command came back empty (journal#308).
				const from = con.end();
				await vm.write(`${cmd}; echo ${m.slice(0, 6)}""${m.slice(6)}\n`);
				const t0 = Date.now();
				for (;;) {
					const i = con.text.indexOf(m, Math.max(0, from - con.base - 64));
					if (i >= 0) {
						// Output longer than the kept text loses its start, and with it
						// the echoed command line: then there is no line to drop.
						const kept = from >= con.base;
						const out = con.text.slice(kept ? from - con.base : 0, i);
						// Drop the echoed command line (the console echoes input).
						return (kept ? out.replace(/^[^\n]*\n/, "") : out).replace(/\r/g, "");
					}
					if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`sh timeout: ${cmd}`);
					await sleep(500);
				}
			};
			const p = shQ.then(run, run);
			shQ = p.catch(() => {});
			return p;
		},
		/**
		 * Wrap a command to run like a service Android started after boot:
		 * in init's (the default) mount namespace, which has every APEX, with
		 * init's classpath exports. The console shell runs in the early
		 * bootstrap namespace without the ART APEX or BOOTCLASSPATH, so Java
		 * tools run through app_process (monkey, uiautomator, am instrument)
		 * fail there (journal#199). Pass the result to sh0().
		 */
		androidCmd(cmd) {
			const env = "for l in $(sed -n 's/^export \\([A-Z0-9_]*\\) \\(.*\\)$/\\1=\\2/p' /data/system/environ/classpath); do export \"$l\"; done";
			return `nsenter -t 1 -m -- sh -c '${(env + "; " + cmd).replace(/'/g, "'\\''")}'`;
		},
		/** sh() as root. */
		sh0(cmd, timeoutS) {
			return d.sh(`su 0 sh -c '${cmd.replace(/'/g, "'\\''")}'`, timeoutS);
		},
		/** Poll `cmd` (as root) every `everyS` until `ok(output)`; returns the output. */
		async until(cmd, ok, { timeoutS = 1800, everyS = 15, what = cmd } = {}) {
			const t0 = Date.now();
			for (;;) {
				const o = await d.sh0(cmd, 300);
				if (ok(o)) return o;
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
				await sleep(everyS * 1000);
			}
		},
		async waitBoot(timeoutS = 3600) {
			// The console shell answers only once Android started it.
			for (;;) {
				if (/console:\/ \$/.test(con.text)) break;
				if (d.elapsed() > timeoutS) throw new Error("no console shell");
				await sleep(5000);
			}
			await d.sh("su 0 dmesg -n 1", 120);
			await d.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS, what: "boot_completed" });
			log(`[android] boot_completed at ${d.elapsed()} s`);
		},
		/** The current frame { width, height, data: RGBA }, or null. */
		async rawFrame() {
			const f = await vm.readFrame();
			return f ? { width: f.width, height: f.height, data: new Uint8ClampedArray(f.data) } : null;
		},
		region,
		/**
		 * Wait until `test(frame)` is truthy; returns region() of the whole
		 * frame with the test's result as `ok`.
		 */
		async waitFrame(test, { timeoutS = 900, everyS = 5, what = "frame" } = {}) {
			const t0 = Date.now();
			let woke = 0;
			for (;;) {
				// Keep the screen on while waiting for it to show something:
				// a preset's phone timeout (60 s) is shorter than the launcher's
				// first drawing in software (journal#258).
				if (Date.now() - woke > 30000) { await d.wake(); woke = Date.now(); }
				const f = await vm.readFrame();
				if (f) {
					const ok = test(f);
					if (ok) return { ...region(f, 0, 0, f.width, f.height), ok };
				}
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
				await sleep(everyS * 1000);
			}
		},
		/**
		 * Wait until the frame's rectangle (pixels) shows at least `colours`
		 * distinct colours, i.e. something was drawn there (an icon instead of
		 * a plain background).
		 */
		async waitDrawn(x, y, w, h, { colours = 8, ...opts } = {}) {
			return (await d.waitFrame((f) => region(f, x, y, w, h).colours >= colours, { what: "drawing", ...opts })).colours;
		},
		/**
		 * The screen's view tree as uiautomator XML, through androidCmd()
		 * (a Java tool, journal#199). A dump can come back with no root node
		 * (journal#211): retried for up to `tries` × `everyS` seconds.
		 */
		async uiDump({ tries = 20, everyS = 10 } = {}) {
			let err = "";
			for (let i = 0; i < tries; i++) {
				// A sleeping screen has no focused window, and uiautomator then
				// gets "null root node" (journal#258).
				await d.wake();
				const o = await d.sh0(d.androidCmd("uiautomator dump /data/local/tmp/ui.xml 2>&1; echo XML; cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml"), 600);
				const at = o.indexOf("XML");
				err = o.slice(0, at).trim();
				const xml = o.slice(at + 3);
				if (/<node /.test(xml)) return xml;
				await sleep(everyS * 1000);
			}
			throw new Error(`uiautomator gave no view tree: ${err.slice(0, 200)}`);
		},
		uiNodes,
		/**
		 * Wake the screen, as a person picks up the phone: a preset carries
		 * the phone's screen timeout (60 s), and input or a view dump on a
		 * sleeping screen goes nowhere (journal#258). KEYCODE_WAKEUP does
		 * nothing to an awake screen and counts as user activity. No check
		 * first: `dumpsys power` takes 13–16 s of guest time in a browser tab
		 * and piles up behind every call (journal#292); isAwake() is for tests.
		 */
		async wake() {
			await d.sh0("input keyevent KEYCODE_WAKEUP", 300);
			// A screen that was off needs a moment to give its window focus back.
			await sleep(1000);
		},
		/** Whether the screen is on (PowerManager's wakefulness Awake). */
		async isAwake() {
			const st = await d.sh0("dumpsys power | grep -m1 -oE 'mWakefulness=[A-Za-z]+'", 300);
			return /mWakefulness=Awake/.test(st);
		},
		/** Press and release one key on the evdev keyboard, by Linux key code. */
		async key(code, { shift = false, holdMs = 60, wake = true } = {}) {
			if (wake) await d.wake();
			if (shift && !vm.evdev.key(KEY.LEFTSHIFT, true)) throw new Error("keyboard not open");
			if (!vm.evdev.key(code, true)) throw new Error("keyboard not open");
			await sleep(holdMs);
			vm.evdev.key(code, false);
			if (shift) vm.evdev.key(KEY.LEFTSHIFT, false);
			await sleep(holdMs);
		},
		/** Type ASCII letters, digits, space, '-' and '.' on the evdev keyboard. */
		async typeText(text, opts) {
			await d.wake();
			for (const ch of text) {
				const lo = ch.toLowerCase();
				const code = KEY[lo] ?? KEY[{ " ": "SPACE", "-": "MINUS", ".": "DOT", "\n": "ENTER" }[ch]];
				if (code === undefined) throw new Error(`typeText: no key for ${JSON.stringify(ch)}`);
				await d.key(code, { ...opts, shift: ch !== lo, wake: false });
			}
		},
		/** Touch at display pixels; `down` false lifts slot `slot`. */
		touch(slot, x, y, down = true) {
			return vm.evdev.touch(slot, (x + 0.5) / width, (y + 0.5) / height, down);
		},
		async tap(x, y, { holdMs = 80 } = {}) {
			await d.wake();
			if (!d.touch(0, x, y)) throw new Error("touchscreen not open");
			await sleep(holdMs);
			d.touch(0, 0, 0, false);
		},
		async swipe(x1, y1, x2, y2, ms = 400, steps = 8) {
			await d.wake();
			if (!d.touch(0, x1, y1)) throw new Error("touchscreen not open");
			for (let i = 1; i <= steps; i++) {
				await sleep(ms / steps);
				d.touch(0, x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
			}
			d.touch(0, 0, 0, false);
		},
		/** The resumed activity, "pkg/.Activity" or "". */
		async top() {
			const o = await d.sh0("dumpsys activity activities | grep -m1 topResumedActivity", 300);
			return o.match(/ActivityRecord\{\S+ \S+ (\S+?\/\S+?)[ }]/)?.[1] ?? "";
		},
		/**
		 * The machine as a KernelSnapshot (stops it with `stop`). With kernel
		 * patch 0014 (journal#162 / TD-3), unkernel parks cgroup-v2-frozen
		 * tasks natively and preserves their frozen state across snapshots.
		 * Retries when a task does not park in time on a slow host
		 * (journal#156).
		 */
		async snapshot({ stop = false, tries = 6, thawFrozen = false } = {}) {
			if (thawFrozen) {
				const thawed = await d.sh0("for e in /sys/fs/cgroup/*/uid_*/pid_*/cgroup.events; do " +
					"grep -q '^frozen 1' $e || continue; p=${e%/cgroup.events}; p=${p##*/pid_}; " +
					"am unfreeze --sticky $p >/dev/null 2>&1 && echo $p; done", 600);
				const pids = thawed.split(/\s+/).filter((x) => /^\d+$/.test(x));
				if (pids.length) {
					log(`[android] thawed ${pids.length} frozen app(s) for the snapshot: ${pids.join(" ")}`);
					await sleep(5000);
				}
			}
			for (let i = 1; ; i++) {
				try {
					return await vm.snapshot({ stop });
				} catch (e) {
					if (i >= tries && /did not park/.test(String(e))) await d.parkDiag(String(e)).catch((x) => log(`[android] park diag failed: ${x}`));
					if (i >= tries || !/did not park|errno 16/.test(String(e))) throw e;
					log(`[android] snapshot attempt ${i}: ${String(e).split("\n")[0]}; retrying`);
					await sleep(15000);
				}
			}
		},
		/**
		 * What keeps a task from parking (journal#390): for "name[tid]:R did
		 * not park", the thread's status, CPU time twice 5 s apart, wchan and
		 * its process; read-only, logged.
		 */
		async parkDiag(msg) {
			const tid = msg.match(/\[(\d+)\]:\w+ did not park/)?.[1];
			if (!tid) return;
			const q = (s) => d.sh0(s, 120).catch((x) => `(${x})`);
			const st = `cut -d' ' -f14,15 /proc/${tid}/stat`;
			const a = await q(`grep -E '^(Name|State|Tgid|Pid|voluntary|nonvoluntary)' /proc/${tid}/status; echo wchan=$(cat /proc/${tid}/wchan); echo cmdline=$(tr '\\0' ' ' < /proc/$(awk '/^Tgid/{print $2}' /proc/${tid}/status)/cmdline); echo utime_stime=$(${st})`);
			await sleep(5000);
			const b = await q(`echo utime_stime=$(${st}); grep -E '^(State|voluntary|nonvoluntary)' /proc/${tid}/status; cat /proc/${tid}/stack 2>/dev/null | head -12`);
			log(`[android] park diag for ${tid}:\n${a.trim()}\n-- 5 s later --\n${b.trim()}`);
		},
		/** Android events from the bridge so far: { t, h, pid, level, tag, msg }. */
		events: () => evs,
		/**
		 * Copy bytes into the guest at guestPath, over vsock (journal#130):
		 * the host listens on `port`, the guest's /vendor/bin/kwvsget connects
		 * and writes what it reads. Checks the guest copy's sha256; returns
		 * { bytes, seconds }.
		 */
		async pushBytes(data, guestPath, { port = 7071, timeoutS = 1800, name = guestPath } = {}) {
			const sum = await sha256(data);
			const t0 = Date.now();
			const l = vm.vsock.listen(port, (conn) => void (async () => {
				const w = conn.writable.getWriter();
				for (let off = 0; off < data.length; off += 65536) await w.write(data.subarray(off, off + 65536));
				await w.close();
			})());
			try {
				const q = guestPath.replace(/'/g, "'\\''");
				const out = await d.sh0(`/vendor/bin/kwvsget ${port} > '${q}'; echo rc=$?; sha256sum '${q}'`, timeoutS);
				if (!/rc=0/.test(out)) throw new Error(`kwvsget failed: ${out.trim()}`);
				const got = out.match(/\b([0-9a-f]{64})\b/)?.[1];
				if (got !== sum) throw new Error(`push ${name}: sha256 ${got} in the guest, ${sum} on the host`);
			} finally {
				l.close();
			}
			return { bytes: data.length, seconds: (Date.now() - t0) / 1000 };
		},
		/** A mark in the event list: pass it as `after` to wait for new events only. */
		mark: () => evs.length,
		/**
		 * The first event (already seen or coming) for which pred(e) holds,
		 * among those from index `after` on (mark()). Waits up to timeoutS
		 * seconds of host time.
		 */
		waitEvent(pred, { timeoutS = 1800, what = "event", after = 0 } = {}) {
			const seen = evs.slice(after).find(pred);
			if (seen) return Promise.resolve(seen);
			// After boot, keep the screen awake while waiting: with a phone's
			// 60 s timeout the screen can sleep before a slow launcher is
			// shown, and a sleeping screen pauses it (journal#263). Not before
			// boot_completed: there is no power service to ask yet.
			const booted = () => evs.some((e) => e.tag === "kwevents" && /boot_completed/.test(e.msg));
			if (booted()) d.wake().catch(() => {});
			const keep = setInterval(() => { if (booted()) d.wake().catch(() => {}); }, 20000);
			return new Promise((resolve, reject) => {
				const w = { pred, resolve: (e) => { clearInterval(keep); resolve(e); } };
				evWaiters.add(w);
				setTimeout(() => {
					clearInterval(keep);
					if (evWaiters.delete(w)) reject(new Error(`timeout waiting for ${what}`));
				}, timeoutS * 1000);
			});
		},
		/**
		 * Wait for the home screen after boot: the launcher's Displayed event,
		 * or, when a sleeping screen paused that launch and Android dropped
		 * its Displayed (journal#283), the launcher's labelled icons in the
		 * view tree. "Launcher on top" is not enough: it is on top long
		 * before it has drawn (journal#285). Wakes the screen from the start
		 * and every 20 s, since drawing the launcher in software outlasts the
		 * phone's 60 s timeout (journal#280). Returns how it knew.
		 */
		async waitHome({ timeoutS = 1800, after = 0 } = {}) {
			const t0 = Date.now();
			const displayed = (e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3");
			for (;;) {
				const ev = evs.slice(after).find(displayed);
				if (ev) { progress.stage("ready"); return { by: "displayed", event: ev }; }
				await d.wake().catch(() => {});
				const xml = await d.uiDump({ tries: 1 }).catch(() => "");
				const icons = [...xml.matchAll(/<node [^>]*text="([^"]+)"[^>]*package="com\.android\.launcher3"/g)].map((m) => m[1]);
				if (icons.length >= 3) { progress.stage("ready"); return { by: "icons", icons }; }
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error("timeout waiting for the home screen");
				await sleep(20000);
			}
		},
		console: () => con.text,
		stop: () => vm.stop(),
	};
	return d;
}
