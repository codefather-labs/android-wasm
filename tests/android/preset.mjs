#!/usr/bin/env node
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
	await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith("Displayed com.android.launcher3"), { what: "launcher Displayed" });
	await a.waitDrawn(0, Math.round(a.height * 0.86), a.width, Math.round(a.height * 0.07), { colours: 40, timeoutS: 900, everyS: 2, what: "hotseat" });
	await a.frame(path.join(outDir, "p1-launcher.png"));
	const cfg = await a.sh0("cmd activity get-config | grep -m1 -oE ' [a-z]{2}-r[A-Z]{2}| [a-z]{2}-[A-Z]{2}'");
	step("the system runs in the preset's locale", /ru-?r?RU/.test(cfg), cfg.trim() || "(no locale in the config)");

	// What an app reads: Settings' "About phone" shows Build.MODEL.
	await a.sh0("am start -W -a android.settings.DEVICE_INFO_SETTINGS", 900);
	let model = null;
	for (let i = 0; i < 12 && !model; i++) {
		model = a.uiNodes(await a.uiDump()).find((n) => n.text === p.build.model) ?? null;
		if (!model) await new Promise((r) => setTimeout(r, 10000));
	}
	await a.frame(path.join(outDir, "p1-about-phone.png"));
	step("Settings' About phone (an app reading Build.MODEL) shows the model", !!model, model ? `"${model.text}" at ${model.x},${model.y}` : "not on screen");
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r).length;
console.log(`[preset] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
