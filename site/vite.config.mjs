// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// android-wasm.dev (S3, journal#342): the landing with the embed. Dev server
// and image serving as web/vite.config.mjs (COOP/COEP, /image/ with Range);
// `vite build --config site/vite.config.mjs` writes the static site to
// site/dist (the image is not part of it: it is served from /image/ by the
// host, journal#339).
import path from "node:path";
import { fileURLToPath } from "node:url";
import web from "../web/vite.config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

export default {
	...web,
	root: here,
	base: "/",
	build: { outDir: path.join(here, "dist"), emptyOutDir: true, target: "es2022", assetsInlineLimit: 0 },
};
