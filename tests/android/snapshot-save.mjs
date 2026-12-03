#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q1 (journal#361): the home-screen snapshot for the browser's quick start.
//   [MODE=8bit] node tests/android/snapshot-save.mjs IMAGE.ext4 WORKDIR
// MODE=8bit (docs/MODES.md, spec journal#383): the preset's display and
// density divided by 4; names get "-8bit". Animations stay as they are: the
// page turns them off after every start (journal#390).
// Copies IMAGE to WORKDIR/android-home.ext4 (sparse, with its preset.json),
// boots it with the disk writable, waits for the home screen, drops the page
// cache (smaller snapshot), saves WORKDIR/android-home.kwsnap and stops.
// After this, android-home.ext4 is exactly the disk of the snapshot: publish
// it as it is (scripts/snapshot-rebind.mjs checks that). Prints the
// snapshot's CPUs, device kinds and disk record, and its size, as JSON.
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, work] = process.argv.slice(2);
if (!image || !work) { console.error("usage: snapshot-save.mjs IMAGE.ext4 WORKDIR"); process.exit(2); }
const mode = process.env.MODE === "8bit" ? "8bit" : "hd";
const base = mode === "8bit" ? "android-home-8bit" : "android-home";
const disk = path.join(work, `${base}.ext4`);
const snap = path.join(work, `${base}.kwsnap`);
const preset = JSON.parse(readFileSync(`${image}.preset.json`, "utf8")).preset;
const scale = mode === "8bit" ? 4 : 1;
const size = `${preset.display.width / scale}x${preset.display.height / scale}`, dpi = preset.display.density / scale;
execFileSync("cp", ["--sparse=always", image, disk]);
copyFileSync(`${image}.preset.json`, `${disk}.preset.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { mode, size, dpi, image, disk, snap };
const a = await bootAndroid({ image: disk, persist: true, size, dpi, log: (s) => console.log(s) });
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	out.home = (await a.waitHome()).by;
	await sleep(20000); // let the launcher settle after its first draw
	await a.frame(path.join(work, `${base}.png`)).catch(() => {});
	const mem0 = (await a.sh0("grep -E 'MemFree|^Cached' /proc/meminfo")).trim().replace(/\s+/g, " ");
	await a.sh0("sync; echo 3 > /proc/sys/vm/drop_caches; sync", 300);
	const mem1 = (await a.sh0("grep -E 'MemFree|^Cached' /proc/meminfo")).trim().replace(/\s+/g, " ");
	out.meminfo = { before: mem0, after: mem1 };
	// No settings are written here (journal#390): written before the save, a
	// thread did not park, and after it the disk would no longer match the
	// snapshot. The page turns the animations off after every start; only
	// read-only checks of the 8bit display here.
	if (mode === "8bit") out.check = {
		wmSize: (await a.sh0("wm size", 300)).trim().replace(/\s+/g, " "),
		wmDensity: (await a.sh0("wm density", 300)).trim().replace(/\s+/g, " "),
	};
	out.bytes = await a.save(snap, { stop: true });

	const { decodeSnapshot } = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
	const s = decodeSnapshot(new Uint8Array(readFileSync(snap)));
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
