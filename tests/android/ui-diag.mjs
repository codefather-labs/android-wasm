#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// P2 diagnosis (journal#254): the preset's UI values without uiautomator,
// then why uiautomator gets "null root node" on the preset image.
//   node tests/android/ui-diag.mjs IMAGE.ext4 OUTDIR
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = "."] = process.argv.slice(2);
const a = await bootAndroid({ image });
const say = (k, v) => console.log(`== ${k}\n${String(v).trim()}`);
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3"), { what: "launcher Displayed" });
	await new Promise((r) => setTimeout(r, 60000));
	say("overlays", await a.sh0(a.androidCmd("cmd overlay list | grep -E 'preset|navbar'")));
	say("framework overlay state", await a.sh0(a.androidCmd("cmd overlay dump dev.codefather.androidwasm.preset.framework | grep -E 'mState|mIsEnabled|mIsMutable'")));
	say("night mode", await a.sh0(a.androidCmd("cmd uimode night")));
	say("cutout", await a.sh0("dumpsys window | grep -m2 -oE 'DisplayCutout\\{[^}]*'"));
	say("settings", await a.sh0(a.androidCmd("settings get secure navigation_mode; settings get system screen_off_timeout; settings get system accelerometer_rotation; settings get global stay_on_while_plugged_in")));
	await a.frame(path.join(outDir, "p2-diag-home.png"));
	const since = (await a.sh0("date +%s")).trim();
	for (let i = 1; i <= 3; i++) {
		say(`uiautomator dump ${i}`, await a.sh0(a.androidCmd("uiautomator dump /data/local/tmp/ui.xml 2>&1; wc -c /data/local/tmp/ui.xml 2>&1"), 600));
		await new Promise((r) => setTimeout(r, 10000));
	}
	say("logcat around the dumps", await a.sh0(`logcat -d -T ${since}.0 | grep -iE 'UiAutomation|UiTestAutomationBridge|uiautomator|AccessibilityManager|AccessibilityInteraction|a11y|AndroidRuntime|FATAL' | head -60`));
	say("accessibility", await a.sh0("dumpsys accessibility | head -30"));
	say("window focus", await a.sh0("dumpsys window | grep -m3 -E 'mCurrentFocus|mFocusedApp|mFocusedWindow'"));
	say("ext.services and launcher processes", await a.sh0("ps -A | grep -E 'ext.services|launcher3|systemui'"));
	say("notification listener am_wtf context", await a.sh0("logcat -d | grep -B3 -A6 'unable to notify listener' | head -40"));
} catch (e) {
	console.log(`[diag] error: ${e}`);
}
a.stop();
process.exit(0);
