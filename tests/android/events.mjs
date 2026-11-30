#!/usr/bin/env node
// B7 (journal#148): Android's events reach the host (and, with
// HARNESS_CALLBACK, the harness) over the vsock bridge.
//   node tests/android/events.mjs IMAGE.ext4 OUTFILE.jsonl
// One cold boot must deliver, in this order: boot_progress_start,
// boot_progress_system_run, boot_progress_ams_ready,
// boot_progress_enable_screen, kwevents boot_completed and the launcher's
// "Displayed"; `am start` of Settings an am_proc_start for it and its
// "Displayed"; and killing it an am_proc_died. Every event is written to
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

	await a.sh0("am start -n com.android.settings/.Settings");
	const ps = await a.waitEvent((e) => e.tag === "am_proc_start" && /com\.android\.settings/.test(e.msg),
		{ timeoutS: 900, what: "am_proc_start settings" });
	step("am_proc_start for Settings", !!ps, ps.msg);
	const sd = await a.waitEvent(displayed("com.android.settings"), { timeoutS: 900, what: "Settings Displayed" });
	step("Settings Displayed event", !!sd, sd.msg);
	await a.sh0("am force-stop com.android.settings");
	const pd = await a.waitEvent((e) => e.tag === "am_proc_died" && /com\.android\.settings/.test(e.msg),
		{ timeoutS: 600, what: "am_proc_died settings" });
	step("am_proc_died for Settings", !!pd, pd.msg);
} catch (e) {
	step("scenario", false, String(e));
}
writeFileSync(outFile, a.events().map((e) => JSON.stringify(e)).join("\n") + "\n");
console.log(`[events] ${a.events().length} events written to ${outFile}`);
a.stop();
const bad = results.filter((r) => !r.ok).length;
console.log(`[events] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
