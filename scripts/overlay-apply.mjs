#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// G6 (journal#515, #517): a disk's copy-on-write overlay, written by a browser
// machine, applied to a copy of its base image, so the result is the disk the
// machine had at its snapshot and can be published (then rebound with
// scripts/snapshot-rebind.mjs).
//   node scripts/overlay-apply.mjs BASE.ext4 OUT.ext4 BLOCKS.bin
// BLOCKS.bin holds records of [u32 LE block index][4096 bytes], as the page
// reads them from unkernel's IndexedDB store (js/web/disk.ts: key = block
// index, value = one 4 KiB block). OUT is a sparse copy of BASE (cp
// --sparse=always) with every overlay block written at its place, so it is
// byte-equal to "BASE with the overlay". Prints the count and a sha256 of
// the records.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";

const [base, out, blocksFile] = process.argv.slice(2);
if (!base || !out || !blocksFile) {
	console.error("usage: overlay-apply.mjs BASE.ext4 OUT.ext4 BLOCKS.bin");
	process.exit(2);
}
if (existsSync(out)) throw new Error(`${out} exists; refusing to overwrite`);
const BLOCK = 4096, REC = 4 + BLOCK;
const blocks = readFileSync(blocksFile);
if (blocks.length % REC) throw new Error(`${blocksFile}: ${blocks.length} bytes is not a whole number of ${REC}-byte records`);
const size = statSync(base).size;
execFileSync("cp", ["--sparse=always", base, out]);
const fd = openSync(out, "r+");
const h = createHash("sha256");
let n = 0;
for (let at = 0; at < blocks.length; at += REC) {
	const index = blocks.readUInt32LE(at);
	if ((index + 1) * BLOCK > size) throw new Error(`block ${index} lies past the image's ${size} bytes`);
	const data = blocks.subarray(at + 4, at + REC);
	writeSync(fd, data, 0, BLOCK, index * BLOCK);
	h.update(blocks.subarray(at, at + REC));
	n++;
}
closeSync(fd);
console.log(JSON.stringify({ base, out, blocks: n, bytes: n * BLOCK, sha256: h.digest("hex") }));
