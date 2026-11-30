#!/usr/bin/env node
// B6 (journal#140): a snapshot of the home screen, restored in seconds.
//   node tests/android/snapshot.mjs IMAGE.ext4 WORKDIR OUTDIR [RESTORES=3]
// Copies IMAGE to WORKDIR/snap.ext4 and boots it with writes kept, waits for
// the launcher's first frame, saves WORKDIR/home.kwsnap and stops. Then
// restores it RESTORES times (writes in memory, so the disk stays as saved)
// and checks each: time to a frame with icons, launcher drawn, netd and the
// BPF JIT alive, a touch tap on Settings, and an `am start`.
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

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

// 1. Save.
execFileSync("cp", ["--reflink=auto", image, disk]);
{
	const a = await bootAndroid({ image: disk, persist: true });
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.until("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", (o) => /^[1-9]/m.test(o),
		{ what: "launcher HAS_DRAWN" });
	await a.waitDrawn(...hotseat(a), { colours: 40, what: "hotseat icons" });
	await a.frame(out("b6-saved.png"));
	const bytes = await a.save(snapFile, { stop: true });
	step("snapshot saved", bytes > 0, `${(bytes / 1048576).toFixed(0)} MiB at ${a.elapsed()} s after start`);
}

// 2. Restore, n times.
const restores = Number(restoresArg);
for (let i = 1; i <= restores; i++) {
	const t0 = Date.now();
	let a;
	try {
		a = await bootAndroid({ image: disk, restore: snapFile });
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
		await a.sh("input keyevent KEYCODE_HOME");
		await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
		const sx = Math.round(a.width * 0.5), sy = Math.round(a.height * 0.305);
		await a.waitDrawn(sx - 80, sy - 80, 160, 160, { what: "Settings icon" });
		await a.sh0("am force-stop com.android.settings", 120);
		await a.tap(sx, sy);
		let top = "";
		await a.until("dumpsys activity activities | grep -m1 topResumedActivity", (o) => {
			top = o;
			return /com\.android\.settings/.test(o);
		}, { timeoutS: 600, what: "Settings by touch" }).catch(() => {});
		step(`restore ${i}: touch opens Settings`, /com\.android\.settings/.test(top), top.trim().slice(0, 120));
	} catch (e) {
		step(`restore ${i}`, false, String(e));
	}
	a?.stop();
}
const size = statSync(snapFile).size;
const bad = results.filter((r) => !r.ok).length;
console.log(`[snapshot] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length}), snapshot ${(size / 1048576).toFixed(0)} MiB`);
process.exit(bad ? 1 : 0);
