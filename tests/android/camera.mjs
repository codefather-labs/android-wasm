#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-C2 (journal#697, #699, docs/HARDWARE.md): Virtual Camera end-to-end test.
//   node tests/android/camera.mjs IMAGE.ext4 OUT
//   RESTORE=snap.kwsnap node tests/android/camera.mjs DISK.ext4 OUT
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";
import { mockCamera } from "../../scripts/lib/camera-mock.mjs";
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: camera.mjs IMAGE.ext4 OUT"); process.exit(2); }
mkdirSync(out, { recursive: true });
const restoring = !!process.env.RESTORE;
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[camera] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sdk = await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts"));
const cam = mockCamera();

const a = await bootAndroid({
	image,
	restore: process.env.RESTORE || undefined,
	persist: restoring,
	devices: {
		bluetooth: mockBluetooth(sdk).option,
		sound: { onChunk() {} },
		soundIn: { read(b) { b.fill(0); return b.length; } },
		camera: cam.option,
	},
	consoleLog: path.join(out, "console.txt"),
	log: () => {},
});
const router = registerDeviceMethods(createRouter(), a, { camera: cam });

async function sampleCenterRgb() {
	const f = await a.vm.readFrame();
	if (!f?.data) return null;
	const { width: w, height: h, data } = f;
	const x0 = Math.floor(w * 0.35), x1 = Math.floor(w * 0.65);
	const y0 = Math.floor(h * 0.30), y1 = Math.floor(h * 0.60);
	let r = 0, g = 0, b = 0, n = 0;
	for (let y = y0; y < y1; y += 8) {
		for (let x = x0; x < x1; x += 8) {
			const i = (y * w + x) * 4;
			r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
		}
	}
	return n ? { r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) } : null;
}

