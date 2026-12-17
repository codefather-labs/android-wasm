#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B6 (journal#140): a snapshot of the home screen, restored in seconds.
//   node tests/android/snapshot.mjs IMAGE.ext4 WORKDIR OUTDIR [RESTORES=3]
// Copies IMAGE to WORKDIR/snap.ext4 and boots it with writes kept, waits for
// the launcher's first frame, saves WORKDIR/home.kwsnap and stops. Then
// restores it RESTORES times (writes in memory, so the disk stays as saved)
// and checks each: time to a frame with icons, launcher drawn, netd and the
// BPF JIT alive, a touch tap on Settings, and an `am start`.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { mockCamera } from "../../scripts/lib/camera-mock.mjs";

const emitCallback = async (label, text) => {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
	}).catch(() => {});
};

const [image, work, outDir = ".", restoresArg = "3"] = process.argv.slice(2);
if (!image || !work) {
	console.error("usage: snapshot.mjs IMAGE.ext4 WORKDIR OUTDIR [RESTORES]");
	process.exit(2);
}
const disk = path.join(work, "snap.ext4");
const snapFile = path.join(work, "home.kwsnap");
const out = (n) => path.join(outDir, n);
const results = [];
const step = (name, ok, detail = "") => {
	results.push({ name, ok });
	console.log(`[snapshot] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
// The hotseat row of the home screen (Contacts, WebView, Camera at 1440x3120).
const hotseat = (a) => [0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07)];

// A writable disk image is part of a snapshot by identity (a uid in its
// .kwsnap sidecar), write generation and mtime (unkernel js/node/disk.ts
// snapshotState), and the first write after a restore makes it unrestorable.
// So the disk as saved is kept as a pristine copy (timestamps kept), and each
// restore starts from a fresh copy of it at the same path (journal#168).
const pristine = path.join(work, "snap-pristine.ext4");
const keepPristine = () => {
	execFileSync("cp", ["--reflink=auto", "-p", disk, pristine]);
	execFileSync("cp", ["-p", `${disk}.kwsnap`, `${pristine}.kwsnap`]);
};
const fromPristine = () => {
	execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
	execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
};

// 1. Save (REUSE=1: keep the snapshot and disk of an earlier run, or use SNAP_FILE).
let activeDisk = disk;
let activeSnap = snapFile;
if (process.env.SNAP_FILE) {
	activeDisk = path.resolve(image);
	activeSnap = path.resolve(process.env.SNAP_FILE);
	// Keep a pristine backup of the external disk so restores never mutate it.
	execFileSync("cp", ["--reflink=auto", "-p", activeDisk, pristine]);
	execFileSync("cp", ["-p", `${activeDisk}.kwsnap`, `${pristine}.kwsnap`]);
	step("snapshot reused (SNAP_FILE)", true, activeSnap);
} else if (process.env.REUSE === "1") {
	step("snapshot reused", true, snapFile);
	try { statSync(pristine); } catch { keepPristine(); }
} else {
execFileSync("cp", ["--reflink=auto", image, disk]);
if (existsSync(`${image}.preset.json`)) execFileSync("cp", ["-p", `${image}.preset.json`, `${disk}.preset.json`]);
{
	const a = await bootAndroid({ image: disk, persist: true });
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.until("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", (o) => /^[1-9]/m.test(o),
		{ what: "launcher HAS_DRAWN" });
	await a.waitDrawn(...hotseat(a), { colours: 40, what: "hotseat icons" });
	await a.frame(out("b6-saved.png"));
	// Kernel threads (children of kthreadd): each needs a park point for a
	// snapshot (linux/kw_park.h); list them so a failure names them all.
	console.log("[snapshot] kernel threads: " + (await a.sh0("ps -A -o PPID,NAME | awk '$1==2 {print $2}' | sed 's/[0-9/:.-]*$//' | sort | uniq -c | tr '\\n' ' '")).trim());
	const bytes = await a.save(snapFile, { stop: true });
	step("snapshot saved", bytes > 0, `${(bytes / 1048576).toFixed(0)} MiB at ${a.elapsed()} s after start`);
}
keepPristine();
}

const makeDevices = async () => {
	if (process.env.WITH_HW !== "1") return {};
	const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
	const sdk = await import(path.join(unk, "js/core/index.ts"));
	const bt = mockBluetooth(sdk);
	const cam = mockCamera();
	return {
		sound: { onChunk() {} },
		soundIn: { read(buf) { buf.fill(0); return buf.length; } },
		bluetooth: bt.option,
		camera: cam.option,
		net: { kind: "net", backend: { kind: "direct" } },
	};
};

// 2. Restore, n times.
const restores = Number(restoresArg);
const restoreFromPristine = () => {
	execFileSync("cp", ["--reflink=auto", "-p", pristine, activeDisk]);
	execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${activeDisk}.kwsnap`]);
};
try {
for (let i = 1; i <= restores; i++) {
	const t0 = Date.now();
	let a;
	try {
		restoreFromPristine();
		const devices = await makeDevices();
		a = await bootAndroid({ image: activeDisk, restore: activeSnap, persist: true, devices });
		const n = await a.waitDrawn(...hotseat(a), { colours: 40, timeoutS: 600, everyS: 1, what: "icons after restore" });
		const s = ((Date.now() - t0) / 1000).toFixed(1);
		await a.frame(out(`b6-restore${i}.png`));
		step(`restore ${i}: home screen with icons`, true, `${s} s from start (${n} colours)`);
		const drawn = await a.sh0("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", 300);
		step(`restore ${i}: launcher drawn`, /^[1-9]/m.test(drawn));
		const alive = await a.sh0("pidof netd; pidof system_server; dmesg | grep -c 'bpf_jit:'", 300);
		const [netd, ss, jitWarn] = alive.trim().split(/\s*\n\s*/);
		step(`restore ${i}: netd and system_server alive, no JIT warnings`,
			/^\d+/.test(netd ?? "") && /^\d+/.test(ss ?? "") && jitWarn === "0", alive.trim().replace(/\n/g, " | "));
		const st = await a.sh0("am start -W -n com.android.settings/.Settings | grep -E 'Status|TotalTime'", 600);
		step(`restore ${i}: am start Settings`, /Status: ok/.test(st), st.trim().replace(/\n/g, " "));
		await a.sh0("am force-stop com.android.settings", 120);
		await a.sh("input keyevent KEYCODE_HOME");
		// The launcher back on top and its home screen drawn (dark wallpaper
		// mid-screen) before the swipe, which it would otherwise take
		// mid-transition. Right after a restore it spends ~10 s on each touch
		// event (InputDispatcher "spent ...ms processing MotionEvent").
		await a.until("dumpsys activity activities | grep -m1 topResumedActivity", (o) => /launcher3/.test(o),
			{ timeoutS: 300, what: "launcher on top" });
		const mid = (f) => a.region(f, a.width * 0.3, a.height * 0.45, a.width * 0.4, a.height * 0.1).luma;
		await a.waitFrame((f) => mid(f) < 100, { timeoutS: 300, everyS: 2, what: "home screen" });
		// Drawn and on top is not ready for input: wait for the launcher's
		// window to hold input focus, or the swipe is dropped (journal#181).
		// InputDispatcher's own focus (input_focus "Focus entering"), not
		// WindowManager's mCurrentFocus, which changes first: with only the
		// latter, touches were still dropped as NO_INPUT_CHANNEL (journal#183).
		await a.until("logcat -d -b events | grep input_focus | tail -1", (o) => /Focus entering \S+ com\.android\.launcher3/.test(o),
			{ timeoutS: 300, what: "launcher input focus (InputDispatcher)" });
		// Judge the app list and Settings icon from the accessibility view tree
		// (uiNodes), not frame luma or fixed coordinates (journal#249, #814):
		// dark-theme presets have a dark app list, and icon positions vary.
		const isSearch = (n) => /^(Search apps|Поиск приложений)$/.test((n.text || n.desc).trim()) && n.w > 0 && n.h > 0;
		const guestUptime = async () => parseFloat(await a.sh0("cut -d' ' -f1 /proc/uptime", 60)) || 0;
		let icon = null, swipes = 0;
		for (; swipes < 3 && !icon; ) {
			await a.wake();
			await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
			swipes++;
			const g0 = await guestUptime();
			for (;;) {
				const nodes = a.uiNodes(await a.uiDump());
				const search = nodes.find(isSearch);
				if (search) {
					icon = nodes.find((n) => /^(Settings|Настройки)$/.test((n.text || n.desc).trim()) && n.w > 0 && n.y > a.height * 0.1) ?? null;
					if (icon) break;
				}
				const gNow = await guestUptime();
				if (gNow - g0 >= 45) break;
				await new Promise((r) => setTimeout(r, 4000));
			}
		}
		if (!icon) {
			await a.frame(out(`b6-restore${i}-applist.png`));
			throw new Error(`no Settings icon in app list view tree after ${swipes} swipe(s)`);
		}
		await a.wake();
		await a.tap(icon.x, icon.y);
		let top = "";
		await a.until("dumpsys activity activities | grep -m1 topResumedActivity", (o) => {
			top = o;
			return /com\.android\.settings/.test(o);
		}, { timeoutS: 600, what: "Settings by touch" }).catch(() => {});
		const opened = /com\.android\.settings/.test(top);
		step(`restore ${i}: touch opens Settings`, opened, `Settings@${icon.x},${icon.y} (${swipes} swipe(s)); ${top.trim().slice(0, 120)}`);
		await emitCallback("td1-snapshot-uinodes", `restore ${i}: Settings@${icon.x},${icon.y} (${swipes} swipes) opened=${opened}`);
	} catch (e) {
		step(`restore ${i}`, false, String(e));
	}
	a?.stop();
}
} finally {
	if (process.env.SNAP_FILE && existsSync(pristine)) restoreFromPristine();
}
const size = statSync(activeSnap).size;
const bad = results.filter((r) => !r.ok).length;
console.log(`[snapshot] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length}), snapshot ${(size / 1048576).toFixed(0)} MiB`);
process.exit(bad ? 1 : 0);
