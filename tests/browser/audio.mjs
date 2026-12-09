#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// HW-A2 (journal#625, docs/HARDWARE.md): Android's sound in the page. A cold
// boot in headless Chrome of ANDROID_IMAGE (one with hal/kwaudio) on UNKERNEL:
//   ANDROID_IMAGE=…/android16-hwa.ext4 UNKERNEL=… node tests/browser/audio.mjs OUTDIR [PORT=19561]
// Checks:
// - the page's sound card is there, no microphone asked for at load;
// - a tone played in Android (kwaudio-test, AAudio) runs the page's Web Audio
//   output: audio.get says playing, the kernel's sound counters move;
// - audio.mute mutes and is remembered;
// - audio.mic on: Chrome's fake microphone (a beep) reaches Android's recording.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19561"] = process.argv.slice(2);
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => { results.push(ok); console.log(`[audio-page] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`); };

const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }
// The fake microphone: a steady 1 kHz tone at about half scale (RMS 11314), 16 bit mono 48 kHz.
const micWav = path.join(outDir, "audio-fake-mic.wav");
{
	const rate = 48000, n = rate * 4, data = Buffer.alloc(n * 2), h = Buffer.alloc(44);
	for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(16000 * Math.sin((2 * Math.PI * 1000 * i) / rate)), i * 2);
	h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
	h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
	writeFileSync(micWav, Buffer.concat([h, data]));
}
const dport = 35000 + Math.floor(Math.random() * 9000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", `--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/audio-chrome-${process.pid}`,
	"--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${micWav}`, "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} try { vite.kill(); } catch {} });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(143));
let target;
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error("[audio-page] Chrome did not open its debugging port"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "audio-page-console.txt");
writeFileSync(consoleFile, "");
ws.onmessage = (m) => {
	const d = JSON.parse(m.data);
	if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
	if (d.method === "Runtime.consoleAPICalled") appendFileSync(consoleFile, `${d.params.type}: ${d.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}\n`);
};
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression, limitMs = 600000) => {
	const r = await Promise.race([send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }), sleep(limitMs).then(() => null)]);
	if (!r) throw new Error(`page unresponsive: ${expression.slice(0, 60)}`);
	if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
	return r.result?.result?.value;
};
const call = (name, params = {}) => ev(`androidEmu.call(${JSON.stringify(name)}, ${JSON.stringify(params)})`);
const sh0 = (cmd, t = 300) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 120) * 1000);

try {
	await send("Runtime.enable");
	await send("Page.navigate", { url: `${base}/?testHooks=1` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	// A real click (a gesture), as a visitor's.
	const box = await ev("(() => { const r = document.querySelector('[data-start]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
	let s = {};
	for (let i = 0; i < 600 && s.stage !== "ready" && s.stage !== "error"; i++) { await sleep(3000); s = await ev("({ stage: androidPage.stage, path: androidPage.path, error: androidPage.error ?? null })").catch(() => ({})); }
	step("a cold boot with the sound card reaches ready", s.stage === "ready", s);
	if (s.stage !== "ready") throw new Error("not ready");
	const a0 = await call("audio.get");
	const perm = await ev("navigator.permissions.query({ name: 'microphone' }).then((p) => p.state).catch((e) => String(e))");
	step("at load the microphone is the mock and nothing was asked for", a0.mic === "mock" && a0.muted === false, { audio: a0, permission: perm });
	const names = await ev("androidEmu.describe().filter((m) => m.name.startsWith('audio.')).map((m) => m.name).join(',')");
	step("describe() lists audio.get, audio.mute and audio.mic", names === "audio.get,audio.mute,audio.mic", names);
	// kwaudio-test into the guest (vite serves the repo).
	const bin = readFileSync(path.join(repo, "vendor/build/kwaudio/kwaudio-test")).toString("base64");
	const pushed = await ev(`(async () => { const s = atob(${JSON.stringify(bin)}); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return androidPage.device.pushBytes(b, '/data/local/tmp/kwaudio-test'); })()`);
	await sh0("chmod 755 /data/local/tmp/kwaudio-test; cmd media_session volume --stream 3 --set 15 >/dev/null 2>&1", 120);
	const st0 = await ev("androidPage.vm.stats().sound ?? null");
	await sh0("nohup /data/local/tmp/kwaudio-test play 6 440 >/dev/null 2>&1 &", 60);
	let playing = false, out = null;
	for (let i = 0; i < 20 && !playing; i++) { await sleep(500); out = await call("audio.get"); playing = out.playing; }
	await sleep(4000);
	const st1 = await ev("androidPage.vm.stats().sound ?? null");
	step("a tone played in Android plays in the page (Web Audio running, playing)", playing && out.stats?.state === "running" && (st1?.frames ?? 0) > (st0?.frames ?? 0) + 44100,
		{ pushed, audio: out, kernelFramesBefore: st0?.frames, kernelFramesAfter: st1?.frames });
	const m = await call("audio.mute", { muted: true });
	await sleep(500); // the frame's buttons follow the API asynchronously
	const remembered = await ev("localStorage.getItem('aw-muted')");
	const button = await ev("document.querySelector('.aw-mute').getAttribute('aria-pressed')");
	step("audio.mute mutes, the frame's button shows it, and it is remembered", m.muted === true && remembered === "1" && button === "true", { audio: m, remembered, button });
	await call("audio.mute", { muted: false });
	const mic = await call("audio.mic", { on: true });
	// The first seconds are silent while the browser opens the microphone (a prompt for a visitor).
	const r = await sh0("/data/local/tmp/kwaudio-test rec 10 2>&1", 300);
	const rms = Number(r.match(/loudest second rms ([\d.]+)/)?.[1] ?? 0);
	const after = await call("audio.get");
	step("audio.mic on: the browser's (fake) microphone reaches Android's recording", mic.mic === "microphone" && rms > 1000, { mic: after.mic, micState: after.micState, guest: r.trim().split("\n").join(" | ") });
	await call("audio.mic", { on: false });
	const off = await sh0("/data/local/tmp/kwaudio-test rec 1 2>&1", 300);
	step("audio.mic off: back to the mock (silence)", Number(off.match(/rms ([\d.]+)/)?.[1] ?? 1) < 50, off.trim().split("\n").join(" | "));
	const crashes = Number((await sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).trim());
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
}
const ok = results.length > 0 && results.every(Boolean);
console.log(`[audio-page] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
