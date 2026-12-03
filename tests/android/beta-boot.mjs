#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B4 (journal#131): one cold boot to a launcher-visible frame.
//   node tests/android/beta-boot.mjs IMAGE.ext4 OUTDIR N
// Prints one JSON line: host seconds to boot_completed and to the hotseat
// icons drawn, the launcher's Displayed, kernel oopses/warnings in dmesg and
// the event bridge's crash and ANR counts. Saves OUTDIR/b4-boot-N.png.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", n = "1"] = process.argv.slice(2);
const res = { boot: Number(n) };
const a = await bootAndroid({ image, log: () => {} });
try {
	await a.waitBoot();
	res.boot_completed_s = a.elapsed();
	await a.sh("input keyevent KEYCODE_HOME");
	const ld = await a.waitHome(); // Displayed, or the launcher's icons when a sleep dropped it (journal#301)
	res.launcher_displayed = ld.event ? ld.event.msg.replace(/^.*: \+/, "+") : `by ${ld.by}`;
	// The hotseat row drawn: the launcher is visible with its icons.
	await a.waitDrawn(0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07),
		{ colours: 40, timeoutS: 1800, everyS: 2, what: "hotseat icons" });
	res.launcher_visible_s = a.elapsed();
	await a.frame(path.join(outDir, `b4-boot-${n}.png`));
	const k = await a.sh0("dmesg | grep -cE 'Oops|BUG:|Kernel panic|WARNING:'");
	res.kernel_oops_warn = Number(k.trim().split("\n").pop()) || 0;
	const ev = a.events();
	res.am_crash = ev.filter((e) => e.tag === "am_crash").length;
	res.am_anr = ev.filter((e) => e.tag === "am_anr").length;
	res.ok = true;
} catch (e) {
	res.ok = false;
	res.error = String(e);
}
console.log(JSON.stringify(res));
a.stop();
process.exit(res.ok ? 0 : 1);
