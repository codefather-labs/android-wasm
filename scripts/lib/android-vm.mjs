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
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
export async function bootAndroid({ image, size = "1440x3120", dpi = 600, cpus = 2, memoryMiB = 3072,
	consoleLog, persist = false, restore, log = (s) => console.log(s) } = {}) {
	const [width, height] = size.split("x").map(Number);
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	const { createKernel } = await import(path.join(unk, "js/node.ts"));
	const { decodeSnapshot, encodeSnapshot } = await import(path.join(unk, "js/core/index.ts"));
	const cmdline = "console=hvc0 root=/dev/wda rw init=/init devtmpfs.mount=0 -- " +
		"androidboot.redroid_gpu_mode=guest androidboot.selinux=permissive androidboot.console=hvc0 " +
		`androidboot.redroid_dpi=${Number(dpi)}`;
	let con = "";
	// A restore (`restore`: a snapshot file) resumes the saved machine: same
	// kernel, CPUs and devices; the disk must be the one it was saved with,
	// unchanged, so it runs with snapshot (in-memory) writes.
	const boot = restore
		? { worker: true, restore: decodeSnapshot(new Uint8Array(readFileSync(restore))) }
		: { worker: true, cpus, memoryMiB, initrd: null, cmdline };
	const vm = await createKernel({
		...boot,
		disks: [{ kind: "file", path: path.resolve(image), snapshot: !persist }],
		display: { width, height },
		onOutput: (b) => {
			const t = Buffer.from(b).toString("latin1");
			con = (con + t).slice(-262144);
			if (consoleLog) appendFileSync(consoleLog, t);
		},
	});
	const start = Date.now();
	let seq = 0;
	const a = {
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
		async waitDrawn(x, y, w, h, { colours = 8, timeoutS = 900, everyS = 5, what = "drawing" } = {}) {
			const t0 = Date.now();
			for (;;) {
				const f = await vm.readFrame();
				if (f) {
					const seen = new Set();
					const d = f.data;
					for (let yy = y; yy < y + h; yy += 2)
						for (let xx = x; xx < x + w; xx += 2) {
							const i = (yy * f.width + xx) * 4;
							seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
						}
					if (seen.size >= colours) return seen.size;
				}
				if ((Date.now() - t0) / 1000 > timeoutS) throw new Error(`timeout waiting for ${what}`);
				await sleep(everyS * 1000);
			}
		},
		/** Touch at display pixels; `down` false lifts slot `slot`. */
		touch(slot, x, y, down = true) {
			return vm.evdev.touch(slot, (x + 0.5) / width, (y + 0.5) / height, down);
		},
		async tap(x, y) {
			if (!a.touch(0, x, y)) throw new Error("touchscreen not open");
			await sleep(80);
			a.touch(0, 0, 0, false);
		},
		async swipe(x1, y1, x2, y2, ms = 400, steps = 8) {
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
		async save(file, { stop = false } = {}) {
			const snap = await vm.snapshot({ stop });
			const bytes = encodeSnapshot(snap);
			writeFileSync(file, bytes);
			log(`[android] snapshot ${file}: ${(bytes.length / 1048576).toFixed(0)} MiB at ${a.elapsed()} s`);
			return bytes.length;
		},
		console: () => con,
		stop: () => vm.stop(),
	};
	return a;
}
