#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// E0/E1 (journal#572, #573): the emulator's speed, measured the same way on
// any unkernel build (UNKERNEL selects the checkout, as scripts/lib/android-vm.mjs
// does), so two builds compare in one sitting:
//   [RUNS=3] [SETTLE_S=60] node --cpu-prof --cpu-prof-dir=OUT tests/android/speed.mjs IMAGE.ext4 OUT [LABEL]
// A cold boot of IMAGE (in-memory overlay: the image is not written) to
// boot_completed and to the launcher's Displayed, SETTLE_S more seconds, then
// RUNS cold opens each of Settings and Gallery (force-stop, am start -W,
// TotalTime, or WaitTime where Android gives none). A cold boot rather than a
// snapshot restore, because a snapshot is bound to its kernel build: the same
// procedure works on both builds. The opens' wall-clock windows go to
// OUT/q6-windows.json (kind "plain") for tests/android/cpuprof-slice.mjs.
// Prints one JSON line and writes OUT/speed-LABEL.json.
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, out, label = "build"] = process.argv.slice(2);
if (!image || !out) { console.error("usage: speed.mjs IMAGE.ext4 OUT [LABEL]"); process.exit(2); }
const RUNS = Number(process.env.RUNS ?? 3), SETTLE_S = Number(process.env.SETTLE_S ?? 60);
const APPS = ["com.android.settings/.Settings", "com.android.gallery3d/.app.GalleryActivity"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mono = () => Number(process.hrtime.bigint() / 1000n);
const CB = process.env.HARNESS_CALLBACK;
const report = async (text) => {
	console.log(`[speed] ${text}`);
	if (CB) await fetch(CB, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uuid: crypto.randomUUID(), type: "notification", label: "speed", text: `${label}: ${text}`.slice(0, 1500) }) }).catch(() => {});
};
const median = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((p, q) => p - q); return s.length ? s[Math.floor(s.length / 2)] : null; };

const res = { label, unkernel: process.env.UNKERNEL ?? "default", image, load_start: loadavg().map((x) => +x.toFixed(2)), apps: {} };
const windows = [];
// The guest console goes to OUT/console-LABEL.txt: a boot that never completes is diagnosed from it.
const a = await bootAndroid({ image, consoleLog: path.join(out, `console-${label}.txt`), log: () => {} });
let ok = false;
try {
	await a.waitBoot();
	res.host_boot_completed_s = a.elapsed();
	await report(`boot_completed after ${res.host_boot_completed_s.toFixed(0)} s`);
	// The preset's screen sleeps after 60 s and a sleeping screen does not draw the
	// launcher (journal#263): keep it on, and wait as the page does (waitHome wakes it).
	await a.sh0("dmesg -n 1; settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP", 120).catch(() => {});
	await a.sh("input keyevent KEYCODE_HOME");
	const home = await a.waitHome({ timeoutS: 2400 });
	res.host_launcher_s = a.elapsed();
	res.launcher_by = home.by;
	await report(`launcher shown after ${res.host_launcher_s.toFixed(0)} s (${home.by}); settling ${SETTLE_S} s`);
	await sleep(SETTLE_S * 1000);
	for (const act of APPS) {
		const pkg = act.split("/")[0], times = [];
		for (let i = 0; i < RUNS; i++) {
			await a.wake();
			await a.sh0(`am force-stop ${pkg}`, 300);
			await sleep(3000);
			const w0 = mono();
			const o = await a.sh0(`am start -W -n ${act} 2>&1`, 900);
			const w1 = mono();
			windows.push({ app: pkg, kind: "plain", t0: w0, t1: w1 });
			times.push(Number(o.match(/TotalTime: (\d+)/)?.[1] ?? (/Status: ok/.test(o) ? o.match(/WaitTime: (\d+)/)?.[1] : undefined) ?? NaN));
			await a.sh("input keyevent KEYCODE_HOME");
			await sleep(5000);
		}
		res.apps[pkg] = { opens_ms: times, median_ms: median(times) };
		await report(`${pkg}: ${times.join(" / ")} ms (median ${median(times)})`);
	}
	res.crashes = Number((await a.sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).trim());
	// The JIT's own counters (unkernel JitStats, all CPUs): how much was compiled and
	// what it cost, so a threshold's effect on compiling is measured (journal#602).
	// kwemu: the tier counters, only in a -Dkwemu-stats build (journal#603).
	try {
		const st = await a.vm.stats();
		const j = st?.jit ?? {};
		res.jit = Object.fromEntries(["compiled", "freed", "failed", "refused", "bytes", "compileMs", "maxCompileMs", "maxLive"].map((k) => [k, j[k]]));
		if (st?.kwemu) res.kwemu = st.kwemu;
		if (st?.kwemuCpus) res.kwemuCpus = st.kwemuCpus;
	} catch (e) { res.jit = { error: String(e).slice(0, 200) }; }
	ok = Object.values(res.apps).every((x) => x.median_ms > 0) && res.crashes === 0;
} catch (e) {
	res.error = String(e?.stack ?? e).slice(0, 600);
} finally {
	res.load_end = loadavg().map((x) => +x.toFixed(2));
	writeFileSync(path.join(out, "q6-windows.json"), JSON.stringify(windows));
	writeFileSync(path.join(out, `speed-${label}.json`), JSON.stringify(res, null, 1));
	console.log(JSON.stringify(res));
	await report(`${ok ? "ok" : "FAIL"}: ${JSON.stringify({ boot: res.host_boot_completed_s, launcher: res.host_launcher_s, apps: Object.fromEntries(Object.entries(res.apps).map(([k, v]) => [k.split(".").pop(), v.median_ms])), crashes: res.crashes, load: [res.load_start[0], res.load_end[0]] })}`);
	try { await a.stop?.(); } catch {}
	process.exit(ok ? 0 : 1);
}
