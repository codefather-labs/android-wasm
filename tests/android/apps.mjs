#!/usr/bin/env node
// B3 (journal#130): installing, launching and removing apps on Android 16.
//   node tests/android/apps.mjs IMAGE.ext4 OUTDIR APK...
// One cold boot. For each APK: copy it in over vsock (push(), kwvsget),
// `pm install`, `pm list packages`, the launcher activity by
// `cmd package resolve-activity`, `am start -W`, its Displayed from the event
// bridge, a frame of its UI, `pm uninstall`; at the end, crashes in
// `logcat -b crash`. The APKs come from F-Droid (open source): a pure Java
// one, a Kotlin/Compose one and one with native arm64 code.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", ...apks] = process.argv.slice(2);
if (!image || !apks.length) {
	console.error("usage: apps.mjs IMAGE.ext4 OUTDIR APK...");
	process.exit(2);
}
const results = [];
const step = (name, ok, detail = "") => {
	results.push({ name, ok });
	console.log(`[apps] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const one = (s) => s.trim().replace(/\s*\n\s*/g, " | ");
const a = await bootAndroid({ image });
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3"),
		{ what: "launcher Displayed" });
	for (const apk of apks) {
		const base = path.basename(apk);
		// The package name from the file name F-Droid gives (PKG_VERSIONCODE.apk).
		const pkg = base.replace(/_\d+\.apk$/, "");
		const guest = `/data/local/tmp/${base}`;
		try {
			const p = await a.push(apk, guest);
			step(`${pkg}: copied in`, true, `${(p.bytes / 1048576).toFixed(1)} MiB in ${p.seconds.toFixed(1)} s, sha256 matches`);
			const inst = await a.sh0(`pm install -r '${guest}' 2>&1`, 1800);
			step(`${pkg}: pm install`, /^Success/m.test(inst), one(inst));
			const listed = await a.sh0(`pm list packages ${pkg}`);
			step(`${pkg}: pm list packages`, new RegExp(`^package:${pkg.replace(/\./g, "\\.")}$`, "m").test(listed), one(listed));
			const act = (await a.sh0(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg} | tail -1`)).trim();
			const m = a.mark();
			const st = await a.sh0(`am start -W -n '${act}' 2>&1`, 1800);
			step(`${pkg}: am start -W`, /Status: ok/.test(st) && !/Error/.test(st), one(st.split("\n").filter((l) => /Status|Activity|TotalTime|Error/.test(l)).join("\n")));
			const shown = await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith(`Displayed ${pkg}/`),
				{ timeoutS: 900, what: `${pkg} Displayed`, after: m }).catch(() => null);
			step(`${pkg}: its activity displayed`, !!shown, shown?.msg ?? "no Displayed event");
			// Let the first frame settle, then keep it as the proof of its UI.
			await new Promise((r) => setTimeout(r, 15000));
			await a.frame(path.join(outDir, `b3-${pkg}.png`));
			const top = await a.sh0("dumpsys activity activities | grep -m1 topResumedActivity");
			step(`${pkg}: resumed on top`, top.includes(pkg), one(top));
			const un = await a.sh0(`pm uninstall ${pkg} 2>&1`, 900);
			step(`${pkg}: pm uninstall`, /^Success/m.test(un), one(un));
			await a.sh0(`rm -f '${guest}'`);
		} catch (e) {
			step(`${pkg}`, false, String(e));
		}
		await a.sh("input keyevent KEYCODE_HOME");
	}
	const crash = await a.sh0("logcat -d -b crash | grep -cE 'FATAL EXCEPTION|Fatal signal'");
	step("no crashes in logcat -b crash", /^0\s*$/m.test(crash), `count ${crash.trim()}`);
	if (!/^0\s*$/m.test(crash)) console.log("[apps] crash log:\n" + await a.sh0("logcat -d -b crash | tail -40"));
	// The stacks of three Log.wtf seen on every cold boot (journal#178,
	// journal#180's run): who calls them.
	for (const w of ["must be FLAG_ONEWAY", "invalid display: 0", "UPDATE_CT_LOGS"])
		console.log(`[apps] wtf stack "${w}":\n` + await a.sh0(`logcat -d -b main -b system | grep -m1 -A16 '${w}'`));
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r.ok).length;
console.log(`[apps] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
