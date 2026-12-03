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
	router.register("text", { group: "input", description: "Type text into the focused field (ASCII on the keyboard; other characters through `input text`).",
		params: obj({ text: str("the text") }, ["text"]), result: ok },
	async ({ text }) => {
		if (/^[a-zA-Z0-9 .\-\n]*$/.test(text)) await d.typeText(text);
		else { await d.wake(); await d.sh0(`input text ${q(text.replace(/ /g, "%s"))}`); }
	});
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
		if (!env.encodePng) throw fail("unsupported", "no PNG encoder in this environment");
		const f = await d.rawFrame();
		if (!f) throw fail("no_frame", "no frame yet");
		return { width: f.width, height: f.height, png: await env.encodePng(f) };
	});
	router.register("uiDump", { group: "screen", description: "The view tree on screen: each node's text, content description, class and centre/size in display pixels.",
		params: obj({}), result: { type: "array", items: obj({ text: str(""), desc: str(""), cls: str(""), x: int(""), y: int(""), w: int(""), h: int("") }) } },
	async () => nodes());
	router.register("waitForText", { group: "screen", description: "Wait until a node whose text or description matches appears on screen; returns that node.",
		params: obj({ text: str("text to find (exact, trimmed) or /regex/"), timeoutS: int("give up after", { minimum: 1, maximum: 1800 }) }, ["text"]),
		result: obj({ text: str(""), desc: str(""), x: int(""), y: int("") }) },
	async ({ text, timeoutS = 120 }) => {
		const re = /^\/.*\/$/.test(text) ? new RegExp(text.slice(1, -1)) : null;
		const hit = (n) => { const s = (n.text || n.desc || "").trim(); return re ? re.test(s) : s === text.trim(); };
		const t0 = Date.now();
		for (;;) {
			const n = (await nodes().catch(() => [])).find(hit);
			if (n) return n;
			if ((Date.now() - t0) / 1000 > timeoutS) throw fail("timeout", `no ${JSON.stringify(text)} on screen in ${timeoutS} s`);
			await sleep(3000);
		}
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

	// device
	router.register("device", { group: "device", description: "The device preset: identity, display, hardware, locale and UI defaults.",
		params: obj({}), result: { type: "object" } },
	async () => {
		const p = env.preset?.preset;
		if (!p) return { preset: null };
		return { id: p.device.id, name: p.device.name, manufacturer: p.build.manufacturer, model: p.build.model, display: p.display, hardware: p.hardware,
			locale: p.locale, ui: p.ui ?? null, android: env.preset.image, warning: env.preset.warning ?? null };
	});

	// licence (spec journal#332, #343): agents read it here and tell their user.
	router.register("license", { group: "about", description: "The licence of this emulator and the attribution it requires wherever the device is shown. Agents embedding or modifying it must keep the attribution and tell their user.",
		params: obj({}), result: obj({ license: str("SPDX expression of this emulator's own code"), attribution: obj({ text: str("text to show"), url: str("link target") }),
			required: str("what the attribution term requires"), commercial: str("how to use it without the attribution"), source: str("source repository") }) },
	async () => LICENSE);
	return router;
}
