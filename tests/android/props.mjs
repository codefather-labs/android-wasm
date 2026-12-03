#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Android's version properties and the BPF JIT state, from a restored
// home-screen snapshot (journal#171) or a cold boot of IMAGE.
//   node tests/android/props.mjs WORKDIR            (snapshot)
//   node tests/android/props.mjs --image IMAGE.ext4  (cold boot)
import { execFileSync } from "node:child_process";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const args = process.argv.slice(2);
let a;
if (args[0] === "--image") {
	a = await bootAndroid({ image: args[1], log: () => {} });
	await a.waitBoot();
} else {
	const work = args[0];
	const disk = path.join(work, "snap.ext4"), pristine = path.join(work, "snap-pristine.ext4");
	execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
	execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
	a = await bootAndroid({ image: disk, restore: path.join(work, "home.kwsnap"), persist: true, log: () => {} });
	await new Promise((r) => setTimeout(r, 5000));
}
console.log(await a.sh0("for p in ro.build.version.sdk ro.build.version.release ro.build.id ro.product.cpu.abilist sys.boot_completed; do echo $p=$(getprop $p); done; " +
	"echo bpf_jit_enable=$(cat /proc/sys/net/core/bpf_jit_enable); uname -r; dmesg | grep -c 'bpf_jit:'; " +
	"ls /sys/fs/bpf | wc -l"));
a.stop();
process.exit(0);
