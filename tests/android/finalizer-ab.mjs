#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// journal#316: a reproducer for journal#298 (ART's ReferenceQueueDaemon
// watchdog killing the launcher), A/B on one image and one boot.
//   node tests/android/finalizer-ab.mjs IMAGE.ext4 OUTDIR [CYCLES=12] [SHORT_MS=10000]
// Arm "long": the image's dalvik.vm.finalizer-timeout-ms (200000, journal#300).
// Arm "short": setprop it to SHORT_MS (ART's default, assumed 10 s) and
// restart the framework (stop; start) so zygote's VM reads it again.
// Each cycle loads the windows that get torn down on screen-off: Settings,
// About phone, Contacts, Gallery, the launcher's All Apps and a uiautomator
// dump, then lets the screen sleep by the preset's own 60 s timeout, keeps
// it asleep 60 s and wakes it. Counts per arm: watchdog crashes, all
// crashes, launcher and system_server pid changes. One JSON line per arm and
// a summary; OUTDIR/finalizer-ab-<arm>.jsonl holds each arm's events.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", cyclesArg = "12", shortArg = "10000"] = process.argv.slice(2);
const cycles = Number(cyclesArg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const a = await bootAndroid({ image, log: () => {} });
const watchdog = /ReferenceQueueDaemon timed out|FinalizerDaemon timed out|FinalizerWatchdogDaemon|TimeoutException/;
const out = { image: path.basename(image), cycles, arms: [] };
const pid = async (name) => (await a.sh0(`pidof ${name}`, 300)).trim() || null;
const load = () => import("node:fs").then((fs) => fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);

async function launcherActivity(pkg) {
	return (await a.sh0(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg} | tail -1`, 300)).trim();
}

async function arm(name) {
	const m0 = a.mark();
	const r = { arm: name, prop: (await a.sh0("getprop dalvik.vm.finalizer-timeout-ms", 300)).trim(), loadStart: await load(), cyclesDone: 0, sleptByTimeout: 0 };
	const acts = [];
	for (const p of ["com.android.contacts", "com.android.gallery3d"]) {
		const act = await launcherActivity(p);
		if (/\//.test(act)) acts.push(act);
	}
	const ss = [await pid("system_server")], la = [await pid("com.android.launcher3")];
	for (let i = 0; i < cycles; i++) {
		await a.wake();
		await a.sh0("am start -W -n com.android.settings/.Settings >/dev/null 2>&1", 600);
		await a.sh0("am start -W -a android.settings.DEVICE_INFO_SETTINGS >/dev/null 2>&1", 600);
		for (const act of acts) await a.sh0(`am start -W -n ${act} >/dev/null 2>&1`, 600);
		await a.sh0("input keyevent KEYCODE_HOME", 300);
		await sleep(5000);
		await a.swipe(720, 2800, 720, 900, 500); // All Apps
		await a.uiDump({ tries: 1 }).catch(() => null);
		// Let the preset's 60 s timeout put the screen to sleep, as on the phone.
		let asleep = false;
		for (let t = 0; t < 20 && !asleep; t++) {
			await sleep(30000);
			asleep = !(await a.isAwake());
		}
		if (asleep) r.sleptByTimeout++;
		else await a.sh0("input keyevent KEYCODE_SLEEP", 300);
		await sleep(60000);
		ss.push(await pid("system_server"));
		la.push(await pid("com.android.launcher3"));
		r.cyclesDone++;
		const ev = a.events().slice(m0);
		const wd = ev.filter((e) => (e.tag === "am_crash" || /FATAL/.test(e.msg)) && watchdog.test(e.msg)).length;
		console.log(`[ab] ${name} cycle ${i + 1}/${cycles}: asleep-by-timeout ${asleep}, launcher ${la.at(-1)}, system_server ${ss.at(-1)}, watchdog crashes so far ${wd}`);
	}
	await a.wake();
	const ev = a.events().slice(m0);
	const crashes = ev.filter((e) => e.tag === "am_crash" || (e.tag === "AndroidRuntime" && /FATAL/.test(e.msg)));
	r.crashes = crashes.map((e) => `${e.tag}: ${e.msg.slice(0, 240)}`);
	r.watchdogCrashes = crashes.filter((e) => watchdog.test(e.msg)).length;
	r.launcherPids = la;
	r.systemServerPids = ss;
	r.launcherRestarts = new Set(la.filter(Boolean)).size - 1;
	r.systemServerRestarts = new Set(ss.filter(Boolean)).size - 1;
	r.loadEnd = await load();
	writeFileSync(path.join(outDir, `finalizer-ab-${name}.jsonl`), ev.map((e) => JSON.stringify(e)).join("\n") + "\n");
	console.log(`[ab] ${JSON.stringify(r)}`);
	return r;
}

try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitHome();
	out.arms.push(await arm("long"));
	// The short arm: the property is read when zygote's VM starts, so restart
	// the framework after setting it (journal#299).
	await a.sh0(`setprop dalvik.vm.finalizer-timeout-ms ${Number(shortArg)}`, 300);
	const m = a.mark();
	const ss0 = await pid("system_server");
	await a.sh0("stop; sleep 5; start", 300);
	await a.until("pidof system_server", (o) => o.trim() && o.trim() !== ss0, { timeoutS: 1800, everyS: 20, what: "a new system_server" });
	await a.until("getprop dev.bootcomplete; getprop sys.boot_completed", (o) => /1/.test(o), { timeoutS: 3600, everyS: 20, what: "boot completed again" });
	await a.waitHome({ after: m });
	out.restart = { systemServerBefore: ss0, systemServerAfter: await pid("system_server") };
	out.arms.push(await arm("short"));
} catch (e) {
	out.error = String(e);
}
const [long, short] = out.arms;
// The reproducer works if the short arm crashes; the fix is shown if, with
// that, the long arm does not.
out.reproduced = !!short && short.watchdogCrashes > 0;
out.fixShown = out.reproduced && !!long && long.watchdogCrashes === 0;
console.log(`[ab] ${JSON.stringify({ ...out, arms: out.arms.map((r) => ({ arm: r.arm, prop: r.prop, watchdogCrashes: r.watchdogCrashes, crashes: r.crashes.length, launcherRestarts: r.launcherRestarts, systemServerRestarts: r.systemServerRestarts, sleptByTimeout: r.sleptByTimeout, cyclesDone: r.cyclesDone })) })}`);
await a.stop();
process.exit(out.error ? 2 : 0);
