#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-S1 (journal#669, #668, docs/HARDWARE.md): Android's sensors from the page's
// mock. A cold boot of IMAGE (one carrying hal/kwsensors) on UNKERNEL; through
// the router (as the page) sensors.set / sensors.rotate; in the guest, the test
// app kwsens (tests/apps/kwsens) reads them as an app would.
//   node tests/android/sensors.mjs IMAGE.ext4 OUT
// With RESTORE=SNAP.kwsnap it resumes that snapshot instead (IMAGE: a cp -p copy
// of its disk with the .kwsnap sidecar, as tests/android/bluetooth.mjs).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: sensors.mjs IMAGE.ext4 OUT"); process.exit(2); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[sensors] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const restoring = !!process.env.RESTORE;

// The page's default devices (as the site): the Bluetooth mock, and for a restore the sound card it was saved with.
const sdk = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
const devices = { bluetooth: mockBluetooth(sdk).option, ...(restoring ? { sound: { onChunk() {} }, soundIn: { read(b) { b.fill(0); return b.length; } } } : {}) };
const a = await bootAndroid({ image, restore: process.env.RESTORE || undefined, persist: restoring, devices, consoleLog: path.join(out, "sensors-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });
const uptimeMs = async () => Math.round(parseFloat(await a.sh0("cat /proc/uptime", 60)) * 1000);
/** Runs kwsens for `secs`; `during` runs once it has started; its log lines. */
const kwsens = async (secs, during) => {
	await a.sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am force-stop dev.codefather.kwsens; logcat -c", 60);
	await a.sh0(`am start -W -n dev.codefather.kwsens/.Main --ei secs ${secs} >/dev/null 2>&1`, 300);
	let log = "";
	for (let i = 0; i < 20 && !/kwsens: accel /.test(log); i++) { await sleep(2000); log = await a.sh0("logcat -d -s kwsens:I 2>/dev/null", 60); }
	const extra = during ? await during() : undefined;
	for (let i = 0; i < 80 && !/kwsens: done/.test(log); i++) { await sleep(3000); log = await a.sh0("logcat -d -s kwsens:I 2>/dev/null", 60); }
	return { log, extra };
};
const cpuTicks = async (pid) => { const f = (await a.sh0(`cat /proc/${pid}/stat`, 60)).split(") ")[1]?.split(" ") ?? []; return Number(f[11]) + Number(f[12]); };
try {
	if (restoring) await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 600, what: "the restored console" });
	else await a.waitBoot();
	console.log(`[sensors] ${restoring ? "restored, console answers" : "boot_completed"} after ${a.elapsed().toFixed(0)} s`);
	await sleep(30000);
	const svc = await a.sh0("getprop init.svc.vendor.sensors-kwsensors; logcat -d -s kwsensors:V 2>/dev/null | tail -6");
	const ds = await a.sh0("dumpsys sensorservice 2>/dev/null", 120);
	writeFileSync(path.join(out, "sensors-dumpsys.txt"), ds);
	const ours = [...ds.matchAll(/kwsensors (\w+)\s*\|\s*android-wasm/g)].map((m) => m[1]);
	const fused = ["Rotation Vector", "Gravity", "Linear Acceleration", "Orientation"].filter((n) => ds.includes(n));
	step("Android's sensor service lists the HAL's 6 sensors and fuses its own from them", /running/.test(svc) && new Set(ours).size >= 6 && fused.includes("Rotation Vector") && fused.includes("Gravity"),
		{ hal: [...new Set(ours)], fused, svc: svc.trim().split("\n").slice(-3).join(" | ") });
	await router.call("apps.install", { apk: readFileSync(path.join(repo, "vendor/build/apps/kwsens.apk")).toString("base64") });
	const accelOf = (log) => [...log.matchAll(/accel (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) at (\d+)/g)].map((m) => ({ x: +m[1], y: +m[2], z: +m[3], t: +m[4] }));
	// 2-4: the default, a set value and a light change, seen by the app.
	const r1 = await kwsens(180, async () => {
		await sleep(3000);
		await router.call("sensors.set", { accel: [3, 4, 8] });
		const u = await uptimeMs();
		await sleep(3000);
		await router.call("sensors.set", { light: 1000 });
		return { setAt: u };
	});
	writeFileSync(path.join(out, "kwsens-1.txt"), r1.log);
	const acc = accelOf(r1.log);
	const first = acc[0];
	step("an app reads the default accelerometer: upright, (0, 9.81, 0)", !!first && Math.abs(first.x) < 0.05 && Math.abs(first.y - 9.80665) < 0.05 && Math.abs(first.z) < 0.05, first);
	const moved = acc.find((v) => Math.abs(v.x - 3) < 0.01 && Math.abs(v.y - 4) < 0.01 && Math.abs(v.z - 8) < 0.01);
	step("sensors.set accel reaches the app within 1 s of guest time", !!moved && moved.t - r1.extra.setAt < 1000, { moved, setSeenAt: r1.extra.setAt, deltaMs: moved ? moved.t - r1.extra.setAt : null });
	step("sensors.set light reaches the app as an on-change event", /light 1000\.0/.test(r1.log), (r1.log.match(/light .*/g) ?? []).join(" | "));
	step("the fused rotation vector reaches the app", /rotvec /.test(r1.log), r1.log.match(/rotvec .*/)?.[0] ?? "none");
	await router.call("sensors.set", { accel: [0, 9.80665, 0], light: 250 });
	// 5: auto-rotate. Settings turns with the phone (the launcher stays portrait).
	const rotation = async () => (await a.sh0("dumpsys window displays 2>/dev/null | grep -m1 -oE 'mRotation=[0-9]|mCurrentRotation=[A-Z_0-9]+'", 60)).trim();
	await a.sh0("settings put system accelerometer_rotation 1; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am start -W -a android.settings.SETTINGS >/dev/null 2>&1", 300);
	await sleep(5000);
	const r0 = await rotation();
	await router.call("sensors.rotate", { pose: "landscape" });
	let rl = r0;
	for (let i = 0; i < 20 && !/mRotation=[13]|ROTATION_(90|270)/.test(rl); i++) { await sleep(2000); rl = await rotation(); }
	await router.call("sensors.rotate", { pose: "portrait" });
	let rp = rl;
	for (let i = 0; i < 20 && !/mRotation=0|ROTATION_0/.test(rp); i++) { await sleep(2000); rp = await rotation(); }
	step("auto-rotate: sensors.rotate landscape turns the screen, portrait turns it back", /mRotation=[13]|ROTATION_(90|270)/.test(rl) && /mRotation=0|ROTATION_0/.test(rp), { before: r0, landscape: rl, portrait: rp });
	// The HAL's CPU: with the screen off no sensor is active, so it must not run.
	const pid = (await a.sh0("pidof android.hardware.sensors-service.kwsensors", 60)).trim();
	const t0 = await cpuTicks(pid); await sleep(30000); const onTicks = (await cpuTicks(pid)) - t0;
	await a.sh0("input keyevent KEYCODE_SLEEP", 60); await sleep(15000);
	const t1 = await cpuTicks(pid); await sleep(60000); const offTicks = (await cpuTicks(pid)) - t1;
	await a.sh0("input keyevent KEYCODE_WAKEUP", 60);
	step("with the screen off (no sensor active) the HAL uses no CPU", offTicks <= 2, { pid, ticksIn60sOff: offTicks, ticksIn30sOn: onTicks, note: "on: auto-rotate keeps the accelerometer active" });
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -100", 120);
	writeFileSync(path.join(out, "sensors-crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN); // the console may wrap the echo: take the number line
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[sensors] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
