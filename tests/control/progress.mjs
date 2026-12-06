#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The engine's start-up progress (scripts/lib/progress.mjs), with a fake
// clock and, through makeDevice, fake bridge events: steps in order, never
// back, a creep that never reaches the next step, tips that rotate, the log
// line, and the device moving it from Android's boot events.
//   node tests/control/progress.mjs
import { createProgress, GPU_SNAP_STAGES, progressLine, STAGES, TIPS } from "../../scripts/lib/progress.mjs";

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[progress] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
let clock = 1_000_000;
const seen = [];
const p = createProgress({ now: () => clock, onChange: (s) => seen.push(s) });
step("before Start it is 0% and not started", p.snapshot().percent === 0 && p.snapshot().key === null && p.snapshot().elapsedS === 0);
p.stage("check");
p.stage("kernel");
p.stage("kernel-up");
const k = p.snapshot();
step("host steps move the bar", k.key === "kernel-up" && k.percent === 9 && k.step === "Starting the kernel", JSON.stringify(k));
p.stage("boot_progress_pms_ready");
step("a skipped step is fine; a step already passed is ignored", p.stage("boot_progress_start") === false && p.snapshot().percent === 42);
for (let i = 0; i < 1200; i++) { clock += 500; p.tick(); } // ten minutes in pms_ready
const c = p.snapshot();
step("the creep moves towards the next step but never reaches it", c.percent > 42 && c.percent < 76, `${c.percent}% after ${c.elapsedS} s`);
const tips = new Set(seen.map((s) => s.tip));
step("tips rotate while it waits", tips.size >= 10 && [...tips].every((t) => TIPS.includes(t)), `${tips.size} different tips seen`);
step("the log line names the step, time and typical time", /^ +\d+% Android: starting the activity manager \(the longest step\) \(10:\d\d, usually 10–15 min\)$/.test(progressLine(c)), progressLine(c));
step("the longest step carries its pinned note that slow is normal", /marathon step/.test(c.note ?? "") && /does not mean anything broke/.test(c.note), c.note);
p.stage("ready");
step("other steps have no pinned note", p.snapshot().note === null);
step("ready is 100% and done", p.snapshot().percent === 100 && p.snapshot().done === true);
step("the stages are in order of their percent", STAGES.every((s, i) => i === 0 || s[1] > STAGES[i - 1][1]));

// The quick start's path (journal#362): steps, a byte-driven download, the fallback.
{
	let clk = 5_000_000;
	const q = createProgress({ now: () => clk });
	q.usePath("snapshot");
	q.stage("check");
	q.stage("snap-download");
	q.bytes(0, 400);
	const a0 = q.snapshot().percent;
	q.bytes(200, 400);
	const a1 = q.snapshot().percent;
	q.bytes(400, 400);
	const a2 = q.snapshot().percent;
	step("the quick start's download moves the bar by bytes, not time", a0 === 6 && a1 >= 43 && a1 <= 44 && a2 === 81 && q.snapshot().path === "snapshot", `${a0}% → ${a1}% at half → ${a2}% at all`);
	q.stage("snap-unpack");
	q.stage("snap-restore");
	q.stage("ready");
	const done = q.snapshot();
	step("the quick start ends ready with its own typical time", done.done && done.percent === 100 && done.typical.high <= 300 && /usually \d+–\d+ s\)$/.test(progressLine(done)), progressLine(done));
	const f = createProgress({ now: () => clk });
	f.usePath("snapshot");
	f.stage("snap-download");
	f.bytes(100, 400);
	f.usePath("cold");
	f.stage("kernel");
	const fs = f.snapshot();
	step("a failed quick start switches to the cold boot's steps without the bar going back", fs.path === "cold" && fs.key === "kernel" && fs.percent >= 6 && fs.typical.low === 600, JSON.stringify({ key: fs.key, percent: fs.percent, path: fs.path }));
}

// Through makeDevice: Android's boot events move the device's own progress.
const { makeDevice, consoleSink } = await import("../../scripts/lib/device.mjs");
let handler = null;
const vm = { vsock: { listen: (port, fn) => { handler = fn; } }, write: async () => {} };
const d = makeDevice(vm, consoleSink(), { width: 1440, height: 3120 });
const enc = new TextEncoder();
step("a device has its own progress", typeof d.progress?.snapshot === "function" && d.progress.snapshot().key === null);
// The bridge's wire format: logcat -v epoch lines (device.mjs parseEvent).
const lines = ["boot_progress_start: 12250", "boot_progress_pms_ready: 47321", "kwevents: boot_completed"]
	.map((m, i) => `  1764509123.${100 + i}  ${400 + i}  ${400 + i} I ${m}\n`);
const stream = new ReadableStream({ start(c) { for (const l of lines) c.enqueue(enc.encode(l)); c.close(); } });
handler?.({ readable: stream });
await new Promise((r) => setTimeout(r, 200));
const ds = d.progress.snapshot();
step("Android's boot events move it (bridge → device → progress)", ds.key === "boot_completed" && ds.percent === 90, JSON.stringify({ key: ds.key, percent: ds.percent }));
// The GPU quick start's path (G6, journal#528): a small download, then Android restarts its graphics.
{
	let t = 5_000_000;
	const g = createProgress({ now: () => t });
	g.setGpu(true);
	g.usePath("gpu-snapshot");
	g.stage("check");
	g.stage("snap-download");
	g.bytes(40, 80);
	const half = g.snapshot().percent;
	step("GPU snapshot: the download follows the bytes", half > 5 && half < 20, `${half}% at half the bytes`);
	g.stage("snap-unpack");
	g.stage("snap-restore");
	g.stage("graphics");
	step("GPU snapshot: the graphics restart is its own step, well below 90%", g.snapshot().key === "graphics" && g.snapshot().percent === 28 && /graphics on your GPU/.test(g.snapshot().step), JSON.stringify(g.snapshot()));
	g.stage("boot_progress_start");
	g.stage("boot_progress_pms_ready");
	step("GPU snapshot: Android's restart events move the bar", g.snapshot().percent === 58 && g.snapshot().path === "gpu-snapshot", JSON.stringify(g.snapshot()));
	step("GPU snapshot: a step already passed is ignored", g.stage("boot_progress_preload_start") === false && g.snapshot().percent === 58);
	g.stage("boot_progress_enable_screen");
	g.stage("ready");
	step("GPU snapshot: ready is 100% and done", g.snapshot().percent === 100 && g.snapshot().done);
	step("GPU snapshot: typical time is the measured 2–5 min", g.snapshot().typical.low === 120 && g.snapshot().typical.high === 300);
	step("GPU snapshot: steps in order of their percent", GPU_SNAP_STAGES.every((s, i) => i === 0 || s[1] > GPU_SNAP_STAGES[i - 1][1]));
	const gtips = new Set();
	const h = createProgress({ now: () => t, tipEveryS: 1 });
	h.setGpu(true);
	h.stage("check");
	for (let i = 0; i < 60; i++) { t += 1000; h.tick(); gtips.add(h.snapshot().tip); }
	step("a GPU start never shows a tip that says it all runs on the CPU", [...gtips].every((x) => !/\bCPU\b|in software/.test(x)) && gtips.size >= 5, `${gtips.size} tips`);
}
const bad = results.filter((r) => !r).length;
console.log(`[progress] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
