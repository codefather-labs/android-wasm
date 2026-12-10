#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-BT (journal#629, docs/HARDWARE.md): Android's Bluetooth over hci0 with the
// page's mock devices nearby. A cold boot of IMAGE (one carrying hal/kwbt) on
// UNKERNEL with unkernel's emulated BLE controller (scripts/lib/bt-mock.mjs);
// the test app kwble (tests/apps/kwble) scans and reads a battery over GATT as
// an app would; bt.devices.add brings a new device in range.
//   node tests/android/bluetooth.mjs IMAGE.ext4 OUT
// With RESTORE=SNAP.kwsnap it resumes that snapshot (IMAGE is its disk) instead
// of a cold boot: the restored kernel drops its hci0 and gets the controller
// again, and Android's Bluetooth must come back on it (journal#626). The
// restore also gets a sound card, as snapshot-save.mjs saves with one. A
// file disk resumes only writable, with its .kwsnap sidecar and its mtime
// (tests/android/snapshot.mjs), so give IMAGE as a copy (cp -p) of the
// snapshot's disk and its sidecar: the run writes to it.
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: bluetooth.mjs IMAGE.ext4 OUT"); process.exit(2); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[bt] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sdk = await import(path.join(unk, "js/core/index.ts"));
const bt = mockBluetooth(sdk);
const a = await bootAndroid({ image, restore: process.env.RESTORE || undefined, persist: !!process.env.RESTORE, devices: { bluetooth: bt.option, ...(process.env.RESTORE ? { sound: { onChunk() {} }, soundIn: { read(b) { b.fill(0); return b.length; } } } : {}) }, consoleLog: path.join(out, "bt-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset, bluetooth: bt });
const kwble = async (extra = "") => {
	await a.sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am force-stop dev.codefather.kwble; logcat -c", 60);
	await a.sh0(`am start -W -n dev.codefather.kwble/.Main ${extra} >/dev/null 2>&1`, 300);
	let log = "";
	for (let i = 0; i < 80 && !/kwble: (done|timeout|not found)/.test(log); i++) { await sleep(3000); log = await a.sh0("logcat -d -s kwble:I 2>/dev/null", 60); }
	return log;
};
try {
	// A restored machine is already booted, and its console prints no new
	// prompt for waitBoot() to see (scripts/lib/device.mjs).
	if (process.env.RESTORE) await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 600, what: "the restored console" });
	else await a.waitBoot();
	console.log(`[bt] ${process.env.RESTORE ? "restored, console answers" : "boot_completed"} after ${a.elapsed().toFixed(0)} s`);
	await sleep(30000);
	// Android turns Bluetooth on after boot; on a slow guest that takes a while.
	let state = "";
	for (let i = 0; i < 30 && !/state: ON/.test(state); i++) { state = await a.sh0("dumpsys bluetooth_manager 2>/dev/null | grep -E '^  state:'", 60); if (!/state: ON/.test(state)) await sleep(10000); }
	console.log(`[bt] state after waiting: ${state.trim()}`);
	const svc = await a.sh0("getprop init.svc.vendor.bluetooth-kwbt; service list 2>/dev/null | grep -i 'bluetooth.IBluetoothHci'; logcat -d -s kwbt:V 2>/dev/null | tail -8; dumpsys bluetooth_manager 2>/dev/null | grep -E '^  (enabled|state|name|address):'");
	writeFileSync(path.join(out, "bt-service.txt"), svc);
	step("the Bluetooth HAL runs over hci0 and Android's Bluetooth is on", /running/.test(svc) && /IBluetoothHci\/default/.test(svc) && /kwbt\s*: (initialized|hci0 bound)/.test(svc) && /state: ON/.test(svc), svc.trim().split("\n").join(" | "));
	await router.call("apps.install", { apk: readFileSync(path.join(repo, "vendor/build/apps/kwble.apk")).toString("base64") });
	await a.sh0("pm grant dev.codefather.kwble android.permission.BLUETOOTH_SCAN; pm grant dev.codefather.kwble android.permission.BLUETOOTH_CONNECT", 120);
	const log1 = await kwble();
	writeFileSync(path.join(out, "bt-kwble-1.txt"), log1);
	const found = [...log1.matchAll(/found (.+) (-?\d+)\s*$/gm)].map((m) => m[1]);
	step("an app's BLE scan finds the mock devices", ["Smart Watch", "Wireless Earbuds", "BLE Beacon"].every((n) => found.includes(n)), found);
	const add = await router.call("bt.devices.add", { id: "test-tag", name: "Test Tag", rssi: -40, battery: 33 });
	const log2 = await kwble("--es connect 'Test Tag'");
	writeFileSync(path.join(out, "bt-kwble-2.txt"), log2);
	step("bt.devices.add brings a device in range, and the app finds it", /found Test Tag/.test(log2), { add: add.devices?.map((d) => d.name), log: log2.match(/found Test Tag.*/)?.[0] });
	step("the app connects over GATT and reads its battery level (33 %)", /battery Test Tag 33 status 0/.test(log2), (log2.match(/(gatt state.*|services.*|battery.*)/g) ?? []).join(" | "));
	// After the scans and the GATT read: Android's traffic, far above the kernel's own probe (12 each way).
	const st = (await a.vm.stats()).bluetooth;
	step("Android's stack talks to the page's controller (HCI traffic well above the kernel's probe)", (st?.packetsIn ?? 0) > 50 && (st?.packetsOut ?? 0) > 50, st); // the kernel's own probe is 12 each way
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -150", 120);
	writeFileSync(path.join(out, "bt-manager.txt"), await a.sh0("dumpsys bluetooth_manager 2>/dev/null | grep -v 'Flag dump' | head -60; logcat -d -b all 2>/dev/null | grep -E ' (bt_[a-z_]+|bluetooth|BluetoothManagerService|AdapterState|kwbt) ' | tail -150", 180));
	writeFileSync(path.join(out, "bt-crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).trim());
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*|FATAL EXCEPTION.*\n.*Process: .*\n.*\n.*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[bt] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
