#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q5 (journal#405, #406): how fast apps open, before and after compiling
// the system apps ahead of time (cmd package compile -m speed).
//   [MODE=8bit] [RUNS=3] node tests/android/appstart.mjs DISK.ext4 WORKCOPY.ext4
// Copies DISK (sparse) to WORKCOPY and boots it writable, so the compile
// stays out of DISK. Prints one JSON line per phase: each app's compiler
// filter, its cold-start TotalTime (force-stop, then am start -W), the
// compile's time and the disk usage before and after.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [disk, work] = process.argv.slice(2);
if (!disk || !work) { console.error("usage: appstart.mjs DISK.ext4 WORKCOPY.ext4"); process.exit(2); }
const runs = Number(process.env.RUNS ?? 3);
const mode = process.env.MODE === "8bit" ? "8bit" : "hd";
const preset = JSON.parse(readFileSync(`${disk}.preset.json`, "utf8")).preset;
const scale = mode === "8bit" ? 4 : 1;
execFileSync("cp", ["--sparse=always", disk, work]);
copyFileSync(`${disk}.preset.json`, `${work}.preset.json`);
const APPS = ["com.android.settings", "com.android.gallery3d", "com.android.contacts"];
// The demo's apps: the launcher's, and what the visitor sees around them.
const COMPILE = [...APPS, "com.android.launcher3", "com.android.systemui", "com.android.camera2", "com.android.deskclock",
	"com.android.calendar", "com.android.documentsui", "com.android.quicksearchbox", "org.chromium.webview_shell"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (phase, o) => console.log(`[appstart] ${JSON.stringify({ phase, ...o })}`);
const a = await bootAndroid({ image: work, persist: true, size: `${preset.display.width / scale}x${preset.display.height / scale}`, dpi: preset.display.density / scale, log: (s) => console.log(s) });
let ok = false;
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitHome();
	await sleep(30000);
	const activity = {};
	for (const p of APPS) activity[p] = (await a.sh0(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${p} | tail -n 1`, 300)).trim();
	const filters = async () => {
		const o = {};
		for (const p of COMPILE) {
			const t = await a.sh0(`dumpsys package dexopt ${p} 2>/dev/null | grep -m1 -o 'arm64: \\[status=[^]]*\\]'`, 300).catch(() => "");
			o[p] = t.trim() || "?";
		}
		return o;
	};
	const measure = async () => {
		const o = {};
		for (const p of APPS) {
			o[p] = [];
			for (let i = 0; i < runs; i++) {
				await a.wake();
				await a.sh0(`am force-stop ${p}`, 120);
				await sleep(3000);
				const out = await a.sh0(`am start -W -n ${activity[p]} 2>&1`, 600);
				o[p].push(Number(out.match(/TotalTime: (\d+)/)?.[1] ?? out.match(/WaitTime: (\d+)/)?.[1] ?? NaN));
				await a.sh("input keyevent KEYCODE_HOME");
				await sleep(5000);
			}
		}
		return o;
	};
	const du = async () => (await a.sh0("du -sk /data/app /data/dalvik-cache /data/misc/profiles 2>/dev/null; df -k /data | tail -1", 300)).trim().replace(/\s+/g, " ");
	say("baseline", { mode, activity, filters: await filters(), du: await du(), totalTimeMs: await measure() });
	const t0 = Date.now();
	const compiled = {};
	for (const p of COMPILE) {
		const t = Date.now();
		const out = await a.sh0(`cmd package compile -m speed -f ${p} 2>&1 | tail -n 2`, 3600).catch((e) => `error ${e}`);
		compiled[p] = { s: Math.round((Date.now() - t) / 1000), out: out.trim().slice(0, 80) };
		console.log(`[appstart] compiled ${p} in ${compiled[p].s} s: ${compiled[p].out}`);
	}
	say("compile", { seconds: Math.round((Date.now() - t0) / 1000), compiled, du: await du(), filters: await filters() });
	say("after", { totalTimeMs: await measure() });
	ok = true;
} catch (e) {
	say("error", { error: String(e) });
} finally {
	await a.stop().catch(() => {});
}
process.exit(ok ? 0 : 1);
