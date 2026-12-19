// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Unified Android event bus and normalizer for headless reactive control
// (journal#847, HEV-1 journal#848). Collects events from:
//   1. The built-in kwevents vsock 7070 bridge (device.mjs onEvent),
//   2. An optional extended live logcat stream over vsock 7079 via /vendor/bin/kwevpipe
//      (works on existing images & snapshots without rebuilding .ext4),
//   3. Host virtual HAL hooks (device.mjs onHalEvent: vibrator, radio, wifi, location, sensors)
//      and lifecycle transitions.

import { randomUUID } from "node:crypto";
import { parseEvent } from "./device.mjs";

export const EXTENDED_EVENT_PORT = 7079;

export const EVENT_CATEGORIES = Object.freeze([
	"lifecycle",
	"activity",
	"process",
	"window",
	"notification",
	"input",
	"network",
	"battery",
	"telephony",
	"hardware",
	"browser",
	"package",
	"crash",
	"system",
]);

export const EXTENDED_LOGCAT_TAGS = [
	"kwevents:V",
	"boot_progress_start:V",
	"boot_progress_preload_start:V",
	"boot_progress_preload_end:V",
	"boot_progress_system_run:V",
	"boot_progress_pms_start:V",
	"boot_progress_pms_ready:V",
	"boot_progress_ams_ready:V",
	"boot_progress_enable_screen:V",
	"wm_boot_animation_done:V",
	"sf_stop_bootanim:V",
	"wm_on_resume_called:V",
	"wm_on_paused_called:V",
	"wm_focused_root_task:V",
	"wm_task_created:V",
	"wm_task_removed:V",
	"wm_finish_activity:V",
	"input_focus:V",
	"screen_toggled:V",
	"power_screen_state:V",
	"configuration_changed:V",
	"notification_enqueue:V",
	"notification_cancel:V",
	"notification_cancel_all:V",
	"notification_clicked:V",
	"notification_action_clicked:V",
	"notification_panel_revealed:V",
	"battery_level:V",
	"battery_status:V",
	"battery_discharge:V",
	"connectivity_state_changed:V",
	"ConnectivityService:I",
	"WifiService:I",
	"WifiClientModeImpl:I",
	"PackageManager:I",
	"pm_install:V",
	"am_proc_start:V",
	"am_proc_died:V",
	"am_kill:V",
	"am_crash:V",
	"am_anr:V",
	"am_wtf:V",
	"am_activity_launch_time:V",
	"ActivityTaskManager:I",
	"AndroidRuntime:E",
	"DEBUG:F",
	"libc:F",
	"chromium:I",
	"cr_Tab:I",
	"cr_Navigation:I",
];

/** Parse Android event-log bracketed tuple "[a,b,c,...]" into trimmed strings. */
function parseTuple(msg) {
	const s = String(msg ?? "").trim();
	if (!s.startsWith("[") || !s.endsWith("]")) return null;
	return s.slice(1, -1).split(",").map((x) => x.trim());
}

function splitComponent(comp) {
	if (!comp || !comp.includes("/")) return { pkg: comp || null, component: comp || null };
	const [pkg] = comp.split("/");
	return { pkg: pkg || null, component: comp };
}

/**
 * Normalize a raw logcat event `{ t, h, pid, level, tag, msg }` into a typed
 * Android event object. Never throws.
 */
