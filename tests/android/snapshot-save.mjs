#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q1 (journal#361): the home-screen snapshot for the browser's quick start.
//   node tests/android/snapshot-save.mjs IMAGE.ext4 WORKDIR
// Copies IMAGE to WORKDIR/android-home.ext4 (sparse, with its preset.json),
// boots it with the disk writable, waits for the home screen, drops the page
// cache (smaller snapshot), saves WORKDIR/android-home.kwsnap and stops.
// After this, android-home.ext4 is exactly the disk of the snapshot: publish
// it as it is (scripts/snapshot-rebind.mjs checks that). Prints the
// snapshot's CPUs, device kinds and disk record, and its size, as JSON.
// The machine has the page's default devices (journal#626): the sound card
// (sound and soundIn, which a restore must find as saved) and the Bluetooth
// controller with the mock devices; NO_HW=1 saves without them.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { mockCamera } from "../../scripts/lib/camera-mock.mjs";

const [image, work] = process.argv.slice(2);
if (!image || !work) { console.error("usage: snapshot-save.mjs IMAGE.ext4 WORKDIR"); process.exit(2); }
const disk = path.join(work, "android-home.ext4");
const snap = path.join(work, "android-home.kwsnap");
execFileSync("cp", ["--sparse=always", image, disk]);
copyFileSync(`${image}.preset.json`, `${disk}.preset.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { image, disk, snap };
const unk = process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel");
const sdk = await import(path.join(unk, "js/core/index.ts"));
// What the guest plays is dropped; the microphone is silence, as the page's mock.
const devices = process.env.NO_HW === "1" ? {} : {
	sound: { onChunk() {} },
	soundIn: { read(buf) { buf.fill(0); return buf.length; } },
	bluetooth: mockBluetooth(sdk).option,
	camera: mockCamera().option,
	...(process.env.WITH_NET === "1" ? { net: { kind: "net", backend: { kind: "direct" } } } : {}),
};
const a = await bootAndroid({ image: disk, persist: true, devices, log: (s) => console.log(s) });
try {
	await a.waitBoot();
	if (process.env.WITH_NET === "1") {
		await a.sh0("cmd wifi set-wifi-enabled enabled 2>/dev/null || svc wifi enable 2>/dev/null", 60);
		for (let i = 0; i < 12; i++) {
			await a.sh0("cmd wifi start-scan 2>/dev/null || true", 60);
			await sleep(2500);
			const scan = await a.sh0("cmd wifi list-scan-results 2>/dev/null", 60);
			if (scan.includes("Home-WiFi-5G")) break;
		}
		await a.sh0("cmd wifi connect-network Home-WiFi-5G open 2>&1 || true", 60);
		for (let i = 0; i < 20; i++) {
			await sleep(2000);
			const ip = await a.sh0("ip -4 -o addr show wlan0 2>/dev/null", 30);
			if (/\binet\s+\d+\.\d+\.\d+\.\d+/.test(ip)) { out.wlan0 = ip.trim(); break; }
		}
	}
	await a.sh("input keyevent KEYCODE_HOME");
	out.home = (await a.waitHome()).by;
	await sleep(20000); // let the launcher settle after its first draw
	await a.frame(path.join(work, "android-home.png")).catch(() => {});
	const mem0 = (await a.sh0("grep -E 'MemFree|^Cached' /proc/meminfo")).trim().replace(/\s+/g, " ");
	await a.sh0("sync; echo 3 > /proc/sys/vm/drop_caches; sync", 300);
	const mem1 = (await a.sh0("grep -E 'MemFree|^Cached' /proc/meminfo")).trim().replace(/\s+/g, " ");
	out.meminfo = { before: mem0, after: mem1 };
	out.bytes = await a.save(snap, { stop: true });
	const s = sdk.decodeSnapshot(new Uint8Array(readFileSync(snap)));
	out.cpus = s.cpus ?? 1;
	out.devices = Object.keys(s.devices ?? {}).filter((k) => s.devices[k] !== undefined);
	out.disks = s.disks;
	out.memoryBytes = s.memory?.byteLength;
	out.diskSize = statSync(disk).size;
	out.ok = true;
} catch (e) {
	out.error = String(e);
	await a.stop().catch(() => {});
}
console.log(`[snapsave] ${JSON.stringify(out)}`);
process.exit(out.ok ? 0 : 1);
