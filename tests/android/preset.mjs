#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// P1 (journal#220): the Samsung Galaxy S26 Ultra preset on Android 16.
//   node tests/android/preset.mjs IMAGE.ext4 OUTDIR
// IMAGE was built with --preset devices/galaxy-s26-ultra.toml, so
// IMAGE.preset.json is beside it and bootAndroid takes the screen, density,
// CPUs and memory from it. One cold boot, then Android's own view of the
// device: the identity (getprop), the version (still the image's, spec
// journal#218), the hardware (nproc, MemTotal, wm), the locale, and what an
// app reads (Build.MODEL as Settings' "About phone" shows it), with frames.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = "."] = process.argv.slice(2);
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[preset] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const a = await bootAndroid({ image });
const p = a.preset?.preset;
try {
	step("the image carries a preset", !!p, p ? `${p.device.id}; warning: ${a.preset.warning ?? "none"}` : `no ${image}.preset.json`);
	await a.waitBoot();
	// Quoted: an unquoted $(...) would collapse "Nov  3" in the build date.
	const prop = async (keys) => Object.fromEntries((await a.sh0(keys.map((k) => `echo "${k}=$(getprop ${k})"`).join("; ")))
		.trim().split("\n").map((l) => l.split("=")).map(([k, ...v]) => [k.trim(), v.join("=").trim()]));
	const want = {
		"ro.product.manufacturer": p.build.manufacturer, "ro.product.brand": p.build.brand, "ro.product.model": p.build.model,
		"ro.product.device": p.build.device, "ro.product.name": p.build.product,
		"ro.product.system.model": p.build.model, "ro.product.vendor.model": p.build.model, "ro.product.product.model": p.build.model,
		"ro.product.system_ext.model": p.build.model, "ro.product.odm.model": p.build.model,
		"ro.soc.manufacturer": p.soc.manufacturer, "ro.soc.model": p.soc.model,
		"ro.build.characteristics": p.build.characteristics, "ro.product.first_api_level": String(p.build.version.first_api_level),
		"dalvik.vm.heapsize": p.runtime.heapsize, "persist.sys.locale": p.locale.locale, "persist.sys.timezone": p.locale.timezone,
	};
	const got = await prop(Object.keys(want));
	const wrong = Object.entries(want).filter(([k, v]) => got[k] !== v).map(([k, v]) => `${k}=${got[k]} (want ${v})`);
	step("the device identity is the preset's", wrong.length === 0, wrong.join("; ") || `${got["ro.product.manufacturer"]} ${got["ro.product.model"]} (${got["ro.product.device"]}), ${got["ro.soc.model"]}`);

	// The phone's software metadata, exact (spec journal#228), and the
	// functional version still the image's.
	const meta = p.build.metadata ?? {};
	const gotMeta = await prop(Object.keys(meta));
	const wrongMeta = Object.entries(meta).filter(([k, v]) => gotMeta[k] !== v).map(([k, v]) => `${k}=${gotMeta[k]} (want ${v})`);
	step(`the ${Object.keys(meta).length} metadata properties are the phone's`, Object.keys(meta).length > 0 && wrongMeta.length === 0,
		wrongMeta.length ? `${wrongMeta.length} wrong: ${wrongMeta.join("; ")}` : `fingerprint ${gotMeta["ro.build.fingerprint"]}`);
	const ver = await prop(["ro.build.version.sdk", "ro.build.version.release"]);
	step("the functional version stays the image's", ver["ro.build.version.sdk"] === a.preset.image.sdk && ver["ro.build.version.release"] === a.preset.image.release,
		`${ver["ro.build.version.release"]} / SDK ${ver["ro.build.version.sdk"]}`);
	// ro.build.type=user must not take root away from the emulator's own tools.
	const id = (await a.sh0("id -u; getprop ro.debuggable")).trim().split(/\s+/);
	step("root shell and ro.debuggable still work with the phone's build type", id[0] === "0" && id[1] === "1", `uid ${id[0]}, ro.debuggable ${id[1]}`);

	const hw = await a.sh0("nproc; grep MemTotal /proc/meminfo | tr -s ' ' | cut -d' ' -f2; wm size | tail -1; wm density | tail -1");
	const [cpus, memKiB, size, dens] = hw.trim().split("\n").map((l) => l.trim());
	const memMiB = Number(memKiB) / 1024;
	step("CPUs, memory, screen and density are the preset's",
		Number(cpus) === p.hardware.cpus && memMiB > p.hardware.memory_mib * 0.85 && memMiB <= p.hardware.memory_mib
			&& size.endsWith(`${p.display.width}x${p.display.height}`) && dens.endsWith(String(p.display.density)),
		`nproc ${cpus}, MemTotal ${memMiB.toFixed(0)} MiB, ${size}, ${dens}`);

	// The launcher, in the preset's language.
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitHome(); // Displayed, or the launcher's icons when a sleep dropped it (journal#301)
	await a.waitDrawn(0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07), { colours: 40, timeoutS: 900, everyS: 2, what: "hotseat" });
	await a.frame(path.join(outDir, "p1-launcher.png"));
	const cfg = await a.sh0("cmd activity get-config | grep -m1 -oE ' [a-z]{2}-r[A-Z]{2}| [a-z]{2}-[A-Z]{2}'");
	step("the system runs in the preset's locale", /ru-?r?RU/.test(cfg), cfg.trim() || "(no locale in the config)");

	// What an app reads: Settings' "About phone" shows Build.MODEL.
	await a.wake();
	await a.sh0("am start -W -a android.settings.DEVICE_INFO_SETTINGS", 900);
	// A uiautomator failure here is this step's failure only: the frame and
	// the P2 checks below still run (journal#254).
	let model = null, why = "not on screen";
	try {
		for (let i = 0; i < 12 && !model; i++) {
			model = a.uiNodes(await a.uiDump()).find((n) => n.text === p.build.model) ?? null;
			if (!model) await new Promise((r) => setTimeout(r, 10000));
		}
	} catch (e) {
		why = String(e);
	}
	await a.frame(path.join(outDir, "p1-about-phone.png"));
	step("Settings' About phone (an app reading Build.MODEL) shows the model", !!model, model ? `"${model.text}" at ${model.x},${model.y}` : why);

	// P2 (journal#247, spec journal#246): the phone's UI defaults, from the
	// image's static overlays, already in place at boot.
	const ui = p.ui;
	if (ui) {
		const ov = await a.sh0(a.androidCmd("cmd overlay list"));
		const on = (pkg) => new RegExp(`\\[x\\]\\s+${pkg.replace(/\./g, "\\.")}\\b`).test(ov);
		const want = ["dev.codefather.androidwasm.preset.framework", "dev.codefather.androidwasm.preset.settings",
			...(ui.navigation === "gestures" ? ["com.android.internal.systemui.navbar.gestural"] : [])];
		const off = want.filter((x) => !on(x));
		step("the preset's overlays are enabled", off.length === 0,
			off.length ? `not enabled: ${off.join(", ")}\n${ov.split("\n").filter((l) => /preset|navbar/.test(l)).join("\n")}` : want.join(", "));
		const s = (await a.sh0(a.androidCmd("cmd uimode night; settings get secure navigation_mode; settings get system screen_off_timeout; " +
			"settings get system accelerometer_rotation; settings get global stay_on_while_plugged_in"))).trim().split("\n").map((l) => l.trim());
		const [night, nav, timeout, rotate, stayOn] = s;
		const wantNight = { dark: "yes", light: "no", auto: "auto" }[ui.night_mode];
		step("night mode is the preset's", night === `Night mode: ${wantNight}`, night);
		step("navigation mode is the preset's", nav === (ui.navigation === "gestures" ? "2" : "0"), `navigation_mode ${nav}`);
		step("Settings' screen timeout and auto-rotate are the preset's",
			timeout === String(ui.screen_off_timeout_ms) && rotate === (ui.auto_rotate ? "1" : "0"), `screen_off_timeout ${timeout}, accelerometer_rotation ${rotate}`);
		// Settings' "Stay awake" stays off as on the phone (journal#252);
		// the 3-minute wake check below is what keeps tests honest.
		step("Settings' stay-awake option is off, as on the phone", stayOn === "0", `stay_on_while_plugged_in ${stayOn}`);
		// The phone's cutout: a top inset of 139 px at 1440 wide (journal#229).
		const cut = await a.sh0("dumpsys window | grep -m1 -oE 'DisplayCutout\\{insets=Rect\\([^)]*\\)'");
		step("the display has the phone's cutout (top inset 139 px)", /Rect\(0, 139 - 0, 0\)/.test(cut), cut.trim() || "no cutout");
		// The dark theme reaches an app: Settings' own background.
		const dark = await a.waitFrame((f) => a.region(f, a.width * 0.1, a.height * 0.75, a.width * 0.8, a.height * 0.1).luma < 80,
			{ timeoutS: 120, everyS: 5, what: "dark Settings" }).catch(() => null);
		await a.frame(path.join(outDir, "p2-about-phone-dark.png"));
		step("an app draws in the dark theme", ui.night_mode !== "dark" || !!dark, dark ? "Settings' background is dark" : "Settings' background is light");
		await a.sh("input keyevent KEYCODE_HOME");
		await new Promise((r) => setTimeout(r, 15000));
		await a.frame(path.join(outDir, "p2-home.png"));
		// The phone's behaviour (journal#258): the screen sleeps after the
		// preset's timeout without input, and a wake-up brings the launcher back.
		await new Promise((r) => setTimeout(r, ui.screen_off_timeout_ms + 20000));
		const asleep = await a.sh0("dumpsys power | grep -m1 -oE 'mWakefulness=[A-Za-z]+'");
		await a.frame(path.join(outDir, "p2-asleep.png"));
		await a.wake();
		await new Promise((r) => setTimeout(r, 3000));
		const back = await a.sh0("dumpsys power | grep -m1 -oE 'mWakefulness=[A-Za-z]+'; dumpsys window | grep -m1 mCurrentFocus");
		step("the screen sleeps after the preset's timeout and wakes to the launcher",
			/Asleep|Dozing/.test(asleep) && /Awake/.test(back) && /launcher3/.test(back),
			`${asleep.trim()} after ${ui.screen_off_timeout_ms / 1000 + 20} s; after wake: ${back.trim().replace(/\s+/g, " ")}`);
	}
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r).length;
console.log(`[preset] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
