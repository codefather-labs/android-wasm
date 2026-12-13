#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// T6-2 (journal#18, #717, #719): browser outbound networking via Wisp v1 relay
// and Android global HTTP proxy (net.get, net.proxy.get, net.proxy.set).
//   ANDROID_IMAGE=…/android16-hwc.ext4 UNKERNEL=… node tests/browser/net.mjs OUTDIR [PORT=19564]
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19564"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[net-page] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

// 1. Local test HTTP proxy server: logs every proxied request and responds 200 OK.
const proxyLog = [];
const proxySrv = http.createServer((req, res) => {
	proxyLog.push({ method: req.method, url: req.url, host: req.headers.host });
	res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
	res.end("<html><head><title>T6-PROXY-OK</title></head><body><h1>T6-PROXY-OK</h1></body></html>");
});
await new Promise((r) => proxySrv.listen(0, "127.0.0.1", r));
const proxyPort = proxySrv.address().port;

// 2. Local Wisp v1 relay (--allow-loopback so 127.0.0.1.nip.io:<proxyPort> reaches proxySrv).
const wispBin = path.join("/tmp", `wisp-relay-browser-${process.pid}`);
execFileSync("go", ["build", "-o", wispBin, "."], { cwd: path.join(repo, "relay/wisp"), stdio: "inherit" });
const wispPort = 19900 + Math.floor(Math.random() * 900);
const wispProc = spawn(wispBin, [
	"--listen", `127.0.0.1:${wispPort}`,
	"--path", "/wisp/",
	"--allow-loopback",
], { stdio: ["ignore", "pipe", "pipe"] });
wispProc.stderr.on("data", (b) => appendFileSync(path.join(outDir, "wisp-relay.log"), b));
for (let i = 0; i < 50; i++) {
	try { if ((await fetch(`http://127.0.0.1:${wispPort}/healthz`)).ok) break; } catch {}
	await sleep(100);
}
const wispUrl = `ws://127.0.0.1:${wispPort}/wisp/`;

// 3. Vite dev server + headless Chrome.
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
	{ cwd: repo, env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" }, stdio: ["ignore", "pipe", "pipe"] });
vite.stderr?.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 37000 + Math.floor(Math.random() * 8000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", ["--headless=new", "--no-sandbox", "--window-size=1280,900",
	`--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/net-chrome-${process.pid}`, "about:blank"], { stdio: "ignore" });
const cleanup = () => {
	try { chrome.kill(); } catch {}
	try { vite.kill(); } catch {}
	try { wispProc.kill(); } catch {}
	try { proxySrv.close(); } catch {}
};
process.on("exit", cleanup);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { cleanup(); process.exit(143); });

