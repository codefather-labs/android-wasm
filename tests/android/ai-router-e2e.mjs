#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Complex live headless Android E2E test for the AI-First Android & Browser Router
// (AIR-3, journal#860, #863):
//   node tests/android/ai-router-e2e.mjs IMAGE.ext4 [SNAP.kwsnap]
//
// Exercises on real headless Android + Chromium:
//   1. Android configuration (config.get, config.clipboard, config.permissions, config.locale, battery.set, location.set)
//   2. Reactive webhook callback -> inline browser.open to local interactive multi-page web app
//   3. Full AI-first web automation via guest CDP (kwcdp vsock:7080):
//      browser.tabs, browser.snapshot (tree refs [e1]..[eN]), browser.fill, browser.select,
//      browser.click (checkbox + submit button + link), browser.waitFor, browser.eval,
//      browser.cookies (set + get + sent to server), multi-page navigation + browser.navigate(back)
//   4. Native Android batch + SMS + event history + HMAC verification + 0 unexpected crashes
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [image, snap] = process.argv.slice(2);
if (!image) { console.error("usage: ai-router-e2e.mjs IMAGE.ext4 [SNAP.kwsnap]"); process.exit(2); }

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const port = 18920 + Math.floor(Math.random() * 200);
const token = "air3-e2e-token";
const webhookSecret = "air3-hmac-secret";
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[air3-e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

// --- 1. Local interactive multi-page web app ---
let lastSignup = null;
let pingCount = 0;
let lastPingCookie = "";

const PAGE_INDEX = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>AI Router Demo App</title></head>
<body>
  <h1>Account Setup</h1>
  <form id="signup-form">
    <input id="name" name="name" placeholder="Full name" />
    <input id="email" name="email" type="email" placeholder="Email address" />
    <select id="plan" name="plan">
      <option value="free">Free</option>
      <option value="pro">Pro</option>
      <option value="enterprise">Enterprise</option>
    </select>
    <label><input id="agree" type="checkbox" /> Accept terms</label>
    <button id="submit-btn" type="submit">Create Account</button>
  </form>
  <div id="result"></div>
  <a id="next-link" href="/dashboard" style="display:none">Go to Dashboard</a>
  <script>
    document.getElementById("signup-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const payload = {
        name: document.getElementById("name").value,
        email: document.getElementById("email").value,
        plan: document.getElementById("plan").value,
        agree: document.getElementById("agree").checked,
      };
      const resp = await fetch("/api/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      localStorage.setItem("account", JSON.stringify(data));
      document.cookie = "plan=" + encodeURIComponent(data.plan) + "; path=/";
      document.getElementById("result").textContent = "Welcome, " + data.name + " (" + data.plan + ")! Order #" + data.orderId;
      document.getElementById("next-link").style.display = "inline-block";
    });
  </script>
</body>
</html>`;

const renderDashboard = () => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>AI Router Dashboard</title></head>
<body>
  <h1>Dashboard</h1>
  <p id="user-info">User: ${lastSignup ? `${lastSignup.name} (${lastSignup.plan})` : "anonymous"}</p>
  <button id="ping-btn" type="button">Check API Status</button>
  <div id="ping-result"></div>
  <script>
    document.getElementById("ping-btn").addEventListener("click", async () => {
      const r = await fetch("/api/ping");
      const d = await r.json();
      document.getElementById("ping-result").textContent = "API_PING_OK: " + d.pingCount;
    });
  </script>
</body>
</html>`;

const webSrv = createServer(async (req, res) => {
	const url = (req.url ?? "/").split("?")[0];
	if (req.method === "GET" && url === "/") {
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(PAGE_INDEX);
		return;
	}
	if (req.method === "POST" && url === "/api/signup") {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		lastSignup = { ...body, orderId: "ORD-4242" };
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true, ...lastSignup }));
		return;
	}
	if (req.method === "GET" && url === "/dashboard") {
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end(renderDashboard());
		return;
	}
	if (req.method === "GET" && url === "/api/ping") {
		pingCount++;
		lastPingCookie = String(req.headers.cookie ?? "");
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true, pingCount, cookies: lastPingCookie }));
		return;
	}
	res.writeHead(404);
	res.end("not found");
});
await new Promise((r) => webSrv.listen(0, "127.0.0.1", r));
const webPort = webSrv.address().port;
const guestWebUrl = `http://10.0.2.2:${webPort}/`;

// --- 2. Webhook receiver with HMAC + inline reactive browser.open ---
let deliveries = 0;
let badHmac = 0;
let inlineTriggered = false;
let chromeResolve = null;
const chromeCbP = new Promise((r) => { chromeResolve = r; });

