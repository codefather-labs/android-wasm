#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-0 (journal#614, docs/HARDWARE.md): what Android sees of the hardware
// unkernel can give it. A cold boot of IMAGE with unkernel's sound (with
// capture), camera and Bluetooth (an emulated BLE controller with one fake
// peripheral) on, then the guest's devices, HAL services and dumpsys, all
// written raw to OUT/hw-survey.txt.
//   node tests/android/hw-survey.mjs IMAGE.ext4 OUT [devices=sound,camera,bluetooth]
import { writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, out, which = "sound,camera,bluetooth"] = process.argv.slice(2);
if (!image || !out) { console.error("usage: hw-survey.mjs IMAGE.ext4 OUT [devices]"); process.exit(2); }
const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
const want = new Set(which.split(",").filter(Boolean));
const devices = {};
if (want.has("sound")) { devices.sound = true; devices.soundIn = true; }
if (want.has("camera")) devices.camera = true;
if (want.has("bluetooth")) {
	const { VirtualLeController, FakeGattCentral, fakeDemoPeripheral } = await import(path.join(unk, "js/core/index.ts"));
	devices.bluetooth = { attach: new VirtualLeController({ central: new FakeGattCentral([fakeDemoPeripheral()]), label: "hw-survey" }) };
}
const file = path.join(out, "hw-survey.txt");
writeFileSync(file, `# hw-survey ${new Date().toISOString()} devices=${[...want].join(",")}\n`);
const note = (t) => { appendFileSync(file, t + "\n"); console.log(t.split("\n")[0].slice(0, 160)); };

const a = await bootAndroid({ image, devices, consoleLog: path.join(out, "hw-survey-console.txt"), log: (s) => console.log(s) });
let ok = false;
try {
	await a.waitBoot();
	note(`boot_completed after ${a.elapsed().toFixed(0)} s`);
	await new Promise((r) => setTimeout(r, 90000)); // let the HAL services start (or crash-loop) before looking
	const cmds = [
		"getenforce",
		"ls -l /dev/snd /dev/video* 2>&1; cat /proc/asound/cards 2>&1; cat /proc/asound/pcm 2>&1",
		"ls /sys/class/bluetooth /sys/class/power_supply /sys/class/video4linux 2>&1",
		"getprop | grep -E 'init.svc|ro.hardware|ro.boot.hardware|bluetooth|audio' ",
		"ps -A -o PID,NAME | grep -iE 'audio|bluetooth|camera|health|sensor|gnss|location|rild|media'",
		"logcat -d -b all 2>/dev/null | grep -iE 'audio_hw|tinyalsa|alsa|pcm_open|AudioFlinger.*(error|fail)|bluetooth|bt_|hci|camera|v4l2|health|sensor|gnss' | tail -150",
		"logcat -b crash -d 2>/dev/null | tail -60",
		"dumpsys media.audio_flinger 2>&1 | head -80",
		"dumpsys media.audio_policy 2>&1 | grep -iE 'device|module' | head -40",
		"dumpsys media.camera 2>&1 | head -40",
		"dumpsys bluetooth_manager 2>&1 | head -40",
		"dumpsys battery 2>&1",
		"dumpsys sensorservice 2>&1 | head -30",
		"dumpsys location 2>&1 | grep -iE 'provider|gps|fused' | head -20",
		"strings /vendor/bin/hw/android.hardware.bluetooth@1.1-service.sim 2>/dev/null | grep -iE 'socket|vsock|tcp|/dev/|hci|rootcanal|port' | head -40",
		"strings /vendor/lib64/hw/audio.primary.default.so 2>/dev/null | grep -iE 'pcm|card|/dev|tinyalsa|mixer' | head -40",
		"ls /vendor/lib64 | grep -iE 'tinyalsa|alsa|audio' ; ls /system/lib64 | grep -iE 'tinyalsa|fmq|camera_metadata|binder_ndk' ",
	];
	for (const c of cmds) {
		try { note(`=== ${c}\n${await a.sh0(c, 300)}`); } catch (e) { note(`=== ${c}\nFAIL ${e}`); }
	}
	ok = true;
} catch (e) {
	note(`ERROR ${String(e?.stack ?? e).slice(0, 600)}`);
} finally {
	try { const st = await a.vm.stats(); note(`=== host stats\n${JSON.stringify({ sound: st.sound, soundIn: st.soundIn, camera: st.camera, bluetooth: st.bluetooth })}`); } catch {}
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
