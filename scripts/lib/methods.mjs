// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The control API's built-in methods (spec journal#8 + journal#226; W2
// journal#277), registered on a router (router.mjs) over a device
// (device.mjs). No page or node APIs: what differs between environments
// comes in `env`:
//   env.encodePng(frame) → base64 PNG of { width, height, data: RGBA }
//   env.status()         → { stage, memoryMiB, … } of the environment
//   env.preset           → the image's preset.json, or null
//   env.fetchBytes(url)  → Uint8Array (installing an APK from a URL)

import { createBrowserCdp } from "./browser-cdp.mjs";
import { executeBatch } from "./router.mjs";

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const int = (description, extra = {}) => ({ type: "integer", description, ...extra });
const str = (description, extra = {}) => ({ type: "string", description, ...extra });
const ok = { type: "object", properties: { ok: { type: "boolean" } } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const PKG = str("an Android package name, e.g. com.android.settings", { pattern: "^[a-zA-Z][\\w.]*$" });
const fail = (code, message) => Object.assign(new Error(message), { code });

/** The licence and its attribution term (LICENSE, LICENSE-ATTRIBUTION.md). */
export const LICENSE = Object.freeze({
	license: "AGPL-3.0-only WITH an attribution term under section 7(b); kernel changes GPL-2.0-only",
	attribution: Object.freeze({ text: "Android on WebAssembly by codefather.dev", url: "https://codefather.dev" }),
	required: "Keep this attribution visible, as a working link, on the device's start-up screen and on or next to the device's frame wherever it is shown. Do not hide or remove it.",
	commercial: "A commercial licence without the attribution is available from the author: https://codefather.dev",
	source: "https://github.com/codefather-labs/android-wasm",
});

function b64ToBytes(b64) {
	const s = atob(b64.replace(/^data:[^,]*,/, ""));
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}

/** Register the built-in methods of `d` (a device.mjs device) on `router`. */
export function registerDeviceMethods(router, d, env = {}) {
	const checkPkg = (p) => { if (!/^[a-zA-Z][\w.]*$/.test(p)) throw fail("bad_params", `bad package name ${JSON.stringify(p)}`); };
	const nodes = async () => d.uiNodes(await d.uiDump({ tries: 3, everyS: 5 }));

	// lifecycle
	router.register("status", { group: "lifecycle", description: "Where the device is: boot stage and start-up progress (step, percent, elapsed, typical time), preset, memory, guest uptime and the resumed activity.",
		params: obj({}), result: obj({ stage: str("loading|booting|booted|ready|error"), model: str("device model"), memoryMiB: int("guest memory"), uptimeS: { type: "number" }, top: str("resumed activity"),
			progress: { type: "object", description: "start-up progress (progress.mjs): key, step, percent 0-100, elapsedS, typical {low, high} seconds, tip, note (pinned for the step, or null), done" } }) },
	async () => {
		const s = env.status?.() ?? {};
		const booted = ["booted", "ready"].includes(s.stage);
		// The first number in the output: kernel messages or a prompt can come
		// along in the console (journal#305), and NaN would turn into null.
		const up = booted ? Number((await d.sh0("cat /proc/uptime")).match(/\d+\.\d+/)?.[0] ?? NaN) : NaN;
		return { ...s, model: env.preset?.preset?.build?.model ?? null, uptimeS: Number.isFinite(up) ? up : null, top: booted ? await d.top() : null, progress: d.progress?.snapshot() ?? null };
	});

	// input
	router.register("tap", { group: "input", description: "Tap at display pixels (the preset's screen, e.g. 1440x3120).",
		params: obj({ x: int("x pixel", { minimum: 0 }), y: int("y pixel", { minimum: 0 }) }, ["x", "y"]), result: ok },
	async ({ x, y }) => { await d.tap(x, y); });
	router.register("longPress", { group: "input", description: "Press and hold at display pixels.",
		params: obj({ x: int("x pixel", { minimum: 0 }), y: int("y pixel", { minimum: 0 }), ms: int("hold time", { minimum: 300, maximum: 10000 }) }, ["x", "y"]), result: ok },
	async ({ x, y, ms = 1000 }) => { await d.tap(x, y, { holdMs: ms }); });
	router.register("swipe", { group: "input", description: "Swipe from (x1,y1) to (x2,y2) in display pixels over `ms`.",
		params: obj({ x1: int("start x"), y1: int("start y"), x2: int("end x"), y2: int("end y"), ms: int("duration", { minimum: 50, maximum: 5000 }) }, ["x1", "y1", "x2", "y2"]), result: ok },
	async ({ x1, y1, x2, y2, ms = 400 }) => { await d.swipe(x1, y1, x2, y2, ms); });
	const typeIntoFocused = async (text) => {
		if (/^[a-zA-Z0-9 .\-\n]*$/.test(text)) await d.typeText(text);
		else { await d.wake(); await d.sh0(`input text ${q(text.replace(/ /g, "%s"))}`); }
	};
	router.register("text", { group: "input", description: "Type text into the focused field (ASCII on the keyboard; other characters through `input text`).",
		params: obj({ text: str("the text") }, ["text"]), result: ok },
	async ({ text }) => { await typeIntoFocused(text); });
	router.register("key", { group: "input", description: "Press an Android key by its KEYCODE name, e.g. ENTER, VOLUME_UP, MENU.",
		params: obj({ key: str("KEYCODE name without the prefix", { pattern: "^[A-Z0-9_]+$" }) }, ["key"]), result: ok },
	async ({ key }) => { await d.wake(); await d.sh0(`input keyevent KEYCODE_${key}`); });
	for (const [name, code, what] of [["home", "HOME", "Go to the home screen."], ["back", "BACK", "Press Back."], ["recents", "APP_SWITCH", "Open the recent apps."]])
		router.register(name, { group: "input", description: what, params: obj({}), result: ok }, async () => { await d.wake(); await d.sh0(`input keyevent KEYCODE_${code}`); });
	router.register("wake", { group: "input", description: "Wake the screen (it sleeps after the preset's timeout, as on the phone).", params: obj({}), result: ok },
		async () => { await d.wake(); });

	// screen
	router.register("screenshot", { group: "screen", description: "The screen as a PNG, base64.",
		params: obj({}), result: obj({ width: int("pixels"), height: int("pixels"), png: str("base64 PNG") }) },
	async () => {
		if (env.headless) throw fail("unsupported", "headless mode has no display");
		if (!env.encodePng) throw fail("unsupported", "no PNG encoder in this environment");
		const f = await d.rawFrame();
		if (!f) throw fail("no_frame", "no frame yet");
		return { width: f.width, height: f.height, png: await env.encodePng(f) };
	});
	router.register("uiDump", { group: "screen", description: "The view tree on screen: each node's text, content description, class and centre/size in display pixels.",
		params: obj({}), result: { type: "array", items: obj({ text: str(""), desc: str(""), cls: str(""), x: int(""), y: int(""), w: int(""), h: int("") }) } },
	async () => nodes());
	const findTextNode = async (text, timeoutS = 120) => {
		const reM = text.match(/^\/(.+)\/([gimsuy]*)$/);
		const re = reM ? new RegExp(reM[1], reM[2]) : null;
		const hit = (n) => { const s = (n.text || n.desc || "").trim(); return re ? re.test(s) : s === text.trim(); };
		const t0 = Date.now();
		for (;;) {
			const n = (await nodes().catch(() => [])).find(hit);
			if (n) return n;
			if ((Date.now() - t0) / 1000 > timeoutS) throw fail("timeout", `no ${JSON.stringify(text)} on screen in ${timeoutS} s`);
			await sleep(3000);
		}
	};
	router.register("waitForText", { group: "screen", description: "Wait until a node whose text or description matches appears on screen; returns that node.",
		params: obj({ text: str("text to find (exact, trimmed) or /regex/"), timeoutS: int("give up after", { minimum: 1, maximum: 1800 }) }, ["text"]),
		result: obj({ text: str(""), desc: str(""), x: int(""), y: int("") }) },
	async ({ text, timeoutS = 120 }) => findTextNode(text, timeoutS));
	router.register("ui.tapText", { group: "screen", description: "Find a UI node matching text or content-desc (exact or /regex/) via uiDump and tap its centre.",
		params: obj({ text: str("text to find (exact, trimmed) or /regex/"), timeoutS: int("give up after (seconds, default 15)", { minimum: 1, maximum: 1800 }) }, ["text"]),
		result: obj({ tapped: { type: "boolean" }, node: { type: "object" } }) },
	async ({ text, timeoutS = 15 }) => {
		const n = await findTextNode(text, timeoutS);
		await d.tap(n.x, n.y);
		return { tapped: true, node: n };
	});
	router.register("ui.fillText", { group: "screen", description: "Find a native Android UI input node by text or content-desc (exact or /regex/), tap it, and type text.",
		params: obj({
			target: str("text or content-desc of the field to tap (exact or /regex/)"),
			text: str("text to enter"),
			timeoutS: int("give up after (seconds, default 15)", { minimum: 1, maximum: 1800 }),
		}, ["target", "text"]),
		result: obj({ filled: { type: "boolean" }, node: { type: "object" } }) },
	async ({ target, text, timeoutS = 15 }) => {
		const n = await findTextNode(target, timeoutS);
		await d.tap(n.x, n.y);
		await sleep(250);
		await typeIntoFocused(text);
		return { filled: true, node: n };
	});

	// apps
	router.register("apps.list", { group: "apps", description: "Installed packages; `all` includes system ones.",
		params: obj({ all: { type: "boolean" } }), result: { type: "array", items: str("package") } },
	async ({ all = false }) => (await d.sh0(`pm list packages ${all ? "" : "-3"}`)).split("\n").map((l) => l.trim().replace(/^package:/, "")).filter(Boolean).sort());
	router.register("apps.install", { group: "apps", description: "Install an APK given as base64 (`apk`) or fetched from `url`.",
		params: obj({ apk: str("base64 APK (or a data: URL)"), url: str("URL of an APK") }), result: obj({ package: str("installed package, when it can be told"), bytes: int("APK size") }) },
	async ({ apk, url }) => {
		if (!apk && !url) throw fail("bad_params", "give apk (base64) or url");
		let bytes;
		if (apk) bytes = b64ToBytes(apk);
		else {
			if (!env.fetchBytes) throw fail("unsupported", "no fetch in this environment");
			bytes = await env.fetchBytes(url);
		}
		const before = new Set((await d.sh0("pm list packages")).split("\n").map((l) => l.trim()));
		const guest = `/data/local/tmp/api-${Date.now()}.apk`;
		await d.pushBytes(bytes, guest);
		const out = await d.sh0(`pm install -r ${q(guest)} 2>&1; rm -f ${q(guest)}`, 1800);
		if (!/^Success/m.test(out)) throw fail("install_failed", out.trim().split("\n").pop());
		const after = (await d.sh0("pm list packages")).split("\n").map((l) => l.trim());
		const added = after.find((l) => l && !before.has(l));
		return { package: added?.replace(/^package:/, "") ?? null, bytes: bytes.length };
	});
	router.register("apps.launch", { group: "apps", description: "Start an app's launcher activity and wait until it is shown.",
		params: obj({ package: PKG }, ["package"]), result: obj({ activity: str("started activity"), totalTimeMs: { type: ["integer", "null"] }, output: str("am start's status lines") }) },
	async ({ package: p }) => {
		checkPkg(p);
		const act = (await d.sh0(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${p} | tail -1`)).trim();
		if (!act.includes("/")) throw fail("no_activity", `${p} has no launcher activity`);
		await d.wake();
		const out = await d.sh0(`am start -W -n ${q(act)} 2>&1`, 1800);
		if (!/Status: ok/.test(out)) throw fail("launch_failed", out.trim());
		// TotalTime, or WaitTime when Android printed no TotalTime; null when neither.
		const ms = out.match(/(?:TotalTime|WaitTime): (\d+)/)?.[1];
		return { activity: act, totalTimeMs: ms ? Number(ms) : null, output: out.trim().split("\n").filter((l) => /Status|Activity|Time/.test(l)).join("; ") };
	});
	router.register("apps.stop", { group: "apps", description: "Force-stop an app.", params: obj({ package: PKG }, ["package"]), result: ok },
		async ({ package: p }) => { checkPkg(p); await d.sh0(`am force-stop ${p}`); });
	router.register("apps.uninstall", { group: "apps", description: "Uninstall an app.", params: obj({ package: PKG }, ["package"]), result: ok },
		async ({ package: p }) => { checkPkg(p); const o = await d.sh0(`pm uninstall ${p} 2>&1`, 600); if (!/^Success/m.test(o)) throw fail("uninstall_failed", o.trim()); });
	router.register("apps.clearData", { group: "apps", description: "Clear an app's data.", params: obj({ package: PKG }, ["package"]), result: ok },
		async ({ package: p }) => { checkPkg(p); const o = await d.sh0(`pm clear ${p} 2>&1`, 600); if (!/Success/.test(o)) throw fail("clear_failed", o.trim()); });
	router.register("browser.open", { group: "browser", description: "Open an HTTP/HTTPS URL in Android's default browser (or a specific browser package) and wait until the activity is displayed.",
		params: obj({ url: str("HTTP or HTTPS URL to open"), package: PKG }, ["url"]),
		result: obj({ url: str(""), activity: { type: ["string", "null"] }, totalTimeMs: { type: ["integer", "null"] }, output: str("am start status lines") }) },
	async ({ url, package: pkg }) => {
		if (!/^https?:\/\/\S+$/i.test(url)) throw fail("bad_params", `url must start with http:// or https://, got ${JSON.stringify(url)}`);
		if (pkg) checkPkg(pkg);
		await d.wake();
		const out = await d.sh0(`am start -W -a android.intent.action.VIEW -d ${q(url)}${pkg ? ` -p ${pkg}` : ""} 2>&1`, 1800);
		if (!/Status: ok/.test(out)) throw fail("launch_failed", out.trim());
		const act = out.match(/Activity:\s*(\S+)/)?.[1] ?? null;
		const ms = out.match(/(?:TotalTime|WaitTime): (\d+)/)?.[1];
		return { url, activity: act, totalTimeMs: ms ? Number(ms) : null, output: out.trim().split("\n").filter((l) => /Status|Activity|Time|LaunchState/.test(l)).join("; ") };
	});

	// AI-first Browser Automation via guest Chromium DevTools Protocol (AIR-2, journal#860, #862)
	const cdp = env.cdp ?? createBrowserCdp(d, { binaryBytes: env.kwcdpBytes ?? null });
	router.register("browser.tabs", { group: "browser", description: "List open Chromium page tabs (id, title, url) via guest Chrome DevTools Protocol.",
		params: obj({}), result: obj({ tabs: { type: "array", items: { type: "object" } } }) },
	async () => ({ tabs: (await cdp.tabs()).map(({ id, title, url, type }) => ({ id, title, url, type })) }));
	router.register("browser.snapshot", { group: "browser", description: "Read the active Chromium tab as an interactive DOM tree with element refs [e1]..[eN] (mode='tree'), plain text (mode='text'), or HTML (mode='html').",
		params: obj({
			mode: str("tree | text | html (default tree)", { enum: ["tree", "text", "html"] }),
			selector: str("optional CSS selector to scope snapshot"),
			maxChars: int("maximum output characters (default 16000)", { minimum: 200, maximum: 200000 }),
			tabId: str("optional tab id from browser.tabs"),
		}),
		result: { type: "object" } },
	async (p) => cdp.snapshot(p));
	router.register("browser.click", { group: "browser", description: "Click an element in the active Chromium tab by ref (from browser.snapshot), CSS selector, or visible text.",
		params: obj({
			ref: str("element ref from browser.snapshot, e.g. e3"),
			selector: str("CSS selector, e.g. #submit-btn"),
			text: str("visible text of button/link to click"),
			tabId: str("optional tab id"),
		}),
		result: { type: "object" } },
	async (p) => cdp.click(p));
	router.register("browser.fill", { group: "browser", description: "Fill an input or textarea in the active Chromium tab by ref or CSS selector (fires input/change events for React/Vue/HTML forms; optional submit).",
		params: obj({
			ref: str("element ref from browser.snapshot"),
			selector: str("CSS selector"),
			value: str("value to fill"),
			submit: { type: "boolean", description: "submit enclosing form or press Enter after filling" },
			tabId: str("optional tab id"),
		}, ["value"]),
		result: { type: "object" } },
	async (p) => cdp.fill(p));
	router.register("browser.select", { group: "browser", description: "Select an option in a <select> element by option value or visible label.",
		params: obj({
			ref: str("element ref from browser.snapshot"),
			selector: str("CSS selector"),
			value: str("option value or visible text"),
			tabId: str("optional tab id"),
		}, ["value"]),
		result: { type: "object" } },
	async (p) => cdp.select(p));
	router.register("browser.eval", { group: "browser", description: "Evaluate JavaScript (expressions or async statements) in the active Chromium tab and return the JSON result.",
		params: obj({ script: str("JavaScript expression or async function body"), tabId: str("optional tab id") }, ["script"]),
		result: obj({ value: {} }) },
	async ({ script, tabId }) => ({ value: await cdp.eval(script, { tabId }) }));
	router.register("browser.waitFor", { group: "browser", description: "Wait until a CSS selector, page text (substring or /regex/), or URL matches in the active Chromium tab.",
		params: obj({
			selector: str("CSS selector to wait for"),
			text: str("visible page text substring or /regex/"),
			url: str("URL substring or /regex/"),
			timeoutS: { type: "number", description: "timeout in seconds (default 30)", minimum: 0.5, maximum: 300 },
			tabId: str("optional tab id"),
		}),
		result: { type: "object" } },
	async (p) => cdp.waitFor(p));
	router.register("browser.navigate", { group: "browser", description: "Navigate the active Chromium tab (goto URL, back, forward, or reload) via CDP.",
		params: obj({
			action: str("goto | back | forward | reload", { enum: ["goto", "back", "forward", "reload"] }),
			url: str("URL when action=goto"),
			tabId: str("optional tab id"),
		}, ["action"]),
		result: { type: "object" } },
	async (p) => cdp.navigate(p));
	router.register("browser.cookies", { group: "browser", description: "Read, set, or clear cookies in the active Chromium tab via CDP.",
		params: obj({
			action: str("get | set | clear (default get)", { enum: ["get", "set", "clear"] }),
			name: str("cookie name (when action=set)"),
			value: str("cookie value (when action=set)"),
			domain: str("optional cookie domain"),
			path: str("cookie path (default /)"),
			url: str("optional URL for setCookie"),
			tabId: str("optional tab id"),
		}),
		result: { type: "object" } },
	async (p) => cdp.cookies(p));
	router.register("intent.start", { group: "apps", description: "Start an Android Intent (deep link, action, component, category, flags, extras) safely via am start -W.",
		params: obj({
			action: str("Intent action, e.g. android.intent.action.VIEW"),
			data: str("Intent data URI"),
			component: str("explicit component pkg/activity", { pattern: "^[a-zA-Z][\\w.]*\\/[a-zA-Z0-9._$]+$" }),
			package: PKG,
			category: str("Intent category, e.g. android.intent.category.BROWSABLE"),
			flags: int("Intent flags bitmask"),
			extras: { type: "object", description: "key-value extras (string -> --es, boolean -> --ez, integer -> --ei, float -> --ef)" },
		}),
		result: obj({ activity: { type: ["string", "null"] }, totalTimeMs: { type: ["integer", "null"] }, output: str("am start status lines") }) },
	async ({ action, data, component, package: pkg, category, flags, extras } = {}) => {
		if (!action && !data && !component && !pkg) throw fail("bad_params", "provide at least one of action, data, component, or package");
		if (pkg) checkPkg(pkg);
		const args = ["am start -W"];
		if (action) args.push("-a", q(action));
		if (data) args.push("-d", q(data));
		if (component) args.push("-n", q(component));
		if (pkg) args.push("-p", pkg);
		if (category) args.push("-c", q(category));
		if (flags !== undefined) args.push("-f", String(Number(flags)));
		if (extras && typeof extras === "object") {
			for (const [k, v] of Object.entries(extras)) {
				if (typeof v === "boolean") args.push("--ez", q(k), v ? "true" : "false");
				else if (typeof v === "number") args.push(Number.isInteger(v) ? "--ei" : "--ef", q(k), String(v));
				else if (v !== null && v !== undefined) args.push("--es", q(k), q(String(v)));
			}
		}
		await d.wake();
		const out = await d.sh0(`${args.join(" ")} 2>&1`, 1800);
		if (!/Status: ok/.test(out)) throw fail("launch_failed", out.trim());
		const act = out.match(/Activity:\s*(\S+)/)?.[1] ?? null;
		const ms = out.match(/(?:TotalTime|WaitTime): (\d+)/)?.[1];
		return { activity: act, totalTimeMs: ms ? Number(ms) : null, output: out.trim().split("\n").filter((l) => /Status|Activity|Time|LaunchState/.test(l)).join("; ") };
	});

	// system
	router.register("shell", { group: "system", description: "Run a shell command as root; returns its output.",
		params: obj({ cmd: str("the command"), timeoutS: int("give up after", { minimum: 1, maximum: 3600 }) }, ["cmd"]), result: obj({ output: str("stdout and stderr") }) },
	async ({ cmd, timeoutS = 300 }) => ({ output: await d.sh0(`${cmd} 2>&1`, timeoutS) }));
	router.register("logcat", { group: "system", description: "The last lines of logcat, optionally only those matching a grep -E pattern.",
		params: obj({ lines: int("how many", { minimum: 1, maximum: 5000 }), grep: str("grep -E pattern") }), result: obj({ lines: { type: "array", items: str("") } }) },
	async ({ lines = 200, grep }) => ({ lines: (await d.sh0(`logcat -d${grep ? ` | grep -E ${q(grep)}` : ""} | tail -${lines}`)).split("\n").filter(Boolean) }));
	router.register("getprop", { group: "system", description: "An Android system property.",
		params: obj({ name: str("property name", { pattern: "^[\\w.\\-]+$" }) }, ["name"]), result: obj({ value: str("") }) },
	async ({ name }) => ({ value: (await d.sh0(`getprop ${name}`)).trim() }));
	router.register("settings", { group: "system", description: "Read a setting, or write it when `value` is given.",
		params: obj({ namespace: { type: "string", enum: ["system", "secure", "global"] }, key: str("setting name", { pattern: "^[\\w.\\-]+$" }), value: str("new value") }, ["namespace", "key"]),
		result: obj({ value: str("") }) },
	async ({ namespace, key, value }) => {
		if (value !== undefined) await d.sh0(`settings put ${namespace} ${key} ${q(value)}`);
		return { value: (await d.sh0(`settings get ${namespace} ${key}`)).trim() };
	});
	router.register("notifications.list", { group: "system", description: "List active Android notifications parsed from dumpsys notification --noredact.",
		params: obj({}),
		result: obj({ notifications: { type: "array", items: { type: "object" } } }) },
	async () => {
		const raw = await d.sh0("dumpsys notification --noredact 2>/dev/null", 60);
		const notifications = [];
		const blocks = raw.split(/(?=NotificationRecord\()/);
		for (const blk of blocks) {
			const hdr = blk.match(/^NotificationRecord\([^)]*pkg=(\S+)[^)]*id=(-?\d+)[^)]*tag=(\S+)[^)]*key=([^:)\s]+)/);
			if (!hdr) continue;
			const [, pkg, idStr, tagRaw, key] = hdr;
			const extractExtra = (name) => {
				const m = blk.match(new RegExp(`${name.replace(".", "\\.")}=([^\\n]+)`));
				if (!m) return null;
				const v = m[1].trim();
				const unwrapped = v.match(/^(?:String|CharSequence|SpannableString)\s*\((.*)\)$/);
				return unwrapped ? unwrapped[1] : (v === "null" ? null : v);
			};
			const postTimeM = blk.match(/\bpostTime=(\d+)/) ?? blk.match(/\bwhen=(\d+)/);
			notifications.push({
				key,
				package: pkg,
				id: Number(idStr),
				tag: tagRaw === "null" ? null : tagRaw,
				title: extractExtra("android.title"),
				text: extractExtra("android.text"),
				postTime: postTimeM ? Number(postTimeM[1]) : null,
			});
		}
		return { notifications };
	});

	// hardware: the battery and charger (HW-3b, journal#615; docs/HARDWARE.md). The
	// kernel's test power supply (CONFIG_TEST_POWER) is set through its module
	// parameters; Android's health HAL reads it and BatteryService follows.
	const TP = "/sys/module/test_power/parameters";
	const PLUG = ["none", "ac", "usb"], STATUS = ["charging", "discharging", "not-charging", "full"], HEALTH = ["good", "overheat", "dead", "overvoltage", "failure"];
	const batteryState = async () => {
		const out = await d.sh0(`[ -d ${TP} ] || { echo NO_BATTERY; exit 0; }; dumpsys battery`);
		if (/NO_BATTERY/.test(out)) throw fail("unsupported", "this kernel has no virtual battery (CONFIG_TEST_POWER)");
		const v = (k) => out.match(new RegExp(`^\\s*${k}: (.*)$`, "m"))?.[1]?.trim();
		const plugged = v("AC powered") === "true" ? "ac" : v("USB powered") === "true" ? "usb" : "none";
		const st = Number(v("status")), he = Number(v("health"));
		return {
			present: v("present") === "true", level: Number(v("level")), plugged,
			// BatteryManager constants: status 2 charging, 3 discharging, 4 not charging, 5 full; health 2 good, 3 overheat, 4 dead, 5 overvoltage, 6 failure.
			status: { 2: "charging", 3: "discharging", 4: "not-charging", 5: "full" }[st] ?? "unknown",
			health: { 2: "good", 3: "overheat", 4: "dead", 5: "overvoltage", 6: "failure" }[he] ?? "unknown",
			voltageMv: Number(v("voltage")), temperatureC: Number(v("temperature")) / 10,
		};
	};
	const batteryResult = obj({ present: { type: "boolean" }, level: int("percent 0-100"), plugged: str("none|ac|usb"), status: str("charging|discharging|not-charging|full"),
		health: str("good|overheat|dead|overvoltage|failure"), voltageMv: int("millivolts"), temperatureC: { type: "number" } });
	router.register("battery.get", { group: "hardware", description: "The virtual battery as Android reports it (dumpsys battery): level, charger, status, health.",
		params: obj({}), result: batteryResult }, batteryState);
	router.register("battery.set", { group: "hardware", description: "Set the virtual battery: level 0-100, the charger plugged in (none, ac, usb), temperature in °C, and optionally the status and health. Android sees the change within seconds.",
		params: obj({ level: int("percent", { minimum: 0, maximum: 100 }), plugged: str("none|ac|usb", { enum: PLUG }), status: str("charging|discharging|not-charging|full; default from `plugged`", { enum: STATUS }),
			health: str("good|overheat|dead|overvoltage|failure", { enum: HEALTH }), temperatureC: { type: "number", description: "degrees Celsius (-20 to 80)", minimum: -20, maximum: 80 } }), result: batteryResult },
	async ({ level, plugged, status, health, temperatureC } = {}) => {
		const w = [];
		if (level !== undefined) w.push(`echo ${Number(level)} > ${TP}/battery_capacity`);
		if (plugged !== undefined) {
			w.push(`echo ${plugged === "ac" ? "on" : "off"} > ${TP}/ac_online`, `echo ${plugged === "usb" ? "on" : "off"} > ${TP}/usb_online`);
			status ??= plugged === "none" ? "discharging" : "charging";
		}
		if (status !== undefined) w.push(`echo ${status} > ${TP}/battery_status`);
		if (health !== undefined) w.push(`echo ${health} > ${TP}/battery_health`);
		if (temperatureC !== undefined) w.push(`echo ${Math.round(Number(temperatureC) * 10)} > ${TP}/battery_temp`);
		if (w.length) {
			const out = await d.sh0(`[ -d ${TP} ] || { echo NO_BATTERY; exit 0; }; ${w.join("; ")}`);
			if (/NO_BATTERY/.test(out)) throw fail("unsupported", "this kernel has no virtual battery (CONFIG_TEST_POWER)");
			await sleep(1500); // the health HAL polls and BatteryService broadcasts
		}
		return batteryState();
	});

	// hardware: GPS (HW-G, journal#628, docs/HARDWARE.md). Android's GNSS HAL (hal/kwgnss)
	// reports this mock position as a GPS fix once a second; a route moves it.
	const num = (description, extra = {}) => ({ type: "number", description, ...extra });
	const locResult = obj({ lat: num("degrees"), lon: num("degrees"), alt: num("metres"), accuracy: num("metres"), speed: num("m/s"), bearing: num("degrees"),
		connected: { type: "boolean", description: "Android's GNSS HAL is reading the position" }, route: { type: "object" } });
	let route = null;
	const stopRoute = () => { if (route) { clearInterval(route.timer); route = null; } };
	const withRoute = (l) => ({ ...l, route: route ? { points: route.points.length, leg: route.leg, speed: route.speed } : null });
	router.register("location.get", { group: "hardware", description: "The GPS position Android's receiver reports now (a mock: no real location is used).",
		params: obj({}), result: locResult }, async () => withRoute(d.location.get()));
	router.register("location.set", { group: "hardware", description: "Put the phone at a position: Android's GPS reports it from its next fix (within about a second). Stops a running route.",
		params: obj({ lat: num("latitude, degrees", { minimum: -90, maximum: 90 }), lon: num("longitude, degrees", { minimum: -180, maximum: 180 }), alt: num("altitude, metres"),
			accuracy: num("horizontal accuracy, metres", { minimum: 0 }), speed: num("m/s", { minimum: 0 }), bearing: num("degrees", { minimum: 0, maximum: 360 }) }, ["lat", "lon"]), result: locResult },
	async (p) => { stopRoute(); return withRoute(d.location.set({ speed: 0, bearing: 0, ...p })); });
	router.register("location.route", { group: "hardware", description: "Move the phone along points at a speed (m/s, default 1.4: walking): the position advances each second, with speed and bearing set as a receiver would report them. `loop` starts over at the end.",
		params: obj({ points: { type: "array", minItems: 2, items: obj({ lat: num("degrees", { minimum: -90, maximum: 90 }), lon: num("degrees", { minimum: -180, maximum: 180 }) }, ["lat", "lon"]) },
			speed: num("m/s", { minimum: 0.1, maximum: 100 }), loop: { type: "boolean" } }, ["points"]), result: locResult },
	async ({ points, speed = 1.4, loop = false }) => {
		stopRoute();
		const R = 6371000, rad = Math.PI / 180;
		const dist = (a, b) => 2 * R * Math.asin(Math.sqrt(Math.sin((b.lat - a.lat) * rad / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lon - a.lon) * rad / 2) ** 2));
		const bearing = (a, b) => (Math.atan2(Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad), Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad)) / rad + 360) % 360;
		route = { points, speed, leg: 0, along: 0 };
		const tick = () => {
			let a = points[route.leg], b = points[route.leg + 1];
			route.along += speed;
			while (b && route.along >= dist(a, b)) {
				route.along -= dist(a, b);
				route.leg++;
				if (route.leg >= points.length - 1) { if (!loop) { d.location.set({ ...points.at(-1), speed: 0 }); return stopRoute(); } route.leg = 0; }
				a = points[route.leg]; b = points[route.leg + 1];
			}
			const f = route.along / (dist(a, b) || 1);
			d.location.set({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f, speed, bearing: bearing(a, b) });
		};
		d.location.set({ ...points[0], speed, bearing: bearing(points[0], points[1]) });
		route.timer = setInterval(tick, 1000);
		return withRoute(d.location.get());
	});

	// hardware: motion and environment sensors (HW-S1, journal#668). The guest's
	// sensors HAL (hal/kwsensors) reports these mock values to Android; apps and
	// auto-rotate see them as the phone's own sensors.
	if (d.sensors) {
		const vec = (description) => ({ type: "array", items: { type: "number" }, minItems: 3, maxItems: 3, description });
		const sensResult = obj({ accel: vec("m/s², x y z in Android's device axes"), gyro: vec("rad/s"), mag: vec("µT"), light: num("lux"), prox: num("cm"), pressure: num("hPa"),
			steps: num("cumulative mocked steps reported to STEP_COUNTER"),
			connected: { type: "boolean", description: "Android's sensors HAL is reading the values" },
			source: { type: "string", description: "mock (default) or device (this browser's sensors)" } });
		const G = 9.80665;
		const poses = { portrait: [0, G, 0], landscape: [G, 0, 0], "reverse-portrait": [0, -G, 0], "reverse-landscape": [-G, 0, 0], flat: [0, 0, G] };
		router.register("sensors.list", { group: "hardware", description: "The sensors Android sees (from its sensors HAL), with their Android types.",
			params: obj({}), result: { type: "object", properties: { sensors: { type: "array", items: { type: "object" } } } } },
		async () => ({ sensors: [
			["accelerometer", 1], ["gyroscope", 4], ["magnetometer", 2], ["light", 5], ["proximity", 8], ["pressure", 6],
			["step_counter", 19], ["step_detector", 18], ["significant_motion", 17],
			["gyroscope_uncalibrated", 16], ["magnetic_field_uncalibrated", 14],
		].map(([name, type]) => ({ name, type })) }));
		router.register("sensors.get", { group: "hardware", description: "The values the phone's sensors report now (mocks: no real sensor is used).",
			params: obj({}), result: sensResult }, async () => d.sensors.get());
		router.register("sensors.set", { group: "hardware", description: "Set sensor values; the others keep theirs. Apps see them at their next sample (within a sampling period); light and proximity send an event on change.",
			params: obj({ accel: vec("m/s²"), gyro: vec("rad/s"), mag: vec("µT"), light: num("lux", { minimum: 0 }), prox: num("cm: 0 near, 5 far", { minimum: 0, maximum: 5 }), pressure: num("hPa", { minimum: 300, maximum: 1260 }) }),
			result: sensResult }, async (p) => d.sensors.set(p));
		router.register("sensors.rotate", { group: "hardware", description: "Hold the phone in a pose: gravity on the accelerometer as in that pose, the phone still. With auto-rotate on, Android turns its screen.",
			params: obj({ pose: str("the pose", { enum: Object.keys(poses) }) }, ["pose"]), result: sensResult },
		async ({ pose }) => d.sensors.set({ accel: poses[pose], gyro: [0, 0, 0] }));
		router.register("sensors.step", { group: "hardware", description: "Simulate walking steps: increments STEP_COUNTER by count and emits STEP_DETECTOR pulses.",
			params: obj({ count: num("number of steps to add (default 1)", { minimum: 1, maximum: 10000 }) }), result: sensResult },
		async ({ count } = {}) => d.sensors.step(count ?? 1));
		router.register("sensors.motion", { group: "hardware", description: "Trigger a one-shot SIGNIFICANT_MOTION event if an app or system service is listening.",
			params: obj({}), result: sensResult },
		async () => d.sensors.motion());
	}

	// hardware: virtual vibrator (HW-V1/V2, journal#773, #775). hal/kwvibrator
	// streams Android's vibration and haptic-effect calls over vsock port 7078.
	if (d.vibrator) {
		const vibResult = obj({
			vibrating: { type: "boolean", description: "true while a vibration duration is active" },
			amplitude: num("last vibration amplitude (0..1)"),
			count: num("total vibration events received since boot or last clear"),
			connected: { type: "boolean", description: "Android's kwvibrator HAL is connected over vsock" },
			lastEvent: { type: ["object", "null"], description: "most recent vibration event (on, off, amp, effect)" },
			history: { type: "array", items: { type: "object" }, description: "up to 100 recent vibration events" },
		});
		router.register("vibrator.get", { group: "hardware", description: "Virtual vibrator state and recent haptic/vibration event history from Android's Vibrator HAL.",
			params: obj({}), result: vibResult }, async () => d.vibrator.get());
		router.register("vibrator.clear", { group: "hardware", description: "Clear the virtual vibrator event history and reset the counter.",
			params: obj({}), result: vibResult }, async () => d.vibrator.clear());
	}

	// hardware: Bluetooth devices nearby (HW-BT, journal#629), when the environment
	// gives its mock (env.bluetooth: scripts/lib/bt-mock.mjs mockBluetooth()).
	if (d.wifi) {
		const netItem = obj({ ssid: str("network name (1-32 bytes)"), signal: num("RSSI in dBm, -100..-10"), secure: { type: "boolean", description: "WPA2-PSK when true, open when false" },
			freq: num("frequency in MHz (2432 or 5240)"), bssid: str("optional MAC xx:xx:xx:xx:xx:xx") }, ["ssid"]);
		router.register("wifi.get", { group: "hardware", description: "Wi-Fi state: the mocked nearby networks, HAL connection, and Android's current wlan0 link (SSID, BSSID, RSSI, IPv4).",
			params: obj({}), result: { type: "object" } },
		async () => {
			const base = d.wifi.get();
			const link = await d.sh0("iw dev wlan0 link 2>/dev/null; ip -4 -o addr show wlan0 2>/dev/null", 30).catch(() => "");
			const ssid = link.match(/SSID:\s*(.+)/)?.[1]?.trim() ?? null;
			const bssid = link.match(/Connected to ([0-9a-f:]{17})/i)?.[1] ?? null;
			const rssi = link.match(/signal:\s*(-?\d+)\s*dBm/)?.[1];
			const ip = link.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? null;
			return { ...base, ssid, bssid, rssi: rssi != null ? Number(rssi) : null, ip };
		});
		router.register("wifi.networks.set", { group: "hardware", description: "Replace the mocked Wi-Fi networks Android sees in scans (up to 16).",
			params: obj({ networks: { type: "array", items: netItem, maxItems: 16, description: "mock access points" } }, ["networks"]), result: { type: "object" } },
		async ({ networks }) => d.wifi.setNetworks(networks));
		router.register("wifi.connect", { group: "hardware", description: "Ask Android's WifiService to connect to a mocked network by SSID (and optional passphrase for secure networks).",
			params: obj({ ssid: str("SSID"), passphrase: str("WPA2 passphrase (>= 8 chars) for secure networks") }, ["ssid"]), result: { type: "object" } },
		async ({ ssid, passphrase }) => {
			const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
			const sec = passphrase ? `wpa2 ${q(passphrase)}` : "open";
			const out = await d.sh0(`cmd wifi connect-network ${q(ssid)} ${sec} 2>&1`, 60);
			return { output: out.trim(), ...(await router.call("wifi.get")) };
		});
		router.register("wifi.disconnect", { group: "hardware", description: "Disconnect wlan0 from the current mocked Wi-Fi network.",
			params: obj({}), result: { type: "object" } },
		async () => { d.wifi.disconnect(); return d.wifi.get(); });
	}

	// hardware: Mobile network / virtual telephony (HW-R2, journal#687, #689).
	if (d.radio) {
		router.register("radio.get", { group: "hardware", description: "Virtual cellular radio state: mock SIM/operator/signal config, HAL connection, and Android's current telephony.registry state.",
			params: obj({}), result: { type: "object" } },
		async () => {
			const base = d.radio.get();
			const reg = await d.sh0("getprop gsm.sim.state; dumpsys telephony.registry 2>/dev/null | grep -E 'mServiceState=|mSignalStrength=|mCallState=' | head -12", 60).catch(() => "");
			const simState = reg.trim().split("\n")[0]?.trim() || null;
			const voiceReg = reg.match(/mVoiceRegState=(\d+)\(([^)]+)\)/);
			const opAlpha = reg.match(/mOperatorAlphaLong=([^,\s}]+)/)?.[1] ?? null;
			const mccMnc = reg.match(/mMcc=(\d+)\s+mMnc=(\d+)/);
			const opNum = reg.match(/rRplmn=(\d+)/)?.[1] ?? (mccMnc ? mccMnc[1] + mccMnc[2] : null);
			const rsrp = reg.match(/rsrp=(-?\d+)/)?.[1];
			const callState = reg.match(/mCallState=(\d+)/)?.[1];
			return {
				...base,
				android: {
					simState,
					serviceState: voiceReg ? voiceReg[2] : null,
					operatorAlpha: opAlpha,
					operatorNumeric: opNum,
					rsrp: rsrp != null ? Number(rsrp) : null,
					callState: callState != null ? Number(callState) : null,
				},
			};
		});
		router.register("sim.insert", { group: "hardware", description: "Insert (or update) the virtual SIM card with operator name, MCC/MNC, ICCID and phone number.",
			params: obj({ operator: str("operator alpha name, e.g. Android-Wasm"), mcc: str("3-digit MCC, e.g. 310", { pattern: "^\\d{3}$" }),
				mnc: str("2- or 3-digit MNC, e.g. 260", { pattern: "^\\d{2,3}$" }), iccid: str("SIM ICCID (10-22 digits)", { pattern: "^\\d{10,22}$" }),
				number: str("phone number, e.g. +15550100") }), result: { type: "object" } },
		async (p) => d.radio.insertSim(p));
		router.register("sim.remove", { group: "hardware", description: "Remove the virtual SIM card (Android transitions to SIM ABSENT / NO_SERVICE).",
			params: obj({}), result: { type: "object" } },
		async () => d.radio.removeSim());
		router.register("signal.set", { group: "hardware", description: "Set virtual LTE signal strength in dBm (-140..-44).",
			params: obj({ rsrpDbm: int("LTE RSRP in dBm (-140..-44)", { minimum: -140, maximum: -44 }) }, ["rsrpDbm"]), result: { type: "object" } },
		async ({ rsrpDbm }) => d.radio.setSignal(rsrpDbm));
		router.register("data.set", { group: "hardware", description: "Enable or disable mobile data on Android (svc data enable|disable).",
			params: obj({ enabled: { type: "boolean", description: "true to enable mobile data, false to disable" } }, ["enabled"]), result: { type: "object" } },
		async ({ enabled }) => {
			await d.sh0(`svc data ${enabled ? "enable" : "disable"} 2>&1`, 60);
			return d.radio.setData(enabled);
		});
		router.register("sms.receive", { group: "hardware", description: "Inject a real incoming SMS through IRadioMessagingIndication::newSms (stored in content://sms/inbox).",
			params: obj({ from: str("sender phone number, e.g. +15550199"), text: str("SMS message text") }, ["from", "text"]), result: { type: "object" } },
		async ({ from, text }) => d.radio.receiveSms(from, text));
		router.register("sms.sent", { group: "hardware", description: "Outgoing SMS PDUs captured from Android's IRadioMessaging::sendSms.",
			params: obj({}), result: { type: "object" } },
		async () => ({ messages: d.radio.sentSms() }));
		router.register("call.incoming", { group: "hardware", description: "Simulate an incoming voice call through IRadioVoiceIndication (Android Telecom rings).",
			params: obj({ from: str("caller phone number, e.g. +15550199") }, ["from"]), result: { type: "object" } },
		async ({ from }) => d.radio.incomingCall(from));
		router.register("call.hangup", { group: "hardware", description: "Hang up all active/ringing virtual voice calls.",
			params: obj({}), result: { type: "object" } },
		async () => d.radio.hangup());
	}

	if (env.bluetooth) {
		const bt = env.bluetooth;
		const devResult = { type: "object", properties: { devices: { type: "array", items: { type: "object" } } } };
		router.register("bt.devices.list", { group: "hardware", description: "The mock Bluetooth (BLE) devices around the phone: Android finds them when it scans.",
			params: obj({}), result: devResult }, async () => ({ devices: bt.list() }));
		router.register("bt.devices.add", { group: "hardware", description: "Bring a mock BLE device in range: a name, a signal level, and its battery level (served as the Battery service).",
			params: obj({ id: str("a unique id"), name: str("the name it advertises"), rssi: int("dBm", { minimum: -100, maximum: -20 }), battery: int("percent", { minimum: 0, maximum: 100 }) }, ["id", "name"]), result: devResult },
		async ({ id, name, rssi = -60, battery = 80 }) => {
			bt.add({ id, name, rssi, services: [{ uuid: 0x180f, characteristics: [{ uuid: 0x2a19, properties: ["read", "notify"], value: Uint8Array.of(battery) }] }] });
			return { devices: bt.list() };
		});
		router.register("bt.devices.remove", { group: "hardware", description: "Take a mock device out of range (it stops being found; a link to it drops).",
			params: obj({ id: str("its id") }, ["id"]), result: devResult },
		async ({ id }) => { if (!bt.remove(id)) throw fail("not_found", `no device ${JSON.stringify(id)}`); return { devices: bt.list() }; });
	}

	// hardware: Virtual Camera (HW-C2, journal#697, #699).
	if (env.camera) {
		const cam = env.camera;
		router.register("camera.get", { group: "hardware", description: "Virtual camera state: source (mock or webcam), mock scene (pattern, solid, image), color, streaming format and frame count.",
			params: obj({}), result: { type: "object" } },
		async () => cam.get());
		router.register("camera.set", { group: "hardware", description: "Configure the mock camera scene: animated SMPTE pattern, solid RGB color (#rrggbb), or a custom RGBA image buffer.",
			params: obj({
				scene: str("pattern | solid | image", { enum: ["pattern", "solid", "image"] }),
				color: str("hex RGB color for solid scene, e.g. #ff0000"),
				image: { type: "object", description: "custom RGBA image { width, height, rgbaBase64 }", properties: {
					width: int("image width", { minimum: 1 }), height: int("image height", { minimum: 1 }), rgbaBase64: str("base64-encoded RGBA pixels")
				}, required: ["width", "height", "rgbaBase64"], additionalProperties: false },
			}), result: { type: "object" } },
		async (p) => cam.set(p));
		if (typeof cam.setSource === "function") {
			router.register("camera.source", { group: "hardware", description: "Switch the virtual camera between mock (default, no permissions) and webcam (asks for getUserMedia only when selected).",
				params: obj({ source: str("mock or webcam", { enum: ["mock", "webcam"] }) }, ["source"]), result: { type: "object" } },
			async ({ source }) => cam.setSource(source));
		}
	}

	// network & proxy (T6, journal#18, #717, #719)
	const readProxy = async () => {
		const raw = (await d.sh0("settings get global http_proxy 2>/dev/null", 30).catch(() => "")).trim();
		return (!raw || raw === "null" || raw === ":0") ? null : raw;
	};
	router.register("net.get", { group: "network", description: "Guest outbound network state: Wisp relay URL(s), active interface IPv4 (wlan0/eth0), and Android's global http_proxy setting.",
		params: obj({}), result: { type: "object" } },
	async () => {
		const out = await d.sh0("ip -4 -o addr show wlan0 2>/dev/null; ip -4 -o addr show eth0 2>/dev/null", 30).catch(() => "");
		const wm = out.match(/\bwlan0\s+inet\s+(\d+\.\d+\.\d+\.\d+)/);
		const em = out.match(/\beth0\s+inet\s+(\d+\.\d+\.\d+\.\d+)/);
		const proxy = await readProxy();
		return {
			wisp: Array.isArray(env.wisp) ? [...env.wisp] : [],
			iface: wm ? "wlan0" : (em ? "eth0" : null),
			ip: wm?.[1] ?? em?.[1] ?? null,
			proxy,
		};
	});
	router.register("net.proxy.get", { group: "network", description: "Android's current global HTTP proxy setting (host:port or null).",
		params: obj({}), result: { type: "object" } },
	async () => ({ proxy: await readProxy() }));
	router.register("net.proxy.set", { group: "network", description: "Set or clear Android's global HTTP proxy (settings put global http_proxy host:port; empty string clears it).",
		params: obj({ proxy: str("proxy host:port, or empty string to clear") }, ["proxy"]), result: { type: "object" } },
	async ({ proxy }) => {
		const val = String(proxy ?? "").trim();
		if (!val) {
			await d.sh0("settings put global http_proxy :0; settings delete global http_proxy", 60);
			return { proxy: null };
		}
		if (!/^[a-zA-Z0-9._\[\]-]+:\d{1,5}$/.test(val)) throw fail("invalid_params", `proxy must be host:port, got ${JSON.stringify(val)}`);
		const q = `'${val.replace(/'/g, "'\\''")}'`;
		await d.sh0(`settings put global http_proxy ${q}`, 60);
		return { proxy: await readProxy() };
	});

	// AI-first Android Configuration (AIR-2, journal#860, #862)
	const readDisplay = async () => {
		const out = await d.sh0("wm size; wm density; settings get system accelerometer_rotation; settings get system user_rotation", 30);
		const sizeM = out.match(/Override size:\s*(\d+x\d+)/) ?? out.match(/Physical size:\s*(\d+x\d+)/);
		const densM = out.match(/Override density:\s*(\d+)/) ?? out.match(/Physical density:\s*(\d+)/);
		const lines = out.trim().split("\n").map((l) => l.trim());
		const rotNum = Number(lines.at(-1));
		const autoNum = Number(lines.at(-2));
		return {
			size: sizeM?.[1] ?? null,
			density: densM ? Number(densM[1]) : null,
			autoRotate: Number.isFinite(autoNum) ? autoNum === 1 : null,
			rotation: Number.isFinite(rotNum) ? rotNum * 90 : null,
		};
	};
	router.register("config.get", { group: "config", description: "Comprehensive AI-first snapshot of Android device configuration and live state in one call.",
		params: obj({}), result: { type: "object" } },
	async () => {
		const out = await d.sh0([
			"echo MODEL=$(getprop ro.product.model)",
			"echo SDK=$(getprop ro.build.version.sdk)",
			"echo LOCALE=$(getprop persist.sys.locale)",
			"echo TZ=$(getprop persist.sys.timezone)",
			"echo AIRPLANE=$(settings get global airplane_mode_on)",
			"echo ANIM=$(settings get global window_animation_scale)",
			"echo PROXY=$(settings get global http_proxy)",
			"echo TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)",
			"echo SCREEN=$(dumpsys power 2>/dev/null | grep -m1 'mWakefulness=' | tr -d ' ')",
			"echo IP=$(ip -4 -o addr show wlan0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)",
		].join("; "), 60);
		const kv = {};
		for (const l of out.split("\n")) {
			const i = l.indexOf("=");
			if (i > 0) kv[l.slice(0, i).trim()] = l.slice(i + 1).trim();
		}
		const display = await readDisplay();
		const top = await d.top().catch(() => null);
		const proxy = (!kv.PROXY || kv.PROXY === "null" || kv.PROXY === ":0") ? null : kv.PROXY;
		return {
			model: kv.MODEL || null,
			sdk: kv.SDK ? Number(kv.SDK) : null,
			locale: kv.LOCALE || null,
			timezone: kv.TZ || null,
			display,
			network: { iface: kv.IP ? "wlan0" : null, ip: kv.IP || null, proxy, airplane: kv.AIRPLANE === "1" },
			animations: kv.ANIM && kv.ANIM !== "null" ? Number(kv.ANIM) : null,
			screenOn: /Awake/i.test(kv.SCREEN ?? ""),
			timeUtc: kv.TIME || null,
			top,
		};
	});
	router.register("config.locale", { group: "config", description: "Configure Android locale (e.g. en-US, ru-RU) and/or timezone (e.g. UTC, Europe/Bucharest).",
		params: obj({
			locale: str("BCP-47 locale tag, e.g. en-US", { pattern: "^[a-zA-Z]{2,3}([-_][a-zA-Z0-9]{2,8})*$" }),
			timezone: str("IANA timezone, e.g. UTC or Europe/Bucharest", { pattern: "^[A-Za-z0-9_/+\\-]+$" }),
		}),
		result: obj({ locale: { type: ["string", "null"] }, timezone: { type: ["string", "null"] } }) },
	async ({ locale, timezone } = {}) => {
		if (locale) await d.sh0(`setprop persist.sys.locale ${q(locale)}`, 30);
		if (timezone) await d.sh0(`setprop persist.sys.timezone ${q(timezone)}; service call alarm 3 s16 ${q(timezone)} >/dev/null 2>&1 || true`, 30);
		const loc = (await d.sh0("getprop persist.sys.locale", 30)).trim() || null;
		const tz = (await d.sh0("getprop persist.sys.timezone", 30)).trim() || null;
		return { locale: loc, timezone: tz };
	});
	router.register("config.display", { group: "config", description: "Configure Android display size, density, auto-rotate, and orientation (0/90/180/270), or reset overrides.",
		params: obj({
			width: int("display width in pixels", { minimum: 64, maximum: 4096 }),
			height: int("display height in pixels", { minimum: 64, maximum: 4096 }),
			density: int("display density in dpi", { minimum: 72, maximum: 1200 }),
			autoRotate: { type: "boolean", description: "enable or disable auto-rotate" },
			rotation: int("manual rotation in degrees (0, 90, 180, 270)", { enum: [0, 90, 180, 270] }),
			reset: { type: "boolean", description: "reset wm size and wm density to physical defaults" },
		}),
		result: { type: "object" } },
	async ({ width, height, density, autoRotate, rotation, reset } = {}) => {
		if (reset) await d.sh0("wm size reset; wm density reset", 30);
		if (width && height) await d.sh0(`wm size ${Number(width)}x${Number(height)}`, 30);
		if (density) await d.sh0(`wm density ${Number(density)}`, 30);
		if (autoRotate !== undefined) await d.sh0(`settings put system accelerometer_rotation ${autoRotate ? 1 : 0}`, 30);
		if (rotation !== undefined) {
			const idx = Math.floor(rotation / 90) % 4;
			await d.sh0(`settings put system accelerometer_rotation 0; settings put system user_rotation ${idx}`, 30);
		}
		return readDisplay();
	});
	router.register("config.permissions", { group: "config", description: "Grant or revoke a runtime Android permission for an app package via pm grant/revoke.",
		params: obj({
			package: PKG,
			permission: str("Android permission, e.g. android.permission.ACCESS_FINE_LOCATION", { pattern: "^[a-zA-Z0-9._]+$" }),
			action: str("grant or revoke", { enum: ["grant", "revoke"] }),
		}, ["package", "permission", "action"]),
		result: obj({ ok: { type: "boolean" }, package: str(""), permission: str(""), action: str("") }) },
	async ({ package: pkg, permission, action }) => {
		checkPkg(pkg);
		const out = await d.sh0(`pm ${action} ${pkg} ${permission} 2>&1`, 60);
		if (/Exception|Unknown|SecurityException|Error/i.test(out)) throw fail("permission_failed", out.trim());
		return { ok: true, package: pkg, permission, action };
	});
	router.register("config.airplane", { group: "config", description: "Enable or disable Android airplane mode.",
		params: obj({ enabled: { type: "boolean" } }, ["enabled"]),
		result: obj({ airplane: { type: "boolean" } }) },
	async ({ enabled }) => {
		await d.sh0(`cmd connectivity airplane-mode ${enabled ? "enable" : "disable"} 2>/dev/null || settings put global airplane_mode_on ${enabled ? 1 : 0}`, 30);
		const v = (await d.sh0("settings get global airplane_mode_on", 30)).trim();
		return { airplane: v === "1" };
	});
	router.register("config.clipboard", { group: "config", description: "Get or set Android's clipboard text.",
		params: obj({
			action: str("get or set", { enum: ["get", "set"] }),
			text: str("text to put into clipboard (when action=set)"),
		}, ["action"]),
		result: obj({ text: { type: ["string", "null"] } }) },
	async ({ action, text }) => {
		if (action === "set") {
			if (text === undefined) throw fail("bad_params", "text is required for action=set");
			await d.sh0(`printf %s ${q(text)} > /data/local/tmp/.kwclipboard; cmd clipboard set-text ${q(text)} >/dev/null 2>&1 || true`, 30);
			return { text };
		}
		const out = await d.sh0("t=$(cmd clipboard get-text 2>/dev/null || true); if [ -n \"$t\" ]; then printf '%s' \"$t\"; elif [ -f /data/local/tmp/.kwclipboard ]; then cat /data/local/tmp/.kwclipboard; fi", 30);
		const cleaned = out.replace(/^Text:\s*/, "").replace(/\r?\n$/, "");
		return { text: cleaned };
	});
	router.register("config.time", { group: "config", description: "Set Android guest system clock (UTC epoch seconds or ISO-8601 timestamp).",
		params: obj({
			epochS: int("UTC Unix epoch seconds", { minimum: 946684800, maximum: 4102444800 }),
			iso: str("ISO-8601 UTC timestamp, e.g. 2026-04-01T12:00:00Z"),
		}),
		result: obj({ epochS: int(""), iso: str("") }) },
	async ({ epochS, iso } = {}) => {
		let sec = epochS;
		if (sec === undefined && iso) {
			const ms = Date.parse(iso);
			if (!Number.isFinite(ms)) throw fail("bad_params", `invalid ISO timestamp: ${JSON.stringify(iso)}`);
			sec = Math.floor(ms / 1000);
		}
		if (sec !== undefined) {
			await d.sh0(`date -u @${sec} >/dev/null 2>&1 || toybox date -u -s @${sec} >/dev/null 2>&1`, 30);
		}
		const out = (await d.sh0("date -u '+%s %Y-%m-%dT%H:%M:%SZ'", 30)).trim();
		const [eStr, isoStr] = out.split(/\s+/);
		return { epochS: Number(eStr) || Math.floor(Date.now() / 1000), iso: isoStr || new Date().toISOString() };
	});

	// device
	router.register("device", { group: "device", description: "The device preset: identity, display, hardware, locale and UI defaults.",
		params: obj({}), result: { type: "object" } },
	async () => {
		const p = env.preset?.preset;
		if (!p) return { preset: null };
		return { id: p.device.id, name: p.device.name, manufacturer: p.build.manufacturer, model: p.build.model, display: p.display, hardware: p.hardware,
			locale: p.locale, ui: p.ui ?? null, android: env.preset.image, warning: env.preset.warning ?? null };
	});

	// events (HEV-3, journal#847, #850) — available when an EventBus is attached
	if (env.eventBus) {
		const bus = env.eventBus;
		router.register("events.history", { group: "events", description: "Query recent normalized Android events from the event ring buffer.",
			params: obj({
				sinceSeq: int("return events with seq > sinceSeq", { minimum: 0 }),
				category: str("comma-separated event categories, e.g. activity,notification,telephony"),
				type: str("comma-separated event types or wildcard patterns, e.g. activity.*,telephony.sms_received"),
				package: str("comma-separated Android package names"),
				tag: str("comma-separated logcat tags"),
				grep: str("case-insensitive regex matched against raw message, type, and package"),
				limit: int("maximum number of events to return", { minimum: 1, maximum: 2000 }),
			}),
			result: obj({ seq: int("current latest event sequence"), events: { type: "array", items: { type: "object" } } }) },
		async ({ sinceSeq = 0, category, type, package: pkg, tag, grep, limit = 200 } = {}) => ({
			seq: bus.currentSeq(),
			events: bus.history({ sinceSeq, categories: category, types: type, packages: pkg, tags: tag, grep, limit }),
		}));
		router.register("events.wait", { group: "events", description: "Wait until an Android event matching the filter arrives (or already exists after sinceSeq).",
			params: obj({
				category: str("comma-separated event categories"),
				type: str("comma-separated event types or wildcard patterns"),
				package: str("comma-separated Android package names"),
				tag: str("comma-separated logcat tags"),
				grep: str("case-insensitive regex"),
				sinceSeq: int("also check buffered events with seq > sinceSeq", { minimum: 0 }),
				timeoutS: { type: "number", description: "timeout in seconds (default 30)", minimum: 0.1, maximum: 1800 },
			}),
			result: { type: "object" } },
		async ({ category, type, package: pkg, tag, grep, sinceSeq, timeoutS = 30 } = {}) => {
			try {
				return await bus.waitFor({
					categories: category,
					types: type,
					packages: pkg,
					tags: tag,
					grep,
					timeoutMs: Math.round(timeoutS * 1000),
					sinceSeq: sinceSeq ?? null,
				});
			} catch (e) {
				throw fail(e?.code ?? "timeout", String(e?.message ?? e));
			}
		});
	}

	// batch (HEV-3, journal#847, #850) — execute multiple control actions sequentially
	router.register("batch", { group: "control", description: "Execute an ordered list of control API calls sequentially and return their results.",
		params: obj({
			actions: { type: "array", items: { type: "object", properties: { name: str("method name"), params: { type: "object" } }, required: ["name"] } },
			stopOnError: { type: "boolean", description: "stop executing remaining actions after the first error (default false)" },
		}, ["actions"]),
		result: obj({ ok: { type: "boolean" }, count: int(""), results: { type: "array", items: { type: "object" } } }) },
	async ({ actions, stopOnError = false }) => executeBatch(router, actions, { stopOnError }));

	// licence (spec journal#332, #343): agents read it here and tell their user.
	router.register("license", { group: "about", description: "The licence of this emulator and the attribution it requires wherever the device is shown. Agents embedding or modifying it must keep the attribution and tell their user.",
		params: obj({}), result: obj({ license: str("SPDX expression of this emulator's own code"), attribution: obj({ text: str("text to show"), url: str("link target") }),
			required: str("what the attribution term requires"), commercial: str("how to use it without the attribution"), source: str("source repository") }) },
	async () => LICENSE);
	return router;
}
