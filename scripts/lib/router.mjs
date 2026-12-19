// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The control API's router (spec journal#8 + journal#226; W2 journal#277):
// one registry of methods, each with JSON Schemas for its params and result.
// An agent needs two calls: describe() to learn the methods and call(name,
// params) to run one. A project adds its own with register(). No page or
// node APIs here: the browser page publishes it as window.androidEmu, and a
// node server (headless, journal#290) can serve the same registry.
//
//   const r = createRouter();
//   r.register("echo", { description: "…", params: {…}, result: {…} }, async (p) => p);
//   await r.call("echo", { text: "hi" });   // { text: "hi" } or { error: { code, message } }

/**
 * A small JSON Schema check for params: type, required, properties (one
 * level and nested objects), enum, pattern, minimum/maximum, items' type. Returns an
 * error message or null. Enough for the API's own schemas; not a full validator.
 */
export function checkSchema(schema, value, at = "params") {
	if (!schema) return null;
	const t = schema.type;
	const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
	if (t) {
		const got = typeOf(value);
		const ok = Array.isArray(t) ? t.includes(got) || (got === "integer" && t.includes("number")) : t === got || (t === "number" && got === "integer");
		if (!ok) return `${at}: expected ${Array.isArray(t) ? t.join("|") : t}, got ${got}`;
	}
	if (schema.enum && !schema.enum.includes(value)) return `${at}: must be one of ${schema.enum.join(", ")}`;
	// Patterns guard what methods pass on to the guest's shell (property and
	// setting names, keycodes): an unchecked one is a shell injection.
	if (schema.pattern && typeof value === "string" && !new RegExp(schema.pattern).test(value)) return `${at}: does not match ${schema.pattern}`;
	if (typeof value === "number") {
		if (schema.minimum !== undefined && value < schema.minimum) return `${at}: must be >= ${schema.minimum}`;
		if (schema.maximum !== undefined && value > schema.maximum) return `${at}: must be <= ${schema.maximum}`;
	}
	if (typeOf(value) === "object") {
		for (const k of schema.required ?? []) if (!(k in value)) return `${at}.${k}: required`;
		for (const [k, v] of Object.entries(value)) {
			const sub = schema.properties?.[k];
			if (!sub) {
				if (schema.additionalProperties === false) return `${at}.${k}: unknown parameter`;
				continue;
			}
			const e = checkSchema(sub, v, `${at}.${k}`);
			if (e) return e;
		}
	}
	if (typeOf(value) === "array" && schema.items) {
		for (let i = 0; i < value.length; i++) {
			const e = checkSchema(schema.items, value[i], `${at}[${i}]`);
			if (e) return e;
		}
	}
	return null;
}

export function createRouter() {
	const methods = new Map();
	const router = {
		/**
		 * Add a method. `spec`: { description, params (JSON Schema of an
		 * object), result (JSON Schema), group }. The handler gets the params
		 * and returns JSON-serialisable data (binary as base64).
		 */
		register(name, spec, handler) {
			if (typeof name !== "string" || !/^[a-zA-Z][\w.]*$/.test(name)) throw new Error(`register: bad method name ${JSON.stringify(name)}`);
			if (typeof handler !== "function") throw new Error(`register ${name}: handler is not a function`);
			methods.set(name, { name, description: spec?.description ?? "", group: spec?.group ?? "custom",
				params: spec?.params ?? { type: "object", properties: {}, additionalProperties: false }, result: spec?.result ?? {}, handler });
			return router;
		},
		/** Every method with its description and schemas, MCP-tool style. */
		describe() {
			return [...methods.values()].map(({ name, description, group, params, result }) => ({ name, description, group, params, result }));
		},
		/** Run a method: its result, or { error: { code, message } }; never throws. */
		async call(name, params = {}) {
			const m = methods.get(name);
			if (!m) return { error: { code: "unknown_method", message: `no method ${JSON.stringify(name)}; describe() lists them` } };
			const bad = checkSchema(m.params, params ?? {});
			if (bad) return { error: { code: "bad_params", message: bad } };
			try {
				const r = await m.handler(params ?? {});
				return r === undefined ? { ok: true } : r;
			} catch (e) {
				return { error: { code: e?.code ?? "failed", message: String(e?.message ?? e) } };
			}
		},
	};
	return router;
}

/**
 * Execute an ordered list of `{ name, params }` router calls sequentially.
 * Shared across router `batch`, HTTP `POST /batch`, WebSocket `batch`, and
 * webhook inline reactive `actions` (zero duplicated logic).
 */
export async function executeBatch(router, actions, { stopOnError = false } = {}) {
	if (!Array.isArray(actions)) throw Object.assign(new Error("actions must be an array"), { code: "bad_params" });
	const results = [];
	let allOk = true;
	for (let i = 0; i < actions.length; i++) {
		const a = actions[i];
		if (!a || typeof a.name !== "string") {
			allOk = false;
			results.push({ index: i, name: a?.name ?? null, ok: false, error: { code: "bad_params", message: "action.name (string) is required" } });
			if (stopOnError) break;
			continue;
		}
		const res = await router.call(a.name, a.params ?? {});
		const ok = !res?.error;
		if (!ok) allOk = false;
		results.push({ index: i, name: a.name, ok, ...(ok ? { result: res } : { error: res.error }) });
		if (!ok && stopOnError) break;
	}
	return { ok: allOk, count: results.length, results };
}
