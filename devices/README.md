# Device presets

One TOML file per device. The emulator boots with a preset, and an agent can load one at run time:

```js
await androidEmu.device.listPresets();                       // the files in this folder
await androidEmu.device.loadPreset("galaxy-s26-ultra");    // by id
await androidEmu.device.loadPreset({ toml: "..." });         // or a TOML string
await androidEmu.device.loadPreset({ json: { ... } });       // or the same structure as JSON
```

Every preset is validated against [`schema.json`](schema.json), whether it comes as TOML or as JSON.

## What applies when

| Sections | When | How |
|---|---|---|
| `hardware`, `display` size, `build` | at boot | guest RAM and CPUs, the framebuffer size, the `ro.*` properties. A change needs a cold boot or a snapshot made for this preset. |
| `locale`, `battery`, `location`, `network`, a `display` density override | live | Android's own `settings`, `cmd` and `dumpsys` commands through the control API. |

The emulator renders at `render_scale` of the panel's own size. The framebuffer is one contiguous allocation, so the Android kernel allows up to 32 MiB in one piece (enough for 1440×3120 at 32 bpp); a larger panel would need a higher limit. Rendering is CPU-only, so a smaller scale is faster.

## Adding a device

Copy a file, change `device.id` (it must match the file name) and the values, and run the schema check.
