#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Q6 layer 3 (journal#412): the node CPU profiles (node --cpu-prof, one per
// thread) sliced to the windows of q6-windows.json (CLOCK_MONOTONIC µs, the
// clock V8's profiler uses on Linux). Self time by function and by module,
// over all threads, per window kind.
//   node tests/android/cpuprof-slice.mjs DIR [KIND=plain]
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const [dir, kind = "plain"] = process.argv.slice(2);
const windows = JSON.parse(readFileSync(path.join(dir, "q6-windows.json"), "utf8")).filter((w) => w.kind === kind);
const files = readdirSync(dir).filter((f) => f.endsWith(".cpuprofile"));
const byFn = new Map(), byMod = new Map(), byThread = new Map();
let total = 0;
const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v);
for (const f of files) {
	const p = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
	const node = new Map(p.nodes.map((n) => [n.id, n]));
	let t = p.startTime;
	for (let i = 0; i < p.samples.length; i++) {
		const dt = p.timeDeltas[i] ?? 0;
		t += dt;
		if (!windows.some((w) => t >= w.t0 && t <= w.t1)) continue;
		const cf = node.get(p.samples[i])?.callFrame ?? {};
		const name = cf.functionName || "(anonymous)";
		const mod = cf.url ? cf.url.replace(/^.*\//, "") : name.startsWith("(") ? name : "(no url)";
		const us = Math.max(0, Math.min(dt, 100000));
		add(byFn, `${name}  [${mod}]`, us);
		add(byMod, mod, us);
		add(byThread, f.replace(/^CPU\.\d+\.\d+\.\d+\./, "").replace(".cpuprofile", ""), us);
		total += us;
	}
}
const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${(v / 1e6).toFixed(2).padStart(8)} s ${((100 * v) / total).toFixed(1).padStart(5)}%  ${k}`);
console.log(`[cpuprof] ${files.length} profiles; windows: ${windows.map((w) => `${w.app} ${((w.t1 - w.t0) / 1e6).toFixed(1)} s`).join(", ")}; sampled CPU time in them ${(total / 1e6).toFixed(1)} s (all threads)`);
console.log("[cpuprof] by thread:"); for (const l of top(byThread, 12)) console.log("  " + l);
console.log("[cpuprof] by module:"); for (const l of top(byMod, 15)) console.log("  " + l);
console.log("[cpuprof] by function:"); for (const l of top(byFn, 30)) console.log("  " + l);