export function normalizeLogcatEvent(e) {
	const tag = String(e?.tag ?? "unknown").trim();
	const msg = String(e?.msg ?? "");
	const guestTs = Number.isFinite(e?.t) ? e.t : null;
	const ts = Number.isFinite(e?.h) ? e.h : Date.now() / 1000;
	const base = {
		guestTs,
		ts,
		tag,
		level: e?.level ?? "I",
		pid: Number.isFinite(e?.pid) ? e.pid : null,
		category: "system",
		type: `system.${tag}`,
		package: null,
		component: null,
		data: {},
		raw: msg,
	};

	// 1. Lifecycle / Boot
	if (tag.startsWith("boot_progress_") || tag === "wm_boot_animation_done" || tag === "sf_stop_bootanim") {
		base.category = "lifecycle";
		base.type = `lifecycle.${tag}`;
		base.data = { value: msg };
		return base;
	}
	if (tag === "kwevents") {
		base.category = "lifecycle";
		base.type = /boot_completed/.test(msg) ? "lifecycle.boot_completed" : "lifecycle.kwevents";
		base.data = { message: msg };
		return base;
	}

	// 2. Activity & Window Manager
	if (tag === "wm_on_resume_called" || tag === "wm_on_paused_called") {
		const parts = parseTuple(msg);
		const comp = parts?.[2] ?? null;
		const { pkg, component } = splitComponent(comp);
		base.category = "activity";
		base.type = tag === "wm_on_resume_called" ? "activity.resumed" : "activity.paused";
		base.package = pkg;
		base.component = component;
		base.data = { reason: parts?.[3] ?? null, userId: parts?.[0] ? Number(parts[0]) : 0 };
		return base;
	}
	if (tag === "wm_finish_activity") {
		const parts = parseTuple(msg);
		const { pkg, component } = splitComponent(parts?.[3] ?? null);
		base.category = "activity";
		base.type = "activity.finished";
		base.package = pkg;
		base.component = component;
		base.data = { reason: parts?.[4] ?? null };
		return base;
	}
	if (tag === "wm_task_created" || tag === "wm_task_removed" || tag === "wm_focused_root_task") {
		const parts = parseTuple(msg);
		base.category = "window";
		base.type = `window.${tag.slice(3)}`;
		base.data = { fields: parts ?? [msg] };
		return base;
	}
	if (tag === "ActivityTaskManager") {
		const disp = msg.match(/^Displayed\s+([^\s:]+)\s+for user\s+(\d+):\s+\+?(.+)$/);
		if (disp) {
			const { pkg, component } = splitComponent(disp[1]);
			base.category = "activity";
			base.type = "activity.displayed";
			base.package = pkg;
			base.component = component;
			base.data = { userId: Number(disp[2]), duration: disp[3].trim() };
			return base;
		}
		const start = msg.match(/^START\s+u(\d+)\s+\{([^}]+)\}/);
		if (start) {
			const body = start[2];
			const act = body.match(/\bact=([^\s]+)/)?.[1] ?? null;
			const dat = body.match(/\bdat=([^\s]+)/)?.[1] ?? null;
			const cmp = body.match(/\bcmp=([^\s]+)/)?.[1] ?? null;
			const pkgMatch = body.match(/\bpkg=([^\s]+)/)?.[1] ?? null;
			const { pkg, component } = splitComponent(cmp);
			const isUrl = !!(dat && /^https?:\/\//i.test(dat));
			base.category = isUrl ? "browser" : "activity";
			base.type = isUrl ? "browser.intent" : "activity.start";
			base.package = pkg ?? pkgMatch;
			base.component = component;
			base.data = { userId: Number(start[1]), action: act, data: dat };
			return base;
		}
		base.category = "activity";
		base.type = "activity.task_manager";
		return base;
	}
	if (tag === "am_activity_launch_time") {
		const parts = parseTuple(msg);
		const { pkg, component } = splitComponent(parts?.[2] ?? null);
		base.category = "activity";
		base.type = "activity.launch_time";
		base.package = pkg;
		base.component = component;
		base.data = { timeMs: parts?.[3] ? Number(parts[3]) : null };
		return base;
	}

	// 3. Input / Screen / Focus
	if (tag === "input_focus") {
		const m = msg.match(/Focus (entering|leaving)\s+\S+\s+([^\s(]+)/);
		const comp = m?.[2] ?? null;
		const { pkg, component } = splitComponent(comp);
		base.category = "input";
		base.type = m ? `input.focus_${m[1]}` : "input.focus";
		base.package = pkg;
		base.component = component;
		return base;
	}
	if (tag === "screen_toggled" || tag === "power_screen_state") {
		const parts = parseTuple(msg);
		base.category = "window";
		base.type = "window.screen_state";
		base.data = { state: parts ? Number(parts[0]) : Number(msg.trim()), fields: parts ?? [msg] };
		return base;
	}
	if (tag === "configuration_changed") {
		base.category = "window";
		base.type = "window.configuration_changed";
		base.data = { mask: msg.trim() };
		return base;
	}

	// 4. Notifications
	if (tag.startsWith("notification_")) {
		const parts = parseTuple(msg);
		base.category = "notification";
		base.type = `notification.${tag.slice("notification_".length)}`;
		// notification_enqueue: [uid, pid, pkg, id, tag, userid, notification, status]
		// notification_cancel:  [uid, pid, pkg, id, tag, userid, required_flags, forbidden_flags, reason, listener]
		const pkg = parts?.[2] && !/^\d+$/.test(parts[2]) ? parts[2] : (parts?.[1] && parts[1].includes(".") ? parts[1] : null);
		base.package = pkg;
		base.data = { fields: parts ?? [msg] };
		return base;
	}

	// 5. Battery
	if (tag === "battery_level" || tag === "battery_status" || tag === "battery_discharge") {
		const parts = parseTuple(msg);
		base.category = "battery";
		base.type = `battery.${tag.slice("battery_".length)}`;
		if (tag === "battery_level" && parts) {
			base.data = { level: Number(parts[0]), voltageMv: Number(parts[1]), temperatureC: Number(parts[2]) / 10 };
		} else if (tag === "battery_status" && parts) {
			base.data = { status: Number(parts[0]), health: Number(parts[1]), present: Number(parts[2]) === 1, plugged: Number(parts[3]), technology: parts[4] ?? null };
		} else {
			base.data = { fields: parts ?? [msg] };
		}
		return base;
	}

	// 6. Processes
	if (tag === "am_proc_start") {
		const parts = parseTuple(msg);
		base.category = "process";
		base.type = "process.start";
		base.package = parts?.[3] ?? null;
		base.data = { userId: parts?.[0] ? Number(parts[0]) : 0, pid: parts?.[1] ? Number(parts[1]) : null, uid: parts?.[2] ? Number(parts[2]) : null, hostingType: parts?.[4] ?? null, hostingName: parts?.[5] ?? null };
		return base;
	}
	if (tag === "am_proc_died" || tag === "am_kill") {
		const parts = parseTuple(msg);
		base.category = "process";
		base.type = tag === "am_proc_died" ? "process.died" : "process.killed";
		base.package = parts?.[2] ?? null;
		base.data = { userId: parts?.[0] ? Number(parts[0]) : 0, pid: parts?.[1] ? Number(parts[1]) : null, reason: parts?.[4] ?? null };
		return base;
	}

	// 7. Crashes / ANR / WTF
	if (tag === "am_crash" || tag === "am_anr" || tag === "am_wtf") {
		const parts = parseTuple(msg);
		base.category = "crash";
		base.type = `crash.${tag.slice(3)}`;
		base.package = parts?.[2] ?? null;
		base.data = { pid: parts?.[1] ? Number(parts[1]) : null, detail: parts?.slice(4).join(", ") || msg };
		return base;
	}
	if ((tag === "AndroidRuntime" && /FATAL/.test(msg)) || ((tag === "DEBUG" || tag === "libc") && (base.level === "F" || /Fatal signal|Abort message/.test(msg)))) {
		base.category = "crash";
		base.type = tag === "AndroidRuntime" ? "crash.java_fatal" : "crash.native_fatal";
		base.data = { detail: msg };
		return base;
	}

	// 8. Network / Wi-Fi
	if (tag === "connectivity_state_changed" || tag === "ConnectivityService" || tag === "WifiService" || tag === "WifiClientModeImpl") {
		base.category = "network";
		base.type = `network.${tag.toLowerCase()}`;
		base.data = { message: msg };
		return base;
	}

	// 9. Packages
	if (tag === "PackageManager" || tag === "pm_install") {
		base.category = "package";
		base.type = `package.${tag.toLowerCase()}`;
		base.data = { message: msg };
		return base;
	}

	// 10. Browser / Chromium
	if (tag === "chromium" || tag.startsWith("cr_")) {
		base.category = "browser";
		base.type = `browser.${tag.toLowerCase()}`;
		base.package = "org.chromium.chrome";
		base.data = { message: msg };
		return base;
	}

	return base;
}

/** Compile a subscription/query filter into a fast predicate. */
export function compileFilter(filter = {}) {
	if (!filter || typeof filter !== "object") return () => true;
	const toSet = (v) => {
		if (!v) return null;
		const arr = (Array.isArray(v) ? v : String(v).split(",")).map((s) => String(s).trim()).filter(Boolean);
		if (!arr.length || arr.includes("*")) return null;
		return new Set(arr);
	};
	const cats = toSet(filter.categories ?? filter.category);
	const types = toSet(filter.types ?? filter.type);
	const pkgs = toSet(filter.packages ?? filter.package);
	const tags = toSet(filter.tags ?? filter.tag);
	const grep = filter.grep instanceof RegExp
		? filter.grep
		: (typeof filter.grep === "string" && filter.grep ? new RegExp(filter.grep, "i") : null);

	return (ev) => {
		if (cats && !cats.has(ev.category)) return false;
		if (types) {
			let ok = types.has(ev.type);
			if (!ok) {
				for (const t of types) {
					if (t.endsWith(".*") && ev.type.startsWith(t.slice(0, -1))) { ok = true; break; }
				}
			}
			if (!ok) return false;
		}
		if (pkgs && (!ev.package || !pkgs.has(ev.package))) return false;
		if (tags && (!ev.tag || !tags.has(ev.tag))) return false;
		if (grep) {
			const hay = `${ev.category} ${ev.type} ${ev.tag ?? ""} ${ev.package ?? ""} ${ev.component ?? ""} ${ev.raw ?? ""} ${JSON.stringify(ev.data ?? {})}`;
			if (!grep.test(hay)) return false;
		}
		return true;
	};
}

/**
 * Create an in-memory normalized event bus with ring-buffer history,
 * deduplication, filtered subscriptions, and waitFor().
 */
export function createEventBus({ maxHistory = 2000, dedupWindowMs = 2000 } = {}) {
	let seq = 0;
	const ring = [];
	const subs = new Set();
	const dedup = new Map(); // key -> host ms
	const catCounts = {};

	const pruneDedup = (now) => {
		if (dedup.size < 256) return;
		for (const [k, t] of dedup) {
			if (now - t > dedupWindowMs) dedup.delete(k);
		}
	};

	const publish = (input) => {
		const now = Date.now();
		if (input?.dedupKey) {
			const prev = dedup.get(input.dedupKey);
			if (prev !== undefined && now - prev <= dedupWindowMs) return null;
			dedup.set(input.dedupKey, now);
			pruneDedup(now);
		}
		const ev = {
			id: randomUUID(),
			seq: ++seq,
			ts: Number.isFinite(input.ts) ? input.ts : now / 1000,
			guestTs: Number.isFinite(input.guestTs) ? input.guestTs : null,
			category: input.category || "system",
			type: input.type || "system.event",
			tag: input.tag ?? null,
			package: input.package ?? null,
			component: input.component ?? null,
			data: input.data ?? {},
			raw: input.raw ?? null,
		};
		ring.push(ev);
		if (ring.length > maxHistory) ring.shift();
		catCounts[ev.category] = (catCounts[ev.category] ?? 0) + 1;
		for (const sub of [...subs]) {
			if (!sub.pred(ev)) continue;
			try { sub.fn(ev); } catch {}
		}
		return ev;
	};

	const publishLogcat = (rawEvent) => {
		const norm = normalizeLogcatEvent(rawEvent);
		const dedupKey = `${norm.guestTs ?? ""}|${norm.tag}|${norm.raw}`;
		return publish({ ...norm, dedupKey });
	};

	const publishHal = (category, type, data = {}, extra = {}) => {
		return publish({
			category,
			type,
			tag: extra.tag ?? category,
			package: extra.package ?? null,
			component: extra.component ?? null,
			data,
			raw: extra.raw ?? null,
		});
	};

	const subscribe = (filter, fn) => {
		const entry = { pred: compileFilter(filter), fn };
		subs.add(entry);
		return () => subs.delete(entry);
	};

	const history = ({ sinceSeq = 0, limit = 200, ...filter } = {}) => {
		const pred = compileFilter(filter);
		const matched = [];
		for (const ev of ring) {
			if (ev.seq <= sinceSeq) continue;
			if (pred(ev)) matched.push(ev);
		}
		const lim = Math.max(1, Math.min(maxHistory, Number(limit) || 200));
		return matched.length > lim ? matched.slice(-lim) : matched;
	};

	const waitFor = ({ timeoutMs = 30000, sinceSeq = null, ...filter } = {}) => {
		const pred = compileFilter(filter);
		if (sinceSeq !== null) {
			const hit = ring.find((ev) => ev.seq > sinceSeq && pred(ev));
			if (hit) return Promise.resolve(hit);
		}
		return new Promise((resolve, reject) => {
			const unsub = subscribe(filter, (ev) => {
				if (sinceSeq !== null && ev.seq <= sinceSeq) return;
				clearTimeout(timer);
				unsub();
				resolve(ev);
			});
			const timer = setTimeout(() => {
				unsub();
				reject(new Error(`timeout waiting for event (${timeoutMs} ms)`));
			}, timeoutMs);
		});
	};

	const stats = () => ({
		totalPublished: seq,
		buffered: ring.length,
		subscribers: subs.size,
		categories: { ...catCounts },
	});

	return { publish, publishLogcat, publishHal, subscribe, history, waitFor, stats, currentSeq: () => seq };
}

/**
 * Start an extended live logcat event stream inside the running Android guest,
 * piped over vsock via `/vendor/bin/kwevpipe` to `port` (default 7079).
 * Works on existing `.ext4` / `.kwsnap` images with zero image rebuild.
 */
export async function startAndroidEventStream(device, bus, { port = EXTENDED_EVENT_PORT, tags = EXTENDED_LOGCAT_TAGS, log = () => {} } = {}) {
	if (!device?.vm?.vsock) return { stop: async () => {}, port, pid: null };
	let stopped = false;
	const listener = device.vm.vsock.listen(port, (conn) => void (async () => {
		const dec = new TextDecoder();
		let buf = "";
		try {
			for await (const chunk of conn.readable) {
				if (stopped) break;
				buf += dec.decode(chunk, { stream: true });
				let i;
				while ((i = buf.indexOf("\n")) >= 0) {
					const e = parseEvent(buf.slice(0, i));
					buf = buf.slice(i + 1);
					if (e) {
						e.h = Date.now() / 1000;
						bus.publishLogcat(e);
					}
				}
			}
		} catch {}
	})());

	const tagArgs = tags.join(" ");
	const cmd = `nohup sh -c 'while true; do /system/bin/logcat -v epoch -T 1 -b events -b system -b main -b crash -s ${tagArgs} | /vendor/bin/kwevpipe ${port}; sleep 2; done' >/dev/null 2>&1 & echo $!`;
	let pid = null;
	try {
		const out = await device.sh0(cmd, 30);
		const m = out.trim().match(/(\d+)\s*$/);
		pid = m ? Number(m[1]) : null;
		log(`[events] extended Android event stream started (vsock:${port}, pid=${pid ?? "?"})`);
	} catch (e) {
		log(`[events] extended Android event stream failed to start: ${e?.message ?? e}`);
	}

	return {
		port,
		pid,
		async stop() {
			stopped = true;
			try { listener?.close?.(); } catch {}
			if (pid) {
				try { await device.sh0(`kill ${pid} 2>/dev/null || true`, 10); } catch {}
			}
		},
	};
}
