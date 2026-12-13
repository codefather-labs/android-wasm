#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// AUD-2 (journal#737, #739): runs the local Python device-fidelity audit site
// (tools/audit-site/server.py) + local Wisp relay, boots/restores Android with
// open-source Chromium in headless Chrome, visits the audit site from inside
// guest Chromium, performs real touch interaction, and saves report.json,
// scorecard.txt, and chromium-audit.png into OUTDIR.
//   ANDROID_IMAGE=.../chr/android-home.ext4 [SNAPSHOT=android-home.local.kwsnap.json] node tests/browser/audit.mjs OUTDIR [PORT=19566]
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [outDir = ".", portArg = "19566"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const port = Number(portArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[audit] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

// 1. Start local Python device-fidelity audit site.
const auditPort = 18100 + Math.floor(Math.random() * 800);
const auditProc = spawn("python3", [path.join(repo, "tools/audit-site/server.py"), "--host", "127.0.0.1", "--port", String(auditPort)], {
	cwd: repo,
	stdio: ["ignore", "pipe", "pipe"],
});
auditProc.stdout.on("data", (b) => appendFileSync(path.join(outDir, "audit-server.log"), b));
auditProc.stderr.on("data", (b) => appendFileSync(path.join(outDir, "audit-server.log"), b));
for (let i = 0; i < 50; i++) {
	try { if ((await fetch(`http://127.0.0.1:${auditPort}/healthz`)).ok) break; } catch {}
	await sleep(100);
}
const auditHostUrl = `http://127.0.0.1:${auditPort}`;
const guestUrl = `http://127.0.0.1.nip.io:${auditPort}/`;

// 2. Start local Wisp v1 relay with --allow-loopback so guest Chromium reaches auditProc.
const wispBin = path.join("/tmp", `wisp-audit-${process.pid}`);
execFileSync("go", ["build", "-o", wispBin, "."], { cwd: path.join(repo, "relay/wisp"), stdio: "inherit" });
const wispPort = 20100 + Math.floor(Math.random() * 800);
const wispProc = spawn(wispBin, ["--listen", `127.0.0.1:${wispPort}`, "--path", "/wisp/", "--allow-loopback"], {
	stdio: ["ignore", "pipe", "pipe"],
});
wispProc.stderr.on("data", (b) => appendFileSync(path.join(outDir, "wisp-relay.log"), b));
for (let i = 0; i < 50; i++) {
	try { if ((await fetch(`http://127.0.0.1:${wispPort}/healthz`)).ok) break; } catch {}
	await sleep(100);
}
const wispUrl = `ws://127.0.0.1:${wispPort}/wisp/`;

// 3. Start Vite dev server + headless Chrome.
const vite = spawn(path.join(unk, "web/node_modules/.bin/vite"), ["--config", path.join(repo, "web/vite.config.mjs"), "--port", String(port), "--strictPort", "--host", "127.0.0.1"], {
	cwd: repo,
	env: { ...process.env, UNKERNEL: unk, ANDROID_PAGE_TEST: "1" },
	stdio: ["ignore", "pipe", "pipe"],
});
vite.stderr?.on("data", (b) => process.stderr.write(b));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/")).ok) break; } catch {} await sleep(300); }

const dport = 38000 + Math.floor(Math.random() * 8000);
const chrome = spawn(process.env.CHROME ?? "/usr/bin/google-chrome", [
	"--headless=new", "--no-sandbox", "--window-size=1280,900",
	`--remote-debugging-port=${dport}`, `--user-data-dir=/tmp/audit-chrome-${process.pid}`, "about:blank",
], { stdio: "ignore" });

const cleanup = () => {
	try { chrome.kill(); } catch {}
	try { vite.kill(); } catch {}
	try { wispProc.kill(); } catch {}
	try { auditProc.kill(); } catch {}
};
process.on("exit", cleanup);
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { cleanup(); process.exit(143); });

let target;
for (let i = 0; i < 400 && !target; i++) {
	await sleep(150);
	try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((x) => x.type === "page"); } catch {}
}
if (!target) { console.error("[audit] Chrome did not open its debugging port"); process.exit(2); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let seq = 0;
const pending = new Map();
const consoleFile = path.join(outDir, "audit-page-console.txt");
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
	const snap = process.env.SNAPSHOT ? `&snapshot=/image/${encodeURIComponent(process.env.SNAPSHOT)}` : "";
	await send("Page.navigate", { url: `${base}/?testHooks=1&wisp=${encodeURIComponent(wispUrl)}${snap}` });
	for (let i = 0; i < 100 && !(await ev("!!document.querySelector('[data-start]')").catch(() => false)); i++) await sleep(200);
	const box = await ev("(() => { const r = document.querySelector('[data-start]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
	for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });

	let s = {}, lastStep = "";
	for (let i = 0; i < 900 && s.stage !== "ready" && s.stage !== "error"; i++) {
		await sleep(3000);
		s = await ev("({ stage: androidPage.stage, path: androidPage.path, step: androidPage.progress?.snapshot?.().step ?? '', error: androidPage.error ?? null })").catch(() => ({}));
		if (s.step && s.step !== lastStep) { lastStep = s.step; console.log(`[audit] boot: ${s.step}`); }
	}
	step("Android reaches ready with Wisp networking", s.stage === "ready", s);
	if (s.stage !== "ready") throw new Error("not ready");

	await sh0("settings put system screen_off_timeout 1800000; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard", 60);

	// Ensure wlan0 has DHCP IP (already present on snapshot restore; connect on cold boot).
	let ng = await call("net.get");
	if (!ng.ip) {
		await sh0("cmd wifi set-wifi-enabled enabled 2>/dev/null || svc wifi enable 2>/dev/null", 60);
		for (let i = 0; i < 12; i++) {
			await sh0("cmd wifi start-scan 2>/dev/null || true", 60);
			await sleep(2500);
			const scan = await sh0("cmd wifi list-scan-results 2>/dev/null", 60);
			if (scan.includes("Home-WiFi-5G")) break;
		}
		await call("wifi.connect", { ssid: "Home-WiFi-5G" });
		for (let i = 0; i < 20 && !ng.ip; i++) {
			await sleep(2500);
			ng = await call("net.get");
		}
	}
	step("wlan0 has DHCP IPv4 and Wisp relay active", ng.iface === "wlan0" && !!ng.ip, ng);

	// Grant notification permission so Chromium does not cover the page with its promo modal.
	await sh0("pm grant org.chromium.chrome android.permission.POST_NOTIFICATIONS 2>/dev/null || true", 60);

	// Open the local Python audit site in guest Chromium.
	console.log(`[audit] opening ${guestUrl} in guest Chromium...`);
	await sh0(`am start -W -a android.intent.action.VIEW -d ${JSON.stringify(guestUrl)} >/dev/null 2>&1`, 240);

	// Wait for initial HTTP + REST /api/feed + WebSocket pongs + /api/telemetry.
	let rep = null;
	for (let i = 0; i < 45; i++) {
		await sleep(3000);
		const r = await fetch(`${auditHostUrl}/api/report/latest`);
		if (r.ok) {
			rep = await r.json();
			const wsPongs = rep.session?.websocket?.pongs ?? 0;
			if (rep.session?.telemetry && wsPongs >= 2) break;
		}
	}
	step("guest Chromium loaded audit SPA, completed REST + WebSocket (pongs>=2) and sent telemetry",
		!!rep?.session?.telemetry && (rep?.session?.websocket?.pongs ?? 0) >= 2,
		{
			httpReqs: rep?.session?.http_requests?.length ?? 0,
			wsPongs: rep?.session?.websocket?.pongs ?? 0,
			avgRttMs: rep?.session?.websocket?.avg_rtt_ms ?? null,
			hasTelemetry: !!rep?.session?.telemetry,
		});

	// Dismiss any Chromium promo dialog if present ("Нет, спасибо" / "No thanks").
	let dump = await call("uiDump").catch(() => null);
	let nodes = Array.isArray(dump) ? dump : (dump?.nodes ?? []);
	const dismiss = nodes.find((n) => /Нет, спасибо|No thanks/i.test(n.text || n.desc || ""));
	if (dismiss && typeof dismiss.x === "number") {
		await call("tap", { x: Math.round(dismiss.x), y: Math.round(dismiss.y) });
		await sleep(2500);
		dump = await call("uiDump").catch(() => null);
		nodes = Array.isArray(dump) ? dump : (dump?.nodes ?? []);
	}

	// Perform a real touch tap on the "Tap Audit Action" button inside Chromium.
	let tapPt = { x: 720, y: 1120 };
	const btnNode = nodes.find((n) => /Tap Audit Action/i.test(n.text || n.desc || ""));
	if (btnNode && typeof btnNode.x === "number" && typeof btnNode.y === "number") {
		tapPt = { x: Math.round(btnNode.x), y: Math.round(btnNode.y) };
	}
	await call("tap", tapPt);
	await sleep(4000);
	// Fetch updated report after touch interaction.
	for (let i = 0; i < 15; i++) {
		const r = await fetch(`${auditHostUrl}/api/report/latest`);
		if (r.ok) {
			rep = await r.json();
			if ((rep.session?.actions?.length ?? 0) >= 1) break;
		}
		await sleep(2000);
		if (i === 5) await call("tap", { x: 720, y: 1000 }).catch(() => {});
		if (i === 10) await call("tap", { x: 720, y: 1240 }).catch(() => {});
	}
	step("real touch tap triggered reactive UI + POST /api/action + touch telemetry",
		(rep?.session?.actions?.length ?? 0) >= 1,
		{
			tapPt,
			actions: rep?.session?.actions?.length ?? 0,
			pointerTypes: rep?.session?.telemetry?.interactions?.pointerTypes ?? [],
			touchEvents: rep?.session?.telemetry?.interactions?.touchEvents ?? 0,
		});

	// Capture screenshot of Chromium showing the audit site (methods.mjs returns { width, height, png }).
	const shot = await call("screenshot").catch(() => null);
	if (shot?.png) {
		writeFileSync(path.join(outDir, "chromium-audit.png"), Buffer.from(shot.png, "base64"));
	}

	// Save full report JSON & human-readable scorecard.
	if (rep) {
		writeFileSync(path.join(outDir, "report.json"), JSON.stringify(rep, null, 2));
		writeFileSync(path.join(outDir, "scorecard.txt"), rep.scorecard_text || "");
		console.log("\n" + (rep.scorecard_text || ""));
	}

	// Check for unexpected crashes (ignore single documented post-restore Bluetooth HAL rebind on snapshot path).
	const rawCrash = await sh0("logcat -b crash -d 2>/dev/null", 120);
	const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
	const unexpected = crashBlocks.filter((b) => !(s.path === "snapshot" && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
	if (unexpected.length > 0) writeFileSync(path.join(outDir, "crash.log"), rawCrash);
	step("no unexpected crashes during audit visit", unexpected.length === 0,
		{ unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	cleanup();
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[audit] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
