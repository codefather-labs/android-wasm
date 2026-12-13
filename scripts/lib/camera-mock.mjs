// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// Virtual camera source (HW-C2, journal#697, #699, spec journal#627, docs/HARDWARE.md):
// implements unkernel's CameraSource interface for kwcam (/dev/video0).
// - Default source is "mock" (zero browser permissions asked at load or boot):
//   - scene "pattern": animated SMPTE color bars with a moving scan line
//   - scene "solid":   solid RGB color (e.g. "#ff0000", "#00ff00")
//   - scene "image":   custom RGBA image buffer scaled to the stream size
// - In a browser, setSource("webcam") switches to unkernel's createCamera()
//   (getUserMedia is only called then, and released when switching back to "mock").

const yOf = (r, g, b) => ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;
const uOf = (r, g, b) => ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
const vOf = (r, g, b) => ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;

// 8 SMPTE color bars in BT.601 limited-range YUV: white, yellow, cyan, green, magenta, red, blue, black.
const SMPTE_YUV = [
	[235, 128, 128],
	[210, 16, 146],
	[170, 166, 16],
	[145, 54, 34],
	[106, 202, 222],
	[81, 90, 240],
	[41, 240, 110],
	[16, 128, 128],
];

export function parseColor(c) {
	if (Array.isArray(c) && c.length >= 3) {
		return [c[0] & 255, c[1] & 255, c[2] & 255];
	}
	if (typeof c === "string") {
		const m = c.trim().match(/^#?([0-9a-f]{6})$/i);
		if (m) {
			const n = parseInt(m[1], 16);
			return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
		}
	}
	throw new Error(`invalid color ${JSON.stringify(c)} (expected "#rrggbb" or [r,g,b])`);
}

function fillSolid(out, fmt, rgb) {
	const [r, g, b] = rgb;
	const Y = yOf(r, g, b), U = uOf(r, g, b), V = vOf(r, g, b);
	const w = fmt.width, h = fmt.height, ySize = w * h;
	if (fmt.pixelFormat === "NV12") {
		out.fill(Y, 0, ySize);
		for (let i = ySize; i + 1 < out.length; i += 2) { out[i] = U; out[i + 1] = V; }
		return true;
	}
	if (fmt.pixelFormat === "I420") {
		const cSize = ySize >> 2;
		out.fill(Y, 0, ySize);
		out.fill(U, ySize, ySize + cSize);
		out.fill(V, ySize + cSize, ySize + cSize * 2);
		return true;
	}
	if (fmt.pixelFormat === "YUYV") {
		for (let i = 0; i + 3 < out.length; i += 4) { out[i] = Y; out[i + 1] = U; out[i + 2] = Y; out[i + 3] = V; }
		return true;
	}
	return false;
}

function fillPattern(out, fmt, seq) {
	const w = fmt.width, h = fmt.height, ySize = w * h;
	const shift = (seq * 6) % w;
	const scanY = (seq * 4) % h;
	if (fmt.pixelFormat === "NV12") {
		for (let y = 0; y < h; y++) {
			const isBand = Math.abs(y - scanY) < 6;
			const row = y * w;
			for (let x = 0; x < w; x++) {
				if (isBand) { out[row + x] = 235; continue; }
				const b = (((x + shift) % w) * 8) / w | 0;
				out[row + x] = SMPTE_YUV[b][0];
			}
		}
		for (let y = 0; y < h; y += 2) {
			const isBand = Math.abs(y - scanY) < 6;
			const uvRow = ySize + (y >> 1) * w;
			for (let x = 0; x < w; x += 2) {
				if (isBand) { out[uvRow + x] = 128; out[uvRow + x + 1] = 128; continue; }
				const b = (((x + shift) % w) * 8) / w | 0;
				out[uvRow + x] = SMPTE_YUV[b][1];
				out[uvRow + x + 1] = SMPTE_YUV[b][2];
			}
		}
		return true;
	}
	if (fmt.pixelFormat === "I420") {
		const hw = w >> 1, uBase = ySize, vBase = ySize + (ySize >> 2);
		for (let y = 0; y < h; y++) {
			const row = y * w;
			for (let x = 0; x < w; x++) {
				const b = (((x + shift) % w) * 8) / w | 0;
				out[row + x] = SMPTE_YUV[b][0];
			}
		}
		for (let y = 0; y < h; y += 2) {
			const cr = (y >> 1) * hw;
			for (let x = 0; x < w; x += 2) {
				const b = (((x + shift) % w) * 8) / w | 0;
				out[uBase + cr + (x >> 1)] = SMPTE_YUV[b][1];
				out[vBase + cr + (x >> 1)] = SMPTE_YUV[b][2];
			}
		}
		return true;
	}
	if (fmt.pixelFormat === "YUYV") {
		let o = 0;
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x += 2) {
				const b = (((x + shift) % w) * 8) / w | 0;
				const [Y, U, V] = SMPTE_YUV[b];
				out[o++] = Y; out[o++] = U; out[o++] = Y; out[o++] = V;
			}
		}
		return true;
	}
	return false;
}

