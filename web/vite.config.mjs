// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// The android-wasm page (W1, journal#276; design journal#275): Android with
// a device preset in a browser tab, on unkernel's browser SDK.
//
//   UNKERNEL=~/Documents/projects/unkernel ANDROID_IMAGE=.../android16.ext4 \
//     ~/Documents/projects/unkernel/web/node_modules/.bin/vite --config web/vite.config.mjs
//
// UNKERNEL: the pinned unkernel checkout; its js/web.ts is imported as
// "unkernel", with the Android kernel it bundles (js/unkernel.wasm).
// ANDROID_IMAGE: the image built with --preset; the dev server answers
// /image/android.ext4 (with HTTP Range, which the SDK's http disk reads
// lazily) and /image/android.ext4.preset.json from it.
// The page needs cross-origin isolation (SharedArrayBuffer for the kernel's
// worker CPUs), so every response carries COOP/COEP.
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const unk = path.resolve(process.env.UNKERNEL ?? path.join(homedir(), "Documents/projects/unkernel"));
const image = path.resolve(process.env.ANDROID_IMAGE ?? path.join(homedir(), "Documents/projects/android-wasm-work/android16.ext4"));
// Bytes of the image served (W1 item 6: what a visitor downloads), at /image/stats.
const served = { requests: 0, bytes: 0, any: 0 }; // any: every request for the image or its preset (S2: none before Start)
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

/** A file with Range support, ETag and Last-Modified (the http disk checks every range against them). */
function serveFile(file, req, res, type) {
	if (!existsSync(file)) { res.statusCode = 404; res.end("not found"); return; }
	const st = statSync(file);
	const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
	res.setHeader("Content-Type", type);
	res.setHeader("Accept-Ranges", "bytes");
	res.setHeader("ETag", etag);
	res.setHeader("Last-Modified", st.mtime.toUTCString());
	res.setHeader("Cache-Control", "no-cache");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
	if (m) {
		const startB = m[1] === "" ? st.size - Number(m[2]) : Number(m[1]);
		const endB = m[1] !== "" && m[2] !== "" ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
		if (startB > endB || startB >= st.size) {
			res.statusCode = 416;
			res.setHeader("Content-Range", `bytes */${st.size}`);
			res.end();
			return;
		}
		res.statusCode = 206;
		served.requests++;
		served.bytes += endB - startB + 1;
		res.setHeader("Content-Range", `bytes ${startB}-${endB}/${st.size}`);
		res.setHeader("Content-Length", String(endB - startB + 1));
		if (req.method === "HEAD") { res.end(); return; }
		createReadStream(file, { start: startB, end: endB }).pipe(res);
		return;
	}
	res.setHeader("Content-Length", String(st.size));
	if (req.method === "HEAD") { res.end(); return; }
	createReadStream(file).pipe(res);
}

// The GPU mode's renderer in a build (journal#501): unkernel's web entry finds
// virgl.mjs by `new URL("./virgl.mjs", import.meta.url)`, which Vite emits
// hashed, but virgl.mjs then loads ./virgl.wasm by name, which no build step
// sees, so a built site had no virgl.wasm. As unkernel's own build does
// (web/vite.config.ts), both go unchanged into a directory named by their
// content, and the embed passes that virgl.mjs as gl.module
// (__AW_GL_MODULE__; null in the dev server, which serves them as they are).
const glSrc = ["virgl.mjs", "virgl.wasm"].map((f) => path.join(unk, "js", f));
const glDir = glSrc.every((f) => existsSync(f))
	? `assets/virgl-${createHash("sha256").update(readFileSync(glSrc[0])).update(readFileSync(glSrc[1])).digest("hex").slice(0, 16)}`
	: null;

export default {
	root: here,
	resolve: { alias: { unkernel: path.join(unk, "js/web.ts") } },
	server: {
		// Tests (ANDROID_PAGE_TEST=1) get no hot reload and no file watching:
		// an edit while a test runs would reload the page and reboot Android
		// in it (journal#282).
		...(process.env.ANDROID_PAGE_TEST ? { hmr: false, watch: null } : {}),
		headers: isolation,
		fs: { allow: [repo, unk, path.dirname(image)] },
	},
	worker: { format: "es" },
	plugins: [{
		name: "android-gl-renderer",
		config(_, { command }) {
			return { define: { __AW_GL_MODULE__: command === "build" && glDir ? JSON.stringify(`/${glDir}/virgl.mjs`) : "null" } };
		},
		generateBundle() {
			if (!glDir) return;
			this.emitFile({ type: "asset", fileName: `${glDir}/virgl.mjs`, source: readFileSync(glSrc[0]) });
			this.emitFile({ type: "asset", fileName: `${glDir}/virgl.wasm`, source: readFileSync(glSrc[1]) });
		},
	}, {
		name: "android-image",
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				for (const [k, v] of Object.entries(isolation)) res.setHeader(k, v);
				const url = (req.url ?? "").split("?")[0];
				// Dev server only (G6a, journal#517): the page hands a GPU snapshot and its disk's
				// written blocks to the host. POST /__upload/NAME?offset=N writes the body at N into
				// NAME beside the image (plain names only); offset 0 truncates.
				const up = /^\/__upload\/([\w.-]+)$/.exec(url);
				if (up && req.method === "POST") {
					const offset = Number(new URL(req.url, "http://x").searchParams.get("offset") ?? 0);
					const chunks = [];
					req.on("data", (c) => chunks.push(c));
					req.on("end", () => {
						const body = Buffer.concat(chunks);
						const fd = openSync(path.join(path.dirname(image), up[1]), offset === 0 ? "w" : "r+");
						writeSync(fd, body, 0, body.length, offset);
						closeSync(fd);
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify({ wrote: body.length, offset }));
					});
					return;
				}
				if (url.startsWith("/image/") && url !== "/image/stats") served.any++;
				if (url === "/image/android.ext4") return serveFile(image, req, res, "application/octet-stream");
				if (url === "/image/stats") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(served)); return; }
				if (url === "/image/android.ext4.preset.json") return serveFile(`${image}.preset.json`, req, res, "application/json");
				// Other files beside the image (the quick start's post-boot disk
				// and snapshot, journal#361), by plain name only.
				const m = /^\/image\/([\w.-]+)$/.exec(url);
				if (m && m[1] !== "stats") {
					const f = path.join(path.dirname(image), m[1]);
					const type = m[1].endsWith(".json") ? "application/json" : "application/octet-stream";
					return serveFile(f, req, res, type);
				}
				next();
			});
		},
	}],
};
