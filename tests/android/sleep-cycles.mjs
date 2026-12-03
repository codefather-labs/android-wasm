#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// journal#298/#300: does the launcher survive the screen going off and on?
//   node tests/android/sleep-cycles.mjs IMAGE.ext4 OUTDIR [CYCLES=8]
// Boots to the launcher, then CYCLES times: screen off (KEYCODE_SLEEP, what
// the preset's 60 s timeout does), 90 s asleep, wake, home, 90 s awake.
// Each screen-off makes HWUI destroy the windows' rendering contexts, the
// work ART's ReferenceQueueDaemon watchdog timed out on (journal#298).
// Counts that crash and every other one (am_crash / FATAL), and launcher
// restarts by pid. Prints one JSON summary line; exit 1 on a watchdog crash.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", cyclesArg = "8"] = process.argv.slice(2);
const cycles = Number(cyclesArg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const a = await bootAndroid({ image, log: () => {} });
const sum = { image: path.basename(image), cycles, ok: false };
const watchdog = /ReferenceQueueDaemon timed out|FinalizerDaemon timed out|FinalizerWatchdogDaemon/;
try {
	await a.waitBoot();
	sum.finalizerTimeoutMs = (await a.sh0("getprop dalvik.vm.finalizer-timeout-ms")).trim() || null;
	await a.sh("input keyevent KEYCODE_HOME");
	sum.home = (await a.waitHome()).by;
	const m0 = a.events().length;
	const pids = [];
	const launcherPid = async () => (await a.sh0("pidof com.android.launcher3")).trim() || null;
	pids.push(await launcherPid());
	for (let i = 0; i < cycles; i++) {
		await a.sh0("input keyevent KEYCODE_SLEEP", 300);
		await sleep(90000);
		await a.wake();
		await a.sh0("input keyevent KEYCODE_HOME", 300);
		await sleep(90000);
		pids.push(await launcherPid());
		console.log(`[sleep] cycle ${i + 1}/${cycles}: launcher pid ${pids.at(-1)}`);
	}
	const ev = a.events().slice(m0);
	const crashes = ev.filter((e) => e.tag === "am_crash" || (e.tag === "AndroidRuntime" && /FATAL/.test(e.msg)));
	sum.crashes = crashes.map((e) => `${e.tag}: ${e.msg.slice(0, 220)}`);
	sum.watchdogCrashes = crashes.filter((e) => watchdog.test(e.msg)).length;
	sum.launcherPids = pids;
	sum.launcherRestarts = new Set(pids.filter(Boolean)).size - 1;
	await a.frame(path.join(outDir, `sleep-cycles-${path.basename(image, ".ext4")}.png`)).catch(() => {});
	writeFileSync(path.join(outDir, `sleep-cycles-${path.basename(image, ".ext4")}.jsonl`), ev.map((e) => JSON.stringify(e)).join("\n") + "\n");
	sum.ok = sum.watchdogCrashes === 0;
} catch (e) {
	sum.error = String(e);
}
console.log(`[sleep] ${JSON.stringify(sum)}`);
await a.stop();
process.exit(sum.ok ? 0 : 1);
