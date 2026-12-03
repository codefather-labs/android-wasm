#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B4 (journal#131): a monkey soak on the system apps.
//   node tests/android/soak.mjs IMAGE.ext4 OUTDIR [MINUTES=30]
// Boots, waits for the launcher, then runs `monkey` with throttling on the
// system apps for MINUTES. Every minute it samples system_server's pid (a
// change is a death: crash, watchdog kill or soft reboot), kernel oopses and
// warnings in dmesg, MemAvailable, and whether monkey still runs. Crashes and
// ANRs come from the event bridge (am_crash, am_anr), each listed for triage.
// Prints the samples and one JSON summary line; OUTDIR/b4-soak-end.png.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", minutesArg = "30"] = process.argv.slice(2);
const minutes = Number(minutesArg);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const a = await bootAndroid({ image, log: () => {} });
const sum = { minutes, ok: false };
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitHome(); // Displayed, or the launcher's icons when a sleep dropped it (journal#301)
	// The system apps present in the image (no Settings: random taps there
	// can switch off the display or the network and end the run early; no
	// Camera: there is no camera).
	const want = ["com.android.launcher3", "com.android.contacts", "com.android.calendar", "com.android.deskclock",
		"com.android.documentsui", "com.android.gallery3d", "com.android.quicksearchbox", "org.chromium.webview_shell"];
	const have = (await a.sh0("pm list packages | sed 's/^package://'")).split(/\s+/);
	const pkgs = want.filter((p) => have.includes(p));
	sum.packages = pkgs;
	const ss0 = (await a.sh0("pidof system_server")).trim();
	sum.system_server_pid = ss0;
	const m0 = a.mark();
	const t0 = Date.now();
	// Monkey runs in the guest in the background, bounded by `timeout`; it
	// ignores crashes and timeouts so it keeps going, and we count them. It is
	// started on the console like any shell job: started inside sh0()'s
	// `su 0 sh -c`, it never ran (journal#198, journal#199).
	const cmd = `timeout ${minutes * 60} monkey ${pkgs.map((p) => `-p ${p}`).join(" ")} -s 42 --throttle 1000 ` +
		"--pct-syskeys 0 --pct-appswitch 10 --ignore-crashes --ignore-timeouts --ignore-security-exceptions " +
		"-v 1000000 > /data/local/tmp/monkey.txt 2>&1";
	// Through androidCmd(): monkey is a Java tool (app_process), which needs
	// Android's full mount namespace and classpath (journal#199).
	await a.vm.write(`su 0 sh -c '${a.androidCmd(cmd).replace(/'/g, "'\\''")} &'\n`);
	// It must be running, or the soak proves nothing.
	let running = "";
	await a.until("ps -A -o NAME | grep -c monkey; wc -l < /data/local/tmp/monkey.txt", (o) => {
		running = o.trim().replace(/\s+/g, " ");
		const [n, lines] = running.split(" ").map(Number);
		return n > 0 && lines > 5;
	}, { timeoutS: 300, everyS: 10, what: "monkey running" });
	console.log(`[soak] monkey running (processes, log lines): ${running}`);
	sum.monkey_started = true;
	const samples = [];
	let deaths = 0, last = ss0;
	while ((Date.now() - t0) / 60000 < minutes) {
		await sleep(60000);
		const o = await a.sh0("echo ss=$(pidof system_server); echo k=$(dmesg | grep -cE 'Oops|BUG:|Kernel panic|WARNING:'); " +
			"echo mem=$(grep MemAvailable /proc/meminfo | tr -s ' ' | cut -d' ' -f2); echo monkey=$(ps -A -o NAME | grep -c monkey)", 600)
			.catch((e) => `error=${e}`);
		const g = (k) => o.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
		const s = { min: Math.round((Date.now() - t0) / 60000), ss: g("ss"), kernel: Number(g("k")) || 0, mem_kib: Number(g("mem")) || 0, monkey: g("monkey") };
		if (s.ss && s.ss !== last) { deaths++; last = s.ss; }
		samples.push(s);
		console.log(`[soak] ${JSON.stringify(s)}`);
	}
	const ev = a.events().slice(m0);
	const crashes = ev.filter((e) => e.tag === "am_crash" || (e.tag === "AndroidRuntime" && /FATAL/.test(e.msg)));
	const anrs = ev.filter((e) => e.tag === "am_anr");
	sum.system_server_deaths = deaths;
	sum.soft_reboots = ev.filter((e) => e.tag === "boot_progress_start").length;
	sum.kernel_oops_warn = Math.max(0, ...samples.map((s) => s.kernel));
	sum.mem_kib = { first: samples[0]?.mem_kib, min: Math.min(...samples.map((s) => s.mem_kib || Infinity)), last: samples.at(-1)?.mem_kib };
	sum.crashes = crashes.map((e) => e.msg.slice(0, 200));
	sum.anrs = anrs.map((e) => e.msg.slice(0, 200));
	// Events monkey attempted: sent, app switches, and injections that timed
	// out while a just-started app had no focused window yet (journal#199).
	const counts = (await a.sh0("grep -cE '^:Sending|^:Switch|Injection Failed' /data/local/tmp/monkey.txt; grep -c 'Injection Failed' /data/local/tmp/monkey.txt; grep -c '^:Switch' /data/local/tmp/monkey.txt"))
		.trim().split(/\s+/).map(Number);
	[sum.monkey_events, sum.monkey_injection_failed, sum.monkey_app_switches] = counts;
	console.log("[soak] monkey tail:\n" + await a.sh0("tail -5 /data/local/tmp/monkey.txt"));
	await a.frame(path.join(outDir, "b4-soak-end.png"));
	// Monkey must have kept running and sending events through the soak.
	sum.monkey_ran_to_end = samples.slice(0, -1).every((s) => Number(s.monkey) > 0);
	sum.ok = sum.monkey_started && sum.monkey_ran_to_end && sum.monkey_events > 100 && deaths === 0 && sum.soft_reboots === 0 && sum.kernel_oops_warn === 0;
} catch (e) {
	sum.error = String(e);
}
console.log(JSON.stringify(sum));
a.stop();
process.exit(sum.ok ? 0 : 1);