try {
	if (restoring) {
		await a.until("getprop sys.boot_completed", (o) => /^1\s*$/m.test(o), { timeoutS: 300 });
		console.log(`[camera] restored, console answers after ${a.elapsed().toFixed(0)} s`);
		// Let Bluetooth finish its expected post-restore hci1 restart (docs/HARDWARE.md), then clear crash log before camera checks.
		await sleep(12000);
		await a.sh0("logcat -b crash -c 2>/dev/null || true", 30);
	} else {
		await a.waitBoot();
		console.log(`[camera] boot_completed after ${a.elapsed().toFixed(0)} s`);
		await sleep(10000);
	}

	// 1. ICameraProvider/external/0 running & found, dumpsys media.camera lists 2 cameras (BACK + FRONT)
	const svc = await a.sh0(
		"echo svc=$(getprop init.svc.vendor.camera-provider-kwcam); " +
		"service check android.hardware.camera.provider.ICameraProvider/external/0; " +
		"ls -l /dev/video0 2>&1", 60);
	const dump = await a.sh0("dumpsys media.camera 2>/dev/null | head -120", 120);
	writeFileSync(path.join(out, "media-camera.txt"), dump);
	const nCams = Number(dump.match(/Number of camera devices:\s*(\d+)/)?.[1] ?? NaN);
	const initState = await router.call("camera.get");
	const ok1 = /svc=running/.test(svc) && /: found/.test(svc) && nCams === 2 && initState.source === "mock" && initState.scene === "pattern";
	step("ICameraProvider/external/0 running, 2 cameras listed, camera.get defaults to mock pattern", ok1,
		{ nCams, source: initState.source, scene: initState.scene });

	// 2. Launch Camera2 & verify live streaming from mockCamera over /dev/video0
	await a.sh0(
		"pm grant com.android.camera2 android.permission.CAMERA 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.RECORD_AUDIO 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.ACCESS_FINE_LOCATION 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.ACCESS_COARSE_LOCATION 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.WRITE_EXTERNAL_STORAGE 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.READ_EXTERNAL_STORAGE 2>/dev/null || true; " +
		"pm grant com.android.camera2 android.permission.READ_MEDIA_IMAGES 2>/dev/null || true; " +
		"rm -f /sdcard/DCIM/Camera/*.jpg /sdcard/Pictures/*.jpg /sdcard/Pictures/*/*.jpg 2>/dev/null || true; " +
		"settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard; " +
		"am force-stop com.android.camera2; " +
		"am start -W -n com.android.camera2/com.android.camera.CameraLauncher >/dev/null 2>&1", 180);
	const framesBefore = cam.get().frames;
	for (let i = 0; i < 20 && cam.get().frames <= framesBefore; i++) {
		await sleep(3000);
		if (i === 3 || i === 8) await a.sh0("input tap 720 2960 2>/dev/null || true", 30);
	}
	const stStream = await router.call("camera.get");
	step("Camera2 opens live preview from mockCamera over /dev/video0",
		stStream.frames > framesBefore && stStream.streaming,
		{ frames: stStream.frames, format: stStream.format });

	// 3. camera.set solid #ff0000 -> wait for splash to clear and red pixels to appear in Camera2 viewfinder
	await router.call("camera.set", { scene: "solid", color: "#ff0000" });
	let redRgb = null;
	for (let i = 0; i < 35; i++) {
		await sleep(2000);
		redRgb = await sampleCenterRgb();
		if (redRgb && redRgb.r > 230 && redRgb.g < 40 && redRgb.b < 40) break;
	}
	await a.frame(path.join(out, "camera2-red.png"));
	const redOk = !!(redRgb && redRgb.r > 180 && redRgb.g < 60 && redRgb.b < 60);
	step("camera.set(#ff0000) reaches Camera2 preview as red pixels", redOk, redRgb);

	// 4. Still JPEG capture (viewfinder is live!) -> tap shutter button (720, 2940) -> valid JPEG (SOI 0xFFD8 .. EOI 0xFFD9)
	await a.sh0("input tap 720 2940 2>/dev/null || true", 90);
	let jpgPath = "";
	for (let i = 0; i < 20; i++) {
		await sleep(3000);
		jpgPath = (await a.sh0(
			"find /sdcard/DCIM /sdcard/Pictures -type f -name '*.jpg' 2>/dev/null | head -1", 90)).trim();
		if (jpgPath) break;
	}
	let jpgInfo = { path: jpgPath || null, bytes: 0, head: null, tail: null };
	if (jpgPath) {
		const b64 = (await a.sh0(`base64 -w 0 '${jpgPath}' 2>/dev/null || base64 '${jpgPath}' 2>/dev/null`, 120)).replace(/\s+/g, "");
		const buf = Buffer.from(b64, "base64");
		writeFileSync(path.join(out, "captured.jpg"), buf);
		jpgInfo = {
			path: jpgPath,
			bytes: buf.length,
			head: buf.length >= 2 ? buf.subarray(0, 2).toString("hex") : null,
			tail: buf.length >= 2 ? buf.subarray(buf.length - 2).toString("hex") : null,
		};
	}
	const jpgOk = jpgInfo.bytes > 1000 && jpgInfo.head === "ffd8" && jpgInfo.tail === "ffd9";
	step("still JPEG capture produces valid JPEG (SOI ffd8 .. EOI ffd9)", jpgOk, jpgInfo);

	// 5. camera.set solid #00ff00 -> green pixels visible in Camera2 preview
	await router.call("camera.set", { scene: "solid", color: "#00ff00" });
	let greenRgb = null;
	for (let i = 0; i < 15; i++) {
		await sleep(1500);
		greenRgb = await sampleCenterRgb();
		if (greenRgb && greenRgb.g > 180 && greenRgb.r < 60 && greenRgb.b < 60) break;
	}
	await a.frame(path.join(out, "camera2-green.png"));
	const greenOk = !!(greenRgb && greenRgb.g > 180 && greenRgb.r < 60 && greenRgb.b < 60);
	step("camera.set(#00ff00) reaches Camera2 preview as green pixels", greenOk, greenRgb);

	// Capture SMPTE color-bars preview screenshot
	await router.call("camera.set", { scene: "pattern" });
	await sleep(3000);
	await a.frame(path.join(out, "camera2-pattern.png"));

	// Stop Camera2 before checking crash logs
	await a.sh0("am force-stop com.android.camera2 2>/dev/null || true", 60);
	const camLog = await a.sh0("logcat -d 2>/dev/null | grep -iE 'gralloc_kw|ImageReader|lockAsyncYCbCr|kwcam|Camera3|CAM_' | tail -80", 60).catch(() => "");
	writeFileSync(path.join(out, "cam-log.txt"), camLog);

	// 6. 0 crashes in logcat -b crash
	const crashLog = await a.sh0("logcat -b crash -d 2>/dev/null | head -100", 120);
	writeFileSync(path.join(out, "crash.txt"), crashLog);
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	step("no crashes", crashes === 0, { crashes, abort: crashLog.match(/Abort message: .*/)?.[0] ?? null });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[camera] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await cam.close(); } catch {}
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
