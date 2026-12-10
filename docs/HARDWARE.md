# Virtual hardware

Android in the tab should see the hardware a phone has, each piece fed from
the page and driven by the agent API (`window.androidEmu`), as the screen,
touch and keys already are. This page says what exists and what is planned
(journal#612-#615).

## What is there

| Component | Kernel (unkernel) | Page side (unkernel) | Android side (the image) |
|---|---|---|---|
| Screen, touch, keys | kwfb / virtio-gpu, kwinput | yes | yes |
| Sound out / in | kwsnd (ALSA): `/dev/snd/pcmC0D0p`, `pcmC0D0c` | Web Audio from Start; `audio.get`, `audio.mute`, `audio.mic` | **works**: our module `hal/kwaudio`; the browser microphone arrives mostly as zeros (journal#636) |
| Camera | kwcam (V4L2): `/dev/video0` | `camera` option | no camera provider: Android lists 0 cameras |
| Bluetooth | kwbt: `hci0` | an emulated dual-mode controller with mock BLE devices nearby; `bt.devices.list`, `bt.devices.add`, `bt.devices.remove` | **works** (local build): our HAL `hal/kwbt` over `hci0`; apps scan and connect over GATT |
| Battery and charger | `TEST_POWER` | `battery.get`, `battery.set` | **works** (local build; temperature fixed at 2.6 °C) |
| Motion sensors | - | - | no sensors HAL |
| Location (GPS) | - | mock position; `location.get`, `location.set`, `location.route` | **works** (local build): our GNSS HAL `hal/kwgnss`, the `gps` provider with satellites |
| Wi-Fi, mobile network | - | - | none |

Measured by `tests/android/hw-survey.mjs` (a boot with the sound, camera and
Bluetooth options on, journal#616), `tests/android/battery.mjs` (9/9,
journal#619), `tests/android/audio.mjs` (4/4, journal#633),
`tests/browser/audio.mjs` and `tests/android/gnss.mjs` (7/7, journal#642).
`tests/android/bluetooth.mjs` (6/6, journal#650). The image gets the modules with
`scripts/build-android-image.sh --audio --gnss --bluetooth`.

### After a quick start (snapshot restore)

A snapshot keeps no Bluetooth controller state. The restored kernel drops its
old adapter and registers the page's controller as a new one (often `hci1`,
because the old one is still held). The HAL finds whichever controller the
kernel lists. When its old one is gone, it exits, `init` restarts it, and
Android's Bluetooth restarts once (about 8 s) on the new controller.
`RESTORE=… tests/android/bluetooth.mjs` and `tests/android/gnss.mjs` check
this (6/6 and 7/7, journal#656). The page's main thread can be busy for
1–3 s right after a restore. HCI commands therefore wait up to 10 s on wasm
(kernel patch `0011`, journal#654), not Linux's 2 s.

### Known limits

- Bluetooth turned off in the page (`?bluetooth=0`, `bluetooth: false`)
  means no controller at all. Android's Bluetooth then fails to start
  5 times and stays off, with crash entries in the log (journal#658, #659).
- The browser microphone reaches Android, but mostly as zeros
  (journal#636).

## Rules

- Each component is real at every layer: a device in the guest, Android's
  own service seeing it, and a source in the page.
- By default every source is a mock with plausible values: Wi-Fi connected
  to a named network, a GPS fix, Bluetooth devices nearby, a battery level.
  The visitor's real microphone, camera, location or Bluetooth are optional
  extras.
- Each has agent methods in its own namespace (`battery.*`, `audio.*`,
  `camera.*`, `bt.*`, `sensors.*`, `location.*`), listed by `describe()`.
- Nothing that needs a permission (microphone, camera, location,
  Bluetooth, motion) is asked for when the page loads; scripted values
  work without any.
- Defaults come from the device preset (`devices/*.toml`).

## Plan

1. A survey: boot with the sound, camera and Bluetooth options on, and list
   what Android sees and which of its services start.
2. The battery: the kernel's test power supply and `battery.get` /
   `battery.set`.
3. Sound: our own audio module over ALSA in the image, Web Audio in the
   page from Start, the microphone only on request; `audio.*`.
4. Location: a GNSS HAL fed by a mock position; `location.set`,
   `location.route`.
5. Bluetooth: a HAL on `hci0`, with mock devices nearby; `bt.devices.*`.
6. Wi-Fi: a radio with mock networks, connected (researched first);
   `wifi.*`.
7. Then motion sensors, the mobile network and the camera.

Changes to the kernel or the image go live together, once, with both quick
starts saved again.
