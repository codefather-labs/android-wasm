#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q6 (journal#412): where an app's cold open goes, measured on three layers.
//   node --cpu-prof --cpu-prof-dir=OUT tests/android/appprofile.mjs DISK.ext4 SNAP.kwsnap OUT [PKG/ACTIVITY ...]
// Restores the home-screen snapshot on DISK, writable (the runner,
// .harness/run-q6.sh, keeps DISK's pristine copy and puts it back), then for
// each app:
//   (2) a plain cold open: the event log of its pid in the open's window;
//   (1) a cold open under ART's sampling profiler; the trace is pulled and
//       parsed (dmtrace) into the main thread's top methods;
//   (3) the wall-clock window of each open (CLOCK_MONOTONIC, µs) goes to
//       OUT/q6-windows.json, to slice the node CPU profiles by
//       tests/android/cpuprof-slice.mjs.
// Each stage's numbers go to the harness callback (label q6).
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [disk, snap, out, ...acts] = process.argv.slice(2);
if (!disk || !snap || !out) { console.error("usage: appprofile.mjs DISK.ext4 SNAP.kwsnap OUT [PKG/ACTIVITY ...]"); process.exit(2); }
const APPS = acts.length ? acts : ["com.android.settings/.Settings", "com.android.gallery3d/.app.GalleryActivity"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mono = () => Number(process.hrtime.bigint() / 1000n);
const CB = process.env.HARNESS_CALLBACK;
const report = async (text) => {
	console.log(`[q6] ${text}`);
	if (!CB) return;
	await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "q6", text }) }).catch(() => {});
};

/** ART's method trace (dmtrace, versions 1–3): threads, methods, and per-thread inclusive/exclusive wall time. */
export function parseDmtrace(buf) {
	const text = buf.toString("latin1");
	const endAt = text.indexOf("*end\n");
	if (endAt < 0) throw new Error("not a dmtrace file (no *end)");
	const head = text.slice(0, endAt);
	const kv = Object.fromEntries([...head.matchAll(/^([\w-]+)=(.*)$/gm)].map((m) => [m[1], m[2]]));
	const threads = Object.fromEntries([...head.split("*threads\n")[1].split("*methods\n")[0].matchAll(/^(\d+)\t(.*)$/gm)].map((m) => [Number(m[1]), m[2]]));
	const methods = Object.fromEntries([...head.split("*methods\n")[1].matchAll(/^0x([0-9a-f]+)\t([^\t]*)\t([^\t]*)\t([^\t]*)/gm)].map((m) => [parseInt(m[1], 16), `${m[2]}.${m[3]}`]));
	let o = endAt + 5;
	if (buf.readUInt32LE(o) !== 0x574f4c53) throw new Error("bad dmtrace magic");
	const version = buf.readUInt16LE(o + 4), dataOff = buf.readUInt16LE(o + 6);
	const recSize = version >= 3 ? buf.readUInt16LE(o + 16) : version === 1 ? 9 : 10;
	const dual = kv.clock === "dual";
	o += dataOff;
	const stacks = new Map(), incl = new Map(), excl = new Map(), calls = new Map();
	const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);
	let lastWall = new Map();
	for (; o + recSize <= buf.length; o += recSize) {
		const tid = version === 1 ? buf.readUInt8(o) : buf.readUInt16LE(o);
		const p = o + (version === 1 ? 1 : 2);
		const mv = buf.readUInt32LE(p), action = mv & 3, mid = mv & ~3;
		// The thread's CPU clock, not the wall clock: after a snapshot restore
		// the guest's wall/monotonic values in the trace jump and wrap
		// (journal#413); per-thread CPU time is monotonic and is what we want.
		const wall = buf.readUInt32LE(p + 4);
		const st = stacks.get(tid) ?? []; stacks.set(tid, st);
		const prev = lastWall.get(tid);
		if (prev !== undefined && st.length) add(excl, `${tid}\t${st.at(-1).m}`, wall - prev);
		lastWall.set(tid, wall);
		if (action === 0) { st.push({ m: mid, t: wall }); add(calls, `${tid}\t${mid}`, 1); }
		else {
			// Pop to the matching method (unwinds may skip frames).
			while (st.length) {
				const f = st.pop();
				if (!st.some((x) => x.m === f.m)) add(incl, `${tid}\t${f.m}`, wall - f.t);
				if (f.m === mid) break;
			}
		}
	}
	const rows = (m) => [...m].map(([k, v]) => { const [tid, mid] = k.split("\t").map(Number); return { tid, thread: threads[tid] ?? String(tid), method: methods[mid] ?? `0x${mid.toString(16)}`, us: v, calls: calls.get(k) ?? 0 }; });
	return { version, clock: kv.clock, threads, incl: rows(incl), excl: rows(excl) };
}

