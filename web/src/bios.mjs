// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// The BIOS view (docs/MODES.md, spec journal#383 item 3): the screen's view
// tree, from a uiautomator dump, laid out as a character grid. Pure: no DOM,
// so node tests it (tests/control/bios.mjs) and the page renders it.

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
	e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENT[e] ?? m));

/** The nodes of a uiautomator dump: label, bounds, clickable. Garbage in → []. */
export function parseNodes(xml) {
	if (typeof xml !== "string") return [];
	return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) => {
		const at = (k) => unescape(m[1].match(new RegExp(` ?${k}="([^"]*)"`))?.[1] ?? "");
		const b = at("bounds").match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/)?.slice(1).map(Number);
		const id = at("resource-id");
		return {
			label: (at("text") || at("content-desc")).replace(/\s+/g, " ").trim(),
			id: id.includes("/") ? id.split("/").pop() : id,
			clickable: at("clickable") === "true",
			b: b ?? null,
		};
	}).filter((n) => n.b && n.b[2] > n.b[0] && n.b[3] > n.b[1]);
}

/**
 * Lay the dump out on a `cols` × `rows` grid of a `width` × `height` display.
 * A node with a label sits at its centre row, from its left edge; a label
 * inside a clickable node's bounds is a button, shown as [label]. Returns
 * { lines, hits } with a box border; hits are { row, col, len, x, y, label }
 * in grid cells (border included) and display pixels (the node's centre).
 */
export function layout(xml, { width, height, cols = 36, rows = 40, title = "ANDROID" } = {}) {
	const nodes = parseNodes(xml);
	const clicks = nodes.filter((n) => n.clickable).map((n) => n.b);
	const inClick = (b) => clicks.some((c) => b[0] >= c[0] && b[1] >= c[1] && b[2] <= c[2] && b[3] <= c[3]);
	const grid = Array.from({ length: rows }, () => Array(cols).fill(" "));
	const hits = [];
	const cw = width / cols, ch = height / rows;
	const free = (r, c, len) => grid[r].slice(c, c + len).every((x) => x === " ") && (c === 0 || grid[r][c - 1] === " ");
	const labelled = nodes.filter((n) => n.label).sort((a, b) => a.b[1] - b.b[1] || a.b[0] - b.b[0]);
	for (const n of labelled) {
		const button = n.clickable || inClick(n.b);
		const max = cols - (button ? 2 : 0);
		const text = n.label.length > max ? `${n.label.slice(0, max - 1)}…` : n.label;
		const s = button ? `[${text}]` : text;
		const r0 = Math.min(rows - 1, Math.max(0, Math.floor((n.b[1] + n.b[3]) / 2 / ch)));
		const c = Math.max(0, Math.min(Math.floor(n.b[0] / cw), cols - s.length));
		const r = [r0, r0 + 1, r0 - 1, r0 + 2, r0 - 2].find((x) => x >= 0 && x < rows && free(x, c, s.length));
		if (r === undefined) continue;
		[...s].forEach((ch2, i) => { grid[r][c + i] = ch2; });
		if (button) hits.push({ row: r + 1, col: c + 1, len: s.length, x: (n.b[0] + n.b[2]) >> 1, y: (n.b[1] + n.b[3]) >> 1, label: n.label });
	}
	if (!labelled.length) {
		const msg = nodes.length ? "(nothing labelled on screen)" : "(no view tree: the screen may be off)";
		const c = Math.max(0, (cols - msg.length) >> 1);
		[...msg.slice(0, cols)].forEach((x, i) => { grid[rows >> 1][c + i] = x; });
	}
	const t = ` ${title} `.slice(0, cols);
	const top = `╔${t}${"═".repeat(cols - t.length)}╗`;
	const lines = [top, ...grid.map((g) => `║${g.join("")}║`), `╚${"═".repeat(cols)}╝`];
	return { lines, hits, cols: cols + 2, rows: rows + 2 };
}
