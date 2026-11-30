#!/usr/bin/env node
// B2 (journal#129): touch reaches Android apps.
//   node tests/android/touch.mjs IMAGE.ext4 OUTDIR
// Boots, waits for the launcher's first frame (HAS_DRAWN), swipes up to the
// app list, taps Settings in it and checks that Settings is the resumed
// activity. Frames go to OUTDIR; exits 0 when every step passed.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = "."] = process.argv.slice(2);
if (!image) {
	console.error("usage: touch.mjs IMAGE.ext4 OUTDIR");
	process.exit(2);
}
const out = (n) => path.join(outDir, n);
const a = await bootAndroid({ image, consoleLog: process.env.CONSOLE_LOG });
const results = [];
const step = (name, ok, detail = "") => {
	results.push({ name, ok });
	console.log(`[touch] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
try {
	await a.waitBoot();
	const dev = await a.sh0("dumpsys input | grep -E 'kwinput touchscreen|Classes: TOUCH'");
	step("touchscreen known to Android", /TOUCH_MT/.test(dev), dev.trim().split("\n").join(" | "));

	await a.sh("input keyevent KEYCODE_HOME");
	await a.until("dumpsys window com.android.launcher3 | grep -c HAS_DRAWN", (o) => /^[1-9]/m.test(o),
		{ what: "launcher HAS_DRAWN" });
	console.log(`[touch] launcher drawn at ${a.elapsed()} s`);
	await a.frame(out("b2-home.png"));

	// Swipe up from the lower part of the screen: the app list.
	await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
	const apps = await a.until("dumpsys activity com.android.launcher3 | grep -m1 -iE 'state.*ALL_APPS|mState=ALL_APPS|AllApps'",
		(o) => /ALL_APPS|AllApps/i.test(o), { timeoutS: 600, what: "app list" }).catch((e) => String(e));
	step("swipe opens the app list", /ALL_APPS|AllApps/i.test(apps), apps.trim().slice(0, 120));
	await a.frame(out("b2-apps.png"));

	// Settings is the third icon of the second row at 1440x3120 (journal#125's
	// frame); the list's icons are drawn well after it opens, so wait for them.
	const sx = Math.round(a.width * 0.5), sy = Math.round(a.height * 0.305);
	const n = await a.waitDrawn(sx - 80, sy - 80, 160, 160, { what: "Settings icon" });
	console.log(`[touch] Settings icon drawn at ${a.elapsed()} s (${n} colours)`);
	await a.frame(out("b2-apps-drawn.png"));
	await a.tap(sx, sy);
	let top = "";
	await a.until("dumpsys activity activities | grep -m1 topResumedActivity", (o) => {
		top = o;
		return /com\.android\.settings/.test(o);
	}, { timeoutS: 600, what: "Settings resumed" }).catch(() => {});
	step("tap opens Settings", /com\.android\.settings/.test(top), top.trim().slice(0, 140));
	await a.frame(out("b2-settings.png"));

	const anr = await a.sh0("logcat -d | grep -cE 'not responding|Input dispatching timed out'");
	step("no input ANR", /^0\s*$/m.test(anr), `count ${anr.trim()}`);
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r.ok).length;
console.log(`[touch] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
