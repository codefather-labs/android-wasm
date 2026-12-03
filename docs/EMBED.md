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
  });
</script>
```

The element's height sets the phone's size; the phone keeps the preset's
aspect ratio. `site/` is a complete example that builds with Vite.

### Display modes and the quick start

`mode: "8bit"` runs Android on a quarter-size screen (360x780, pixelated, at
most 10 frames a second, no animations): much less work for the visitor's CPU.
`snapshot` points at a quick-start meta JSON (a saved home screen; see
DEPLOY.md). To offer both modes, give each its files; the start screen then
has an HD / 8-bit toggle and the frame a button to restart in the other mode:

```js
mountAndroid(el, {
  mode: "8bit",
  modes: {
    hd:     { image: "/image/android-home.ext4",      snapshot: "/image/android-home.kwsnap.json",      snapshotMB: 360 },
    "8bit": { image: "/image/android-home-8bit.ext4", snapshot: "/image/android-home-8bit.kwsnap.json", snapshotMB: 350 },
  },
});
```

A **BIOS** button under the phone shows the screen as text (buttons as
`[labels]` you click) and stops drawing frames. Details: [MODES.md](MODES.md).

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
