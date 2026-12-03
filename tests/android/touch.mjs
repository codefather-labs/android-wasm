#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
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
	// The launcher's first frame, from the event bridge (journal#148).
	await a.waitHome(); // Displayed, or the launcher's icons when a sleep dropped it (journal#301)
	console.log(`[touch] launcher drawn at ${a.elapsed()} s`);
	await a.frame(out("b2-home.png"));

	// The home screen fully drawn before the swipe: the hotseat icons and the
	// dark wallpaper mid-screen. The launcher's Displayed comes earlier, while
	// it still loads and spends ~10 s per input event; a swipe sent then is
	// lost (journal#180).
	const mid = (f) => a.region(f, a.width * 0.3, a.height * 0.45, a.width * 0.4, a.height * 0.1).luma;
	const hot = [0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07)];
	await a.waitFrame((f) => mid(f) < 100 && a.region(f, ...hot).colours >= 40,
		{ timeoutS: 900, everyS: 2, what: "home screen with hotseat icons" });
	console.log(`[touch] home screen drawn at ${a.elapsed()} s`);
	// Drawn is not ready for input: the launcher's window gets input focus
	// later, and InputDispatcher drops touches until then ("Not sending touch
	// gesture to ... QuickstepLauncher because it has config NO_INPUT_CHANNEL",
	// 7 s between the frame and the focus in journal#180's rerun).
	// InputDispatcher's own focus (input_focus "Focus entering"), not
	// WindowManager's mCurrentFocus, which changes first: with only the
	// latter, touches were still dropped as NO_INPUT_CHANNEL (journal#183).
	await a.until("logcat -d -b events | grep input_focus | tail -1", (o) => /Focus entering \S+ com\.android\.launcher3/.test(o),
		{ timeoutS: 600, what: "launcher input focus (InputDispatcher)" });
	console.log(`[touch] launcher has input focus at ${a.elapsed()} s`);

	// Swipe up from the lower part of the screen: the app list, judged by its
	// search field on screen in the view tree ("Search apps", or the preset
	// language's). Not by the frame's light background: a preset's dark theme
	// makes the list dark (spec journal#246). A closed AllApps container is in
	// the tree too, but at size 0x0, so only a field with a size counts.
	await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
	const isSearch = (n) => /^(Search apps|Поиск приложений)$/.test((n.text || n.desc).trim()) && n.w > 0 && n.h > 0;
	// The list and the Settings icon from the same dump: with the preset's
	// 60 s timeout the screen may sleep between two slow dumps, and the
	// launcher closes the app list when it does (journal#281). If the list
	// is gone, swipe again, as a person would; the swipes are counted.
	let list = null, icon = null, labels = [], swipes = 1;
	for (let i = 0; i < 20 && !icon; i++) {
		const nodes = a.uiNodes(await a.uiDump());
		labels = nodes.filter((n) => n.text || n.desc).map((n) => `${n.text || n.desc}@${n.x},${n.y}`);
		const here = nodes.find(isSearch);
		console.log(`[touch] dump ${i + 1} at ${a.elapsed()} s: ${nodes.length} nodes, ${labels.length} labelled, app list ${here ? "open" : "closed"}`);
		if (here) {
			list ??= { ...here, at: a.elapsed(), swipes };
			icon = nodes.find((n) => /^(Settings|Настройки)$/.test(n.text || n.desc) && n.w > 0 && n.y > a.height * 0.1) ?? null;
		} else if (list || i >= 2) {
			await a.swipe(a.width / 2, a.height * 0.9, a.width / 2, a.height * 0.3, 500);
			swipes++;
		}
		if (!icon) await new Promise((r) => setTimeout(r, 10000));
	}
	step("swipe opens the app list", !!list, list ? `search field at ${list.x},${list.y}, ${list.at} s, after ${list.swipes} swipe(s)` : "no app list search field on screen");
	await a.frame(out("b2-apps.png"));
	if (!list) {
		console.log("[touch] input log:\n" + await a.sh0("logcat -d | grep -E 'InputDispatcher|InputReader|ViewRootImpl.*(Motion|drop)' | tail -12"));
		throw new Error("no app list");
	}
	if (!icon) {
		await a.frame(out("b2-apps-noicon.png"));
		throw new Error(`no Settings icon in the app list's view tree; last labels: ${labels.slice(0, 30).join(" | ") || "(none)"}`);
	}
	const sx = icon.x, sy = icon.y;
	console.log(`[touch] Settings icon "${icon.text || icon.desc}" at ${sx},${sy} (${a.elapsed()} s)`);
	await a.frame(out("b2-apps-drawn.png"));
	const m = a.mark();
	await a.tap(sx, sy);
	// Settings on screen, from the event bridge: only events after the tap.
	const shown = await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.settings/.Settings"),
		{ timeoutS: 600, what: "Settings Displayed", after: m }).catch(() => null);
	step("tap opens Settings", !!shown, shown?.msg ?? "no Displayed event for .Settings");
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
