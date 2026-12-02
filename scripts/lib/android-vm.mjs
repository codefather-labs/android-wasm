// Drive an Android guest on unkernel from a script, by events of the guest
// rather than host timers (journal#146: the host may be busy with other
// work, so fixed delays do not hold).
//
//   const a = await bootAndroid({ image, size: "1440x3120", dpi: 600 });
//   await a.waitBoot();                       // sys.boot_completed=1
//   const out = await a.sh("getprop ro.build.version.sdk");
//   await a.until("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", (o) => /^[1-9]/m.test(o));
//   await a.tap(720, 950);                    // pixels of the display
//   await a.frame("home.png");
//   a.stop();
//
// UNKERNEL points at the unkernel checkout (default ~/Documents/projects/unkernel).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The vsock port of the event bridge (kwevents.rc runs kwevpipe 7070). */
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

export const EVENT_PORT = 7070;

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

/**
 * With HARNESS_CALLBACK (the multitool harness's callback URL) set, post
 * Android's milestones there: boot stages, boot completed, an activity
 * displayed, crashes and ANRs (HARNESS_EVENTS=all: every event). The guest
 * never learns the URL; this host process forwards (journal#147).
 */
const forwarded = new Set();
const wtfTimes = [];
const MILESTONE = /^(boot_progress_|wm_boot_animation_done|sf_stop_bootanim|kwevents|am_crash|am_anr|am_wtf)/;
function forwardEvent(e) {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	const all = process.env.HARNESS_EVENTS === "all";
	const displayed = e.tag === "ActivityTaskManager" && /^Displayed /.test(e.msg);
	const fatal = (e.tag === "AndroidRuntime" && /FATAL/.test(e.msg)) || (e.level === "F" && /^(DEBUG|libc)$/.test(e.tag));
	if (!all && !MILESTONE.test(e.tag) && !displayed && !fatal) return;
	// The same warning repeats (am_wtf from early boot, journal#153): post
	// each distinct tag and message once per process.
	const key = `${e.tag}\u0000${e.msg}`;
	if (forwarded.has(key)) return;
	forwarded.add(key);
	// Warnings (am_wtf) at most 5 a minute, whatever their text (journal#155).
	if (e.tag === "am_wtf") {
		const now = Date.now();
		while (wtfTimes.length && now - wtfTimes[0] > 60000) wtfTimes.shift();
		if (wtfTimes.length >= 5) return;
		wtfTimes.push(now);
	}
	const body = { uuid: crypto.randomUUID(), type: "notification", label: `android:${e.tag}`, text: `${e.tag}: ${e.msg}`.slice(0, 500) };
	fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
}

