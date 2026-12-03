#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// P2 diagnosis (journal#254, #257): what takes the window focus away, so that
// uiautomator gets "null root node". One boot; at each stage: wakefulness,
// window focus, one uiautomator dump.
//   A: right after the launcher's first display (+ its input focus)
//   B: 70 s later, no input (the preset's 60 s screen timeout)
//   C: after a WAKEUP key
//   D: the framework overlay (cutout, night mode) disabled at runtime
//   node tests/android/ui-diag2.mjs IMAGE.ext4
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image] = process.argv.slice(2);
const a = await bootAndroid({ image });
const stage = async (name) => {
	const st = await a.sh0("dumpsys power | grep -m1 -oE 'mWakefulness=[A-Za-z]+'; dumpsys window | grep -m1 -E 'mCurrentFocus'");
	const d = await a.sh0(a.androidCmd("uiautomator dump /data/local/tmp/ui.xml 2>&1 | tail -1; grep -c '<node' /data/local/tmp/ui.xml 2>/dev/null; rm -f /data/local/tmp/ui.xml"), 600);
	console.log(`== ${name} (${a.elapsed()} s)\n${st.trim()}\n${d.trim()}`);
};
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3"), { what: "launcher Displayed" });
	await a.until("logcat -d -b events | grep input_focus | tail -1", (o) => /Focus entering \S+ com\.android\.launcher3/.test(o), { timeoutS: 600, what: "launcher input focus" });
	await stage("A: launcher just focused");
	await new Promise((r) => setTimeout(r, 70000));
	await stage("B: 70 s without input");
	await a.sh0("input keyevent KEYCODE_WAKEUP");
	await new Promise((r) => setTimeout(r, 10000));
	await stage("C: after WAKEUP");
	await a.sh0(a.androidCmd("cmd overlay disable dev.codefather.androidwasm.preset.framework"));
	await new Promise((r) => setTimeout(r, 30000));
	await stage("D: framework overlay disabled");
	console.log(`== power timeout\n${(await a.sh0("dumpsys power | grep -E 'mScreenOffTimeoutSetting|mStayOn|mUserActivityTimeoutOverride|mWakeLockSummary|Display Power: state' | head -8")).trim()}`);
	console.log(`== uimode\n${(await a.sh0("dumpsys uimode | head -25")).trim()}`);
} catch (e) {
	console.log(`[diag] error: ${e}`);
}
a.stop();
process.exit(0);
