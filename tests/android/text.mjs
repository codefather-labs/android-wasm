#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B2 (journal#129), the items still open: a swipe scrolls, and text typed
// on the evdev keyboard lands in Settings' search field.
//   node tests/android/text.mjs WORKDIR OUTDIR      (restores home.kwsnap)
// Restores the home-screen snapshot (journal#171) on a fresh copy of its
// disk. In Settings, a host touch swipe must change the visible list items
// (uiautomator, run through androidCmd(): a Java tool, journal#199). Then
// Settings search (SettingsIntelligence) opens, "wifi" is typed key by key
// on the host's evdev keyboard, and the search field must hold it; frames of
// both are kept.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [work, outDir = "."] = process.argv.slice(2);
const disk = path.join(work, "snap.ext4"), pristine = path.join(work, "snap-pristine.ext4");
execFileSync("cp", ["--reflink=auto", "-p", pristine, disk]);
execFileSync("cp", ["-p", `${pristine}.kwsnap`, `${disk}.kwsnap`]);
const a = await bootAndroid({ image: disk, restore: path.join(work, "home.kwsnap"), persist: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[text] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
// The screen's view tree from uiautomator, retried: a dump can come back
// empty (journal#211), and an empty tree must not count as a screen.
const uiXml = async () => {
	let xml = "", err = "";
	for (let i = 0; i < 20; i++) {
		const o = await a.sh0(a.androidCmd("uiautomator dump /data/local/tmp/ui.xml 2>&1; echo XML; cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml"), 600);
		err = o.slice(0, o.indexOf("XML")).trim();
		xml = o.slice(o.indexOf("XML") + 3);
		if (/<node /.test(xml)) return xml;
		await sleep(10000);
	}
	throw new Error(`uiautomator gave no view tree: ${err.slice(0, 200)}`);
};
const uiTexts = async () =>
	[...(await uiXml()).matchAll(/<node [^>]*?text="([^"]*)"[^>]*?class="([^"]*)"/g)].map((m) => ({ text: m[1], cls: m[2] }));
// InputDispatcher's focus on a window of `pkg` (journal#183).
const focused = (pkg) => a.until("logcat -d -b events | grep input_focus | tail -1",
	(o) => new RegExp(`Focus entering \\S+ ${pkg.replace(/\./g, "\\.")}`).test(o), { timeoutS: 600, what: `${pkg} input focus` });
try {
	console.log(`[text] keyboard open: ${a.vm.evdev.keyboardOpen}, touch open: ${a.vm.evdev.touchOpen}`);
	const kb = await a.sh0("dumpsys input | grep -E '^ +[0-9]+: |Classes:|KeyboardType' | head -30");
	console.log(`[text] Android's input devices:\n${kb}`);
	step("Android has an alphabetic hardware keyboard (ALPHAKEY)", /ALPHAKEY/.test(kb),
		(kb.split("\n").find((l) => /ALPHAKEY/.test(l)) ?? "none").trim());

	// 1. A swipe scrolls Settings' list.
	await a.sh0("am start -W -n com.android.settings/.Settings", 900);
	await focused("com.android.settings");
	await sleep(5000);
	const before = (await uiTexts()).map((n) => n.text).filter(Boolean);
	await a.swipe(a.width / 2, a.height * 0.8, a.width / 2, a.height * 0.3, 600, 12);
	await sleep(8000);
	const after = (await uiTexts()).map((n) => n.text).filter(Boolean);
	const gone = before.filter((t) => !after.includes(t)), came = after.filter((t) => !before.includes(t));
	step("a touch swipe scrolls Settings' list", came.length > 0 && gone.length > 0,
		`left the screen: ${gone.slice(0, 4).join(", ")}; came in: ${came.slice(0, 4).join(", ")}`);
	await a.frame(path.join(outDir, "b2-scrolled.png"));

	// 2. Text from the evdev keyboard lands in Settings search.
	const act = (await a.sh0("cmd package query-activities --brief -a com.android.settings.action.SETTINGS_SEARCH | tail -1")).trim();
	step("Settings search activity found", /\//.test(act), act);
	await a.sh0(`am start -W -a com.android.settings.action.SETTINGS_SEARCH`, 900);
	await focused(act.split("/")[0]);
	await sleep(5000);
	await a.typeText("wifi");
	// The node holding the typed text, and its class: SearchView's field is
	// an EditText subclass (AutoCompleteTextView), not EditText itself.
	let field = null;
	for (let i = 0; i < 12 && field === null; i++) {
		field = (await uiTexts()).find((n) => n.text === "wifi")?.cls ?? null;
		if (field === null) await sleep(10000);
	}
	step("text typed on the evdev keyboard lands in the search field", /EditText|AutoCompleteTextView/.test(field ?? ""),
		field ? `a ${field} holds "wifi"` : "no node holds \"wifi\"");
	await sleep(5000);
	await a.frame(path.join(outDir, "b2-search-wifi.png"));
	const results2 = (await uiTexts()).map((n) => n.text).filter((t) => /wi.?fi/i.test(t));
	console.log(`[text] search results mentioning Wi-Fi: ${results2.slice(0, 5).join(" | ")}`);
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r).length;
console.log(`[text] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
