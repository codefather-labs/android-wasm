// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Mocked integration tests for AI-First Android & Browser Router (AIR-2, journal#860, #862).
import assert from "node:assert/strict";
import test from "node:test";
import { createHeadlessHttpServer } from "../scripts/headless-server.mjs";
import { createEventBus } from "../scripts/lib/events.mjs";
import { registerDeviceMethods } from "../scripts/lib/methods.mjs";
import { createRouter } from "../scripts/lib/router.mjs";

function createMockEnv() {
	const shellLog = [];
	const taps = [];
	const typed = [];
	let locale = "en-US";
	let tz = "UTC";
	let airplane = "0";
	let clipboard = "";
	let dispSize = "1440x3120";
	let dispDens = "600";
	let autoRot = "0";
	let userRot = "0";

	const device = {
		shellLog,
		taps,
		typed,
		async wake() {},
		async tap(x, y) { taps.push({ x, y }); },
		async typeText(t) { typed.push(t); },
		async top() { return "org.chromium.chrome/.browser.ChromeTabbedActivity"; },
		async uiDump() { return "<hierarchy/>"; },
		uiNodes() {
			return [
				{ text: "Search settings", desc: "", cls: "android.widget.EditText", x: 500, y: 200, w: 800, h: 100 },
			];
		},
		location: { get: () => ({ lat: 44.4268, lon: 26.1025, alt: 80, accuracy: 5, speed: 0, bearing: 0, connected: true }), set: (p) => p },
		async sh0(cmd) {
			shellLog.push(cmd);
			if (cmd.includes("MODEL=$(")) {
				return [
					"MODEL=SM-S948B",
					"SDK=36",
					`LOCALE=${locale}`,
					`TZ=${tz}`,
					`AIRPLANE=${airplane}`,
					"ANIM=0",
					"PROXY=null",
					"TIME=2026-04-01T12:00:00Z",
					"SCREEN=mWakefulness=Awake",
					"IP=10.0.2.15",
				].join("\n") + "\n";
			}
			if (cmd.startsWith("wm size; wm density;")) {
				return `Physical size: 1440x3120\nOverride size: ${dispSize}\nPhysical density: 600\nOverride density: ${dispDens}\n${autoRot}\n${userRot}\n`;
			}
			if (cmd.startsWith("wm size reset")) { dispSize = "1440x3120"; dispDens = "600"; return ""; }
			if (cmd.startsWith("wm size ")) { dispSize = cmd.split(" ")[2]; return ""; }
			if (cmd.startsWith("wm density ")) { dispDens = cmd.split(" ")[2]; return ""; }
			if (cmd.startsWith("settings put system accelerometer_rotation ")) {
				autoRot = cmd.match(/accelerometer_rotation (\d)/)?.[1] ?? autoRot;
				const ur = cmd.match(/user_rotation (\d)/)?.[1];
				if (ur !== undefined) userRot = ur;
				return "";
			}
			if (cmd.startsWith("setprop persist.sys.locale ")) { locale = cmd.match(/'([^']+)'/)?.[1] ?? locale; return ""; }
			if (cmd.startsWith("setprop persist.sys.timezone ")) { tz = cmd.match(/'([^']+)'/)?.[1] ?? tz; return ""; }
			if (cmd === "getprop persist.sys.locale") return `${locale}\n`;
			if (cmd === "getprop persist.sys.timezone") return `${tz}\n`;
			if (cmd.startsWith("pm grant ") || cmd.startsWith("pm revoke ")) return "";
			if (cmd.includes("airplane-mode enable")) { airplane = "1"; return ""; }
			if (cmd.includes("airplane-mode disable")) { airplane = "0"; return ""; }
			if (cmd === "settings get global airplane_mode_on") return `${airplane}\n`;
			if (cmd.includes(".kwclipboard") && cmd.startsWith("printf")) {
				clipboard = cmd.match(/printf %s '([^']*)'/)?.[1] ?? "";
				return "";
			}
			if (cmd.includes("cmd clipboard get-text")) return `Text: ${clipboard}\n`;
			if (cmd.startsWith("date -u '+%s")) return "1775044800 2026-04-01T12:00:00Z\n";
			return "";
		},
	};

	const cdpCalls = [];
	const cdp = {
		async tabs() { cdpCalls.push("tabs"); return [{ id: "t1", title: "App", url: "http://10.0.2.2:8080/", type: "page", wsPath: "/devtools/page/t1" }]; },
		async snapshot(p) { cdpCalls.push(["snapshot", p]); return { url: "http://10.0.2.2:8080/", title: "App", readyState: "complete", mode: p.mode ?? "tree", content: "[e1] <input #name>", elements: [{ ref: "e1", tag: "input", id: "name" }] }; },
		async click(p) { cdpCalls.push(["click", p]); return { clicked: true, tag: "button", text: "Submit", url: "http://10.0.2.2:8080/" }; },
		async fill(p) { cdpCalls.push(["fill", p]); return { filled: true, tag: "input", id: "name", value: p.value }; },
		async select(p) { cdpCalls.push(["select", p]); return { selected: true, id: "plan", value: p.value, text: "Enterprise" }; },
		async eval(script, opts) { cdpCalls.push(["eval", script, opts]); return { ok: true, sum: 42 }; },
		async waitFor(p) { cdpCalls.push(["waitFor", p]); return { matched: true, url: "http://10.0.2.2:8080/", title: "App" }; },
		async navigate(p) { cdpCalls.push(["navigate", p]); return { ok: true, action: p.action, url: p.url ?? null }; },
		async cookies(p) { cdpCalls.push(["cookies", p]); return p.action === "set" ? { set: true, name: p.name, value: p.value } : { cookies: [{ name: "sid", value: "xyz" }] }; },
	};

	const bus = createEventBus();
	const router = createRouter();
	registerDeviceMethods(router, device, { headless: true, eventBus: bus, cdp, status: () => ({ stage: "ready" }) });
	return { device, cdp, cdpCalls, bus, router };
}

