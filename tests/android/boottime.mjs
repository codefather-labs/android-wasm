#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Boot timing of an Android image, from Android's own event log.
//   node tests/android/boottime.mjs IMAGE.ext4 [LABEL]
// Boots, waits for boot_completed and the launcher's first display, then
// prints one JSON line: the boot_progress_* stages (Android uptime, ms), the
// Displayed times of FallbackHome and the launcher, the host's load average
// at start and end, and the host seconds to boot_completed. For A/B runs
// (journal#157: does the kwevents bridge slow the boot?).
import { loadavg } from "node:os";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, label = image] = process.argv.slice(2);
if (!image) {
	console.error("usage: boottime.mjs IMAGE.ext4 [LABEL]");
	process.exit(2);
}
const load0 = loadavg()[0];
const a = await bootAndroid({ image, events: false, log: () => {} });
const res = { label, load_start: Number(load0.toFixed(2)) };
try {
	await a.waitBoot();
	res.host_boot_completed_s = a.elapsed();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.until("logcat -d | grep -c 'Displayed com.android.launcher3'", (o) => /^[1-9]/m.test(o),
		{ what: "launcher Displayed" });
	res.host_launcher_s = a.elapsed();
	const ev = await a.sh0("logcat -d -b events | grep -E 'boot_progress_|wm_boot_animation_done'");
	for (const m of ev.matchAll(/(boot_progress_\w+|wm_boot_animation_done):\s*\[?(\d+)/g)) res[m[1]] = Number(m[2]);
	const disp = await a.sh0("logcat -d | grep -E 'Displayed (com.android.settings/.FallbackHome|com.android.launcher3)'");
	for (const m of disp.matchAll(/Displayed (\S+?) for user 0: \+(?:(\d+)m)?(\d+)s(\d+)ms/g))
		res[`displayed ${m[1]}`] = (Number(m[2] ?? 0) * 60 + Number(m[3])) * 1000 + Number(m[4]);
	const anr = await a.sh0("logcat -d -b events | grep -c am_anr");
	res.am_anr = Number(anr.trim().split("\n").pop()) || 0;
} catch (e) {
	res.error = String(e);
}
res.load_end = Number(loadavg()[0].toFixed(2));
console.log(JSON.stringify(res));
a.stop();
process.exit(res.error ? 1 : 0);
