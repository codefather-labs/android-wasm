#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-R2 (journal#689, #687, docs/HARDWARE.md): Android's Mobile network /
// Virtual Telephony over hal/kwradio (7 AIDL V4 services) + vsock 7077.
//   node tests/android/radio.mjs IMAGE.ext4 OUT
// With RESTORE=SNAP.kwsnap it resumes that snapshot instead.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: radio.mjs IMAGE.ext4 OUT"); process.exit(2); }
mkdirSync(out, { recursive: true });
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[radio] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const restoring = !!process.env.RESTORE;

const sdk = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
const devices = {
	bluetooth: mockBluetooth(sdk).option,
	...(restoring ? { sound: { onChunk() {} }, soundIn: { read(b) { b.fill(0); return b.length; } } } : {}),
};
const a = await bootAndroid({ image, restore: process.env.RESTORE || undefined, persist: restoring, devices, consoleLog: path.join(out, "radio-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });

const poll = async (fn, pred, tries = 15, delayMs = 2000) => {
	let last;
	for (let i = 0; i < tries; i++) {
		last = await fn();
		if (pred(last)) return last;
		await sleep(delayMs);
	}
	return last;
};

try {
	if (restoring) await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 600, what: "the restored console" });
	else await a.waitBoot();
	console.log(`[radio] ${restoring ? "restored, console answers" : "boot_completed"} after ${a.elapsed().toFixed(0)} s`);
	await sleep(15000);
	// On restore, hal/kwbt intentionally exits and restarts on hci1, which logs a
	// one-time Bluetooth HAL abort; clear crash buffer after settle.
	if (restoring) await a.sh0("logcat -b crash -c", 60);

	// Wait for hal/kwradio to connect to vsock 7077 (especially after restore, reconnects every 2 s).
	const r0 = await poll(() => router.call("radio.get"), (r) => r.connected && r.android?.simState === "READY" && r.android?.serviceState === "IN_SERVICE", 20, 2000);

	// 1. All 7 radio AIDL services running + SIM READY, IN_SERVICE, Android-Wasm (310260), vsock connected.
	const svc = await a.sh0(
		"echo svc=$(getprop init.svc.vendor.radio-kwradio); " +
		"for s in config.IRadioConfig/default modem.IRadioModem/slot1 sim.IRadioSim/slot1 " +
		"network.IRadioNetwork/slot1 data.IRadioData/slot1 messaging.IRadioMessaging/slot1 voice.IRadioVoice/slot1; do " +
		"service check android.hardware.radio.$s; done", 60);
	const allFound = /svc=running/.test(svc) && (svc.match(/: found/g)?.length ?? 0) === 7;
	const reg0 = await a.sh0("dumpsys telephony.registry 2>/dev/null | head -120", 60);
	writeFileSync(path.join(out, "telephony-0.txt"), reg0);
	const s1Ok = allFound && r0.connected && r0.android?.simState === "READY" && r0.android?.serviceState === "IN_SERVICE" &&
		(r0.android?.operatorAlpha === "Android-Wasm" || reg0.includes("Android-Wasm")) &&
		(r0.android?.operatorNumeric === "310260" || reg0.includes("310260"));
	step("all 7 radio AIDL services running, vsock 7077 connected, SIM READY, IN_SERVICE, Android-Wasm (310260)", s1Ok,
		{ allFound, connected: r0.connected, android: r0.android });

	// 2. signal.set updates RSSI/RSRP in dumpsys telephony.registry.
	await router.call("signal.set", { rsrpDbm: -62 });
	const rSig = await poll(() => router.call("radio.get"), (r) => r.android?.rsrp === -62, 15, 2000);
	step("signal.set updates RSRP in dumpsys telephony.registry", rSig.android?.rsrp === -62,
		{ target: -62, got: rSig.android?.rsrp });

	// Screenshot of Settings -> Network & internet showing SIMs + cellular signal bars (before sim.remove modal).
	await a.sh0("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am start -W -a android.settings.WIRELESS_SETTINGS >/dev/null 2>&1", 180);
	await sleep(5000);
	await a.frame(path.join(out, "radio-settings.png"));

	if (!restoring) {
		// 3. sim.remove -> SIM ABSENT; sim.insert with custom operator -> SIM READY with new operator.
		await router.call("sim.remove");
		const rAbs = await poll(() => router.call("radio.get"), (r) => r.android?.simState === "ABSENT", 20, 2000);
		await router.call("sim.insert", { operator: "LabTel", mcc: "262", mnc: "01", number: "+491510001234" });
		const rIns = await poll(() => router.call("radio.get"),
			(r) => r.android?.simState === "READY" && r.android?.serviceState === "IN_SERVICE" && r.android?.operatorNumeric === "26201",
			25, 2000);
		const regIns = await a.sh0("dumpsys telephony.registry 2>/dev/null | grep -E 'mServiceState=' | head -4", 60);
		const simOk = rAbs.android?.simState === "ABSENT" && rIns.android?.simState === "READY" &&
			rIns.android?.operatorNumeric === "26201" && (rIns.android?.operatorAlpha === "LabTel" || regIns.includes("LabTel"));
		step("sim.remove -> ABSENT, sim.insert(LabTel 26201) -> READY + new operator", simOk,
			{ afterRemove: rAbs.android?.simState, afterInsert: rIns.android });

		// Restore default Android-Wasm SIM for screenshot and clean state.
		await router.call("sim.insert", { operator: "Android-Wasm", mcc: "310", mnc: "260", number: "+15550100" });
		await poll(() => router.call("radio.get"),
			(r) => r.android?.simState === "READY" && r.android?.operatorNumeric === "310260", 20, 2000);

		// Also verify data.set & sms.sent endpoints.
		const dOff = await router.call("data.set", { enabled: false });
		const dOn = await router.call("data.set", { enabled: true });
		const sent0 = await router.call("sms.sent");
		step("data.set and sms.sent router methods work", dOff.dataEnabled === false && dOn.dataEnabled === true && Array.isArray(sent0.messages),
			{ dataOff: dOff.dataEnabled, dataOn: dOn.dataEnabled, sentCount: sent0.messages?.length });
	}

	// 4. sms.receive injects real SMS -> decoded by GsmInboundSmsHandler into TelephonyProvider (content://sms/raw) and broadcast via SMS_RECEIVED.
	// Note: AOSP redroid ships without a default SMS app (Messaging.apk), so InboundSmsHandler stores the decoded PDU in content://sms/raw and broadcasts SMS_DELIVER/SMS_RECEIVED rather than inserting into content://sms/inbox.
	const smsText = restoring ? "Restore SMS from kwradio" : "Hello from kwradio";
	await a.sh0("logcat -b radio -c", 60);
	await router.call("sms.receive", { from: "+15550199", text: smsText });
	const smsRaw = await poll(
		() => a.sh0(a.androidCmd("content query --uri content://sms/raw --projection address:message_body 2>&1"), 60),
		(o) => o.includes(smsText), 15, 2000);
	const smsRadioLog = await a.sh0("logcat -b radio -d 2>/dev/null | grep -E 'SMS_ACKNOWLEDGE|SMS_RECEIVED|UNSOL_RESPONSE_NEW_SMS' | tail -10", 60);
	writeFileSync(path.join(out, "sms-raw.txt"), smsRaw + "\n---RADIO---\n" + smsRadioLog);
	const smsOk = smsRaw.includes(smsText) && smsRaw.includes("+15550199") &&
		smsRadioLog.includes("SMS_ACKNOWLEDGE success = true") && smsRadioLog.includes("SMS_RECEIVED");
	step("sms.receive injects real SMS decoded by TelephonyProvider and broadcast via SMS_RECEIVED", smsOk,
		smsRaw.trim().split("\n").filter((l) => l.includes(smsText)).slice(0, 2).join(" | "));

	// 5. call.incoming -> RINGING -> answer -> OFFHOOK/ACTIVE -> call.hangup -> IDLE.
	await router.call("call.incoming", { from: "+15550188" });
	const rRing = await poll(async () => {
		const r = await router.call("radio.get");
		const tc = await a.sh0("dumpsys telecom 2>/dev/null | grep -E 'state=|RINGING|ACTIVE|DISCONNECTED' | head -10", 60);
		return { callState: r.android?.callState, tc };
	}, (x) => x.callState === 1 || /RINGING/.test(x.tc), 15, 2000);
	writeFileSync(path.join(out, "telecom-ringing.txt"), rRing.tc);

	// Answer the ringing call.
	await a.sh0("input keyevent KEYCODE_CALL 2>/dev/null || true", 60);
	let rAns = await poll(async () => {
		const r = await router.call("radio.get");
		const tc = await a.sh0("dumpsys telecom 2>/dev/null | grep -E 'state=|RINGING|ACTIVE|DISCONNECTED' | head -10", 60);
		return { callState: r.android?.callState, tc };
	}, (x) => x.callState === 2 || /ACTIVE/.test(x.tc), 8, 2000);
	if (rAns.callState !== 2 && !/ACTIVE/.test(rAns.tc)) {
		await a.sh0("input keyevent KEYCODE_HEADSETHOOK 2>/dev/null || true", 60);
		rAns = await poll(async () => {
			const r = await router.call("radio.get");
			const tc = await a.sh0("dumpsys telecom 2>/dev/null | grep -E 'state=|RINGING|ACTIVE|DISCONNECTED' | head -10", 60);
			return { callState: r.android?.callState, tc };
		}, (x) => x.callState === 2 || /ACTIVE/.test(x.tc), 8, 2000);
	}
	writeFileSync(path.join(out, "telecom-active.txt"), rAns.tc);

	// Hang up.
	await router.call("call.hangup");
	const rIdle = await poll(() => router.call("radio.get"), (r) => r.android?.callState === 0, 15, 2000);
	const callOk = (rRing.callState === 1 || /RINGING/.test(rRing.tc)) &&
		(rAns.callState === 2 || /ACTIVE/.test(rAns.tc)) &&
		rIdle.android?.callState === 0;
	step("call.incoming -> RINGING -> answered/ACTIVE -> call.hangup -> IDLE", callOk,
		{ ringing: rRing.callState, answered: rAns.callState, idle: rIdle.android?.callState });

	// 6. 0 crashes in logcat -b crash.
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -100", 120);
	writeFileSync(path.join(out, "radio-crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[radio] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