// A node-saved snapshot of a writable disk resumes only on that disk, writable
// (its identity is the sidecar uid; js/node/disk.ts snapshotState). The
// runner keeps a pristine copy and puts it back afterwards (as B6 does).
const a = await bootAndroid({ image: disk, restore: snap, persist: true, log: (s) => console.log(s) });
const windows = [];
const result = { apps: {} };
let ok = false;
try {
	await a.sh("echo restored", 600);
	await a.sh0("dmesg -n 1", 120).catch(() => {});
	result.debuggable = (await a.sh0("getprop ro.debuggable", 120)).trim();
	result.build = (await a.sh0("getprop ro.build.type", 120)).trim();
	await report(`restored; ro.debuggable=${result.debuggable}, build ${result.build}`);
	for (const act of APPS) {
		const pkg = act.split("/")[0], r = (result.apps[pkg] = {});
		// (2) A plain cold open and the events of its process.
		await a.wake();
		await a.sh0(`am force-stop ${pkg}; logcat -c; logcat -b events -c`, 300);
		await sleep(3000);
		let w0 = mono();
		const o2 = await a.sh0(`am start -W -n ${act} 2>&1`, 900);
		let w1 = mono();
		windows.push({ app: pkg, kind: "plain", t0: w0, t1: w1 });
		r.plainTotalMs = Number(o2.match(/TotalTime: (\d+)/)?.[1] ?? NaN);
		const pid = (await a.sh0(`pidof ${pkg}`, 120)).trim().split(/\s+/)[0];
		const ev = await a.sh0(`logcat -b events -d -v epoch 2>/dev/null | grep -E 'am_proc_start|am_proc_bound|wm_on_|am_activity_launch|wm_activity_launch|am_create_activity|wm_create_activity|am_restart_activity|wm_restart_activity|am_on_|wm_set_resumed|am_pss|sf_frame_dur|am_activity_fully_drawn' | grep -E '${pkg}|\\[${pid},' | head -n 60`, 300);
		const main = await a.sh0(`logcat -d -v epoch --pid=${pid} 2>/dev/null | grep -E 'Choreographer|Skipped|ActivityThread|Displayed|dex|oat|Compiler|JIT|Explicit concurrent|GC freed|Background|Rejecting|odex|vdex' | head -n 60`, 300);
		const sys = await a.sh0(`logcat -d -v epoch -s ActivityManager:I ActivityTaskManager:I 2>/dev/null | grep -E '${pkg}' | head -n 20`, 300);
		r.events = ev.trim().split("\n");
		r.mainLog = main.trim().split("\n");
		r.systemLog = sys.trim().split("\n");
		r.odexMapped = (await a.sh0(`grep -E '\\.odex|\\.vdex|\\.art' /proc/${pid}/maps | awk '{print $6}' | sort -u | head -20`, 120)).trim().split("\n");
		await report(`${pkg} plain cold open TotalTime ${r.plainTotalMs} ms (pid ${pid}); ${r.events.length} events; odex/vdex/art mapped: ${r.odexMapped.filter((x) => /odex|oat/.test(x)).map((x) => x.split("/").pop()).join(", ") || "none"}`);
		await a.sh("input keyevent KEYCODE_HOME");
		await sleep(5000);
		// (1) A cold open under ART's sampling profiler (1 ms).
		const file = `/data/local/tmp/q6-${pkg}.trace`;
		await a.wake();
		await a.sh0(`am force-stop ${pkg}; rm -f ${file}`, 300);
		await sleep(3000);
		w0 = mono();
		const o1 = await a.sh0(`am start -W -S --start-profiler ${file} --sampling 1000 -n ${act} 2>&1`, 1200);
		w1 = mono();
		windows.push({ app: pkg, kind: "profiled", t0: w0, t1: w1 });
		r.profiledTotalMs = Number(o1.match(/TotalTime: (\d+)/)?.[1] ?? NaN);
		await sleep(2000);
		await a.sh0(`am profile stop ${pkg} 2>&1`, 300);
		await sleep(5000);
		const size = Number((await a.sh0(`stat -c %s ${file} 2>/dev/null || echo 0`, 120)).trim());
		r.traceBytes = size;
		if (!size) {
			r.profileError = (o1.match(/Error.*|Exception.*|not debuggable.*/i)?.[0] ?? "no trace file written").slice(0, 200);
			await report(`${pkg} profiler: no trace (${r.profileError}); profiled TotalTime ${r.profiledTotalMs} ms`);
		} else {
			const b64 = await a.sh0(`gzip -c ${file} | base64 -w 0`, 1800);
			const { gunzipSync } = await import("node:zlib");
			const buf = gunzipSync(Buffer.from(b64.replace(/\s+/g, ""), "base64"));
			writeFileSync(path.join(out, `q6-${pkg}.trace`), buf);
			const t = parseDmtrace(buf);
			const mainTid = Number(Object.entries(t.threads).find(([, n]) => n === "main")?.[0] ?? Object.keys(t.threads)[0]);
			const top = (rows) => rows.filter((x) => x.tid === mainTid).sort((x, y) => y.us - x.us).slice(0, 25).map((x) => ({ method: x.method, ms: Math.round(x.us / 1000), calls: x.calls }));
			r.profile = { version: t.version, clock: t.clock, threads: Object.keys(t.threads).length, mainTid, inclusive: top(t.incl), exclusive: top(t.excl) };
			await report(`${pkg} profiled cold open TotalTime ${r.profiledTotalMs} ms; trace ${size} B; main thread top exclusive: ${r.profile.exclusive.slice(0, 6).map((x) => `${x.method.split(".").slice(-2).join(".")} ${x.ms} ms`).join("; ")}`);
		}
		await a.sh("input keyevent KEYCODE_HOME");
		await sleep(5000);
	}
	ok = true;
} catch (e) {
	result.error = String(e?.stack ?? e);
	await report(`error: ${String(e).slice(0, 300)}`);
} finally {
	writeFileSync(path.join(out, "q6-windows.json"), JSON.stringify(windows, null, 1));
	writeFileSync(path.join(out, "q6-result.json"), JSON.stringify(result, null, 1));
	await a.stop().catch(() => {});
}
console.log(`[q6] ${ok ? "done" : "FAILED"}`);
process.exit(ok ? 0 : 1);
