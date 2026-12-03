#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Why does touch not reach Android after a snapshot restore (journal#169)?
//   node tests/android/restore-touch-diag.mjs WORKDIR OUTDIR
// Restores WORKDIR/home.kwsnap on a fresh copy of WORKDIR/snap-pristine.ext4,
// then: the host's view of the touchscreen (open mask, stats), raw events on
// /dev/input/event3 seen by getevent while the host taps, and what Android's
// InputReader reports for the device.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [work, outDir = "."] = process.argv.slice(2);
const disk = path.join(work, "snap.ext4"), pristine = path.join(work, "snap-pristine.ext4");
execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
const a = await bootAndroid({ image: disk, restore: path.join(work, "home.kwsnap"), persist: true });
const ev = a.vm.evdev;
console.log(`[diag] host evdev after restore: mask=${ev?.mask} touchOpen=${ev?.touchOpen} state=${JSON.stringify(ev?.state)}`);
await new Promise((r) => setTimeout(r, 5000));
console.log(`[diag] 5 s later: mask=${ev?.mask} touchOpen=${ev?.touchOpen}`);
// Count raw events the guest sees on the touchscreen while the host taps.
await a.vm.write("su 0 sh -c 'timeout 20 getevent -c 40 /dev/input/event3 > /data/local/tmp/ge.txt 2>&1 &'\n");
await new Promise((r) => setTimeout(r, 3000));
const sent = [];
for (let i = 0; i < 3; i++) {
	sent.push(a.touch(0, 720, 1500, true));
	await new Promise((r) => setTimeout(r, 100));
	sent.push(a.touch(0, 0, 0, false));
	await new Promise((r) => setTimeout(r, 500));
}
console.log(`[diag] touch() returned ${sent.join(",")}; stats ${JSON.stringify(a.vm.stats?.().evdev ?? {})}`);
await new Promise((r) => setTimeout(r, 20000));
console.log("[diag] getevent on event3:\n" + await a.sh0("cat /data/local/tmp/ge.txt | head -20; echo lines=$(wc -l < /data/local/tmp/ge.txt)"));
console.log("[diag] dumpsys input, touchscreen:\n" + await a.sh0("dumpsys input | grep -A14 'kwinput touchscreen' | head -30"));
console.log("[diag] /dev/input:\n" + await a.sh0("ls -l /dev/input"));
console.log("[diag] touch mapper:\n" + await a.sh0("dumpsys input | grep -A60 'Device 2: kwinput touchscreen' | grep -iE 'Viewport|Mapper|Surface|DeviceMode|Display|Orientation|Raw|XScale|deviceType' | head -20"));
// A swipe up: does the app list open?
await a.swipe(720, 2800, 720, 900, 500);
await new Promise((r) => setTimeout(r, 30000));
console.log("[diag] after swipe: " + await a.sh0("dumpsys activity com.android.launcher3 | grep -m3 -iE 'mState|ALL_APPS|stateManager'"));
console.log("[diag] input logcat:\n" + await a.sh0("logcat -d | grep -iE 'InputReader|InputDispatcher|TouchInputMapper|dropping|viewport' | tail -15"));
await a.frame(path.join(outDir, "b6-restore-diag.png"));
a.stop();
process.exit(0);