test("AI-first browser.* methods route cleanly to CDP client", async () => {
	const { router } = createMockEnv();
	const methods = router.describe().map((m) => m.name);
	for (const name of [
		"browser.open", "browser.tabs", "browser.snapshot", "browser.click",
		"browser.fill", "browser.select", "browser.eval", "browser.waitFor",
		"browser.navigate", "browser.cookies",
	]) {
		assert.ok(methods.includes(name), `missing method ${name}`);
	}

	const tabs = await router.call("browser.tabs");
	assert.equal(tabs.tabs.length, 1);
	const snap = await router.call("browser.snapshot", { mode: "tree" });
	assert.equal(snap.elements[0].ref, "e1");
	const fill = await router.call("browser.fill", { ref: "e1", value: "Ada Lovelace" });
	assert.equal(fill.filled, true);
	const sel = await router.call("browser.select", { selector: "#plan", value: "enterprise" });
	assert.equal(sel.selected, true);
	const clk = await router.call("browser.click", { text: "Submit" });
	assert.equal(clk.clicked, true);
	const ev = await router.call("browser.eval", { script: "21 * 2" });
	assert.equal(ev.value.sum, 42);
	const wf = await router.call("browser.waitFor", { text: "Welcome" });
	assert.equal(wf.matched, true);
	const nav = await router.call("browser.navigate", { action: "back" });
	assert.equal(nav.ok, true);
	const ck = await router.call("browser.cookies", { action: "set", name: "token", value: "123" });
	assert.equal(ck.set, true);
});

test("AI-first config.* and ui.fillText methods configure Android end-to-end", async () => {
	const { router, device } = createMockEnv();

	const cfg = await router.call("config.get");
	assert.equal(cfg.model, "SM-S948B");
	assert.equal(cfg.sdk, 36);
	assert.equal(cfg.network.ip, "10.0.2.15");
	assert.equal(cfg.display.size, "1440x3120");

	const loc = await router.call("config.locale", { locale: "ru-RU", timezone: "Europe/Bucharest" });
	assert.deepEqual(loc, { locale: "ru-RU", timezone: "Europe/Bucharest" });

	const disp = await router.call("config.display", { width: 1080, height: 2400, density: 420, rotation: 90 });
	assert.equal(disp.size, "1080x2400");
	assert.equal(disp.density, 420);
	assert.equal(disp.rotation, 90);

	const perm = await router.call("config.permissions", {
		package: "org.chromium.chrome",
		permission: "android.permission.ACCESS_FINE_LOCATION",
		action: "grant",
	});
	assert.equal(perm.ok, true);

	const air = await router.call("config.airplane", { enabled: true });
	assert.equal(air.airplane, true);

	await router.call("config.clipboard", { action: "set", text: "hello-ai-router" });
	const clip = await router.call("config.clipboard", { action: "get" });
	assert.equal(clip.text, "hello-ai-router");

	const tm = await router.call("config.time", { iso: "2026-04-01T12:00:00Z" });
	assert.equal(tm.iso, "2026-04-01T12:00:00Z");

	const filled = await router.call("ui.fillText", { target: "Search settings", text: "Wi-Fi", timeoutS: 2 });
	assert.equal(filled.filled, true);
	assert.deepEqual(device.taps.at(-1), { x: 500, y: 200 });
	assert.equal(device.typed.at(-1), "Wi-Fi");
});

test("AI-first router works over headless HTTP server /batch", async () => {
	const { router, bus } = createMockEnv();
	const srv = createHeadlessHttpServer({ router, eventBus: bus, adapters: "all" });
	await new Promise((r) => srv.listen(0, "127.0.0.1", r));
	const base = `http://127.0.0.1:${srv.address().port}`;
	try {
		const res = await (await fetch(`${base}/batch`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				actions: [
					{ name: "config.get", params: {} },
					{ name: "browser.snapshot", params: { mode: "tree" } },
					{ name: "browser.fill", params: { ref: "e1", value: "Ada" } },
					{ name: "browser.click", params: { text: "Submit" } },
				],
			}),
		})).json();
		assert.equal(res.ok, true);
		assert.equal(res.count, 4);
		assert.equal(res.results[0].result.model, "SM-S948B");
		assert.equal(res.results[2].result.filled, true);
		assert.equal(res.results[3].result.clicked, true);
	} finally {
		srv.closeAdapters();
		await new Promise((r) => srv.close(r));
	}
});
