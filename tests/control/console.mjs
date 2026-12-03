#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// journal#308: device.mjs sh() after the console text passed its 256 KiB
// cap. A fake kernel echoes each command and prints its output (some of it
// large, like uiautomator's XML); every later command must still return
// exactly its own output.
//   node tests/control/console.mjs
import { consoleSink, makeDevice } from "../../scripts/lib/device.mjs";

const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[console] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const con = consoleSink();
const enc = new TextEncoder();
const vm = {
	vsock: null,
	async write(line) {
		// The console echoes the line, then the command's output, then the marker.
		const cmd = line.replace(/; echo .*$/s, "");
		const marker = line.match(/echo (__END_)""(\S+)/);
		const big = cmd.match(/^big (\d+)$/);
		const out = big ? "x".repeat(Number(big[1])) + "\n" : `out-of:${cmd}\n`;
		setTimeout(() => {
			con.feed(enc.encode(`console:/ $ ${line}`));
			con.feed(enc.encode(out));
			con.feed(enc.encode(`${marker[1]}${marker[2]}\nconsole:/ $ `));
		}, 5);
	},
};
const d = makeDevice(vm, con, { width: 1440, height: 3120, events: false });
const a = await d.sh("hello");
step("a command before the cap returns its output", a.trim() === "out-of:hello", JSON.stringify(a.trim()));
for (let i = 0; i < 5; i++) await d.sh("big 120000"); // 600 KB through a 256 KiB buffer
step("the console text was trimmed", con.base > 0 && con.text.length <= 262144, `base ${con.base}, kept ${con.text.length}`);
const b = await d.sh("getprop ro.product.model");
step("a command after the cap still returns exactly its output", b.trim() === "out-of:getprop ro.product.model", JSON.stringify(b.trim()));
const c = await d.sh("big 300000");
step("an output longer than the kept text comes back as its last part, not empty", c.length > 200000 && /^x+$/.test(c.trim()), `${c.length} chars`);
const e = await d.sh("after");
step("and the next command is right again", e.trim() === "out-of:after", JSON.stringify(e.trim()));
const bad = results.filter((r) => !r).length;
console.log(`[console] ${bad ? "FAIL" : "ok"} (${results.length - bad}/${results.length})`);
process.exit(bad ? 1 : 0);
