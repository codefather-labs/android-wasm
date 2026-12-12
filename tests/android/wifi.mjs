#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-W2 (journal#679, #677, docs/HARDWARE.md): Android's Wi-Fi with mocked
// networks over cfg80211 + patched virt_wifi + hal/kwwifi (IWifi V3 + ISupplicant V4).
//   node tests/android/wifi.mjs IMAGE.ext4 OUT
// With RESTORE=SNAP.kwsnap it resumes that snapshot instead.
import http from "node:http";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: wifi.mjs IMAGE.ext4 OUT"); process.exit(2); }
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[wifi] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const restoring = !!process.env.RESTORE;

// Host loopback HTTP server reachable from guest at http://10.0.2.2:<port>/ping
const srv = http.createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("kwwifi-ok\n"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const httpPort = srv.address().port;

const sdk = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
const devices = {
	bluetooth: mockBluetooth(sdk).option,
	...(!restoring ? { net: { kind: "net", backend: { kind: "direct" }, hostLoopback: true } } : {}),
	...(restoring ? { sound: { onChunk() {} }, soundIn: { read(b) { b.fill(0); return b.length; } } } : {}),
};
const a = await bootAndroid({ image, restore: process.env.RESTORE || undefined, persist: restoring, devices, consoleLog: path.join(out, "wifi-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });

const waitScan = async (pred, tries = 12) => {
	let last = "";
	for (let i = 0; i < tries; i++) {
		await a.sh0("cmd wifi start-scan 2>/dev/null || true", 60);
		await sleep(3000);
		last = await a.sh0("cmd wifi list-scan-results 2>/dev/null", 60);
		if (pred(last)) return last;
	}
	return last;
};

try {
	if (restoring) await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 600, what: "the restored console" });
	else await a.waitBoot();
	console.log(`[wifi] ${restoring ? "restored, console answers" : "boot_completed"} after ${a.elapsed().toFixed(0)} s`);
	await sleep(15000);
	// On restore, hal/kwbt intentionally exits and restarts on hci1 (eaff8db),
	// which logs a one-time Bluetooth HAL abort; clear crash buffer after settle.
	if (restoring) await a.sh0("logcat -b crash -c", 60);

	// 1. HALs running, Wi-Fi enabled, wificond 0 NL80211 errors.
	await a.sh0("cmd wifi set-wifi-enabled enabled 2>/dev/null || svc wifi enable 2>/dev/null", 60);
	await sleep(5000);
	const svc = await a.sh0("getprop init.svc.vendor.wifi-kwwifi; service check android.hardware.wifi.IWifi/default; service check android.hardware.wifi.supplicant.ISupplicant/default", 60);
	const wcond = await a.sh0("logcat -d -s wificond:V 2>/dev/null | grep -c 'Failed to get NL80211 family info' || true", 60);
	const wcondErrs = Number(wcond.match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	const dw0 = await a.sh0("dumpsys wifi 2>/dev/null | head -40", 120);
	writeFileSync(path.join(out, "dumpsys-wifi-0.txt"), dw0);
	const halOk = /running/.test(svc) && !/not found/.test(svc) && wcondErrs === 0 && /Wi-Fi is enabled/.test(dw0);
	if (!halOk) {
		const diag = await a.sh0("logcat -d 2>/dev/null | grep -iE 'kwwifi|WifiNative|SupplicantStaIface|HalDeviceManager|WifiVendorHal|WifiClientMode|wificond' | tail -60", 60);
		writeFileSync(path.join(out, "wifi-diag.txt"), diag);
	}
	step("Wi-Fi enabled, IWifi/default + ISupplicant/default running, wificond 0 NL80211 errors", halOk,
		{ wcondErrs, svc: svc.trim().split("\n").join(" | "), wifiLine: dw0.match(/Wi-Fi is .*/)?.[0] ?? null });

	// 2. Scan lists the 3 default mock SSIDs + Settings -> Wi-Fi screenshot.
	const scan1 = await waitScan((s) => s.includes("Home-WiFi-5G") && s.includes("Office-5G") && s.includes("Cafe-Guest"));
	writeFileSync(path.join(out, "scan1.txt"), scan1);
	const scan1Ok = scan1.includes("Home-WiFi-5G") && scan1.includes("Office-5G") && scan1.includes("Cafe-Guest") && /WPA2|RSN/i.test(scan1);
	step("cmd wifi list-scan-results lists the 3 default mock SSIDs with security and RSSI", scan1Ok,
		scan1.trim().split("\n").slice(0, 6).join(" | "));

	// 3. Connect to Home-WiFi-5G -> real DHCP IPv4 on wlan0 (cold) & dumpsys wifi COMPLETED.
	await router.call("wifi.connect", { ssid: "Home-WiFi-5G" });
	let st = {};
	for (let i = 0; i < 20; i++) {
		await sleep(2500);
		st = await router.call("wifi.get");
		if (st.ssid === "Home-WiFi-5G" && (restoring || st.ip)) break;
	}
	const dw1 = await a.sh0("dumpsys wifi 2>/dev/null | grep -E 'mNetworkInfo|SSID:|Wi-Fi is|Supplicant state|Currently Connected' | head -20", 120);
	writeFileSync(path.join(out, "dumpsys-wifi-1.txt"), dw1);
	const connOk = st.ssid === "Home-WiFi-5G" && st.connected && (restoring || !!st.ip) && /Supplicant state: COMPLETED|Currently Connected: true/.test(dw1);
	step("connected to Home-WiFi-5G with real DHCP IPv4 on wlan0 and dumpsys wifi COMPLETED", connOk,
		{ ssid: st.ssid, bssid: st.bssid, rssi: st.rssi, ip: st.ip, connected: st.connected });

	// Settings -> Wi-Fi screenshot (wait until Settings renders the Wi-Fi list).
	await a.sh0("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am start -W -a android.settings.WIFI_SETTINGS >/dev/null 2>&1", 180);
	for (let i = 0; i < 12; i++) {
		await sleep(3000);
		const dump = await a.uiDump().catch(() => "");
		if (dump.includes("Home-WiFi-5G")) break;
	}
	await a.frame(path.join(out, "wifi-settings.png"));

	// 4. Network traffic works over wlan0 inside the guest (HTTP fetch to 10.0.2.2; cold only, where kwnet is attached).
	if (!restoring) {
		const httpOut = await a.sh0(`printf 'GET /ping HTTP/1.0\\r\\nHost: 10.0.2.2\\r\\n\\r\\n' | nc 10.0.2.2 ${httpPort} 2>&1 || true`, 60);
		step("real HTTP traffic works over wlan0 inside the guest", httpOut.includes("kwwifi-ok"), httpOut.trim().split("\n").slice(-2).join(" | "));
	}

	// 5. wifi.networks.set updates scan results.
	await router.call("wifi.networks.set", { networks: [
		{ ssid: "Lab-WiFi-5G", signal: -41, secure: false, freq: 5240 },
		{ ssid: "Secure-Lab", signal: -58, secure: true, freq: 5240 },
	] });
	const scan2 = await waitScan((s) => s.includes("Lab-WiFi-5G") && !s.includes("Home-WiFi-5G"));
	writeFileSync(path.join(out, "scan2.txt"), scan2);
	step("wifi.networks.set updates Android scan results", scan2.includes("Lab-WiFi-5G") && scan2.includes("Secure-Lab"),
		scan2.trim().split("\n").slice(0, 5).join(" | "));

	// 6. Connect to Lab-WiFi-5G, then wifi.disconnect disconnects wlan0, then reconnect restores link/IP.
	await router.call("wifi.connect", { ssid: "Lab-WiFi-5G" });
	let st2 = {};
	for (let i = 0; i < 15; i++) {
		await sleep(2000);
		st2 = await router.call("wifi.get");
		if (st2.ssid === "Lab-WiFi-5G" && (restoring || st2.ip)) break;
	}
	await router.call("wifi.disconnect");
	await sleep(500);
	const stDisc = await router.call("wifi.get");
	await router.call("wifi.connect", { ssid: "Lab-WiFi-5G" });
	let stRe = {};
	for (let i = 0; i < 15; i++) {
		await sleep(2000);
		stRe = await router.call("wifi.get");
		if (stRe.ssid === "Lab-WiFi-5G" && (restoring || stRe.ip)) break;
	}
	step("wifi.disconnect disconnects wlan0 and reconnecting restores link",
		st2.ssid === "Lab-WiFi-5G" && stDisc.ssid === null && stRe.ssid === "Lab-WiFi-5G" && (restoring || !!stRe.ip),
		{ before: { ssid: st2.ssid, ip: st2.ip }, disconnected: { ssid: stDisc.ssid, ip: stDisc.ip }, reconnected: { ssid: stRe.ssid, ip: stRe.ip } });

	// 7. 0 crashes in logcat -b crash.
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -100", 120);
	writeFileSync(path.join(out, "wifi-crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	srv.close();
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[wifi] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
