#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// W2 (journal#277): the control API's router without a guest. A fake device
// records what each method asks of it; checks describe(), params checking,
// error objects and register().
//   node tests/control/router.mjs
import { createRouter } from "../../scripts/lib/router.mjs";
import { registerDeviceMethods } from "../../scripts/lib/methods.mjs";

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[router] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const log = [];
const fake = {
	sh0: async (cmd) => { log.push(cmd); if (/getprop ro.product.model/.test(cmd)) return "SM-S948B\n"; if (/settings get/.test(cmd)) return "60000\n"; return ""; },
	tap: async (x, y) => log.push(`tap ${x},${y}`),
	swipe: async (...a) => log.push(`swipe ${a.join(",")}`),
	wake: async () => log.push("wake"),
	rawFrame: async () => ({ width: 2, height: 1, data: new Uint8ClampedArray(8) }),
	uiDump: async () => '<node text="Настройки" content-desc="" class="T" bounds="[0,0][10,10]"/>',
	uiNodes: (xml) => [{ text: "Настройки", desc: "", cls: "T", x: 5, y: 5, w: 10, h: 10 }],
	top: async () => "com.android.launcher3/.X",
};
const r = registerDeviceMethods(createRouter(), fake, { encodePng: async () => "iVBOR", status: () => ({ stage: "ready" }), preset: { preset: { build: { model: "SM-S948B" } } } });

const all = r.describe();
const builtins = ["status", "tap", "longPress", "swipe", "text", "key", "home", "back", "recents", "wake", "screenshot", "uiDump", "waitForText",
	"apps.list", "apps.install", "apps.launch", "apps.stop", "apps.uninstall", "apps.clearData", "shell", "logcat", "getprop", "settings", "device", "license"];
const missing = builtins.filter((n) => !all.find((m) => m.name === n));
step("describe() lists every built-in method", missing.length === 0, `${all.length} methods${missing.length ? `; missing ${missing.join(", ")}` : ""}`);
step("every method has params and result schemas and a description", all.every((m) => m.params?.type === "object" && m.result && m.description));
const t = await r.call("tap", { x: 720, y: 1500 });
step("call(tap) runs the device's tap", t.ok === true && log.includes("tap 720,1500"), JSON.stringify(t));
const gp = await r.call("getprop", { name: "ro.product.model" });
step("call(getprop) returns JSON", gp.value === "SM-S948B", JSON.stringify(gp));
const w = await r.call("waitForText", { text: "Настройки", timeoutS: 5 });
step("call(waitForText) finds a node", w.text === "Настройки" && w.x === 5, JSON.stringify(w));
const s = await r.call("screenshot");
step("call(screenshot) returns base64 PNG with its size", s.png === "iVBOR" && s.width === 2, JSON.stringify(s));
const u = await r.call("nope");
step("an unknown method is an error object", u.error?.code === "unknown_method", JSON.stringify(u));
const b1 = await r.call("tap", { x: "a", y: 1 });
const b2 = await r.call("tap", { x: 1 });
const b3 = await r.call("settings", { namespace: "nope", key: "k" });
const b4 = await r.call("tap", { x: 1, y: 2, z: 3 });
step("bad params are error objects, naming the field", [b1, b2, b3, b4].every((b) => b.error?.code === "bad_params"), [b1, b2, b3, b4].map((b) => b.error?.message).join(" | "));
const b5 = await r.call("apps.stop", { package: "x; rm -rf /" });
step("a shell-unsafe package name is refused", b5.error?.code === "bad_params", JSON.stringify(b5));
const inj = await Promise.all([r.call("getprop", { name: "x; reboot" }), r.call("settings", { namespace: "system", key: "a b" }), r.call("key", { key: "HOME; reboot" })]);
step("shell-unsafe names and keys are refused by their patterns", inj.every((x) => x.error?.code === "bad_params") && !log.some((c) => /reboot/.test(c)), inj.map((x) => x.error?.message).join(" | "));
r.register("echo", { description: "Echo back.", params: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, result: { type: "object" } }, async (p) => ({ echo: p.text }));
const e = await r.call("echo", { text: "hi" });
step("register() adds a method that describe() lists and call() runs", r.describe().some((m) => m.name === "echo" && m.group === "custom") && e.echo === "hi", JSON.stringify(e));
const thrown = createRouter().register("boom", {}, async () => { throw new Error("kaput"); });
const bo = await thrown.call("boom");
step("a handler that throws becomes an error object", bo.error?.code === "failed" && bo.error.message === "kaput", JSON.stringify(bo));
const lic = await r.call("license");
step("call(license) names the licence and the attribution agents must keep", /AGPL-3\.0-only/.test(lic.license) && lic.attribution?.text === "Android on WebAssembly by codefather.dev" && lic.attribution?.url === "https://codefather.dev" && !lic.error, JSON.stringify(lic));
const bad = results.filter((x) => !x).length;
console.log(`[router] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
