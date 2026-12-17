#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Live E2E test for headless HTTP router server (HD-1, journal#284, #802):
//   node tests/android/headless.mjs IMAGE.ext4 SNAP.kwsnap
// Restores a home-screen snapshot in headless mode (animations off, screen asleep,
// 0 frame reads) and exercises GET /health, GET /describe, POST /call (status,
// battery.get, settings, shell, apps.install/list/uninstall, screenshot->unsupported)
// and verifies 0 crashes.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [image, snap] = process.argv.slice(2);
if (!image) { console.error("usage: headless.mjs IMAGE.ext4 [SNAP.kwsnap]"); process.exit(2); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const port = 18765 + Math.floor(Math.random() * 500);
const token = "headless-e2e-token";
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[headless-e2e] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + (typeof detail === "string" ? detail : JSON.stringify(detail)) : ""}`);
};

const args = [path.join(repo, "scripts/headless-server.mjs"), "--image", image, "--port", String(port), "--token", token];
if (snap) args.push("--restore", snap);

const srv = spawn(process.execPath, args, { cwd: repo, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
srv.stderr.on("data", (d) => process.stderr.write(d));
process.on("exit", () => { try { srv.kill("SIGTERM"); } catch {} });

const base = `http://127.0.0.1:${port}`;
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const call = async (name, params = {}) => (await fetch(`${base}/call`, { method: "POST", headers, body: JSON.stringify({ name, params }) })).json();

try {
	// Wait for "[headless] listening"
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("headless server startup timeout")), 600000);
		let buf = "";
		srv.stdout.on("data", (d) => {
			buf += d.toString();
			process.stdout.write(d);
			if (buf.includes("[headless] listening")) { clearTimeout(timer); resolve(); }
		});
		srv.on("exit", (code) => { clearTimeout(timer); reject(new Error(`headless server exited early (${code})`)); });
	});

	const health = await (await fetch(`${base}/health`)).json();
	step("GET /health reports ready & headless", health.ok === true && health.headless === true && health.stage === "ready", health);

	const desc = await (await fetch(`${base}/describe`, { headers })).json();
	step("GET /describe lists full control API", Array.isArray(desc.methods) && desc.methods.length >= 30, { count: desc.methods?.length });

	const st = await call("status");
	step("status reports ready, headless & model SM-S948B", st.stage === "ready" && st.headless === true && st.model === "SM-S948B", st);

	const anim = await call("settings", { namespace: "global", key: "window_animation_scale" });
	step("animations disabled in headless mode (window_animation_scale=0)", anim.value === "0", anim);

	const bat = await call("battery.get");
	step("battery.get works in headless mode (28 °C)", bat.present === true && bat.temperatureC === 28, bat);

	const sh = await call("shell", { cmd: "echo headless_ok" });
	step("shell works in headless mode", sh.output?.trim() === "headless_ok", sh);

	const scr = await call("screenshot");
	step("screenshot returns unsupported in headless mode (0 frame reads)", scr?.error?.code === "unsupported", scr);

	// Install, list, and uninstall kwble.apk
	const apk = readFileSync(path.join(repo, "vendor/build/apps/kwble.apk")).toString("base64");
	const inst = await call("apps.install", { apk });
	const list = await call("apps.list", {});
	const hasKwble = Array.isArray(list) && list.includes("dev.codefather.kwble");
	const uninst = await call("apps.uninstall", { package: "dev.codefather.kwble" });
	step("apps.install / apps.list / apps.uninstall work in headless mode", !inst.error && hasKwble && !uninst.error, { inst, hasKwble, uninst });

	const rawCrash = (await call("shell", { cmd: "logcat -b crash -d 2>/dev/null" })).output ?? "";
	// On snapshot restore, hal/kwbt intentionally exits and restarts on hci1 (docs/HARDWARE.md,
	// journal#656), which logs one expected com.android.bluetooth "The Bluetooth HAL died." abort.
	const crashBlocks = rawCrash.split(/(?=Fatal signal |FATAL EXCEPTION)/).filter((b) => /Fatal signal |FATAL EXCEPTION|Abort message:/.test(b));
	const unexpected = crashBlocks.filter((b) => !(snap && /droid\.bluetooth|com\.android\.bluetooth/.test(b) && (/The Bluetooth HAL died/.test(b) || !/Abort message:/.test(b))));
	step("no crashes", unexpected.length === 0, { unexpected: unexpected.length, ignoredBtRestore: crashBlocks.length - unexpected.length });
} catch (e) {
	step("run", false, String(e?.stack ?? e).slice(0, 500));
} finally {
	srv.kill("SIGTERM");
	const ok = results.length > 0 && results.every(Boolean);
	console.log(`[headless-e2e] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
	process.exit(ok ? 0 : 1);
}
