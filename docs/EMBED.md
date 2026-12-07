# Embedding the emulator in your page

`web/src/embed.mjs` mounts the emulator, a phone frame with a Start button,
into any element of a page that is cross-origin isolated (see
[DEPLOY.md](DEPLOY.md), step 4). Nothing is downloaded until the visitor
presses Start.

```html
<div id="phone" style="height: 80vh"></div>
<script type="module">
  import { mountAndroid } from "./embed.mjs"; // bundled by your build, as site/ does
  mountAndroid(document.getElementById("phone"), {
    image: "/image/android.ext4",                // Range-capable URL of the image
    preset: "/image/android.ext4.preset.json",   // default: image + ".preset.json"
    autostart: false,                            // true: boot on load (costs ~1.3 GB per view)
    apps: [{ url: "/apps/my-app.apk", launch: true }], // installed (and started) once ready
    snapshot: "/image/android-home.kwsnap.json", // optional: resume a saved phone (the quick start)
    gpuChoice: true,                             // CPU / GPU on the start screen when there is a real GPU
    gpuImage: "/image/android-gpu.ext4",         // the image a GPU start boots (with hwcomposer.kwdrm)
    gpuHwc: "kwdrm",                             // our composer: the GPU picture on the page
    gpuSnapshot: "/image/android-gpu-home.kwsnap.json", // optional: a GPU snapshot (docs/GPU.md)
  });
</script>
```

The element's height sets the phone's size; the phone keeps the preset's
aspect ratio. `site/` is a complete example that builds with Vite.

## How the screen is drawn

In the CPU mode the page draws each new frame with WebGL2, at most once per
display refresh: the emulator's raw pixels go into a texture and a small
shader puts the colours in order, so the page does no per-pixel work in
JavaScript (measured: 2.8 ms of main-thread time per frame instead of 22.9,
journal#564). Where WebGL2 is
missing or its context is lost for good, it draws the old way (convert, then
`putImageData`); `?draw=2d` forces that for tests. In the GPU mode the page
draws the frame Android's composer presented, as an image (docs/GPU.md).

## What the frame shows

- before Start: a cover with **Start Android** and what starting costs;
- while booting: the boot stage under the phone;
- always: the attribution **"Android on WebAssembly by codefather.dev"** under
  the phone. The licence requires it to stay visible next to the emulator
  ([LICENSE-ATTRIBUTION.md](../LICENSE-ATTRIBUTION.md)); do not hide or
  restyle it away. A licence without it: [COMMERCIAL.md](../COMMERCIAL.md).

## Driving it from your page or an agent

Once the kernel runs, the page has `window.androidEmu`:

```js
const methods = androidEmu.describe();                 // names, groups, JSON Schemas
await androidEmu.call("status");                       // { stage, model, uptimeS, … }
await androidEmu.call("tap", { x: 720, y: 1500 });     // device pixels
await androidEmu.call("text", { text: "hello" });
await androidEmu.call("screenshot");                   // { png: base64, width, height }
await androidEmu.call("apps.install", { url: "/apps/my-app.apk" });
await androidEmu.call("apps.launch", { package: "com.example.myapp" });
androidEmu.register("myMethod", { description, params, result }, async (p) => ({ … }));
```

Every call resolves to JSON. A failure is `{ error: { code, message } }`,
never an exception. `androidEmu.call("license")` returns the licence terms;
an agent embedding the emulator for a user must keep the attribution and tell
the user so ([AGENTS.md](../AGENTS.md)).

`window.androidPage.stage` goes `idle` → `loading` → `booting` → `booted` →
`ready` (or `error`, with `androidPage.error`).
