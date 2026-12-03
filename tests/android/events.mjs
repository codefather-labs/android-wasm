#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B7 (journal#148): Android's events reach the host (and, with
// HARNESS_CALLBACK, the harness) over the vsock bridge.
//   node tests/android/events.mjs IMAGE.ext4 OUTFILE.jsonl
// One cold boot must deliver, in this order: boot_progress_start,
// boot_progress_system_run, boot_progress_ams_ready,
// boot_progress_enable_screen, kwevents boot_completed and the launcher's
// "Displayed"; `am start` of Settings an am_proc_start for it and its
// "Displayed"; a force-stop an am_kill, a SIGKILL an am_proc_died. Every event is written to
// OUTFILE (one JSON object per line).
import { writeFileSync } from "node:fs";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outFile = "events.jsonl"] = process.argv.slice(2);
if (!image) {
	console.error("usage: events.mjs IMAGE.ext4 OUTFILE.jsonl");
	process.exit(2);
}
const results = [];
const step = (name, ok, detail = "") => {
	results.push({ name, ok });
	console.log(`[events] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const a = await bootAndroid({ image });
const tag = (t) => (e) => e.tag === t;
const displayed = (pkg) => (e) => e.tag === "ActivityTaskManager" && e.msg.startsWith(`Displayed ${pkg}`);
try {
	const order = ["boot_progress_start", "boot_progress_system_run", "boot_progress_ams_ready", "boot_progress_enable_screen"];
	const got = [];
	for (const t of order) {
		const e = await a.waitEvent(tag(t), { what: t });
		got.push(e);
		console.log(`[events] ${t} at guest ${e.t} (host ${a.elapsed()} s)`);
	}
	step("boot stages in order", got.every((e, i) => i === 0 || e.t >= got[i - 1].t), got.map((e) => e.tag).join(" < "));
	const bc = await a.waitEvent((e) => e.tag === "kwevents" && /boot_completed/.test(e.msg), { what: "boot_completed" });
	step("boot_completed event", !!bc, `guest ${bc.t}`);
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	const ld = await a.waitEvent(displayed("com.android.launcher3"), { what: "launcher Displayed" });
	step("launcher Displayed event", !!ld, ld.msg);

	// From here on only new events count: the boot already produced an
	// am_proc_start and a Displayed for com.android.settings (FallbackHome).
	// Settings is force-stopped first, so `am start` has to start a process.
	await a.sh0("am force-stop com.android.settings");
	let m = a.mark();
	await a.wake(); // a sleeping screen never shows it (journal#268, #302)
	await a.sh0("am start -W -n com.android.settings/.Settings", 900);
	const ps = await a.waitEvent((e) => e.tag === "am_proc_start" && /com\.android\.settings/.test(e.msg),
		{ timeoutS: 900, what: "am_proc_start settings", after: m });
	step("am_proc_start for Settings", !!ps, ps.msg);
	const sd = await a.waitEvent(displayed("com.android.settings/.Settings"), { timeoutS: 900, what: "Settings Displayed", after: m });
	step("Settings Displayed event", !!sd, sd.msg);
	const pid = ps.msg.match(/^\[\d+,(\d+),/)?.[1];
	m = a.mark();
	await a.sh0("am force-stop com.android.settings");
	// A marker through the same bridge: is it alive after the stop?
	await a.sh0("log -t kwevents marker-after-stop");
	const mk = await a.waitEvent((e) => e.tag === "kwevents" && /marker-after-stop/.test(e.msg),
		{ timeoutS: 300, what: "bridge marker", after: m });
	step("bridge alive after force-stop", !!mk, `guest ${mk.t}`);
	// A force-stop is a kill by the system: Android logs am_kill, not
	// am_proc_died (seen in the guest's event log, journal#176).
	const pk = await a.waitEvent((e) => e.tag === "am_kill" && new RegExp(`^\\[\\d+,${pid},`).test(e.msg),
		{ timeoutS: 300, what: "am_kill settings", after: m });
	step("am_kill for Settings (force-stop)", !!pk, pk.msg);
	// A process that dies by itself (here SIGKILL) is logged as am_proc_died.
	m = a.mark();
	await a.wake(); // a sleeping screen never shows it (journal#268, #302)
	await a.sh0("am start -W -n com.android.settings/.Settings", 900);
	const ps2 = await a.waitEvent((e) => e.tag === "am_proc_start" && /com\.android\.settings/.test(e.msg),
		{ timeoutS: 900, what: "am_proc_start settings (2)", after: m });
	const pid2 = ps2.msg.match(/^\[\d+,(\d+),/)?.[1];
	m = a.mark();
	await a.sh0(`su 0 kill -9 ${pid2}`);
	const pd = await a.waitEvent((e) => e.tag === "am_proc_died" && new RegExp(`^\\[\\d+,${pid2},`).test(e.msg),
		{ timeoutS: 300, what: "am_proc_died settings", after: m }).catch(async (e) => {
		console.log("[events] guest event log for Settings:\n" +
			await a.sh0(`logcat -d -b events | grep -E 'settings|${pid2}' | tail -8`));
		throw e;
	});
	step("am_proc_died for Settings (SIGKILL)", !!pd, pd.msg);
} catch (e) {
	step("scenario", false, String(e));
}
// Delay from logcat to the host: host receive time minus the guest's own
// timestamp, for the milestones (the guest clock follows the host's).
{
	const ms = a.events().filter((e) => /^(boot_progress_|kwevents|wm_boot_animation_done|sf_stop_bootanim)/.test(e.tag) ||
		(e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed")));
	const d = ms.map((e) => e.h - e.t).sort((x, y) => x - y);
	const max = d.at(-1) ?? NaN, med = d[Math.floor(d.length / 2)] ?? NaN;
	step("milestones reach the host within 5 s of their logcat time", d.length > 0 && max <= 5,
		`${d.length} events, median ${med.toFixed(2)} s, max ${max.toFixed(2)} s`);
}
writeFileSync(outFile, a.events().map((e) => JSON.stringify(e)).join("\n") + "\n");
console.log(`[events] ${a.events().length} events written to ${outFile}`);
a.stop();
const bad = results.filter((r) => !r.ok).length;
console.log(`[events] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
