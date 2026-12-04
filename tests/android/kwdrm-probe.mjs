#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G5a (journal#465): hwcomposer.kwdrm.so loads in the guest. Restores the HD
// snapshot (writable; .harness/run-kwdrm-probe.sh keeps the disk pristine),
// pushes the module and the probe over vsock and runs the probe.
//   node tests/android/kwdrm-probe.mjs DISK.ext4 SNAP.kwsnap BUILD_DIR
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [disk, snap, build] = process.argv.slice(2);
const a = await bootAndroid({ image: disk, restore: snap, persist: true, log: (s) => console.log(s) });
let ok = false;
try {
	await a.sh("echo restored", 600);
	await a.push(path.join(build, "hwcomposer.kwdrm.so"), "/data/local/tmp/hwcomposer.kwdrm.so");
	await a.push(path.join(build, "kwdrm-probe"), "/data/local/tmp/kwdrm-probe");
	const out = await a.sh0("chmod 755 /data/local/tmp/kwdrm-probe; /data/local/tmp/kwdrm-probe /data/local/tmp/hwcomposer.kwdrm.so; /data/local/tmp/kwdrm-probe /data/local/tmp/hwcomposer.kwdrm.so open; ls /dev/dri 2>&1", 300);
	console.log(`[kwdrm-probe] ${out.trim().replace(/\n/g, " | ")}`);
	ok = /module id=hwcomposer name="kwdrm hwcomposer/.test(out);
} catch (e) {
	console.log(`[kwdrm-probe] error ${e}`);
} finally {
	await a.stop().catch(() => {});
}
console.log(`[kwdrm-probe] ${ok ? "ok" : "FAIL"}`);
process.exit(ok ? 0 : 1);
