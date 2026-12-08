# Virtual hardware

Android in the tab should see the hardware a phone has, each piece fed from
the page and driven by the agent API (`window.androidEmu`), as the screen,
touch and keys already are. This page says what exists and what is planned
(journal#612-#615).

## What is there

| Component | Kernel (unkernel) | Page side (unkernel) | Android side (the image) |
|---|---|---|---|
| Screen, touch, keys | kwfb / virtio-gpu, kwinput | yes | yes |
| Sound out / in | kwsnd (ALSA): `/dev/snd/pcmC0D0p`, `pcmC0D0c` | `sound`, `soundIn` options | the image's primary audio module is a stub: nothing reaches ALSA (needs our own module) |
| Camera | kwcam (V4L2): `/dev/video0` | `camera` option | no camera provider: Android lists 0 cameras |
| Bluetooth | kwbt: `hci0` | `bluetooth` option: an emulated BLE controller, or the browser's Web Bluetooth | Bluetooth turns on, but against the image's simulated in-process controller, not `hci0` (needs a HAL on `hci0`) |
| Battery and charger | `TEST_POWER` | `battery.get`, `battery.set` | **works** (local build; temperature fixed at 2.6 °C) |
| Motion sensors | - | - | no sensors HAL |
| Location | - | - | no GNSS HAL |
| Wi-Fi, mobile network | - | - | none |

Measured by `tests/android/hw-survey.mjs` (a boot with the sound, camera and
Bluetooth options on, journal#616) and `tests/android/battery.mjs` (9/9,
journal#619).

## Rules

- Each component is real at every layer: a device in the guest, Android's
  own service seeing it, and a source in the page.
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
3. Then, in the order chosen from the survey: sound, camera, Bluetooth,
   sensors, location; Wi-Fi and the mobile network last.

Changes to the kernel or the image go live together, once, with both quick
starts saved again.