const hookSrv = createServer(async (req, res) => {
	const chunks = [];
	for await (const c of req) chunks.push(c);
	const raw = Buffer.concat(chunks).toString("utf8");
	deliveries++;
	const expected = `sha256=${createHmac("sha256", webhookSecret).update(raw).digest("hex")}`;
	if (req.headers["x-android-wasm-signature"] !== expected) badHmac++;
	const { event: ev } = JSON.parse(raw);

	if (!inlineTriggered && ev?.type === "lifecycle.stage_changed" && ev?.data?.stage === "ready") {
		inlineTriggered = true;
		console.log(`[air3-e2e] webhook triggered inline browser.open(${guestWebUrl}) on lifecycle.stage_changed(ready)`);
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({
			actions: [{ name: "browser.open", params: { url: guestWebUrl, package: "org.chromium.chrome" } }],
		}));
		return;
	}
	if ((ev?.category === "browser" || ev?.category === "activity") && ev?.package === "org.chromium.chrome") {
		chromeResolve?.(ev);
	}
	res.writeHead(200, { "Content-Type": "application/json" });
	res.end("{}");
});
await new Promise((r) => hookSrv.listen(0, "127.0.0.1", r));
const hookUrl = `http://127.0.0.1:${hookSrv.address().port}/webhook`;

// --- 3. Launch headless-server.mjs with --host-loopback ---
const args = [
	path.join(repo, "scripts/headless-server.mjs"),
	"--image", image,
	"--host-loopback",
	"--port", String(port),
	"--token", token,
	"--events-adapter", "all",
	"--webhook", hookUrl,
	"--webhook-secret", webhookSecret,
	"--webhook-inline-actions",
];
if (snap) args.push("--restore", snap);

