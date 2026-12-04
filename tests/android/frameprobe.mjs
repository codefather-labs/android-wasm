#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q7 (journal#416): what an app's first frame is made of. From the HD
// snapshot: the renderer and graphics libraries, per-thread CPU of every
// process across a cold open, the shader/pipeline caches, and whether a
// second and third cold open get faster once those caches exist.
//   node tests/android/frameprobe.mjs DISK.ext4 SNAP.kwsnap OUT [PKG/ACTIVITY]
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [disk, snap, out, act = "com.android.settings/.Settings"] = process.argv.slice(2);
const pkg = act.split("/")[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CB = process.env.HARNESS_CALLBACK;
const report = async (text) => {
	console.log(`[q7] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "q7", text }) }).catch(() => {});
};
// Every thread's stat line, with its path (so the process id), parsed on the
// host: utime+stime in USER_HZ ticks (journal#418: the in-guest parse gave nothing).
const THREADS = "grep -H '' /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null";
const procName = async (a, pids) => {
	const o = {};
	for (const p of pids) o[p] = (await a.sh0(`tr '\\0' ' ' < /proc/${p}/cmdline 2>/dev/null | cut -c1-60`, 60).catch(() => "")).trim() || "?";
	return o;
};
const parse = (txt) => {
	const m = new Map();
	for (const l of txt.split("\n")) {
		const x = l.match(/^\/proc\/(\d+)\/task\/(\d+)\/stat:\d+ \((.*)\) (.*)$/);
		if (!x) continue;
		const f = x[4].trim().split(/\s+/); // from field 3 (state): utime is f[11], stime f[12]
		m.set(x[2], { pid: x[1], comm: x[3], ticks: Number(f[11]) + Number(f[12]) });
	}
	return m;
};

const a = await bootAndroid({ image: disk, restore: snap, persist: true, log: (s) => console.log(s) });
const res = {};
let ok = false;
try {
	await a.sh("echo restored", 600);
	await a.sh0("dmesg -n 1", 120).catch(() => {});
	res.props = {};
	for (const k of ["debug.hwui.renderer", "ro.hwui.use_vulkan", "ro.hardware.egl", "ro.hardware.vulkan", "debug.renderengine.backend", "ro.surface_flinger.use_color_management", "debug.hwui.skia_atrace_enabled", "ro.zygote.disable_gl_preload", "debug.sf.hw"])
		res.props[k] = (await a.sh0(`getprop ${k}`, 60)).trim();
	res.drivers = (await a.sh0("ls /vendor/lib64/hw 2>/dev/null | grep -iE 'vulkan|gralloc|hwcomposer|egl'; ls /vendor/lib64/egl /system/lib64/egl 2>/dev/null", 120)).trim().split("\n");
	await report(`renderer props ${JSON.stringify(res.props)}; drivers ${res.drivers.join(" ")}`);
	res.opens = [];
	for (let i = 1; i <= 3; i++) {
		await a.wake();
		await a.sh0(`am force-stop ${pkg}`, 120);
		await sleep(4000);
		const before = parse(await a.sh0(THREADS, 600));
		const o = await a.sh0(`am start -W -n ${act} 2>&1`, 900);
		const total = Number(o.match(/TotalTime: (\d+)/)?.[1] ?? NaN);
		const after = parse(await a.sh0(THREADS, 600));
		const pid = (await a.sh0(`pidof ${pkg}`, 60)).trim().split(/\s+/)[0];
		const rows = [];
		let sum = 0;
		for (const [tid, x] of after) {
			const d = x.ticks - (before.get(tid)?.ticks ?? 0);
			if (d > 0) { rows.push({ pid: x.pid, tid, comm: x.comm, ms: d * 10 }); sum += d * 10; }
		}
		rows.sort((p, q) => q.ms - p.ms);
		const names = await procName(a, [...new Set(rows.slice(0, 25).map((r) => r.pid))]);
		const top = rows.slice(0, 25).map((r) => ({ ...r, proc: names[r.pid], share: Math.round((1000 * r.ms) / sum) / 10 }));
		const byProc = {};
		for (const r of rows) byProc[r.pid] = (byProc[r.pid] ?? 0) + r.ms;
		const procNames = await procName(a, Object.keys(byProc).sort((p, q) => byProc[q] - byProc[p]).slice(0, 8));
		const procs = Object.entries(procNames).map(([p, n]) => ({ pid: p, proc: n, ms: byProc[p], share: Math.round((1000 * byProc[p]) / sum) / 10 }));
		const maps = i === 1 ? (await a.sh0(`awk '{print $6}' /proc/${pid}/maps | grep -iE 'vulkan|GLES|EGL|swiftshader|llvm|hwui|skia|gpu|pipeline|shader' | sort -u`, 120)).trim().split("\n") : undefined;
		const cache = (await a.sh0(`ls -la /data/user_de/0/${pkg}/code_cache /data/user/0/${pkg}/code_cache 2>/dev/null; find /data/user_de/0/${pkg} /data/user/0/${pkg} /data/misc/gpu -name '*cache*' -type f -exec ls -la {} \\; 2>/dev/null | head -20`, 300)).trim();
		res.opens.push({ i, totalMs: total, pid, cpuMs: sum, procs, top, maps, cache });
		await report(`open ${i}: TotalTime ${total} ms; guest CPU in it ${(sum / 1000).toFixed(1)} s; by process: ${procs.slice(0, 5).map((p) => `${p.proc.split(" ")[0].split("/").pop()} ${p.share}%`).join(", ")}; top threads: ${top.slice(0, 6).map((r) => `${r.comm}(${r.proc.split(" ")[0].split("/").pop()}) ${r.share}%`).join(", ")}`);
		if (maps) await report(`graphics libs in ${pkg}: ${maps.map((m) => m.split("/").pop()).join(", ") || "none"}`);
		await report(`open ${i} caches: ${cache.split("\n").filter((l) => /cache/i.test(l)).map((l) => l.split(/\s+/).slice(4, 5).concat(l.split("/").pop()).join(" ")).join("; ").slice(0, 400) || "none"}`);
		await a.sh("input keyevent KEYCODE_HOME");
		await sleep(5000);
	}
	ok = true;
} catch (e) {
	res.error = String(e?.stack ?? e);
	await report(`error: ${String(e).slice(0, 300)}`);
} finally {
	writeFileSync(path.join(out, "q7-result.json"), JSON.stringify(res, null, 1));
	await a.stop().catch(() => {});
}
process.exit(ok ? 0 : 1);
