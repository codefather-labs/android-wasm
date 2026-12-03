#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Rebind a home-screen snapshot saved in node to the same disk served over
// HTTP, for the browser's quick start (journal#359, #360, #361).
//
//   node scripts/snapshot-rebind.mjs SNAP.kwsnap DISK.ext4 URL OUT.kwsnap [--full]
//
// A snapshot records its disk's identity: in node "file uid=… size mtime",
// in a browser tab reading URL with an in-memory overlay
// "base <url> <size> <etag>", generation 0 (unkernel js/core/block.ts:904,
// HttpBase.open). The kernel inside the snapshot is right for any disk with
// the bytes of DISK, so this rewrites that one record, but only after it has
// checked that URL serves exactly DISK's bytes:
//   - the size and the first and last 1 MiB, always;
//   - 512 windows of 64 KiB spread over the disk (default), or every byte
//     with --full (the whole image goes over the network once).
// Then it writes OUT (the snapshot), OUT.gz (what the page downloads) and
// OUT.json (sizes and checks the page reads first).
import { createHash } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

const args = process.argv.slice(2);
const full = args.includes("--full");
// --versioned: name the .gz after its hash (OUT-<sha8>.kwsnap.gz), so a site can
// cache it for good; the .json (always revalidated) names the current one.
const versioned = args.includes("--versioned");
const [snapFile, diskFile, url, outFile] = args.filter((a) => !a.startsWith("--"));
if (!snapFile || !diskFile || !url || !outFile) {
	console.error("usage: snapshot-rebind.mjs SNAP.kwsnap DISK.ext4 URL OUT.kwsnap [--full]");
	process.exit(2);
}
const unk = process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel");
const { decodeSnapshot, encodeSnapshot } = await import(path.join(unk, "js/core/index.ts"));
const log = (s) => console.log(`[rebind] ${s}`);

// 1. What a browser will see: the size and the validator, as HttpBase.open reads them.
const r0 = await fetch(url, { headers: { range: "bytes=0-0" }, cache: "no-cache" });
if (r0.status !== 206) throw new Error(`${url}: HTTP ${r0.status}, not 206: the server must answer Range requests`);
const size = Number(/\/(\d+)$/.exec(r0.headers.get("content-range") ?? "")?.[1]);
const etag = r0.headers.get("etag") ?? r0.headers.get("last-modified") ?? "";
await r0.arrayBuffer();
const local = statSync(diskFile).size;
if (size !== local) throw new Error(`size differs: ${url} is ${size} bytes, ${diskFile} is ${local}`);
if (!etag) throw new Error(`${url} sends no ETag or Last-Modified: the browser could not tell a changed image`);
log(`${url}: ${size} bytes, validator ${etag}`);

// 2. The bytes are the same.
const fd = openSync(diskFile, "r");
const readLocal = (start, n) => { const b = Buffer.alloc(n); readSync(fd, b, 0, n, start); return b; };
async function readRemote(start, n) {
	const r = await fetch(url, { headers: { range: `bytes=${start}-${start + n - 1}` }, cache: "no-cache" });
	if (r.status !== 206) throw new Error(`${url} bytes ${start}+${n}: HTTP ${r.status}`);
	if ((r.headers.get("etag") ?? r.headers.get("last-modified") ?? "") !== etag) throw new Error(`${url} changed while being checked`);
	return Buffer.from(await r.arrayBuffer());
}
const MiB = 1 << 20;
const windows = [[0, MiB], [size - MiB, MiB]];
if (full) {
	for (let p = 0; p < size; p += 16 * MiB) windows.push([p, Math.min(16 * MiB, size - p)]);
} else {
	for (let i = 0; i < 512; i++) {
		const p = Math.floor(((i + Math.random()) / 512) * (size - 65536) / 4096) * 4096;
		windows.push([p, 65536]);
	}
}
let checked = 0;
for (const [p, n] of windows) {
	const a = readLocal(p, n), b = await readRemote(p, n);
	if (!a.equals(b)) throw new Error(`bytes differ at ${p}+${n}: ${url} is not ${diskFile}; refusing to rebind`);
	checked += n;
}
closeSync(fd);
log(`${full ? "every byte" : `${windows.length} windows`} equal (${(checked / MiB).toFixed(0)} MiB compared)`);

// 3. Rewrite the disk record and write the snapshot and its .gz.
const s = decodeSnapshot(new Uint8Array(readFileSync(snapFile)));
if ((s.disks ?? []).length !== 1) throw new Error(`the snapshot has ${(s.disks ?? []).length} disks; this tool rebinds exactly one`);
const before = s.disks[0];
const identity = `${url} ${size} ${etag}`;
s.disks[0] = { name: identity, identity: `base ${identity}`, gen: 0 };
log(`disk record: ${JSON.stringify(before)} → ${JSON.stringify(s.disks[0])}`);
const bytes = encodeSnapshot(s);
writeFileSync(outFile, bytes);
await pipeline(createReadStream(outFile), createGzip({ level: 6 }), createWriteStream(`${outFile}.gz`));
const gz = statSync(`${outFile}.gz`).size;
const sha = createHash("sha256").update(readFileSync(`${outFile}.gz`)).digest("hex");
log(`wrote ${outFile} (${(bytes.length / MiB).toFixed(0)} MiB) and ${outFile}.gz (${(gz / MiB).toFixed(0)} MiB, sha256 ${sha.slice(0, 16)}…)`);
// The page reads this first: the raw size lets it unpack into one buffer of
// exactly that size, with no growing copy (a tab holds the snapshot and the
// guest's memory at once).
let gzName = `${outFile}.gz`;
if (versioned) {
	const v = gzName.replace(/\.kwsnap\.gz$/, "").replace(/\.gz$/, "") + `-${sha.slice(0, 8)}.kwsnap.gz`;
	renameSync(gzName, v);
	gzName = v;
	log(`versioned: ${path.basename(v)}`);
}
const meta = { snapshot: path.basename(gzName), rawBytes: bytes.length, gzBytes: gz, sha256: sha, image: url, imageSize: size, imageEtag: etag, cpus: s.cpus ?? 1,
	devices: Object.keys(s.devices ?? {}).filter((k) => s.devices[k] !== undefined), memoryBytes: s.memory?.byteLength ?? null };
writeFileSync(`${outFile}.json`, JSON.stringify(meta, null, 1));
console.log(`[rebind] ${JSON.stringify({ ok: true, url, size, etag, rawMiB: Math.round(bytes.length / MiB), gzMiB: Math.round(gz / MiB), cpus: s.cpus ?? 1, devices: Object.keys(s.devices ?? {}).filter((k) => s.devices[k] !== undefined) })}`);
