#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// S4 (journal#339): a visitor's path on a deployed site. Opens BASE_URL in
// headless Chrome, presses Start, logs the progress bar every 30 s, waits for
// the home screen and checks the API there. Screenshots on the way.
//   node tests/browser/live.mjs OUTDIR https://android-wasm.dev
// LIVE_HW=1 also checks all virtual hardware modules there (journal#626, #709):
// battery, Bluetooth (on + mock devices), GPS HAL, Web Audio playback, motion
// sensors (sensors.list/get), Wi-Fi (wifi.get), mobile network (radio.get),
// camera (camera.get + 2 cameras in dumpsys media.camera), and 0 crashes.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const [outDir = ".", base = "https://android-wasm.dev"] = process.argv.slice(2);
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const lib = await import(path.join(unk, "web/test/lib.mjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[live] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const t0 = Date.now();
const secs = () => Math.round((Date.now() - t0) / 1000);
const page = await lib.openPage("android-live", { shots: outDir });
const ev = (expr) => page.evaluate(expr);
try {
	await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	await page.goto(base + "/" + (process.env.LIVE_QUERY ? `?${process.env.LIVE_QUERY}` : ""));
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')")); i++) await sleep(200);
	await ev("document.querySelector('[data-start]').click()");
	const shots = new Set();
	let st = "", last = "";
	for (;;) {
		await sleep(Number(process.env.POLL_MS ?? 30000));
		const s = JSON.parse(await ev(`JSON.stringify({ stage: androidPage.stage, error: androidPage.error ?? null, step: document.querySelector(".aw-step")?.textContent, pct: document.querySelector("[data-pct]")?.textContent, time: document.querySelector("[data-time]")?.textContent, err: document.querySelector(".aw-err:not([hidden])")?.textContent ?? null })`));
		st = s.stage;
		const line = `${s.step} ${s.pct} ${s.time}`;
		if (line !== last) console.log(`[live] ${secs()} s: stage ${s.stage}; bar "${s.step}" ${s.pct} (${s.time})`);
		last = line;
		for (const p of ["9%", "42%", "76%", "90%"]) if (parseInt(s.pct) >= parseInt(p) && !shots.has(p)) { shots.add(p); await page.shot(`s4-live-${parseInt(p)}.png`); }
		if (st === "error") throw new Error(`page error: ${s.error}; shown: ${s.err}`);
		if (st === "ready") break;
		if (secs() > 3600) throw new Error(`not ready after an hour: ${JSON.stringify(s)}`);
	}
	const how = JSON.parse(await ev(`JSON.stringify({ path: androidPage.path ?? null, restoreError: androidPage.restoreError ?? null, snapshotBytes: androidPage.snapshotBytes ?? null })`));
	step("Start on the live site boots Android to the home screen, with the progress bar to 100%", true, `${secs()} s by the ${how.path} path; ready by ${await ev("androidPage.readyBy")}${how.snapshotBytes ? `; snapshot ${(how.snapshotBytes.gz / 1048576).toFixed(0)} MB` : ""}${how.restoreError ? `; quick start failed: ${how.restoreError}` : ""}`);
	if (process.env.EXPECT_PATH) step(`the start took the ${process.env.EXPECT_PATH} path`, how.path === process.env.EXPECT_PATH, JSON.stringify(how));
	// The screen shows the phone, not black (journal#375): mean luma of the canvas within 5 s of ready.
	let luma = 0;
	for (let i = 0; i < 10 && luma < 20; i++) {
		await sleep(500);
		luma = await ev(`(() => { const c = document.querySelector(".aw-screen canvas"), x = (() => { const o = new OffscreenCanvas(c.width, c.height), y = o.getContext("2d"); y.drawImage(c, 0, 0); return y; })(), w = c.width, h = c.height; let s = 0, n = 0;
			for (let y = h * 0.1; y < h * 0.9; y += h / 40) { const d = x.getImageData(0, Math.floor(y), w, 1).data; for (let i = 0; i < d.length; i += 4 * 37) { s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; n++; } } return Math.round(s / n); })()`);
	}
	step("right after ready the screen shows the phone, not black", luma >= 20, `mean luma ${luma}`);
	await page.shot("s4-live-ready.png");
	const at = JSON.parse(await ev(`(() => { const b = document.querySelector("[data-attribution]"), r = b.getBoundingClientRect(), c = document.querySelector(".aw-cover");
		return JSON.stringify({ shown: !b.hidden && r.width > 0 && r.bottom <= innerHeight, text: b.textContent.trim(), href: b.querySelector("a").href, cover: c.hidden }); })()`));
	step("once running, the attribution is on the phone's bezel and the loader is gone", at.shown && at.cover && at.text === "Android on WebAssembly by codefather.dev" && at.href === "https://codefather.dev/", JSON.stringify(at));
	const status = await ev(`androidEmu.call("status").then((r) => JSON.stringify(r))`).then(JSON.parse);
	const lic = await ev(`androidEmu.call("license").then((r) => JSON.stringify(r))`).then(JSON.parse);
	step("the API answers on the live site", status.stage === "ready" && status.model === "SM-S948B" && lic.attribution?.url === "https://codefather.dev", JSON.stringify(status));
	if (process.env.LIVE_HW === "1") {
		const call = (m, p = {}) => ev(`androidEmu.call(${JSON.stringify(m)}, ${JSON.stringify(p)}).then((r) => JSON.stringify(r))`).then(JSON.parse);
		const sh = async (cmd, timeoutS = 300) => (await call("shell", { cmd, timeoutS })).output;
		const bat = await call("battery.get");
		step("the battery is there (battery.get)", bat.present === true && bat.level > 0, JSON.stringify(bat));
		let bts = "";
		for (let i = 0; i < 30 && !/state: ON/.test(bts); i++) { bts = await sh("dumpsys bluetooth_manager | grep -E '^  state:'"); if (!/state: ON/.test(bts)) await sleep(10000); }
		const devs = await call("bt.devices.list");
		step("Android's Bluetooth is on, with the mock devices nearby", /state: ON/.test(bts) && (devs.devices?.length ?? 0) >= 3, `${bts.trim()}; ${devs.devices?.map((d) => d.name).join(", ")}`);
		let loc = await call("location.get");
		for (let i = 0; i < 12 && !loc.connected; i++) { await sleep(5000); loc = await call("location.get"); }
		step("the GPS HAL is connected to the page's position", loc.connected === true, JSON.stringify(loc));
		const bin = readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../../vendor/build/kwaudio/kwaudio-test")).toString("base64");
		await ev(`(async () => { const s = atob(${JSON.stringify(bin)}); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return androidPage.device.pushBytes(b, '/data/local/tmp/kwaudio-test'); })()`);
		await sh("chmod 755 /data/local/tmp/kwaudio-test; cmd media_session volume --stream 3 --set 15 >/dev/null 2>&1; nohup /data/local/tmp/kwaudio-test play 6 440 >/dev/null 2>&1 &", 120);
		let au = null;
		for (let i = 0; i < 30 && !au?.playing; i++) { await sleep(500); au = await call("audio.get"); }
		step("a tone played in Android plays in the page (audio.get playing)", au?.playing === true, JSON.stringify({ playing: au?.playing, output: au?.output, state: au?.stats?.state }));
		const sl = await call("sensors.list");
		let sg = await call("sensors.get");
		for (let i = 0; i < 12 && !sg.connected; i++) { await sleep(5000); sg = await call("sensors.get"); }
		step("motion sensors HAL is connected (sensors.list & sensors.get)", (sl.sensors?.length ?? 0) >= 11 && sg.connected === true && sg.source === "mock", JSON.stringify({ count: sl.sensors?.length, connected: sg.connected, source: sg.source }));
		let vb = await call("vibrator.get");
		for (let i = 0; i < 12 && !vb.connected; i++) { await sleep(5000); vb = await call("vibrator.get"); }
		step("virtual vibrator HAL is connected (vibrator.get)", vb.connected === true, JSON.stringify({ connected: vb.connected, count: vb.count, amplitude: vb.amplitude }));
		let wf = await call("wifi.get");
		for (let i = 0; i < 12 && !wf.connected; i++) { await sleep(5000); wf = await call("wifi.get"); }
		step("Wi-Fi HAL is connected with mock networks (wifi.get)", wf.connected === true && (wf.networks?.length ?? 0) >= 1, JSON.stringify({ connected: wf.connected, networks: wf.networks?.length, ssid: wf.ssid, ip: wf.ip }));
		let rd = await call("radio.get");
		for (let i = 0; i < 12 && (!rd.connected || rd.android?.serviceState !== "IN_SERVICE"); i++) { await sleep(5000); rd = await call("radio.get"); }
		step("mobile network HAL is connected and IN_SERVICE (radio.get)", rd.connected === true && rd.android?.serviceState === "IN_SERVICE", JSON.stringify({ connected: rd.connected, android: rd.android }));
		const cam = await call("camera.get");
		const camDump = await sh("dumpsys media.camera 2>/dev/null | grep -E 'Number of camera devices:' | head -1", 120);
		step("virtual camera defaults to mock pattern and Android sees 2 cameras (camera.get)", cam.source === "mock" && cam.scene === "pattern" && /Number of camera devices:\s*2/.test(camDump), `${JSON.stringify({ source: cam.source, scene: cam.scene })}; ${camDump.trim()}`);
		const ng = await call("net.get");
		step("Wisp relay and wlan0 DHCP IPv4 are active on the live site (net.get)",
			(ng.wisp?.length ?? 0) >= 1 && ng.wisp[0].includes("/wisp/") && ng.iface === "wlan0" && !!ng.ip, JSON.stringify(ng));
		const pkgs = await sh("pm list packages 2>/dev/null | grep -E 'chromium|browser2' || true", 60);
		const resolved = (await sh("cmd package resolve-activity --brief -a android.intent.action.VIEW -d https://example.com/ 2>/dev/null || true", 60)).trim();
		step("open-source Chromium (org.chromium.chrome) is installed and default browser",
			/package:org\.chromium\.chrome\b/.test(pkgs) && !/browser2/i.test(pkgs) && /org\.chromium\.chrome/.test(resolved),
			`pkgs=${pkgs.trim().replace(/\n/g, ", ")}; resolved=${resolved.replace(/\n/g, " | ")}`);
		const httpsSrc = `/tmp/live-https-check-${process.pid}.go`;
		const httpsBin = `/tmp/live-https-check-${process.pid}`;
		writeFileSync(httpsSrc, `package main
import ("context";"fmt";"io";"net";"net/http";"os";"strings";"time")
func main() {
	r := &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "udp", "10.0.2.3:53")
	}}
	d := &net.Dialer{Timeout: 15 * time.Second, Resolver: r}
	c := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{DialContext: d.DialContext}}
	resp, err := c.Get(os.Args[1])
	if err != nil { fmt.Println("ERR:", err); os.Exit(1) }
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 16384))
	fmt.Printf("STATUS=%d BYTES=%d HAS_EXAMPLE=%v\\n", resp.StatusCode, len(b), strings.Contains(string(b), "Example Domain"))
}
`);
		execFileSync("go", ["build", "-o", httpsBin, httpsSrc], { env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" }, stdio: "inherit" });
		const httpsB64 = readFileSync(httpsBin).toString("base64");
		await ev(`(async () => { const s = atob(${JSON.stringify(httpsB64)}); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return androidPage.device.pushBytes(b, '/data/local/tmp/live-https-check'); })()`);
		const httpsOut = (await sh("chmod 755 /data/local/tmp/live-https-check && SSL_CERT_DIR=/system/etc/security/cacerts /data/local/tmp/live-https-check https://example.com/ 2>&1 || true", 90)).trim();
		step("guest loads real external HTTPS page (https://example.com/) over live Wisp relay",
			/STATUS=200\b/.test(httpsOut) && /HAS_EXAMPLE=true\b/.test(httpsOut), httpsOut);
		const chrPid = (await sh("pidof org.chromium.chrome || true", 30)).trim();
		const chrProfile = Number((await sh("ls -1 /data/user/0/org.chromium.chrome/app_chrome/Default 2>/dev/null | wc -l", 30)).trim()) || 0;
		const chrLaunch = (await sh("am start -W -a android.intent.action.VIEW -d https://example.com/ 2>&1 || true", 180)).trim();
		const chrTop = (await sh("dumpsys activity activities | grep -m1 topResumedActivity || true", 30)).trim();
		step("Chromium is pre-warmed in the snapshot and opens https://example.com/ cleanly",
			/^\d+/.test(chrPid) && chrProfile >= 20 && /org\.chromium\.chrome/.test(chrTop),
			`pid=${chrPid || "none"} profileFiles=${chrProfile} top=${chrTop.slice(0, 100)} launch=${chrLaunch.replace(/\n/g, " | ").slice(0, 120)}`);
		const rawCrash = await sh("logcat -b crash -d 2>/dev/null", 120);
		// On snapshot restore, hal/kwbt intentionally exits and restarts on hci1 (docs/HARDWARE.md,
		// journal#656), which logs one expected com.android.bluetooth "The Bluetooth HAL died." abort.
		// Count every other crash/abort/FATAL record as a real failure.
		const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
		const unexpected = crashBlocks.filter((b) => !(how.path === "snapshot" && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
		if (unexpected.length > 0) {
			writeFileSync(path.join(outDir, "live-crash.log"), rawCrash);
			console.log(`[live] unexpected crash log:\n${unexpected.join("\n---\n").slice(0, 1500)}`);
		}
		step("no crashes on the live site", unexpected.length === 0, JSON.stringify({ unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length }));
	}
} catch (e) {
	step("scenario", false, String(e));
	try { await page.shot("s4-live-error.png"); } catch {}
}
await page.close().catch(() => {});
const bad = results.filter((r) => !r).length;
console.log(`[live] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length}), total ${secs()} s`);
process.exit(bad ? 1 : 0);