const srv = spawn(process.execPath, args, { cwd: repo, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
srv.stderr.on("data", (d) => process.stderr.write(d));
process.on("exit", () => { try { srv.kill("SIGTERM"); } catch {} });

const base = `http://127.0.0.1:${port}`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const call = async (name, params = {}) => (await fetch(`${base}/call`, { method: "POST", headers, body: JSON.stringify({ name, params }) })).json();

try {
	await new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error("headless server startup timeout")), 300000);
		let buf = "";
		srv.stdout.on("data", (d) => {
			buf += d.toString();
			process.stdout.write(d);
			if (buf.includes("[headless] listening")) { clearTimeout(t); resolve(); }
		});
		srv.on("exit", (code) => { clearTimeout(t); reject(new Error(`headless server exited early (${code})`)); });
	});

	// Step 1: Health & router surface
	const desc = await (await fetch(`${base}/describe`, { headers })).json();
	const names = new Set(desc.methods.map((m) => m.name));
	step("GET /describe exposes AI-first browser.* and config.* methods",
		desc.methods.length >= 70 && names.has("browser.snapshot") && names.has("browser.fill") && names.has("browser.click") && names.has("config.get"),
		{ count: desc.methods.length });

	// Step 2: Android Configuration via AI-first config.* methods
	const cfg = await call("config.get");
	step("config.get returns unified Android state snapshot",
		cfg.model === "SM-S948B" && cfg.sdk === 36 && cfg.display?.size === "1440x3120",
		{ model: cfg.model, sdk: cfg.sdk, display: cfg.display, ip: cfg.network?.ip });

	await call("config.clipboard", { action: "set", text: "ai-router-secret-42" });
	const clip = await call("config.clipboard", { action: "get" });
	const perm = await call("config.permissions", { package: "org.chromium.chrome", permission: "android.permission.ACCESS_FINE_LOCATION", action: "grant" });
	const locCfg = await call("config.locale", { timezone: "UTC" });
	const bat = await call("battery.set", { level: 88, plugged: "ac" });
	const gps = await call("location.set", { lat: 37.7749, lon: -122.4194 });
	step("config.clipboard, config.permissions, config.locale, battery.set & location.set succeed",
		clip.text === "ai-router-secret-42" && perm.ok === true && locCfg.timezone === "UTC" && bat.level === 88 && gps.lat === 37.7749,
		{ clip: clip.text, tz: locCfg.timezone, bat: bat.level });

	// Step 3: Reactive webhook callback opened Chromium to local web app
	const chromeEv = await Promise.race([
		chromeCbP,
		new Promise((_, rej) => setTimeout(() => rej(new Error("timeout waiting for Chrome callback")), 90000)),
	]);
	step("reactive webhook inline action opened Chromium",
		inlineTriggered && !!chromeEv,
		{ type: chromeEv?.type, pkg: chromeEv?.package });

	// Wait for page to finish loading over 10.0.2.2 via CDP (auto-deploys kwcdp!)
	const waitedLoad = await call("browser.waitFor", { selector: "#submit-btn", timeoutS: 60 });
	step("browser.waitFor attaches via kwcdp vsock:7080 and sees #submit-btn",
		waitedLoad.matched === true && String(waitedLoad.url).includes(`10.0.2.2:${webPort}`),
		waitedLoad);

	const tabs = await call("browser.tabs");
	step("browser.tabs lists active Chromium page tab",
		Array.isArray(tabs.tabs) && tabs.tabs.some((t) => String(t.url).includes(`10.0.2.2:${webPort}`)),
		{ count: tabs.tabs?.length, url: tabs.tabs?.[0]?.url });

	// Step 4: AI-first DOM snapshot -> fill form -> select -> checkbox -> submit button
	const snapTree = await call("browser.snapshot", { mode: "tree" });
	const els = snapTree.elements ?? [];
	const byId = (id) => els.find((e) => e.id === id)?.ref;
	const nameRef = byId("name");
	const emailRef = byId("email");
	const planRef = byId("plan");
	const agreeRef = byId("agree");
	const submitRef = byId("submit-btn");
	step("browser.snapshot(tree) discovers interactive form refs [e1]..[eN]",
		!!(nameRef && emailRef && planRef && agreeRef && submitRef),
		{ nameRef, emailRef, planRef, agreeRef, submitRef, totalElements: els.length });

	const f1 = await call("browser.fill", { ref: nameRef, value: "Ada Lovelace" });
	const f2 = await call("browser.fill", { ref: emailRef, value: "ada@analytical.engine" });
	const sel = await call("browser.select", { ref: planRef, value: "enterprise" });
	const chk = await call("browser.click", { ref: agreeRef });
	const sub = await call("browser.click", { ref: submitRef });
	const wfRes = await call("browser.waitFor", { text: "Welcome, Ada Lovelace (enterprise)! Order #ORD-4242", timeoutS: 20 });
	step("browser.fill + browser.select + browser.click submit form and update DOM & server",
		f1.filled && f2.filled && sel.selected && chk.checked === true && sub.clicked && wfRes.matched && lastSignup?.name === "Ada Lovelace" && lastSignup?.plan === "enterprise",
		{ serverSignup: lastSignup, resultTextMatched: wfRes.matched });

	// Step 5: JS eval, cookies, multi-page link navigation, API button, and Back
	const lsVal = await call("browser.eval", { script: "JSON.parse(localStorage.getItem('account'))" });
	step("browser.eval reads localStorage state",
		lsVal.value?.orderId === "ORD-4242" && lsVal.value?.name === "Ada Lovelace",
		lsVal.value);

	const ckSet = await call("browser.cookies", { action: "set", name: "ai_agent", value: "antigravity" });
	const ckGet = await call("browser.cookies", { action: "get" });
	step("browser.cookies sets and reads browser cookies",
		ckSet.set === true && ckGet.cookies?.some((c) => c.name === "ai_agent" && c.value === "antigravity"),
		{ count: ckGet.cookies?.length });

	const navLink = await call("browser.click", { text: "Go to Dashboard" });
	const wfDash = await call("browser.waitFor", { url: "/dashboard", selector: "#ping-btn", timeoutS: 20 });
	const pingClk = await call("browser.click", { selector: "#ping-btn" });
	const wfPing = await call("browser.waitFor", { text: "API_PING_OK: 1", timeoutS: 15 });
	const dashText = await call("browser.snapshot", { mode: "text" });
	step("multi-page link navigation -> /dashboard -> API button click -> cookie sent to server",
		navLink.clicked && wfDash.matched && pingClk.clicked && wfPing.matched &&
		String(dashText.content).includes("API_PING_OK: 1") && lastPingCookie.includes("ai_agent=antigravity"),
		{ pingCount, cookieReceived: lastPingCookie });

	await call("browser.navigate", { action: "back" });
	const wfBack = await call("browser.waitFor", { selector: "#submit-btn", timeoutS: 15 });
	step("browser.navigate(back) returns to Page 1", wfBack.matched === true, wfBack);

	// Step 6: Batch + native SMS + HMAC + 0 unexpected crashes
	const batch = await (await fetch(`${base}/batch`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			actions: [
				{ name: "sms.receive", params: { from: "+15550177", text: "Order ORD-4242 confirmed" } },
				{ name: "events.history", params: { category: "telephony", limit: 5 } },
			],
		}),
	})).json();
	step("POST /batch executes native SMS + event history query",
		batch.ok === true && batch.count === 2 && batch.results[1].result?.events?.length >= 1,
		{ count: batch.count, smsEvents: batch.results?.[1]?.result?.events?.length });

	step("all webhook deliveries had valid HMAC-SHA256 signatures",
		deliveries >= 3 && badHmac === 0,
		{ deliveries, badHmac });

	const rawCrash = (await call("shell", { cmd: "logcat -b crash -d 2>/dev/null" })).output ?? "";
	const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
	const unexpected = crashBlocks.filter((b) => !(snap && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
	step("no unexpected crashes", unexpected.length === 0, { unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 600));
} finally {
	srv.kill("SIGTERM");
	hookSrv.closeAllConnections?.();
	webSrv.closeAllConnections?.();
	await new Promise((r) => hookSrv.close(r));
	await new Promise((r) => webSrv.close(r));
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[air3-e2e] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
