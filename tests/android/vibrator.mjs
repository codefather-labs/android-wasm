#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-V2 (journal#773, #775, docs/HARDWARE.md): Virtual Vibrator HAL (hal/kwvibrator,
// AIDL IVibrator V3 over vsock port 7078) and extended Step/Motion/Uncalibrated
// Sensors (hal/kwsensors, port 7075).
//   node tests/android/vibrator.mjs IMAGE.ext4 OUT
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: vibrator.mjs IMAGE.ext4 OUT"); process.exit(2); }
mkdirSync(out, { recursive: true });

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[vibrator] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sdk = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
const devices = { bluetooth: mockBluetooth(sdk).option };
const a = await bootAndroid({ image, devices, consoleLog: path.join(out, "vibrator-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });

try {
	await a.waitBoot();
	console.log(`[vibrator] boot_completed after ${a.elapsed().toFixed(0)} s`);
	await sleep(20000);

	// 1. Vibrator HAL service running, discovered by VibratorManagerService, and connected over vsock.
	const vibSvc = await a.sh0("getprop init.svc.vendor.vibrator-kwvibrator; logcat -d -s kwvibrator:V 2>/dev/null | tail -6", 60);
	const vibDump = await a.sh0("dumpsys vibrator_manager 2>/dev/null", 120);
	writeFileSync(path.join(out, "vibrator-dumpsys.txt"), vibDump);
	let vibState = await router.call("vibrator.get");
	for (let i = 0; i < 10 && !vibState.connected; i++) { await sleep(2000); vibState = await router.call("vibrator.get"); }
	const hasVibId = /Vibrator\s*\(id=0\)/.test(vibDump) && /vibratorInfoLoadSuccessful\s*=\s*true/.test(vibDump);
	const hasAmpCap = /AMPLITUDE_CONTROL/i.test(vibDump) && /CLICK/.test(vibDump);
	step("Vibrator HAL (kwvibrator) is running, discovered by VibratorManagerService, and connected over vsock",
		/running/.test(vibSvc) && hasVibId && hasAmpCap && vibState.connected,
		{ running: /running/.test(vibSvc), hasVibId, hasAmpCap, connected: vibState.connected, log: vibSvc.trim().split("\n").slice(-3).join(" | ") });

	// 2. Trigger oneshot vibration via cmd vibrator_manager and verify host receives on/amp events over vsock.
	await router.call("vibrator.clear");
	const vOut1 = await a.sh0("cmd vibrator_manager synced -d hwv2-oneshot oneshot -a 200 150 2>&1", 60);
	let afterOn = await router.call("vibrator.get");
	for (let i = 0; i < 10 && !afterOn.history.some((e) => e.type === "on"); i++) {
		await sleep(1000);
		afterOn = await router.call("vibrator.get");
	}
	const onEv = afterOn.history.find((e) => e.type === "on");
	step("oneshot vibration reaches host over vsock (on + amplitude)",
		!!onEv && onEv.durationMs >= 100 && afterOn.count > 0,
		{ cmd: vOut1.trim(), count: afterOn.count, onEv, history: afterOn.history.slice(-5) });

	// 3. Trigger predefined haptic effect (CLICK = 0) and verify effect event arrives over vsock, then vibrator.clear works.
	await router.call("vibrator.clear");
	const vOut2 = await a.sh0("cmd vibrator_manager synced -d hwv2-effect prebaked 0 2>&1", 60);
	let afterEff = await router.call("vibrator.get");
	for (let i = 0; i < 10 && !afterEff.history.some((e) => e.type === "effect"); i++) {
		await sleep(1000);
		afterEff = await router.call("vibrator.get");
	}
	const effEv = afterEff.history.find((e) => e.type === "effect");
	const cleared = await router.call("vibrator.clear");
	step("predefined haptic effect (CLICK) reaches host over vsock and vibrator.clear resets state",
		!!effEv && effEv.effectId === 0 && effEv.durationMs > 0 && cleared.count === 0 && cleared.history.length === 0,
		{ cmd: vOut2.trim(), effEv, clearedCount: cleared.count });

	// 4. Extended sensors in dumpsys sensorservice + pm list features.
	const sensDump = await a.sh0("dumpsys sensorservice 2>/dev/null", 120);
	writeFileSync(path.join(out, "sensors-dumpsys.txt"), sensDump);
	const expectedSensors = [
		"kwsensors Accelerometer",
		"kwsensors Gyroscope",
		"kwsensors Magnetometer",
		"kwsensors Light",
		"kwsensors Proximity",
		"kwsensors Barometer",
		"kwsensors Step Counter",
		"kwsensors Step Detector",
		"kwsensors Significant Motion",
		"kwsensors Gyroscope Uncalibrated",
		"kwsensors Magnetometer Uncalibrated",
	];
	const missingSensors = expectedSensors.filter((n) => !sensDump.includes(n));
	const features = await a.sh0("pm list features 2>/dev/null", 60);
	writeFileSync(path.join(out, "features.txt"), features);
	const hasStepCounterFeat = features.includes("feature:android.hardware.sensor.stepcounter");
	const hasStepDetectorFeat = features.includes("feature:android.hardware.sensor.stepdetector");
	step("dumpsys sensorservice lists all 11 kwsensors HAL sensors and pm list features exposes stepcounter + stepdetector",
		missingSensors.length === 0 && hasStepCounterFeat && hasStepDetectorFeat,
		{ present: expectedSensors.length - missingSensors.length, missingSensors, hasStepCounterFeat, hasStepDetectorFeat });

	// 5. Router sensors.list, sensors.step, and sensors.motion.
	const listRes = await router.call("sensors.list");
	const stepRes = await router.call("sensors.step", { count: 10 });
	const motionRes = await router.call("sensors.motion");
	step("sensors.list reports 11 sensors and sensors.step / sensors.motion drive connected HAL",
		listRes.sensors.length === 11 && stepRes.connected && stepRes.steps === 10 && motionRes.connected,
		{ listed: listRes.sensors.length, steps: stepRes.steps, connected: stepRes.connected });

	// 6. Zero crashes.
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -100", 120);
	writeFileSync(path.join(out, "vibrator-crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[vibrator] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
