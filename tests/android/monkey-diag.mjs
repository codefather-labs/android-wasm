#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Why does monkey not run in the soak (journal#198)? Restores the home-screen
// snapshot (journal#171) and runs monkey in the foreground, then in the
// background the way soak.mjs starts it, and prints what each says.
//   node tests/android/monkey-diag.mjs WORKDIR
import { execFileSync } from "node:child_process";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [work] = process.argv.slice(2);
const disk = path.join(work, "snap.ext4"), pristine = path.join(work, "snap-pristine.ext4");
execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
const a = await bootAndroid({ image: disk, restore: path.join(work, "home.kwsnap"), persist: true, log: () => {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(5000);
console.log("[diag] classpath env file:\n" + await a.sh0("ls -l /data/system/environ/; cut -c1-120 /data/system/environ/classpath; echo shell-has: ${BOOTCLASSPATH:+yes}; tr '\\0' '\\n' < /proc/$(pidof surfaceflinger)/environ | grep -c CLASSPATH"));
const env = "for l in $(sed -n 's/^export \\([A-Z0-9_]*\\) \\(.*\\)$/\\1=\\2/p' /data/system/environ/classpath); do export \"$l\"; done";
console.log("[diag] monkey with the default namespace and the classpath env:\n" +
	await a.sh0(`nsenter -t 1 -m -- sh -c '${env.replace(/'/g, "'\\''")}; monkey -p com.android.contacts -v 5 2>&1 | tail -8'`, 600));
// Exactly as soak.mjs starts it: through androidCmd(), written to the console.
const cmd = "timeout 120 monkey -p com.android.contacts -p com.android.deskclock -s 42 --throttle 1000 --pct-syskeys 0 --pct-appswitch 10 --ignore-crashes --ignore-timeouts --ignore-security-exceptions -v 1000000 > /data/local/tmp/monkey.txt 2>&1";
await a.vm.write(`su 0 sh -c '${a.androidCmd(cmd).replace(/'/g, "'\\''")} &'\n`);
await sleep(45000);
console.log("[diag] soak-style start after 45 s:\n" + await a.sh0("ps -A -o NAME | grep -c monkey; wc -l < /data/local/tmp/monkey.txt; grep -c ':Sending' /data/local/tmp/monkey.txt; tail -3 /data/local/tmp/monkey.txt"));
console.log("[diag] what fails:\n" + await a.sh0("grep -B2 'Injection Failed' /data/local/tmp/monkey.txt | head -12; grep -c 'Injection Failed' /data/local/tmp/monkey.txt"));
console.log("[diag] input dispatcher on it:\n" + await a.sh0("logcat -d -t 300 | grep -iE 'InputDispatcher|injection|INJECT_EVENTS|Permission' | tail -8"));
await sleep(80000);
// As the shell user (2000), the way `adb shell monkey` runs.
console.log("[diag] as uid 2000, 15 events:\n" + await a.sh0(a.androidCmd("su 2000 sh -c 'monkey -p com.android.contacts --throttle 500 -v 15 2>&1' | grep -cE 'Injection Failed'; echo sent-check") , 900));
console.log("[diag] as uid 2000 tail:\n" + await a.sh0(a.androidCmd("su 2000 sh -c 'monkey -p com.android.deskclock --throttle 500 -v 15 2>&1 | tail -5'"), 900));
a.stop();
process.exit(0);
