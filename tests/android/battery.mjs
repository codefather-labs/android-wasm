#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-3b (journal#615, docs/HARDWARE.md): the virtual battery, through the same
// router methods the page publishes (battery.get, battery.set). A cold boot of
// IMAGE on a kernel with CONFIG_TEST_POWER (UNKERNEL selects the checkout):
//   node tests/android/battery.mjs IMAGE.ext4 OUT
// Checks: the boot state (present, 80 %, no charger), low battery (15 %), AC
// and USB charging, health, and a frame of the status bar with the battery.
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: battery.mjs IMAGE.ext4 OUT"); process.exit(2); }
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[battery] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + JSON.stringify(detail) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The page's default Bluetooth controller (mock devices) is attached, as on
// the site: an image with hal/kwbt and no controller crash-loops Android's
// Bluetooth (journal#658), which is not what this test is about.
const bt = mockBluetooth(await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts")));
const a = await bootAndroid({ image, devices: { bluetooth: bt.option }, consoleLog: path.join(out, "battery-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });
try {
	await a.waitBoot();
	console.log(`[battery] boot_completed after ${a.elapsed().toFixed(0)} s`);
	await sleep(30000);
	const d = router.describe().find?.((m) => m.name === "battery.set") ?? JSON.stringify(router.describe()).includes("battery.set");
	step("describe() lists battery.get and battery.set", !!d);
	let s = await router.call("battery.get");
	step("at boot: a battery is present, 80 %, 3850 mV, 28 °C, no charger, discharging", s.present === true && s.level === 80 && s.voltageMv === 3850 && s.temperatureC === 28 && s.plugged === "none" && s.status === "discharging", s);
	s = await router.call("battery.set", { level: 15 });
	step("battery.set level 15: Android reports 15 %", s.level === 15, s);
	const low = await a.sh0("dumpsys battery | grep -E 'level|status'; cmd battery get level 2>&1; dumpsys batterymanager 2>/dev/null | head -3");
	writeFileSync(path.join(out, "battery-low.txt"), low);
	s = await router.call("battery.set", { plugged: "ac" });
	step("plugged ac: AC powered, charging", s.plugged === "ac" && s.status === "charging", s);
	s = await router.call("battery.set", { plugged: "usb", level: 55 });
	step("plugged usb at 55 %: USB powered, charging", s.plugged === "usb" && s.status === "charging" && s.level === 55, s);
	s = await router.call("battery.set", { plugged: "none", health: "overheat", temperatureC: 45 });
	const dumpTemp = (await a.sh0("dumpsys battery | grep -E 'temperature:'")).trim();
	step("unplugged, overheat, 45 °C: discharging, health overheat, dumpsys temperature 450", s.plugged === "none" && s.status === "discharging" && s.health === "overheat" && s.temperatureC === 45 && /temperature:\s*450\b/.test(dumpTemp), { ...s, dumpTemp });
	s = await router.call("battery.set", { health: "good", level: 80, temperatureC: 28 });
	const bad = await router.call("battery.set", { level: 150 });
	step("a level out of range is refused by the schema", !!bad?.error, bad);
	// The status bar with the battery (the screen awake, the notification shade open a little).
	await a.wake?.();
	await a.frame(path.join(out, "battery-statusbar.png"));
	step("a frame of the screen was saved", true);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).trim());
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 500));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[battery] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