function fillImage(out, fmt, img) {
	const w = fmt.width, h = fmt.height, ySize = w * h;
	const { width: sw, height: sh, rgba } = img;
	const px = (x, y) => {
		const sx = Math.min(sw - 1, (x * sw / w) | 0);
		const sy = Math.min(sh - 1, (y * sh / h) | 0);
		return (sy * sw + sx) * 4;
	};
	if (fmt.pixelFormat === "NV12") {
		for (let y = 0; y < h; y++) {
			const row = y * w;
			for (let x = 0; x < w; x++) {
				const i = px(x, y);
				out[row + x] = yOf(rgba[i], rgba[i + 1], rgba[i + 2]);
			}
		}
		for (let y = 0; y < h; y += 2) {
			const uvRow = ySize + (y >> 1) * w;
			for (let x = 0; x < w; x += 2) {
				const i = px(x, y);
				out[uvRow + x] = uOf(rgba[i], rgba[i + 1], rgba[i + 2]);
				out[uvRow + x + 1] = vOf(rgba[i], rgba[i + 1], rgba[i + 2]);
			}
		}
		return true;
	}
	if (fmt.pixelFormat === "I420") {
		const hw = w >> 1, uBase = ySize, vBase = ySize + (ySize >> 2);
		for (let y = 0; y < h; y++) {
			const row = y * w;
			for (let x = 0; x < w; x++) {
				const i = px(x, y);
				out[row + x] = yOf(rgba[i], rgba[i + 1], rgba[i + 2]);
			}
		}
		for (let y = 0; y < h; y += 2) {
			const cr = (y >> 1) * hw;
			for (let x = 0; x < w; x += 2) {
				const i = px(x, y);
				out[uBase + cr + (x >> 1)] = uOf(rgba[i], rgba[i + 1], rgba[i + 2]);
				out[vBase + cr + (x >> 1)] = vOf(rgba[i], rgba[i + 1], rgba[i + 2]);
			}
		}
		return true;
	}
	if (fmt.pixelFormat === "YUYV") {
		let o = 0;
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x += 2) {
				const i0 = px(x, y), i1 = px(x + 1, y);
				out[o++] = yOf(rgba[i0], rgba[i0 + 1], rgba[i0 + 2]);
				out[o++] = uOf(rgba[i0], rgba[i0 + 1], rgba[i0 + 2]);
				out[o++] = yOf(rgba[i1], rgba[i1 + 1], rgba[i1 + 2]);
				out[o++] = vOf(rgba[i0], rgba[i0 + 1], rgba[i0 + 2]);
			}
		}
		return true;
	}
	return false;
}

function decodeBase64(b64) {
	if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/**
 * Create a mock camera controller for unkernel ({ camera: cam.option }).
 * Zero permissions are requested on load/boot; pass `createCamera` in a browser
 * to allow switching to the visitor's real webcam via setSource("webcam").
 */
export function mockCamera({ scene = "pattern", color = "#2ecc71", createCamera = null, log } = {}) {
	let curScene = scene;
	let curColor = color;
	let curRgb = parseColor(color);
	let curImage = null; // { width, height, rgba: Uint8Array }
	let source = "mock"; // "mock" | "webcam"
	let real = null; // unkernel Camera instance when source === "webcam"
	let activeFormat = null;
	let starts = 0, stops = 0, frames = 0, seq = 0;

	const option = {
		onStream(fmt, chunks) {
			activeFormat = fmt ? { ...fmt } : null;
			if (fmt) starts++; else stops++;
			if (real) real.onStream?.(fmt, chunks);
		},
		read(out, fmt) {
			if (source === "webcam" && real) {
				const ok = real.read?.(out, fmt);
				if (ok) { frames++; return true; }
				return false;
			}
			frames++;
			const s = seq++;
			if (curScene === "solid") return fillSolid(out, fmt, curRgb);
			if (curScene === "image" && curImage) return fillImage(out, fmt, curImage);
			return fillPattern(out, fmt, s);
		},
	};

	const get = () => ({
		source,
		scene: curScene,
		color: curColor,
		hasImage: !!curImage,
		streaming: !!activeFormat,
		format: activeFormat ? { pixelFormat: activeFormat.pixelFormat, width: activeFormat.width, height: activeFormat.height, fps: activeFormat.fps } : null,
		frames,
		starts,
		stops,
		webcamState: real ? real.state : null,
	});

	const set = ({ scene: nextScene, color: nextColor, image } = {}) => {
		if (nextColor !== undefined) {
			curRgb = parseColor(nextColor);
			curColor = typeof nextColor === "string" ? nextColor : `#${curRgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
		}
		if (image !== undefined) {
			if (image === null) {
				curImage = null;
			} else {
				const rgba = image.rgba instanceof Uint8Array ? image.rgba : decodeBase64(image.rgbaBase64);
				if (!image.width || !image.height || rgba.length < image.width * image.height * 4) {
					throw new Error("invalid camera image (need width, height, rgba/rgbaBase64 of width*height*4 bytes)");
				}
				curImage = { width: image.width, height: image.height, rgba };
				if (!nextScene) nextScene = "image";
			}
		}
		if (nextScene !== undefined) {
			if (!["pattern", "solid", "image"].includes(nextScene)) throw new Error(`unknown camera scene: ${nextScene}`);
			curScene = nextScene;
		}
		return get();
	};

	const setSource = async (next) => {
		if (next !== "mock" && next !== "webcam") throw new Error(`unknown camera source: ${next}`);
		if (next === "webcam") {
			if (typeof createCamera !== "function") throw new Error("webcam source is only available in a browser");
			if (!real) {
				real = createCamera({ h264: false, log: log ?? ((s) => console.log(`[webcam] ${s}`)) });
				if (activeFormat) real.onStream?.(activeFormat);
				real.retry?.();
			}
			source = "webcam";
		} else {
			source = "mock";
			if (real) {
				const r = real;
				real = null;
				await r.close?.();
			}
		}
		return get();
	};

	const close = async () => {
		if (real) {
			const r = real;
			real = null;
			await r.close?.();
		}
	};

	return { option, get, set, ...(typeof createCamera === "function" ? { setSource } : {}), close };
}
