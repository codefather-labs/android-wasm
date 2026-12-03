#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// T-JIT-2 (journal#111), B5 (journal#132): the eBPF->wasm JIT in the browser.
//   node tests/bpf/browser-jit.mjs UNKERNEL_DIR [CPUS=2] [FUZZ=300]
// Starts unkernel's page (Vite dev server, web/kernel/unkernel.wasm: the
// android-wasm kernel with the JIT) in headless Chrome through unkernel's own
// test library (web/test/lib.mjs), boots ?cpus=CPUS, puts tests/bpf/jit_alu
// into the guest with the page's uploadFile() (web/src/upload.ts), and runs
// `jit_alu fuzz FUZZ` and `jit_alu cpus` in the page's terminal. Prints each
// command's output; exits 0 when both print "ok".
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [unk, cpus = "2", fuzz = "300"] = process.argv.slice(2);
if (!unk) {
	console.error("usage: browser-jit.mjs UNKERNEL_DIR [CPUS] [FUZZ]");
	process.exit(2);
}
const lib = await import(path.join(path.resolve(unk), "web/test/lib.mjs"));
const bin = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "jit_alu"));
const port = 18000 + Math.floor(Math.random() * 2000);
const server = await lib.startServer({ port, dev: true });
const page = await lib.openPage("jit");
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[browser-jit] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
// Type through the page's terminal API: with ?cpus>1 the kernel runs in a
// worker and the library's globalThis.kernel.sendInput() is not there.
page.type = (s) => page.evaluate(`KW.windows.send(0, ${JSON.stringify(s)})`);
try {
	await page.goto(`http://127.0.0.1:${port}/?cpus=${cpus}`);
	await page.waitScreen("/⇒\\s*$/m", "shell prompt", 900000);
	const env = await page.run("id -u; nproc; uname -r; cat /proc/sys/net/core/bpf_jit_enable", 300000);
	console.log(`[browser-jit] guest: ${env.out.replace(/\s+/g, " ")}`);
	// Into the guest's /tmp through the page's own upload path.
	const dest = await page.evaluate(`(async () => {
		const { uploadFile } = await import("/src/upload.ts");
		const b = Uint8Array.from(atob(${JSON.stringify(bin.toString("base64"))}), (c) => c.charCodeAt(0));
		return uploadFile(KW.vm, new File([b], "jit_alu"), { dir: "/tmp" });
	})()`);
	step("jit_alu uploaded", typeof dest === "string" && dest.length > 0, `${dest} (${bin.length} bytes)`);
	await page.run(`chmod +x '${dest}'`);
	// jit_alu toggles /proc/sys/net/core/bpf_jit_enable: it runs as root. The
	// page's shell is the distro's user (uid 1000); find how it gets root.
	let root = "";
	if (!env.out.trim().startsWith("0")) {
		const r = await page.run("command -v sudo doas su; sudo -n true && echo SUDO-OK", 120000);
		console.log(`[browser-jit] root: ${r.out.replace(/\s+/g, " ")}`);
		root = /SUDO-OK/.test(r.out) ? "sudo -n " : /\/doas/.test(r.out) ? "doas " : null;
		if (root === null) throw new Error("no way to root in the guest: " + r.out);
	}
	const f = await page.run(`${root}'${dest}' fuzz ${fuzz} 7`, 1800000);
	console.log(f.out);
	step(`jit_alu fuzz ${fuzz}`, f.rc === 0 && /fuzz: ok/.test(f.out), `rc ${f.rc}, ${f.secs.toFixed(0)} s`);
	const c = await page.run(`${root}'${dest}' cpus`, 900000);
	console.log(c.out);
	step("jit_alu cpus", c.rc === 0 && /cpus: ok/.test(c.out), `rc ${c.rc}`);
	const k = await page.run("dmesg | grep -iE 'bpf_jit|bpf' | tail -5", 120000);
	console.log(`[browser-jit] kernel log:\n${k.out}`);
} catch (e) {
	step("scenario", false, String(e).split("\n").slice(0, 6).join(" | "));
}
await page.close();
await server.kill();
const bad = results.filter((r) => !r).length;
console.log(`[browser-jit] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
