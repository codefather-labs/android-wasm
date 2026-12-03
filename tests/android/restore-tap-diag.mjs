#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The snapshot test's touch step after a restore (journal#169), step by step,
// with a frame and Android's input log after each step.
//   node tests/android/restore-tap-diag.mjs WORKDIR OUTDIR
import { execFileSync } from "node:child_process";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [work, outDir = "."] = process.argv.slice(2);
const disk = path.join(work, "snap.ext4"), pristine = path.join(work, "snap-pristine.ext4");
execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
const a = await bootAndroid({ image: disk, restore: path.join(work, "home.kwsnap"), persist: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const look = async (tag) => {
	await a.frame(path.join(outDir, `b6-tap-${tag}.png`));
	console.log(`[tap] ${tag}: ` + (await a.sh0("dumpsys activity activities | grep -m1 topResumedActivity")).trim());
	console.log(await a.sh0("logcat -d -t 400 | grep -E 'InputDispatcher|Launcher|longpress|LongPress|ActivityTaskManager: START' | tail -6"));
};
await a.waitDrawn(0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07), { colours: 40, timeoutS: 600, everyS: 1 });
const t0 = Date.now();
await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
const sx = Math.round(a.width * 0.5), sy = Math.round(a.height * 0.305);
await a.waitDrawn(sx - 80, sy - 80, 160, 160, { what: "Settings icon" });
console.log(`[tap] app list drawn ${((Date.now() - t0) / 1000).toFixed(1)} s after the swipe`);
await sleep(10000);
await look("before");
await a.tap(sx, sy);
await sleep(20000);
await look("after20");
await sleep(60000);
await look("after80");
a.stop();
process.exit(0);
