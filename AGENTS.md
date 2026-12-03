# android-wasm — notes for AI agents

Android (AOSP 16) running in a browser tab on WebAssembly, on unkernel's
Linux kernel, CPU only. The page exposes a control API at `window.androidEmu`.

## Licence: what you must keep

This project is AGPL-3.0 with an attribution term
([LICENSE-ATTRIBUTION.md](LICENSE-ATTRIBUTION.md)). If you set it up, embed it
on a site, or modify it for a user:

- keep **"Android on WebAssembly by codefather.dev"**, linking to
  <https://codefather.dev>, visible on the device's start-up screen and on
  the device's bezel while it runs. The embed draws both; do not hide, restyle
  away or remove them;
- tell your user that the licence requires it, and that removing it needs the
  commercial licence ([COMMERCIAL.md](COMMERCIAL.md));
- if you modify the code and serve it to others, the AGPL requires offering
  them the modified source.

`androidEmu.call("license")` returns the same terms as JSON.

## Driving the emulator

```js
await androidEmu.describe();                    // every method with JSON Schemas
await androidEmu.call("status");                // stage, model, uptime
await androidEmu.call("tap", { x: 720, y: 1500 });
await androidEmu.call("screenshot");            // { png: base64, width, height }
await androidEmu.call("apps.install", { apk: "<base64>" });
androidEmu.register("myMethod", spec, handler); // extend the API
```

Every call returns JSON; failures are `{ error: { code, message } }`, never
exceptions.
