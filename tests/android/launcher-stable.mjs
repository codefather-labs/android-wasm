#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B1 (journal#128): the launcher is drawn once and stays, with no relaunch.
//   node tests/android/launcher-stable.mjs IMAGE.ext4 OUTDIR
// One cold boot. After the launcher's first Displayed: 10 key events, half
// on the evdev keyboard (letters, which a phone's hardware keyboard would
// send) and half through `input keyevent` (BACK, a letter), each 10 s
// apart; then frames 1 min and 5 min after the first display must show the
// hotseat icons. Counted from Android's own logs: the launcher's Displayed
// events (bridge), am_relaunch_activity / am_relaunch_resume_activity for it,
// and configuration changes (configuration_changed) after the first display.
import path from "node:path";
import { bootAndroid, KEY } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = "."] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[launcher] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const a = await bootAndroid({ image });
const isLauncher = (e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3");
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	const first = await a.waitEvent(isLauncher, { what: "launcher Displayed" });
	const t0 = Date.now();
	console.log(`[launcher] first Displayed at host ${a.elapsed()} s: ${first.msg}`);
	const mark = a.mark();
	const since = (await a.sh0("date +%s")).trim();
	// The InputDispatcher focus on the launcher before typing (journal#183).
	await a.until("logcat -d -b events | grep input_focus | tail -1", (o) => /Focus entering \S+ com\.android\.launcher3/.test(o),
		{ timeoutS: 600, what: "launcher input focus" });
	for (let i = 0; i < 5; i++) {
		await a.key(KEY["qwert"[i]]);
		await sleep(10000);
		await a.sh0(i % 2 ? "input keyevent KEYCODE_A" : "input keyevent KEYCODE_BACK");
		await sleep(10000);
	}
	const hot = [0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07)];
	const icons = async (label) => {
		const n = await a.waitDrawn(...hot, { colours: 40, timeoutS: 120, everyS: 5, what: `hotseat at ${label}` }).catch(() => 0);
		await a.frame(path.join(outDir, `b1-launcher-${label}.png`));
		return n;
	};
	await sleep(Math.max(0, 60000 - (Date.now() - t0)));
	const n1 = await icons("1min");
	step("frame 1 min after the first display shows the hotseat icons", n1 >= 40, `${n1} colours`);
	await sleep(Math.max(0, 300000 - (Date.now() - t0)));
	const n5 = await icons("5min");
	step("frame 5 min after the first display shows the hotseat icons", n5 >= 40, `${n5} colours`);

	const again = a.events().slice(mark).filter(isLauncher);
	step("no new launcher Displayed after the first", again.length === 0, again.map((e) => e.msg).join(" | ") || "none");
	const relaunch = await a.sh0("logcat -d -b events | grep -E 'am_relaunch(_resume)?_activity' | grep -c launcher3");
	step("no launcher relaunch (am_relaunch*_activity) during boot and the key events", /^0\s*$/m.test(relaunch), `count ${relaunch.trim()}`);
	const conf = await a.sh0(`logcat -d -b events -T ${since}.0 | grep -E 'configuration_changed|am_relaunch' | head -10`);
	console.log(`[launcher] configuration changes and relaunches after the first display:\n${conf.trim() || "(none)"}`);
	step("no configuration change after the first display", !/configuration_changed/.test(conf), conf.trim().split("\n")[0] ?? "");
	const kbd = await a.sh0("dumpsys window | grep -m3 -iE 'mCurConfiguration|keyboard'");
	console.log(`[launcher] window configuration: ${kbd.replace(/\s+/g, " ").slice(0, 300)}`);
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r).length;
console.log(`[launcher] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
