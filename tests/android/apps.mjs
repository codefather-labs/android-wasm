#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// B3 (journal#130): installing, launching and removing apps on Android 16.
//   node tests/android/apps.mjs IMAGE.ext4 OUTDIR APK...
// One cold boot. For each APK: copy it in over vsock (push(), kwvsget),
// `pm install`, `pm list packages`, the launcher activity by
// `cmd package resolve-activity`, `am start -W`, its Displayed from the event
// bridge, a frame of its UI, `pm uninstall`; at the end, crashes in
// `logcat -b crash`. The APKs come from F-Droid (open source): a pure Java
// one, a Kotlin/Compose one and one with native arm64 code.
import path from "node:path";
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, outDir = ".", ...apks] = process.argv.slice(2);
if (!image || !apks.length) {
	console.error("usage: apps.mjs IMAGE.ext4 OUTDIR APK...");
	process.exit(2);
}
const results = [];
const step = (name, ok, detail = "") => {
	results.push({ name, ok });
	console.log(`[apps] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const one = (s) => s.trim().replace(/\s*\n\s*/g, " | ");
const a = await bootAndroid({ image });
try {
	await a.waitBoot();
	// A boot-time Log.wtf whose stack rotates out of logcat by the end of the
	// run (journal#182): read it right after the boot.
	console.log(`[apps] wtf stack "invalid display: 0" (after boot):\n` +
		await a.sh0("logcat -d -b main -b system | grep -m1 -B2 -A16 'invalid display: 0'"));
	await a.sh("input keyevent KEYCODE_HOME");
	await a.waitHome(); // Displayed, or the launcher's icons when a sleep dropped it (journal#301)
	for (const apk of apks) {
		const base = path.basename(apk);
		// The package name from the file name F-Droid gives (PKG_VERSIONCODE.apk).
		const pkg = base.replace(/_\d+\.apk$/, "");
		const guest = `/data/local/tmp/${base}`;
		try {
			const p = await a.push(apk, guest);
			step(`${pkg}: copied in`, true, `${(p.bytes / 1048576).toFixed(1)} MiB in ${p.seconds.toFixed(1)} s, sha256 matches`);
			const inst = await a.sh0(`pm install -r '${guest}' 2>&1`, 1800);
			step(`${pkg}: pm install`, /^Success/m.test(inst), one(inst));
			const listed = await a.sh0(`pm list packages ${pkg}`);
			step(`${pkg}: pm list packages`, new RegExp(`^package:${pkg.replace(/\./g, "\\.")}$`, "m").test(listed), one(listed));
			const act = (await a.sh0(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg} | tail -1`)).trim();
			// A person wakes the phone before opening an app: the preset's
			// 60 s timeout may have put the screen to sleep during the install,
			// and an app started on a sleeping screen is never shown (journal#268).
			await a.wake();
			const m = a.mark();
			const st = await a.sh0(`am start -W -n '${act}' 2>&1`, 1800);
			step(`${pkg}: am start -W`, /Status: ok/.test(st) && !/Error/.test(st), one(st.split("\n").filter((l) => /Status|Activity|TotalTime|Error/.test(l)).join("\n")));
			const shown = await a.waitEvent((e) => e.tag === "ActivityTaskManager" && e.msg.startsWith(`Displayed ${pkg}/`),
				{ timeoutS: 900, what: `${pkg} Displayed`, after: m }).catch(() => null);
			step(`${pkg}: its activity displayed`, !!shown, shown?.msg ?? "no Displayed event");
			// Let the first frame settle, then keep it as the proof of its UI.
			await new Promise((r) => setTimeout(r, 15000));
			await a.frame(path.join(outDir, `b3-${pkg}.png`));
			// The app may still be on its splash screen (journal#269): poll for
			// its resumed activity up to 90 s, and say how long it took.
			let top = "";
			const t0 = Date.now();
			for (let i = 0; i < 10 && !top.includes(pkg); i++) {
				if (i) await new Promise((r) => setTimeout(r, 10000));
				top = await a.sh0("dumpsys activity activities | grep -m2 -E 'topResumedActivity|ResumedActivity:'");
			}
			step(`${pkg}: resumed on top`, top.includes(pkg), `${one(top) || "no resumed activity"} (${((Date.now() - t0) / 1000).toFixed(0)} s after the frame)`);
			// The app's own native libraries mapped in its process: proof that
			// kwemu loaded (and so ran the init code of) its arm64 .so files.
			// Extracted libraries show as /data/app/.../lib/arm64/*.so; ones
			// stored uncompressed in the APK are mapped straight from base.apk,
			// and only native code maps it executable (r-xp).
			const libs = async () => (await a.sh0(`p=$(pidof ${pkg}); [ -n "$p" ] && { grep -oE '/data/app/[^ ]*\\.so$' /proc/$p/maps | sed 's|.*/||' | sort -u; ` +
				`n=$(grep -E ' r-xp .*/data/app/.*/base\\.apk$' /proc/$p/maps | wc -l); [ "$n" -gt 0 ] && echo "base.apk:r-xp*$n"; } | tr '\\n' ' '`)).trim();
			let so = await libs();
			// Binary Eye loads its barcode decoder (libzxingcpp_android.so) for
			// scanning: open its scanner screen too (there is no camera here).
			if (pkg === "de.markusfisch.android.binaryeye") {
				// Grant the camera, or the scanner stops at the permission dialog.
				await a.sh0(`pm grant ${pkg} android.permission.CAMERA 2>&1`);
				await a.wake();
				await a.sh0(`am start -W -n ${pkg}/.activity.CameraActivity 2>&1`, 900);
				await new Promise((r) => setTimeout(r, 15000));
				await a.frame(path.join(outDir, `b3-${pkg}-scanner.png`));
				so = await libs();
			}
			console.log(`[apps] ${pkg}: own native libraries mapped: ${so || "none"}`);
			// The proof of native arm64 code in an app (journal#130): Termux opens
			// its terminal through its own JNI library, libtermux.so, at launch.
			// Binary Eye's decoder loads only on a camera frame, and there is no
			// camera here, so its line above is information only (journal#191).
			// On first launch Termux loads libtermux-bootstrap.so, installs its
			// bootstrap and only then opens a session through libtermux.so
			// (journal#192): wait for that, and for the session's shell, a
			// process of Termux's uid other than the app itself.
			if (pkg === "com.termux") {
				let shell = "";
				await a.until(`p=$(pidof ${pkg}); grep -q 'libtermux\\.so$' /proc/$p/maps && echo LIB; ` +
					`u=$(stat -c %u /data/data/${pkg}); ps -A -o UID,PID,NAME | awk -v u=$u '$1==u && $3!="${pkg}" {print $2, $3}'`,
				(o) => { shell = o.trim(); return /LIB/.test(o) && /\d+ \S*(sh|bash|login)\b/.test(o); },
				{ timeoutS: 900, everyS: 10, what: "Termux session" }).catch(() => {});
				so = await libs();
				await a.frame(path.join(outDir, `b3-${pkg}-session.png`));
				step(`${pkg}: its native arm64 JNI library loaded`, /libtermux\.so/.test(so), so || "none");
				step(`${pkg}: its terminal session runs a shell`, /\d+ \S*(sh|bash|login)\b/.test(shell), shell.replace(/\s*\n\s*/g, " | ") || "none");
			}
			const un = await a.sh0(`pm uninstall ${pkg} 2>&1`, 900);
			step(`${pkg}: pm uninstall`, /^Success/m.test(un), one(un));
			await a.sh0(`rm -f '${guest}'`);
		} catch (e) {
			step(`${pkg}`, false, String(e));
		}
		await a.sh("input keyevent KEYCODE_HOME");
	}
	const crash = await a.sh0("logcat -d -b crash | grep -cE 'FATAL EXCEPTION|Fatal signal'");
	step("no crashes in logcat -b crash", /^0\s*$/m.test(crash), `count ${crash.trim()}`);
	if (!/^0\s*$/m.test(crash)) console.log("[apps] crash log:\n" + await a.sh0("logcat -d -b crash | tail -40"));
	// The stacks of three Log.wtf seen on every cold boot (journal#178,
	// journal#180's run): who calls them.
	for (const w of ["must be FLAG_ONEWAY", "invalid display: 0", "UPDATE_CT_LOGS"])
		console.log(`[apps] wtf stack "${w}":\n` + await a.sh0(`logcat -d -b main -b system | grep -m1 -A16 '${w}'`));
} catch (e) {
	step("scenario", false, String(e));
}
a.stop();
const bad = results.filter((r) => !r.ok).length;
console.log(`[apps] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
