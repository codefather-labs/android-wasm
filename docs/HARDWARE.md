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
| Camera | kwcam (V4L2): `/dev/video0` | mock SMPTE pattern / solid color / custom image (zero permissions at load), optional webcam (`createCamera()`); `camera.get`, `camera.set`, `camera.source` | **live on android-wasm.dev**: our AIDL V3 HAL `hal/kwcam` (`ICameraProvider/external/0`, back + front cameras, V4L2 `/dev/video0` reader, JPEG encoder) + `gralloc.kw.so` (`BLOB`/`YCbCr_420_888` wrapper); live Camera2 preview & still JPEG capture |
| Bluetooth | kwbt: `hci0` | an emulated dual-mode controller with mock BLE devices nearby; `bt.devices.list`, `bt.devices.add`, `bt.devices.remove` | **live on android-wasm.dev**: our HAL `hal/kwbt` over `hci0`; apps scan and connect over GATT |
| Battery and charger | `TEST_POWER` | `battery.get`, `battery.set` | **live on android-wasm.dev** (temperature fixed at 2.6 °C) |
| Motion sensors | - (vsock) | mock values; `sensors.list`, `sensors.get`, `sensors.set`, `sensors.rotate`, `sensors.step`, `sensors.motion`, `sensors.source` | **works** (6 sensors live on android-wasm.dev; +5 step/motion/uncalibrated in `hal/kwsensors`): our HAL `hal/kwsensors` (11 sensors + fused, `stepcounter` & `stepdetector` feature XMLs); browser `DeviceMotion`/`DeviceOrientation` on request; landscape frame rotation with inverse touch mapping |
| Vibrator / Haptics | - (vsock 7078) | event telemetry & history (`vibrator.get`, `vibrator.clear`) | **works**: our AIDL V3 HAL `hal/kwvibrator` (`IVibrator/default`, amplitude control, 6 predefined haptic effects, timer-driven `IVibratorCallback::onComplete`) |
| Location (GPS) | - | mock position; `location.get`, `location.set`, `location.route` | **live on android-wasm.dev**: our GNSS HAL `hal/kwgnss`, the `gps` provider with satellites |
| Wi-Fi | `cfg80211` + patched `virt_wifi` (`0012`) | mock networks (vsock 7076); `wifi.get`, `wifi.networks.set`, `wifi.connect`, `wifi.disconnect` | **live on android-wasm.dev**: our combined HAL `hal/kwwifi` (`IWifi` V3 + `ISupplicant` V4); real `WifiService`, `wificond`, DHCP/HTTP on `wlan0`, Settings → Wi-Fi & status bar icon |
| Mobile network | - (vsock) | mock SIM, signal, SMS & voice calls (vsock 7077); `radio.get`, `sim.insert`, `sim.remove`, `signal.set`, `data.set`, `sms.receive`, `sms.sent`, `call.incoming`, `call.hangup` | **live on android-wasm.dev**: our combined AIDL V4 HAL `hal/kwradio` (`IRadioConfig` + `Modem`/`Sim`/`Network`/`Data`/`Messaging`/`Voice`); real `TeleService`, `Telecom`, `TelephonyProvider`, SIM EF responder, 3GPP GSM 03.40 SMS-DELIVER, voice call state machine |