/** PNG (RGBA, 8 bits, filter 0) of a frame { width, height, data }. */
export function png(frame) {
	const { width: w, height: h, data } = frame;
	const raw = Buffer.alloc((w * 4 + 1) * h);
	for (let y = 0; y < h; y++)
		Buffer.from(data.buffer, data.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
	const chunk = (type, body) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(body.length);
		const tb = Buffer.concat([Buffer.from(type, "ascii"), body]);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(tb) >>> 0);
		return Buffer.concat([len, tb, crc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Boot an Android image (writes stay in memory unless `persist`). The
 * kernel command line is the one capture-frame.mjs uses, plus
 * devtmpfs.mount=0 for kernels built before CONFIG_DEVTMPFS_MOUNT was
 * turned off (journal#141).
 */
export async function bootAndroid({ image, size, dpi, cpus, memoryMiB,
	consoleLog, persist = false, restore, events = true, log = (s) => console.log(s) } = {}) {
	// The device preset the image was built with (IMAGE.preset.json, written
	// by build-android-image.sh --preset; spec journal#218): the screen,
	// density, CPUs and memory come from it. Arguments given here still win.
	const presetFile = `${image}.preset.json`;
	const preset = existsSync(presetFile) ? JSON.parse(readFileSync(presetFile, "utf8")) : null;
	const p = preset?.preset;
	size ??= p ? `${p.display.width}x${p.display.height}` : "1440x3120";
	dpi ??= p?.display.density ?? 600;
	cpus ??= p?.hardware.cpus ?? 2;
	memoryMiB ??= p?.hardware.memory_mib ?? 3072;
	if (p) log(`[android] preset ${p.device.id}: ${p.build.manufacturer} ${p.build.model}, ${size} @${dpi}, ${cpus} CPUs, ${memoryMiB} MiB`);
	if (preset?.warning) log(`[android] preset WARNING: ${preset.warning}`);
	const [width, height] = size.split("x").map(Number);
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	const { createKernel } = await import(path.join(unk, "js/node.ts"));
	const { decodeSnapshot, encodeSnapshot } = await import(path.join(unk, "js/core/index.ts"));
	const cmdline = "console=hvc0 root=/dev/wda rw init=/init devtmpfs.mount=0 -- " +
		"androidboot.redroid_gpu_mode=guest androidboot.selinux=permissive androidboot.console=hvc0 " +
		`androidboot.redroid_dpi=${Number(dpi)}`;
	let con = "";
	const conDec = new TextDecoder("utf-8");
	// A restore (`restore`: a snapshot file) resumes the saved machine: same
	// kernel, CPUs and devices; the disk must be the one it was saved with,
	// unchanged, so it runs with snapshot (in-memory) writes.
	const boot = restore
		? { worker: true, restore: decodeSnapshot(new Uint8Array(readFileSync(restore))) }
		: { worker: true, cpus, memoryMiB, initrd: null, cmdline };
	const vm = await createKernel({
		...boot,
		// The event bridge (overlay/redroid/files/vendor/etc/init/kwevents.rc)
		// connects to the host over vsock. A snapshot restores with the
		// devices it was saved with, so keep this the same for both.
		vsock: events,
		disks: [{ kind: "file", path: path.resolve(image), snapshot: !persist }],
		display: { width, height },
		onOutput: (b) => {
			// UTF-8, streamed: a character split across two chunks decodes
			// whole. Latin-1 turned every non-ASCII label (a ru-RU preset's
			// "Настройки") into mojibake (journal#232).
			const t = conDec.decode(Buffer.from(b), { stream: true });
			con = (con + t).slice(-262144);
			if (consoleLog) appendFileSync(consoleLog, t);
		},
	});
	const start = Date.now();
	let seq = 0;
	const evs = [];
	const evWaiters = new Set();
	if (events && vm.vsock) {
		vm.vsock.listen(EVENT_PORT, (conn) => void readEvents(conn, (e) => {
			e.h = Date.now() / 1000; // host receive time; e.t is the guest's (epoch s)
			evs.push(e);
			for (const w of [...evWaiters]) if (w.pred(e)) { evWaiters.delete(w); w.resolve(e); }
			forwardEvent(e);
		}));
	}
	// The version-mismatch warning also goes to the harness, as a bridge event.
	if (preset?.warning) forwardEvent({ t: Date.now() / 1000, pid: 0, level: "W", tag: "kwevents", msg: `preset: ${preset.warning}` });
	const a = {
		/** The preset the image was built with (IMAGE.preset.json), or null. */
		preset,
		vm, width, height,
		elapsed: () => Math.round((Date.now() - start) / 1000),
		/**
		 * Run a shell command on the console and return its output, waiting
		 * for an end marker (not a fixed time). Root with sh0().
		 */
		async sh(cmd, timeoutS = 600) {
			const m = `__END_${++seq}_${Date.now() % 100000}__`;
			const from = con.length;
			const mark = con.length;
			await vm.write(`${cmd}; echo ${m.slice(0, 6)}""${m.slice(6)}\n`);
			const t0 = Date.now();
			for (;;) {
				const i = con.indexOf(m, Math.max(0, mark - 64));
				if (i >= 0) {
					const out = con.slice(from, i);
					// Drop the echoed command line (the console echoes input).
					return out.replace(/^[^\n]*\n/, "").replace(/\r/g, "");
				}
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`sh timeout: ${cmd}`);
				await sleep(500);
			}
		},
		/** The same as root. */
		/**
		 * Wrap a command to run like a service Android started after boot:
		 * in init's (the default) mount namespace, which has every APEX, with
		 * init's classpath exports. The console shell runs in the early
		 * bootstrap namespace without the ART APEX or BOOTCLASSPATH, so Java
		 * tools run through app_process (monkey, uiautomator, am instrument)
		 * fail there (journal#199). Pass the result to sh0() or write it to
		 * the console.
		 */
		androidCmd(cmd) {
			const env = "for l in $(sed -n 's/^export \\([A-Z0-9_]*\\) \\(.*\\)$/\\1=\\2/p' /data/system/environ/classpath); do export \"$l\"; done";
			return `nsenter -t 1 -m -- sh -c '${(env + "; " + cmd).replace(/'/g, "'\\''")}'`;
		},
		sh0(cmd, timeoutS) {
			return a.sh(`su 0 sh -c '${cmd.replace(/'/g, "'\\''")}'`, timeoutS);
		},
		/** Poll `cmd` (as root) every `everyS` until `ok(output)`; returns the output. */
		async until(cmd, ok, { timeoutS = 1800, everyS = 15, what = cmd } = {}) {
			const t0 = Date.now();
			for (;;) {
				const o = await a.sh0(cmd, 300);
				if (ok(o)) return o;
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
				await sleep(everyS * 1000);
			}
		},
		async waitBoot(timeoutS = 3600) {
			// The console shell answers only once Android started it.
			for (;;) {
				if (/console:\/ \$/.test(con)) break;
				if (a.elapsed() > timeoutS) throw new Error("no console shell");
				await sleep(5000);
			}
			await a.sh("su 0 dmesg -n 1", 120);
			await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS, what: "boot_completed" });
			log(`[android] boot_completed at ${a.elapsed()} s`);
		},
		/** Save the current frame as PNG; returns { width, height }. */
		async frame(file) {
			const f = await vm.readFrame();
			if (!f) throw new Error("no frame");
			writeFileSync(file, png({ width: f.width, height: f.height, data: new Uint8ClampedArray(f.data) }));
			log(`[android] frame ${file} at ${a.elapsed()} s`);
			return { width: f.width, height: f.height };
		},
		/**
		 * Wait until the frame's rectangle (pixels) shows at least `colours`
		 * distinct colours, i.e. something was drawn there (an icon instead of
		 * a plain background). Polls the frame every `everyS` seconds.
		 */
		async waitDrawn(x, y, w, h, { colours = 8, ...opts } = {}) {
			return (await a.waitFrame((f) => region(f, x, y, w, h).colours >= colours, { what: "drawing", ...opts })).colours;
		},
		/**
		 * Wait until `test(frame)` is truthy; returns region() of the whole
		 * frame with the test's result as `ok`. For checks colours alone
		 * cannot make, e.g. a light app list over a dark wallpaper.
		 */
		/**
		 * The screen's view tree as uiautomator XML, through androidCmd()
		 * (a Java tool, journal#199). A dump can come back with no root node
		 * ("null root node returned by UiTestAutomationBridge", journal#211):
		 * retried for up to `tries` × `everyS` seconds before it throws.
		 */
		async uiDump({ tries = 20, everyS = 10 } = {}) {
			let err = "";
			for (let i = 0; i < tries; i++) {
				// A sleeping screen has no focused window, and uiautomator then
				// gets "null root node" (journal#258).
				await a.wake();
				const o = await a.sh0(a.androidCmd("uiautomator dump /data/local/tmp/ui.xml 2>&1; echo XML; cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml"), 600);
				const at = o.indexOf("XML");
				err = o.slice(0, at).trim();
				const xml = o.slice(at + 3);
				if (/<node /.test(xml)) return xml;
				await sleep(everyS * 1000);
			}
			throw new Error(`uiautomator gave no view tree: ${err.slice(0, 200)}`);
		},
		/** The nodes of a uiDump(): text, content-desc, class and the centre of their bounds. */
		uiNodes(xml) {
			return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) => {
				const at = (k) => m[1].match(new RegExp(`${k}="([^"]*)"`))?.[1] ?? "";
				const b = at("bounds").match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/)?.slice(1).map(Number) ?? [0, 0, 0, 0];
				return { text: at("text"), desc: at("content-desc"), cls: at("class"), x: (b[0] + b[2]) >> 1, y: (b[1] + b[3]) >> 1, w: b[2] - b[0], h: b[3] - b[1] };
			});
		},
		async waitFrame(test, { timeoutS = 900, everyS = 5, what = "frame" } = {}) {
			const t0 = Date.now();
			let woke = 0;
			for (;;) {
				// Keep the screen on while waiting for it to show something:
				// a preset's phone timeout (60 s) is shorter than the launcher's
				// first drawing in software (journal#258).
				if (Date.now() - woke > 30000) { await a.wake(); woke = Date.now(); }
				const f = await vm.readFrame();
				if (f) {
					const ok = test(f);
					if (ok) return { ...region(f, 0, 0, f.width, f.height), ok };
				}
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
				await sleep(everyS * 1000);
			}
		},
		region: (f, x, y, w, h) => region(f, x, y, w, h),
		/** Touch at display pixels; `down` false lifts slot `slot`. */
		/** Press and release one key on the evdev keyboard, by Linux key code. */
		async key(code, { shift = false, holdMs = 60, wake = true } = {}) {
			if (wake) await a.wake();
			if (shift && !vm.evdev.key(KEY.LEFTSHIFT, true)) throw new Error("keyboard not open");
			if (!vm.evdev.key(code, true)) throw new Error("keyboard not open");
			await sleep(holdMs);
			vm.evdev.key(code, false);
			if (shift) vm.evdev.key(KEY.LEFTSHIFT, false);
			await sleep(holdMs);
		},
		/** Type ASCII letters, digits, space, '-' and '.' on the evdev keyboard. */
		async typeText(text, opts) {
			await a.wake();
			for (const ch of text) {
				const lo = ch.toLowerCase();
				const code = KEY[lo] ?? KEY[{ " ": "SPACE", "-": "MINUS", ".": "DOT", "\n": "ENTER" }[ch]];
				if (code === undefined) throw new Error(`typeText: no key for ${JSON.stringify(ch)}`);
				await a.key(code, { ...opts, shift: ch !== lo, wake: false });
			}
		},
		touch(slot, x, y, down = true) {
			return vm.evdev.touch(slot, (x + 0.5) / width, (y + 0.5) / height, down);
		},
		/**
		 * Wake the screen if it sleeps, as a person picks up the phone: a
		 * preset carries the phone's screen timeout (60 s), and input or a
		 * view dump on a sleeping screen goes nowhere (journal#258). A no-op
		 * on an awake screen; returns whether it had to wake it.
		 */
		async wake() {
			const st = await a.sh0("dumpsys power | grep -m1 -oE 'mWakefulness=[A-Za-z]+'", 120);
			if (/mWakefulness=Awake/.test(st)) return false;
			await a.sh0("input keyevent KEYCODE_WAKEUP", 120);
			await sleep(3000);
			return true;
		},
		async tap(x, y) {
			await a.wake();
			if (!a.touch(0, x, y)) throw new Error("touchscreen not open");
			await sleep(80);
			a.touch(0, 0, 0, false);
		},
		async swipe(x1, y1, x2, y2, ms = 400, steps = 8) {
			await a.wake();
			if (!a.touch(0, x1, y1)) throw new Error("touchscreen not open");
			for (let i = 1; i <= steps; i++) {
				await sleep(ms / steps);
				a.touch(0, x1 + ((x2 - x1) * i) / steps, y1 + ((y2 - y1) * i) / steps);
			}
			a.touch(0, 0, 0, false);
		},
		/** The resumed activity, "pkg/.Activity" or "". */
		async top() {
			const o = await a.sh0("dumpsys activity activities | grep -m1 topResumedActivity", 300);
			return o.match(/ActivityRecord\{\S+ \S+ (\S+?\/\S+?)[ }]/)?.[1] ?? "";
		},
		/** Save the machine to `file` (and stop it with `stop`); returns its size in bytes. */
		async save(file, { stop = false, tries = 6 } = {}) {
			// unkernel parks every task for the copy and gives up (EBUSY)
			// when one does not park within its deadline, e.g. a busy app
			// on a slow, loaded host (journal#156); the machine then runs on,
			// so try again a little later.
			// Android freezes cached apps (cgroup v2), and unkernel cannot
			// park a frozen task (journal#161): thaw them the way
			// ActivityManager knows about, sticky so they stay thawed.
			const thawed = await a.sh0("for e in /sys/fs/cgroup/*/uid_*/pid_*/cgroup.events; do " +
				"grep -q '^frozen 1' $e || continue; p=${e%/cgroup.events}; p=${p##*/pid_}; " +
				"am unfreeze --sticky $p >/dev/null 2>&1 && echo $p; done", 600);
			const pids = thawed.split(/\s+/).filter((x) => /^\d+$/.test(x));
			if (pids.length) {
				log(`[android] thawed ${pids.length} frozen app(s) for the snapshot: ${pids.join(" ")}`);
				await sleep(5000);
			}
			let snap;
			for (let i = 1; ; i++) {
				try {
					snap = await vm.snapshot({ stop });
					break;
				} catch (e) {
					if (i >= tries || !/did not park|errno 16/.test(String(e))) throw e;
					log(`[android] snapshot attempt ${i}: ${String(e).split("\n")[0]}; retrying`);
					await sleep(15000);
				}
			}
			const bytes = encodeSnapshot(snap);
			writeFileSync(file, bytes);
			log(`[android] snapshot ${file}: ${(bytes.length / 1048576).toFixed(0)} MiB at ${a.elapsed()} s`);
			return bytes.length;
		},
		/** Android events from the bridge so far: { t, h, pid, level, tag, msg } (t guest time, h host receive time). */
		events: () => evs,
		/**
		 * Copy a host file into the guest at guestPath, over vsock (journal#130):
		 * the host listens on `port`, the guest's /vendor/bin/kwvsget connects
		 * and writes what it reads to guestPath. Checks the guest copy's
		 * sha256 against the host file's; returns { bytes, seconds }.
		 */
		async push(file, guestPath, { port = 7071, timeoutS = 1800 } = {}) {
			const data = readFileSync(file);
			const sum = createHash("sha256").update(data).digest("hex");
			const t0 = Date.now();
			const l = vm.vsock.listen(port, (conn) => void (async () => {
				const w = conn.writable.getWriter();
				for (let off = 0; off < data.length; off += 65536) await w.write(data.subarray(off, off + 65536));
				await w.close();
			})());
			try {
				const q = guestPath.replace(/'/g, "'\\''");
				const out = await a.sh0(`/vendor/bin/kwvsget ${port} > '${q}'; echo rc=$?; sha256sum '${q}'`, timeoutS);
				if (!/rc=0/.test(out)) throw new Error(`kwvsget failed: ${out.trim()}`);
				const got = out.match(/\b([0-9a-f]{64})\b/)?.[1];
				if (got !== sum) throw new Error(`push ${file}: sha256 ${got} in the guest, ${sum} on the host`);
			} finally {
				l.close();
			}
			return { bytes: data.length, seconds: (Date.now() - t0) / 1000 };
		},
		/** A mark in the event list: pass it as `after` to wait for new events only. */
		mark: () => evs.length,
		/**
		 * The first event (already seen or coming) for which pred(e) holds,
		 * among those from index `after` on (a.mark()). Waits up to timeoutS
		 * seconds of host time.
		 */
		waitEvent(pred, { timeoutS = 1800, what = "event", after = 0 } = {}) {
			const seen = evs.slice(after).find(pred);
			if (seen) return Promise.resolve(seen);
			// After boot, keep the screen awake while waiting: with a phone's
			// 60 s timeout the screen can sleep before a slow launcher (minutes
			// in software) is shown, and a sleeping screen pauses it, so its
			// Displayed never comes (journal#263). Not before boot_completed:
			// there is no power service to ask yet.
			const booted = () => evs.some((e) => e.tag === "kwevents" && /boot_completed/.test(e.msg));
			const keep = setInterval(() => { if (booted()) a.wake().catch(() => {}); }, 30000);
			return new Promise((resolve, reject) => {
				const w = { pred, resolve: (e) => { clearInterval(keep); resolve(e); } };
				evWaiters.add(w);
				setTimeout(() => {
					clearInterval(keep);
					if (evWaiters.delete(w)) reject(new Error(`timeout waiting for ${what}`));
				}, timeoutS * 1000);
			});
		},
		console: () => con,
		stop: () => vm.stop(),
	};
	return a;
}
