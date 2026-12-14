#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-A1 (journal#624, docs/HARDWARE.md): Android's sound through
// audio.primary.kwsnd to the host. A cold boot of IMAGE (one carrying the
// module) with unkernel's sound card: a sink that keeps what the guest plays,
// a source that feeds a 1 kHz tone as the microphone. In the guest,
// kwaudio-test (hal/kwaudio/aaudio_test.c) plays a 440 Hz tone and records
// through AAudio, as an app would.
//   node tests/android/audio.mjs IMAGE.ext4 OUT
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";
import { mockBluetooth } from "../../scripts/lib/bt-mock.mjs";

const [image, out] = process.argv.slice(2);
if (!image || !out) { console.error("usage: audio.mjs IMAGE.ext4 OUT"); process.exit(2); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[audio] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The host's side: what the guest plays, kept as PCM for a WAV and an RMS.
const played = { chunks: 0, frames: 0, sumSq: 0, samples: 0, formats: new Set(), pcm: [] };
const sink = {
	onChunk(c) {
		played.chunks++; played.frames += c.frames;
		played.formats.add(`${c.format.rate}Hz/${c.format.channels}ch/${c.format.frameBytes}B`);
		if (c.format.frameBytes === 2 * c.format.channels) {
			const s = new Int16Array(c.data.buffer, c.data.byteOffset, c.data.length >> 1);
			for (const v of s) { played.sumSq += v * v; played.samples++; }
			if (played.pcm.length < 4000) played.pcm.push(Buffer.from(c.data));
		}
	},
};
// The microphone: a 1 kHz tone at half scale.
let micPhase = 0, micReads = 0;
const source = {
	read(outBuf, rate) {
		micReads++;
		for (let i = 0; i < outBuf.length; i++) { outBuf[i] = 0.5 * Math.sin(micPhase); micPhase += (2 * Math.PI * 1000) / rate; }
		return outBuf.length;
	},
};
const wav = (bufs, rate, ch) => {
	const data = Buffer.concat(bufs), h = Buffer.alloc(44);
	h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
	h.writeUInt16LE(ch, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * ch * 2, 28); h.writeUInt16LE(ch * 2, 32); h.writeUInt16LE(16, 34);
	h.write("data", 36); h.writeUInt32LE(data.length, 40);
	return Buffer.concat([h, data]);
};

// The page's default Bluetooth controller (mock devices) is attached, as on
// the site: an image with hal/kwbt and no controller crash-loops Android's
// Bluetooth (journal#658), which is not what this test is about.
const bt = mockBluetooth(await import(path.join(process.env.UNKERNEL ?? path.join(process.env.HOME, "Documents/projects/unkernel"), "js/core/index.ts")));
const a = await bootAndroid({ image, devices: { sound: sink, soundIn: source, bluetooth: bt.option }, consoleLog: path.join(out, "audio-console.txt"), log: () => {} });
try {
	await a.waitBoot();
	console.log(`[audio] boot_completed after ${a.elapsed().toFixed(0)} s`);
	await sleep(30000);
	// The module the audio HAL service has mapped (logcat from boot may have rotated away).
	const hal = await a.sh0("p=$(pidof android.hardware.audio.service); echo pid=$p; grep -oE 'audio\\.primary\\.[a-z]+\\.so' /proc/$p/maps | sort -u; getprop ro.hardware.audio.primary");
	writeFileSync(path.join(out, "audio-hal-maps.txt"), hal);
	step("Android's audio service has audio.primary.kwsnd loaded (not the stub)", /audio\.primary\.kwsnd\.so/.test(hal) && !/audio\.primary\.default\.so/.test(hal), hal.trim().split("\n").join(" | "));
	await a.pushBytes(readFileSync(path.join(repo, "vendor/build/kwaudio/kwaudio-test")), "/data/local/tmp/kwaudio-test");
	await a.sh0("chmod 755 /data/local/tmp/kwaudio-test");
	// Media volume to the top, so the level checks the path and not Android's volume curve.
	const vol = await a.sh0("cmd media_session volume --stream 3 --set 15 2>&1 | tail -2; dumpsys audio | grep -A3 '^- STREAM_MUSIC' | head -4");
	const before = played.frames;
	played.pcm = []; played.sumSq = 0; played.samples = 0;
	const p = await a.sh0("/data/local/tmp/kwaudio-test play 3 440 2>&1", 300);
	await sleep(3000);
	// The loudest 0.5 s window's RMS, and its frequency from zero crossings (left channel).
	const pcm = Buffer.concat(played.pcm), s16 = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
	const outRate = 48000;
	let best = { rms: 0, hz: 0 };
	for (let off = 0; off + outRate <= s16.length; off += outRate) {
		let sq = 0, zc = 0;
		for (let i = off; i < off + outRate; i += 2) { sq += s16[i] * s16[i]; if (i > off && (s16[i - 2] < 0) !== (s16[i] < 0)) zc++; }
		const rms = Math.sqrt(sq / (outRate / 2));
		if (rms > best.rms) best = { rms: Math.round(rms), hz: Math.round(zc / 2 / 0.5) };
	}
	step("a 440 Hz tone played in the guest reaches the host's sound card", played.frames - before > outRate && best.rms > 2000 && Math.abs(best.hz - 440) < 15,
		{ guest: p.trim().split("\n").join(" | "), hostFrames: played.frames - before, loudest: best, formats: [...played.formats], volume: vol.trim().split("\n").join(" | ") });
	if (played.pcm.length) writeFileSync(path.join(out, "audio-played.wav"), wav(played.pcm, outRate, 2));
	const r = await a.sh0("/data/local/tmp/kwaudio-test rec 2 2>&1", 300);
	const recRms = Number(r.match(/rms ([\d.]+)/)?.[1] ?? 0);
	step("recording in the guest gets the host's microphone tone", recRms > 1000, { guest: r.trim().split("\n").join(" | "), hostReads: micReads });
	const st = await a.vm.stats();
	writeFileSync(path.join(out, "audio-host-stats.json"), JSON.stringify({ sound: st.sound, soundIn: st.soundIn }, null, 1));
	const crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'")).trim());
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[audio] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
