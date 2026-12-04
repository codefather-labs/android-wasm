#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q8 (journal#425): the levers against SurfaceFlinger's composition cost,
// each measured on 3 cold opens of Settings: TotalTime, guest CPU by process
// and thread, and the opened screen checked (mean luma, colours).
//   MODE=runtime node tests/android/levers.mjs DISK.ext4 SNAP.kwsnap OUT
//     A0 baseline, A1 animations off, A2 A1 + Skia on Vulkan (no ANGLE)
//   MODE=props PROPS=k=v,k=v NAME=X node tests/android/levers.mjs DISK.ext4 SNAP.kwsnap OUT
//     the props set and the framework restarted, then 3 opens
//   MODE=fps FPS=20 [SKIAVK=1] node tests/android/levers.mjs IMAGE.ext4 - OUT
//     a cold boot of a copy of IMAGE with androidboot.redroid_fps=FPS,
//     animations off (and A2's renderer if SKIAVK=1)
import { execFileSync } from "node:child_process";
import { copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [disk, snap, out] = process.argv.slice(2);
const MODE = process.env.MODE ?? "runtime";
const ACT = "com.android.settings/.Settings", PKG = "com.android.settings";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CB = process.env.HARNESS_CALLBACK;
const report = async (text) => {
	console.log(`[q8] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "q8", text }) }).catch(() => {});
};
const THREADS = "grep -H '' /proc/[0-9]*/task/[0-9]*/stat 2>/dev/null";
const parse = (txt) => {
	const m = new Map();
	for (const l of txt.split("\n")) {
		const x = l.match(/^\/proc\/(\d+)\/task\/(\d+)\/stat:\d+ \((.*)\) (.*)$/);
		if (!x) continue;
		const f = x[4].trim().split(/\s+/);
		m.set(x[2], { pid: x[1], comm: x[3], ticks: Number(f[11]) + Number(f[12]) });
	}
	return m;
};
const frameCheck = async (a) => {
	const f = await a.rawFrame();
	if (!f) return { luma: 0, colours: 0 };
	const d = f.data, seen = new Set();
	let s = 0, n = 0;
	for (let i = 0; i < d.length; i += 4 * 97) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; seen.add((d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | (d[i + 2] >> 3)); }
	return { luma: Math.round(s / n), colours: seen.size };
};
const ANIM_OFF = "settings put global window_animation_scale 0; settings put global transition_animation_scale 0; settings put global animator_duration_scale 0";

let a;
if (MODE === "fps") {
	const work = path.join(path.dirname(disk), "q8-fps.ext4");
	execFileSync("cp", ["--sparse=always", disk, work]);
	copyFileSync(`${disk}.preset.json`, `${work}.preset.json`);
	a = await bootAndroid({ image: work, persist: true, cmdlineExtra: `androidboot.redroid_fps=${Number(process.env.FPS ?? 20)}`, log: (s) => console.log(s) });
} else {
	a = await bootAndroid({ image: disk, restore: snap, persist: true, log: (s) => console.log(s) });
}
const res = { mode: MODE, variants: [] };
let ok = false;
async function opens(name) {
	const v = { name, opens: [] };
	for (let i = 1; i <= 3; i++) {
		await a.wake();
		await a.sh0(`am force-stop ${PKG}`, 120);
		await sleep(4000);
		const before = parse(await a.sh0(THREADS, 600));
		const o = await a.sh0(`am start -W -n ${ACT} 2>&1`, 900);
		const total = Number(o.match(/TotalTime: (\d+)/)?.[1] ?? NaN);
		const after = parse(await a.sh0(THREADS, 600));
		await sleep(3000);
		const fc = await frameCheck(a);
		if (i === 1) await a.frame(path.join(out, `q8-${name}.png`)).catch(() => {});
		let sum = 0, sf = 0, app = 0;
		const sfPid = (await a.sh0("pidof surfaceflinger", 60)).trim(), appPid = (await a.sh0(`pidof ${PKG}`, 60)).trim().split(/\s+/)[0];
		for (const [tid, x] of after) {
			const d = (x.ticks - (before.get(tid)?.ticks ?? 0)) * 10;
			if (d <= 0) continue;
			sum += d;
			if (x.pid === sfPid) sf += d;
			if (x.pid === appPid) app += d;
		}
		const r = { i, totalMs: total, cpuS: +(sum / 1000).toFixed(1), sfShare: Math.round((1000 * sf) / sum) / 10, appShare: Math.round((1000 * app) / sum) / 10, ...fc };
		v.opens.push(r);
		await report(`${name} open ${i}: ${total} ms; guest CPU ${r.cpuS} s, surfaceflinger ${r.sfShare}%, app ${r.appShare}%; screen luma ${fc.luma}, ${fc.colours} colours`);
		await a.sh("input keyevent KEYCODE_HOME");
		await sleep(5000);
	}
	v.crashes = (await a.sh0("logcat -b crash -d 2>/dev/null | grep -c 'FATAL\\|Abort' ", 120)).trim();
	const t = v.opens.map((x) => x.totalMs);
	v.medianMs = [...t].sort((p, q) => p - q)[1];
	await report(`${name}: TotalTime ${t.join(" / ")} ms (median ${v.medianMs}); crashes ${v.crashes}`);
	res.variants.push(v);
}
async function restartFramework(props) {
	const after = a.events().length;
	await a.sh0(`${props.map(([k, v]) => `setprop ${k} ${v}`).join("; ")}; stop; sleep 2; start`, 300);
	await report(`framework restarting with ${props.map(([k, v]) => `${k}=${v}`).join(" ")}`);
	const h = await a.waitHome({ after, timeoutS: 2400 });
	await sleep(30000);
	await report(`framework back (${h.by}); renderengine ${(await a.sh0("getprop debug.renderengine.backend", 60)).trim()}, hwui ${(await a.sh0("getprop debug.hwui.renderer", 60)).trim()}`);
}
try {
	if (MODE === "fps") {
		await a.waitBoot();
		await a.sh("input keyevent KEYCODE_HOME");
		await a.waitHome();
		await sleep(30000);
	} else await a.sh("echo restored", 600);
	await a.sh0("dmesg -n 1", 120).catch(() => {});
	res.fps = (await a.sh0("getprop ro.boot.redroid_fps", 60)).trim() || "(unset)";
	res.vsync = (await a.sh0("dumpsys SurfaceFlinger 2>/dev/null | grep -m3 -iE 'refresh-rate|vsync-period|fps' ", 300)).trim();
	await report(`mode ${MODE}; ro.boot.redroid_fps=${res.fps}; SurfaceFlinger: ${res.vsync.replace(/\s+/g, " ").slice(0, 200)}`);
	if (MODE === "props") {
		// PROPS="k=v,k=v" applied by a framework restart, then 3 opens (NAME).
		const props = (process.env.PROPS ?? "").split(",").filter(Boolean).map((kv) => kv.split("="));
		await restartFramework(props);
		await opens(process.env.NAME ?? `props-${props.map(([k, v]) => `${k.split(".").pop()}-${v}`).join("-")}`);
	} else if (MODE === "runtime") {
		await opens("A0-baseline");
		await a.sh0(ANIM_OFF, 300);
		await opens("A1-anim-off");
		await restartFramework([["debug.renderengine.backend", "skiavkthreaded"], ["debug.hwui.renderer", "skiavk"]]);
		await a.sh0(ANIM_OFF, 300);
		await opens("A2-anim-off-skiavk");
	} else {
		await a.sh0(ANIM_OFF, 300);
		if (process.env.SKIAVK === "1") await restartFramework([["debug.renderengine.backend", "skiavkthreaded"], ["debug.hwui.renderer", "skiavk"]]);
		await opens(`B-fps${process.env.FPS ?? 20}-anim-off${process.env.SKIAVK === "1" ? "-skiavk" : ""}`);
	}
	ok = true;
} catch (e) {
	res.error = String(e?.stack ?? e);
	await report(`error: ${String(e).slice(0, 300)}`);
} finally {
	writeFileSync(path.join(out, `q8-${MODE}-result.json`), JSON.stringify(res, null, 1));
	await a.stop().catch(() => {});
}
process.exit(ok ? 0 : 1);
