#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// E3 (journal#387): the BIOS view's layout (web/src/bios.mjs), in node.
//   node tests/control/bios.mjs
// Uses tests/fixtures/bios-launcher.xml, a real home-screen dump of the
// preset image (saved by tests/browser/modes.mjs), and synthetic dumps.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { layout, parseNodes } from "../../web/src/bios.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
const step = (name, ok, detail = "") => {
	results.push(ok);
	console.log(`[bios] ${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};
const node = (o) => `<node index="0" text="${o.text ?? ""}" resource-id="${o.id ?? ""}" class="android.widget.TextView" package="p" content-desc="${o.desc ?? ""}" clickable="${o.click ? "true" : "false"}" bounds="${o.b}" />`;
const dump = (...n) => `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${n.join("")}</hierarchy>`;

// 1. The real home screen (1440x3120).
const xml = readFileSync(path.join(here, "../fixtures/bios-launcher.xml"), "utf8");
const g = layout(xml, { width: 1440, height: 3120, cols: 36, rows: 40 });
const text = g.lines.join("\n");
const names = ["Галерея", "Камера", "Контакты"];
step("the home screen's apps are buttons", names.every((n) => text.includes(`[${n}]`)), names.map((n) => `${n}: ${text.includes(`[${n}]`)}`).join(", "));
const nodes = parseNodes(xml);
const okHits = g.hits.every((h) => {
	const n = nodes.find((x) => x.label === h.label && ((x.b[0] + x.b[2]) >> 1) === h.x && ((x.b[1] + x.b[3]) >> 1) === h.y);
	return n && g.lines[h.row].slice(h.col, h.col + h.len) === `[${h.label.length > 34 ? h.label.slice(0, 33) + "…" : h.label}]`;
});
step("each button's hit box is its label on the grid and taps the node's centre", g.hits.length >= 3 && okHits, `${g.hits.length} buttons`);
const gal = g.hits.find((h) => h.label === "Галерея");
step("a button sits at the row of its node's centre (±2)", gal && Math.abs(gal.row - 1 - Math.floor(gal.y / (3120 / 40))) <= 2, gal ? `row ${gal.row}, y ${gal.y}` : "no Галерея");
step("the grid has a box border and fixed width", g.lines.length === 42 && g.lines.every((l) => [...l].length === 38) && g.lines[0].startsWith("╔") && g.lines.at(-1).startsWith("╚"), `${g.lines.length} lines`);

// 2. Synthetic: text inside a clickable row is a button; plain text is not.
const s = layout(dump(
	node({ b: "[0,100][360,160]", click: true }),
	node({ text: "Wi-Fi", b: "[20,110][200,150]" }),
	node({ text: "Just a title", b: "[20,10][300,50]" }),
	node({ text: "Tom &amp; Jerry", b: "[20,300][300,340]", click: true }),
), { width: 360, height: 780, cols: 36, rows: 39 });
const st = s.lines.join("\n");
step("a label inside a clickable node is a button; plain text stays text", st.includes("[Wi-Fi]") && st.includes("Just a title") && !st.includes("[Just a title]"), "");
step("XML entities are decoded", st.includes("[Tom & Jerry]"), "");
step("a long label is cut to the grid", layout(dump(node({ text: "x".repeat(80), b: "[0,0][360,40]", click: true })), { width: 360, height: 780, cols: 36, rows: 39 }).lines.every((l) => [...l].length === 38), "");
// Two labels on one row do not overwrite each other.
const o = layout(dump(node({ text: "Left", b: "[0,100][200,140]", click: true }), node({ text: "Leftover", b: "[10,100][200,140]", click: true })), { width: 360, height: 780, cols: 36, rows: 39 });
step("overlapping labels move to a free row instead of overwriting", o.hits.length === 2 && o.hits[0].row !== o.hits[1].row, o.hits.map((h) => `${h.label}@${h.row}`).join(" "));

// 3. Nothing usable: no exception, a message instead.
for (const bad of ["", "uiautomator gave no view tree: null root node", null, "<hierarchy><node bounds=\"garbage\"/></hierarchy>"]) {
	let r, err = null;
	try { r = layout(bad, { width: 360, height: 780 }); } catch (e) { err = e; }
	step(`no view tree (${JSON.stringify(bad)?.slice(0, 30)}) gives a message, not an exception`, !err && r.hits.length === 0 && r.lines.join("").includes("no view tree"), err ? String(err) : "");
}
const ok = results.every(Boolean);
console.log(`[bios] ${ok ? "ok" : "FAIL"} (${results.filter(Boolean).length}/${results.length})`);
process.exit(ok ? 0 : 1);