let target;
for (let i = 0; i < 400 && !target; i++) { await sleep(150); try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {} }
if (!target) { console.error("[net-page] Chrome did not open its debugging port"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "net-page-console.txt");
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
const sh0 = (cmd, t = 180) => ev(`androidPage.device.sh0(${JSON.stringify(cmd)}, ${t})`, (t + 60) * 1000);

try {
	await send("Runtime.enable");
	await send("Page.enable");
	await send("Page.navigate", { url: `${base}/?testHooks=1&wisp=${encodeURIComponent(wispUrl)}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const box = await ev("(() => { const r = document.querySelector('[data-start]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });

	let s = {}, lastStep = "";
	for (let i = 0; i < 900 && s.stage !== "ready" && s.stage !== "error"; i++) {
		await sleep(3000);
		s = await ev("({ stage: androidPage.stage, path: androidPage.path, step: androidPage.progress?.snapshot?.().step ?? '', error: androidPage.error ?? null })").catch(() => ({}));
		if (s.step && s.step !== lastStep) { lastStep = s.step; console.log(`[net-page] boot: ${s.step}`); }
	}
	step("cold boot with Wisp networking reaches ready", s.stage === "ready", s);
	if (s.stage !== "ready") throw new Error("not ready");

	// Keep screen awake for Browser2 checks.
	await sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard", 60);

	// Enable Wi-Fi, wait for scan to see Home-WiFi-5G, then connect so wlan0 gets DHCP from unkernel NetStack (10.0.2.15).
	await sh0("cmd wifi set-wifi-enabled enabled 2>/dev/null || svc wifi enable 2>/dev/null", 60);
	for (let i = 0; i < 12; i++) {
		await sh0("cmd wifi start-scan 2>/dev/null || true", 60);
		await sleep(3000);
		const scan = await sh0("cmd wifi list-scan-results 2>/dev/null", 60);
		if (scan.includes("Home-WiFi-5G")) break;
	}
	await call("wifi.connect", { ssid: "Home-WiFi-5G" });
	let ng = {};
	for (let i = 0; i < 24; i++) {
		await sleep(2500);
		ng = await call("net.get");
		if (ng.ip) break;
	}
	if (!ng.ip) {
		const diag = await sh0("ip link; ip -4 addr; dumpsys wifi | grep -E 'Wi-Fi is|mNetworkInfo|Supplicant state|Currently Connected' | head -12", 60);
		console.log(`[net-page] diag:\n${diag}`);
	}
	step("net.get reports Wisp relay and DHCP IPv4 on wlan0",
		ng.iface === "wlan0" && !!ng.ip && ng.wisp?.[0] === wispUrl, ng);

	// 1. Outbound TCP/HTTP from guest over wlan0 -> Wisp -> real Internet.
	const httpOut = await sh0("printf 'HEAD / HTTP/1.1\\r\\nHost: android-wasm.dev\\r\\nConnection: close\\r\\n\\r\\n' | nc android-wasm.dev 80 2>&1 || true", 60);
	const firstLine = httpOut.split(/\r?\n/).find((l) => l.startsWith("HTTP/")) ?? "";
	step("guest reaches real Internet over Wisp (nc android-wasm.dev:80)",
		/^HTTP\/1\.[01] (200|301|302|308)/.test(firstLine), firstLine);

	// 2. Real HTTPS GET from guest over wlan0 -> Wisp -> Internet with full TLS verification.
	// Build a tiny static arm64 Go HTTPS checker (~0.2s) and push it to /data/local/tmp/https-check.
	const httpsSrc = path.join("/tmp", `https-check-${process.pid}.go`);
	const httpsBin = path.join("/tmp", `https-check-${process.pid}`);
	writeFileSync(httpsSrc, `package main
import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)
func main() {
	r := &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "udp", "10.0.2.3:53")
		},
	}
	d := &net.Dialer{Timeout: 15 * time.Second, Resolver: r}
	c := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{DialContext: d.DialContext}}
	resp, err := c.Get(os.Args[1])
	if err != nil { fmt.Println("ERR:", err); os.Exit(1) }
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 32768))
	s := string(b)
	fmt.Printf("STATUS=%d BYTES=%d HAS_TITLE=%v\\n", resp.StatusCode, len(b), strings.Contains(s, "Android on WebAssembly"))
}
`);
	execFileSync("go", ["build", "-o", httpsBin, httpsSrc], {
		env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" },
		stdio: "inherit",
	});
	const httpsB64 = readFileSync(httpsBin).toString("base64");
	await ev(`(async () => { const s = atob(${JSON.stringify(httpsB64)}); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i); return androidPage.device.pushBytes(b, '/data/local/tmp/https-check'); })()`);
	const httpsOut = (await sh0("chmod 755 /data/local/tmp/https-check && SSL_CERT_DIR=/system/etc/security/cacerts /data/local/tmp/https-check https://android-wasm.dev/ 2>&1 || true", 90)).trim();
	step("guest loads real HTTPS page (https://android-wasm.dev/) with TLS verification over Wisp",
		/STATUS=200\b/.test(httpsOut) && /HAS_TITLE=true\b/.test(httpsOut), httpsOut);

	// 2b. When EXPECT_CHROMIUM=1 (CHR-1, journal#728): verify open-source Chromium is installed & default browser (Browser2 removed).
	const expectChromium = process.env.EXPECT_CHROMIUM === "1";
	if (expectChromium) {
		const pkgs = await sh0("pm list packages 2>/dev/null | grep -E 'chromium|browser2' || true", 60);
		const resolved = (await sh0("cmd package resolve-activity --brief -a android.intent.action.VIEW -d https://android-wasm.dev/ 2>/dev/null || true", 60)).trim();
		const chrOk = /package:org\.chromium\.chrome\b/.test(pkgs) && !/browser2/i.test(pkgs) && /org\.chromium\.chrome/.test(resolved);
		step("open-source Chromium (org.chromium.chrome) is installed and default HTTPS browser (Browser2 removed)",
			chrOk, `pkgs=${pkgs.trim().replace(/\n/g, ", ")}; resolved=${resolved.replace(/\n/g, " | ")}`);
	}

	// 3. net.proxy.set routes guest HTTP traffic through our local test proxy.
	// Warm up the default browser (Chromium or Browser2) first, set global http_proxy,
	// wait for ConnectivityService PROXY_CHANGE broadcast, then navigate.
	await sh0("am start -W -a android.intent.action.VIEW -d about:blank >/dev/null 2>&1", 240);
	await sleep(expectChromium ? 10000 : 5000);
	const proxyAddr = `127.0.0.1.nip.io:${proxyPort}`;
	const pSet = await call("net.proxy.set", { proxy: proxyAddr });
	const pGet = await call("net.proxy.get");
	step("net.proxy.set updates Android global http_proxy",
		pSet.proxy === proxyAddr && pGet.proxy === proxyAddr, { pSet, pGet });

	await sleep(3000);
	// Open an HTTP URL in the default browser: traffic must hit proxySrv (logged in proxyLog).
	await sh0("am start -W -a android.intent.action.VIEW -d http://proxy-check.example/t6-ping >/dev/null 2>&1", 240);
	for (let i = 0; i < (expectChromium ? 45 : 30) && !proxyLog.some((r) => String(r.url).includes("t6-ping")); i++) {
		await sleep(3000);
		if (i === 15) await sh0("am start -W -a android.intent.action.VIEW -d http://proxy-check.example/t6-ping?r=2 >/dev/null 2>&1", 120).catch(() => {});
	}
	const hit = proxyLog.find((r) => String(r.url).includes("t6-ping")) ?? null;
	if (!hit) {
		const pdiag = await sh0("dumpsys connectivity 2>/dev/null | grep -i proxy | head -10; dumpsys activity activities 2>/dev/null | grep -E 'mResumedActivity|topResumedActivity' | head -4; ls -la /data/user/0/org.chromium.chrome/shared_prefs 2>&1 || true", 60).catch(() => "");
		console.log(`[net-page] proxy diag:\n${pdiag}`);
	}
	step("traffic with net.proxy.set arrives in test proxy log", !!hit, { hit, totalProxyHits: proxyLog.length });

	// 4. Clear proxy with net.proxy.set({ proxy: "" }).
	const pClr = await call("net.proxy.set", { proxy: "" });
	const pAfter = await call("net.proxy.get");
	step("net.proxy.set('') clears Android global http_proxy",
		pClr.proxy === null && pAfter.proxy === null, { pClr, pAfter });

	// 5. 0 crashes.
	const crashes = Number((await sh0("logcat -b crash -d 2>/dev/null | grep -cE 'FATAL|Abort'", 120)).match(/^\s*(\d+)\s*$/m)?.[1] ?? NaN);
	if (crashes !== 0) {
		const crashLog = await sh0("logcat -b crash -d 2>/dev/null | tail -120", 120).catch(() => "");
		writeFileSync(path.join(outDir, "crash.log"), crashLog);
		console.log(`[net-page] crash.log (tail):\n${crashLog.slice(0, 1500)}`);
	}
	step("no crashes", crashes === 0, { crashes });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	cleanup();
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[net-page] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
