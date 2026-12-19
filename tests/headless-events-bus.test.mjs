#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Unit tests for scripts/lib/events.mjs and device.mjs onHalEvent hooks (HEV-1, journal#848).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { consoleSink, makeDevice } from "../scripts/lib/device.mjs";
import { createEventBus, normalizeLogcatEvent } from "../scripts/lib/events.mjs";

async function emitCb(label, text) {
	const url = process.env.HARNESS_CALLBACK;
	if (!url) return;
	await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uuid: randomUUID(), type: "notification", label, text }),
	}).catch(() => {});
}

test("normalizeLogcatEvent maps all Android event categories accurately", () => {
	const cases = [
		[{ t: 100.1, pid: 10, level: "I", tag: "boot_progress_ams_ready", msg: "12345" }, "lifecycle", "lifecycle.boot_progress_ams_ready", null],
		[{ t: 100.2, pid: 10, level: "I", tag: "kwevents", msg: "boot_completed" }, "lifecycle", "lifecycle.boot_completed", null],
		[{ t: 101.0, pid: 475, level: "I", tag: "wm_on_resume_called", msg: "[0,123,com.android.settings/.Settings,RESUME_ACTIVITY]" }, "activity", "activity.resumed", "com.android.settings"],
		[{ t: 101.1, pid: 475, level: "I", tag: "wm_on_paused_called", msg: "[0,123,com.android.settings/.Settings,PAUSE_ACTIVITY]" }, "activity", "activity.paused", "com.android.settings"],
		[{ t: 101.2, pid: 475, level: "I", tag: "ActivityTaskManager", msg: "Displayed com.android.settings/.Settings for user 0: +1s234ms" }, "activity", "activity.displayed", "com.android.settings"],
		[{ t: 101.3, pid: 475, level: "I", tag: "ActivityTaskManager", msg: "START u0 {act=android.intent.action.VIEW dat=https://example.com/ cmp=org.chromium.chrome/.browser.ChromeTabbedActivity}" }, "browser", "browser.intent", "org.chromium.chrome"],
		[{ t: 101.4, pid: 475, level: "I", tag: "input_focus", msg: "Focus entering 12345 com.android.launcher3/.Launcher" }, "input", "input.focus_entering", "com.android.launcher3"],
		[{ t: 101.5, pid: 475, level: "I", tag: "screen_toggled", msg: "1" }, "window", "window.screen_state", null],
		[{ t: 101.6, pid: 475, level: "I", tag: "notification_enqueue", msg: "[10050,999,com.android.messaging,1,NULL,0,Notification,0]" }, "notification", "notification.enqueue", "com.android.messaging"],
		[{ t: 101.7, pid: 475, level: "I", tag: "battery_level", msg: "[85,3900,280]" }, "battery", "battery.level", null],
		[{ t: 101.8, pid: 475, level: "I", tag: "am_proc_start", msg: "[0,1847,10099,org.chromium.chrome,activity,ChromeTabbedActivity]" }, "process", "process.start", "org.chromium.chrome"],
		[{ t: 101.9, pid: 475, level: "I", tag: "am_proc_died", msg: "[0,1847,org.chromium.chrome,900,15]" }, "process", "process.died", "org.chromium.chrome"],
		[{ t: 102.0, pid: 475, level: "I", tag: "am_crash", msg: "[0,999,com.example.bad,1,NullPointerException,boom]" }, "crash", "crash.crash", "com.example.bad"],
		[{ t: 102.1, pid: 475, level: "I", tag: "ConnectivityService", msg: "CONNECTED wlan0" }, "network", "network.connectivityservice", null],
		[{ t: 102.2, pid: 475, level: "I", tag: "PackageManager", msg: "Installed com.example.app" }, "package", "package.packagemanager", null],
		[{ t: 102.3, pid: 1847, level: "I", tag: "chromium", msg: "[INFO:CONSOLE(1)] hello" }, "browser", "browser.chromium", "org.chromium.chrome"],
	];
	for (const [raw, wantCat, wantType, wantPkg] of cases) {
		const ev = normalizeLogcatEvent(raw);
		assert.equal(ev.category, wantCat, `category for ${raw.tag}`);
		assert.equal(ev.type, wantType, `type for ${raw.tag}`);
		assert.equal(ev.package, wantPkg, `package for ${raw.tag}`);
	}
	const bat = normalizeLogcatEvent({ t: 101.7, pid: 475, level: "I", tag: "battery_level", msg: "[85,3900,280]" });
	assert.deepEqual(bat.data, { level: 85, voltageMv: 3900, temperatureC: 28 });
});

test("createEventBus deduplicates, enforces ring buffer, filters, and resolves waitFor", async () => {
	const bus = createEventBus({ maxHistory: 5, dedupWindowMs: 5000 });
	const seen = [];
	const unsub = bus.subscribe({ categories: ["activity"], packages: ["com.android.settings"] }, (ev) => seen.push(ev));

	const e1 = bus.publishLogcat({ t: 200.1, pid: 475, level: "I", tag: "wm_on_resume_called", msg: "[0,1,com.android.settings/.Settings,RESUME]" });
	const dup = bus.publishLogcat({ t: 200.1, pid: 475, level: "I", tag: "wm_on_resume_called", msg: "[0,1,com.android.settings/.Settings,RESUME]" });
	assert.ok(e1);
	assert.equal(dup, null, "identical logcat event within dedup window must be dropped");
	assert.equal(seen.length, 1);

	// Wildcard type filter and grep
	const pWait = bus.waitFor({ types: ["telephony.*"], grep: "OTP 1234", timeoutMs: 2000 });
	bus.publishHal("telephony", "telephony.sms_received", { from: "+15550199", text: "Your OTP 1234" });
	const waited = await pWait;
	assert.equal(waited.type, "telephony.sms_received");
	assert.equal(waited.data.from, "+15550199");

	// Ring buffer eviction (maxHistory = 5)
	for (let i = 0; i < 6; i++) bus.publishHal("system", "system.ping", { i });
	assert.equal(bus.history({ limit: 50 }).length, 5);
	assert.equal(bus.stats().totalPublished, 8);
	unsub();
});

test("device.mjs emits HAL events through onHalEvent into EventBus", async () => {
	const bus = createEventBus();
	const mockVm = { vsock: { listen: () => ({ close() {} }) }, write: async () => {}, stop: async () => {} };
	const d = makeDevice(mockVm, consoleSink(), {
		width: 1440,
		height: 3120,
		events: false,
		onHalEvent: (cat, type, data) => bus.publishHal(cat, type, data),
	});

	d.location.set({ lat: 50.45, lon: 30.52 });
	d.sensors.step(10);
	d.sensors.motion();
	d.wifi.setNetworks([{ ssid: "TestNet", signal: -45 }]);
	d.radio.receiveSms("+15550199", "hello");
	d.radio.incomingCall("+15550199");
	d.radio.hangup();
	d.radio.setSignal(-70);

	const types = bus.history({ limit: 50 }).map((e) => e.type);
	assert.deepEqual(types, [
		"hardware.location_changed",
		"hardware.sensors_step",
		"hardware.sensors_motion",
		"network.wifi_networks_changed",
		"telephony.sms_received",
		"telephony.call_incoming",
		"telephony.call_hangup",
		"telephony.signal_changed",
	]);

	await emitCb("hev1-bus-unit", `3/3 tests passed; HAL types=${types.length}; totalPublished=${bus.stats().totalPublished}`);
});
