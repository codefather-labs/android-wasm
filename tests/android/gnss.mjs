#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-G (journal#628, #639, docs/HARDWARE.md): Android's GPS from the page's mock.
// A cold boot of IMAGE (one carrying hal/kwgnss) on UNKERNEL, then through the
// router (as the page): location.set and location.route; in the guest, the
// test app kwloc (tests/apps/kwloc) asks LocationManager's "gps" provider for
// fixes as an app would.
//   node tests/android/gnss.mjs IMAGE.ext4 OUT
// With RESTORE=SNAP.kwsnap it resumes that snapshot instead (IMAGE: a cp -p
// copy of its disk with the .kwsnap sidecar, as tests/android/bluetooth.mjs):
// the HAL's vsock to the page must come back after the restore (journal#626).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: gnss.mjs IMAGE.ext4 OUT"); process.exit(2); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[gnss] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const restoring = !!process.env.RESTORE;
// A snapshot saved by snapshot-save.mjs has the sound card and the controller: a restore needs them.
const hw = restoring ? { sound: { onChunk() {} }, soundIn: { read(b) { b.fill(0); return b.length; } },
	bluetooth: (await import("../../scripts/lib/bt-mock.mjs")).mockBluetooth(await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"))).option } : {};
const a = await bootAndroid({ image, restore: process.env.RESTORE || undefined, persist: restoring, devices: hw, consoleLog: path.join(out, "gnss-console.txt"), log: () => {} });
const router = createRouter();
registerDeviceMethods(router, a, { status: () => ({ stage: "ready" }), preset: a.preset });
/** Run kwloc for `fixes` fixes; its log lines. */
const kwloc = async (fixes, { during } = {}) => {
	// A foreground app: the screen on and unlocked (a sleeping screen makes it a background app,
	// whose GPS request Android throttles to every 30 min: "{bg, na} … (inactive)").
	await a.sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; am force-stop dev.codefather.kwloc; logcat -c", 60);
	await a.sh0(`am start -W -n dev.codefather.kwloc/.Main --ei fixes ${fixes} >/dev/null 2>&1`, 300);
	if (during) await during();
	let log = "";
	for (let i = 0; i < 60 && !/kwloc: (done|timeout)/.test(log); i++) { await sleep(3000); log = await a.sh0("logcat -d -s kwloc:I 2>/dev/null", 60); }
	return log;
};
const fixes = (log) => [...log.matchAll(/fix (-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) (\w+)/g)].map((m) => ({ lat: +m[1], lon: +m[2], acc: +m[3], speed: +m[4], bearing: +m[5], provider: m[6] }));
try {
	if (restoring) await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 600, what: "the restored console" });
	else await a.waitBoot();
	console.log(`[gnss] ${restoring ? "restored, console answers" : "boot_completed"} after ${a.elapsed().toFixed(0)} s`);
	await sleep(30000);
	const svc = await a.sh0("getprop init.svc.vendor.gnss-kwgnss; service list 2>/dev/null | grep -i 'gnss.IGnss'; pidof android.hardware.gnss-service.kwgnss");
	step("the GNSS HAL runs and is registered as android.hardware.gnss.IGnss/default", /running/.test(svc) && /IGnss\/default/.test(svc), svc.trim().split("\n").join(" | "));
	const dl = await a.sh0("dumpsys location 2>/dev/null | grep -E 'gps provider:|GNSS Hardware Model Name' | head -4");
	writeFileSync(path.join(out, "gnss-dumpsys.txt"), await a.sh0("dumpsys location 2>/dev/null | head -150"));
	step("Android's LocationManager has the gps provider, from our GNSS hardware", /gps provider:/.test(dl) && /android-wasm kwgnss/.test(dl), dl.trim().split("\n").slice(0, 5).join(" | "));
	const inst = await router.call("apps.install", { apk: readFileSync(path.join(repo, "vendor/build/apps/kwloc.apk")).toString("base64") });
	await a.sh0("pm grant dev.codefather.kwloc android.permission.ACCESS_FINE_LOCATION; cmd location set-location-enabled true", 120);
	const set = await router.call("location.set", { lat: 48.858370, lon: 2.294481, alt: 35, accuracy: 4 });
	await sleep(3000);
	const conn = await router.call("location.get");
	step("the page's mock reaches the HAL (vsock connected)", conn.connected === true, { install: inst, set, get: conn });
	const log1 = await kwloc(3);
	writeFileSync(path.join(out, "gnss-kwloc-1.txt"), log1);
	writeFileSync(path.join(out, "gnss-logcat-1.txt"), await a.sh0("logcat -d -s kwgnss:V GnssLocationProvider:V GnssManager:V LocationManagerService:V GnssNative:V GnssCallbackJni:V ActivityManager:W AndroidRuntime:E kwloc:V 2>/dev/null | tail -120", 120));
	const f1 = fixes(log1);
	const near = f1.length >= 3 && f1.every((f) => Math.abs(f.lat - 48.85837) < 1e-4 && Math.abs(f.lon - 2.294481) < 1e-4 && f.provider === "gps");
	step("an app gets GPS fixes at the set position (provider gps)", near, f1);
	step("the app sees satellites, some used in the fix", /satellites [1-9]\d* used [1-9]/.test(log1), (log1.match(/satellites \d+ used \d+/) ?? [""])[0]);
	// A route running (20 m/s eastwards along the Seine), then an app's GPS session: its fixes
	// move along it. (Within a session the guest delivers fixes in bursts, so the route starts first.)
	let gpsState = "";
	await router.call("location.route", { points: [{ lat: 48.85837, lon: 2.294481 }, { lat: 48.8606, lon: 2.3376 }], speed: 20 });
	await sleep(6000);
	const log2 = await kwloc(6, { during: async () => {
		await sleep(8000);
		gpsState = await a.sh0("dumpsys location 2>/dev/null | sed -n '/gps provider:/,/^    [a-z]* provider:/p' | head -30", 120);
	} });
	writeFileSync(path.join(out, "gnss-dumpsys-2.txt"), gpsState);
	writeFileSync(path.join(out, "gnss-kwloc-2.txt"), log2);
	writeFileSync(path.join(out, "gnss-logcat-2.txt"), await a.sh0("logcat -d -s kwgnss:V GnssLocationProvider:V GnssManager:V LocationManagerService:V AndroidRuntime:E kwloc:V 2>/dev/null | tail -80", 120));
	const f2 = fixes(log2);
	const moved = f2.filter((f) => f.speed > 10);
	const moving = moved.length >= 3 && moved.at(-1).lon > moved[0].lon && moved.every((f, i) => i === 0 || f.lon >= moved[i - 1].lon);
	step("location.route moves the fixes along the route, with speed", moving, f2);
	await router.call("location.set", { lat: 48.85837, lon: 2.294481 });
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).trim());
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[gnss] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