Measured by `tests/android/hw-survey.mjs` (a boot with the sound, camera and
Bluetooth options on, journal#616), `tests/android/battery.mjs` (9/9,
journal#619), `tests/android/audio.mjs` (4/4, journal#633),
`tests/browser/audio.mjs` and `tests/android/gnss.mjs` (7/7, journal#642),
`tests/android/bluetooth.mjs` (6/6, journal#650), `tests/android/sensors.mjs`
(8/8, journal#673), `tests/browser/sensors.mjs` (6/6, journal#676),
`tests/android/wifi.mjs` (7/7 cold, 6/6 restore, journal#684),
`tests/android/radio.mjs` (7/7 cold, 5/5 restore, journal#694),
`tests/android/camera.mjs` (6/6 cold, 6/6 restore, journal#704),
`tests/browser/camera.mjs` (5/5, journal#704), and `tests/android/vibrator.mjs`
(6/6, journal#780). The image gets the modules with
`scripts/build-android-image.sh --audio --gnss --bluetooth --sensors --wifi --radio --camera --vibrator`.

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
7. Motion sensors, before Wi-Fi at the user's order (see below).
8. Then the mobile network and the camera.

### Motion sensors (live)

Android 16 asks for an AIDL sensors HAL, `ISensors` V2 or V3. Ours is
`hal/kwsensors`. It reports 11 hardware sensors: accelerometer, gyroscope,
magnetometer, light, proximity, barometer, step counter (`STEP_COUNTER`,
on-change uint64), step detector (`STEP_DETECTOR`, special-trigger),
significant motion (`SIGNIFICANT_MOTION`, one-shot wake-up), gyroscope
uncalibrated (`GYROSCOPE_UNCALIBRATED`), and magnetic field uncalibrated
(`MAGNETIC_FIELD_UNCALIBRATED`), alongside `android.hardware.sensor.stepcounter`
and `android.hardware.sensor.stepdetector` feature XMLs. Android's sensor
service builds the fused sensors from them by itself: rotation vector, gravity,
linear acceleration and orientation. Events reach Android through its fast
message queue, which the HAL writes directly. It does not use the platform's
`libfmq` C++ API, whose ABI differs from the NDK's.

The values come from the page over vsock port 7075. By default they are
mocks: the phone upright in portrait, still, in a lit room, with nothing
near the screen. `sensors.set` changes any of them, `sensors.rotate`
tilts the phone so auto-rotate turns Android's screen, `sensors.step`
increments the step counter and emits step-detector pulses, and
`sensors.motion` triggers a one-shot significant-motion event. With
`sensors.source("device")`, the browser's own motion sensors drive them.
Only then is the visitor asked for permission, never at load.

### Vibrator / Haptics (HW-V, journal#773–#780)

Android 16's `VibratorManagerService` expects an AIDL `android.hardware.vibrator`
V3 HAL (`IVibrator/default`). `hal/kwvibrator` (`android.hardware.vibrator-service.kwvibrator`)
implements `IVibrator/default` in a single NDK binary with `CAP_ON_CALLBACK`,
`CAP_PERFORM_CALLBACK`, and `CAP_AMPLITUDE_CONTROL`, supporting `on`, `off`,
`setAmplitude`, `perform`, and `getSupportedEffects` (`CLICK`, `DOUBLE_CLICK`,
`TICK`, `THUD`, `POP`, `HEAVY_CLICK`), firing `IVibratorCallback::onComplete()`
from a cancellable timer thread.

Events stream to the host/page over vsock port 7078 (`on <ms> <amp>`, `off`,
`amp <amp>`, `effect <id> <strength> <ms>`), where `scripts/lib/device.mjs`
tracks live state and a bounded 100-event history ring. `scripts/build-android-image.sh --vibrator`
installs the binary, init `.rc`, and VINTF manifest. Router methods:
`vibrator.get`, `vibrator.clear`.

### Wi-Fi (live, journal#677–#684)

Android 16 expects `android.hardware.wifi` (`IWifi` V3),
`android.hardware.wifi.supplicant` (`ISupplicant` V4), and an `nl80211`
wireless interface managed by `wificond`. The kernel enables `CONFIG_CFG80211`
and `CONFIG_VIRT_WIFI` with patch `0012-virt-wifi-mock-networks.patch`,
exposing `/sys/kernel/virt_wifi/networks` (up to 16 mock APs with BSSID,
frequency, RSSI dBm, optional WPA2-PSK CCMP RSN IE, and SSID) over `wlan0`.

`hal/kwwifi` implements both `IWifi/default` (V3) and `ISupplicant/default`
(V4) in one NDK binary, drives raw `NETLINK_GENERIC` `NL80211_CMD_CONNECT` /
`DISCONNECT` on `wlan0`, and syncs the mock network list from the page over
vsock port 7076 (reconnecting every 2 s for snapshot restores). At `early-boot`
its `.rc` moves `eth0` to `buried_eth0` (or creates a `veth` fallback when no
host network is attached) and attaches `wlan0` (`type virt_wifi`), so Android's
real `WifiService`, `wificond`, `IpClient`/DHCP, Settings → Wi-Fi and status
bar icon work unmodified. Router methods: `wifi.get`, `wifi.networks.set`,
`wifi.connect`, `wifi.disconnect`.

### Mobile network / Virtual Telephony (live, journal#687–#694)

Android 16's `TeleService`, `Telecom`, and `TelephonyProvider` expect the
AIDL V4 radio HALs (`IRadioConfig/default` plus `slot1` for `IRadioModem`,
`IRadioSim`, `IRadioNetwork`, `IRadioData`, `IRadioMessaging`, and
`IRadioVoice`). `hal/kwradio` implements all seven services in one NDK binary
with an in-process SIM EF responder (`EF_ICCID`, `EF_IMSI`, `EF_AD`, `EF_SPN`,
`EF_MSISDN`), a 3GPP GSM 03.40 SMS-DELIVER PDU encoder, and a voice call state
machine (`INCOMING` → `ACTIVE` → `DISCONNECTED`).

The page drives it over vsock port 7077 (reconnecting every 2 s across
snapshot restores). Defaults: SIM present (`Android-Wasm`, `310260`, LTE
`-85 dBm`, `+15550100`). `scripts/build-android-image.sh --radio` removes
`ro.radio.noril=yes` and installs `android.hardware.telephony.xml`, the HAL
binary, `.rc`, and VINTF manifest. Router methods: `radio.get`, `sim.insert`,
`sim.remove`, `signal.set`, `data.set`, `sms.receive`, `sms.sent`,
`call.incoming`, `call.hangup`.

### Virtual Camera (live, journal#697–#704)

The kernel already enables `CONFIG_VIDEO_KWCAM=y`, exposing V4L2 `/dev/video0`
(`NV12`, `YUV420`, `YUYV` up to 1280×720) fed by unkernel's `CameraHost`.
`hal/kwcam` (`android.hardware.camera.provider-service.kwcam`) implements AIDL
V3 `ICameraProvider/external/0` in a single NDK binary, exposing two cameras
(`device@1.1/external/0` BACK and `device@1.1/external/1` FRONT), reading live
NV12 frames from `/dev/video0` (paced to 10 fps, with an in-HAL color-bar
fallback if `/dev/video0` is absent), and encoding baseline JPEG stills with a
`CameraBlob` trailer. In CPU mode, `gralloc.kw.so` wraps `gralloc.redroid.so`
to add `HAL_PIXEL_FORMAT_BLOB` and `HAL_PIXEL_FORMAT_YCbCr_420_888` +
`lock_ycbcr` support so Camera2 still capture and `ImageReader` work unmodified.

On the page, `scripts/lib/camera-mock.mjs` (`mockCamera`) feeds animated SMPTE
color bars by default with zero permission prompts (`?camera=0` disables it).
`scripts/build-android-image.sh --camera` installs `hal/kwcam`, `gralloc.kw.so`,
`media_profiles_V1_0.xml`, camera feature XMLs, and `/dev/video0` ueventd
permissions. Router methods: `camera.get`, `camera.set` (`scene`: `pattern`,
`solid`, `image`; `color`; `image`), and `camera.source` (`"mock"` or `"webcam"`,
which calls `getUserMedia` via unkernel's `createCamera()` only when selected).

Changes to the kernel or the image go live together, once, with both quick
starts saved again.
