#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Build the guest's Android disk from a redroid image:
#   scripts/build-android-image.sh TAG OUT.ext4 [WORKDIR] [--preset devices/ID.toml] [--kwdrm]
# e.g. scripts/build-android-image.sh 15.0.0_64only-latest android15.ext4
# Pulls redroid/redroid:TAG for arm64, unpacks it with owners and xattrs,
# applies overlay/redroid (lines removed from redroid's container setup that do
# not fit a real kernel) and writes a 4 GiB ext4 image labelled kwandroid.
# With --preset, the device preset's identity is written into the image's
# build.prop files and OUT.preset.json is written beside the image for the
# driver (scripts/preset.py, spec journal#218); an invalid preset stops the
# build before anything is pulled.
# With --kwdrm, the GPU mode's composer hwcomposer.kwdrm.so (hal/kwdrm, G5,
# docs/GPU.md) is built with hal/kwdrm/build.sh and installed as
# vendor/lib64/hw/hwcomposer.kwdrm.so; it needs the NDK and sources under
# vendor/ that build.sh names. The CPU mode does not load it (it boots with
# no androidboot.hardware set), so the image serves both modes.
# With --audio, the primary audio module audio.primary.kwsnd.so (hal/kwaudio,
# docs/HARDWARE.md) is built and installed, and ro.hardware.audio.primary
# selects it; Android's sound then goes to unkernel's sound card.
# With --gnss, the GNSS HAL hal/kwgnss is built and installed: Android gets a
# GPS receiver whose position the page sets (location.set / location.route).
# With --bluetooth, the Bluetooth HAL hal/kwbt is built and installed: Android's
# Bluetooth runs on the page's controller (mock BLE devices nearby, bt.devices.*).
# With --sensors, the sensors HAL hal/kwsensors is built and installed: Android
# gets an accelerometer, gyroscope, magnetometer, light, proximity and barometer
# whose values the page sets (sensors.set, sensors.rotate).
# With --wifi, the Wi-Fi HAL hal/kwwifi (IWifi V3 + ISupplicant V4 over patched
# virt_wifi) is built and installed (wifi.get, wifi.networks.set, wifi.connect,
# wifi.disconnect).
# With --radio, the Radio HAL hal/kwradio (IRadioConfig/Modem/Sim/Network/Data/
# Messaging/Voice V4) is built and installed, ro.radio.noril is removed, and
# telephony feature permissions are enabled (radio.get, sim.*, signal.set,
# data.set, sms.*, call.*).
# With --camera, the Camera HAL hal/kwcam (AIDL V3 ICameraProvider/external/0,
# back + front cameras over V4L2 /dev/video0 + JPEG encoder) is built and
# installed with ueventd /dev/video0 permissions and camera feature XMLs.
# With --vibrator, the Vibrator HAL hal/kwvibrator (AIDL V3 IVibrator/default)
# is built and installed: Android gets a real vibrator with amplitude control
# and haptic effects streamed over vsock port 7078 (vibrator.get, vibrator.clear).
# With --chromium [APK_PATH], upstream open-source Chromium arm64
# (ChromePublic.apk, org.chromium.chrome) is installed in
# /system/product/app/Chromium/ replacing AOSP Browser2, with First Run disabled.
# Needs docker, sudo (to keep file owners) and mke2fs >= 1.47.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
usage="usage: $0 TAG OUT.ext4 [WORKDIR] [--preset devices/ID.toml] [--kwdrm] [--audio] [--gnss] [--bluetooth] [--sensors] [--wifi] [--radio] [--camera] [--vibrator] [--chromium [APK]]"
preset=
kwdrm=
audio=
gnss=
bluetooth=
sensors=
wifi=
radio=
camera=
vibrator=
chromium=
chromium_apk=
set -- "$@" --end
while [ "$1" != --end ]; do
	case "$1" in
	--preset) preset="${2:?$usage}"; shift 2 ;;
	--kwdrm) kwdrm=1; shift ;;
	--audio) audio=1; shift ;;
	--gnss) gnss=1; shift ;;
	--bluetooth) bluetooth=1; shift ;;
	--sensors) sensors=1; shift ;;
	--wifi) wifi=1; shift ;;
	--radio) radio=1; shift ;;
	--camera) camera=1; shift ;;
	--vibrator) vibrator=1; shift ;;
	--chromium)
		chromium=1
		if [ "${2:-}" != --end ] && [ -n "${2:-}" ] && [ "${2#-}" = "$2" ] && [ -f "$2" ]; then
			chromium_apk="$2"; shift 2
		else
			shift
		fi ;;
	*) set -- "$@" "$1"; shift ;;
	esac
done
shift
tag="${1:?$usage}"
out="${2:?$usage}"
work="${3:-$(dirname "$out")}"
# The preset is read and checked as the user (tomllib, jsonschema), before
# any work; applied as root after the overlay.
preset_json=
if [ -n "$preset" ]; then
	preset_json=$(mktemp)
	python3 "$here/scripts/preset.py" validate "$preset" "$here/devices/schema.json" > "$preset_json"
	echo "preset: $preset is valid"
fi
image="redroid/redroid:$tag"
root="$work/root-$tag"
tar="$work/rootfs-$tag.tar"

docker pull --platform linux/arm64 "$image" >/dev/null
cid=$(docker create --platform linux/arm64 "$image")
docker export "$cid" -o "$tar"
docker rm "$cid" >/dev/null

sudo rm -rf "$root"
sudo mkdir -p "$root"
sudo tar --numeric-owner --xattrs --xattrs-include='*' -xpf "$tar" -C "$root"
rm -f "$tar"

# The overlay: delete the listed lines, and stop if one no longer matches.
grep -v '^#' "$here/overlay/redroid/delete-lines" | grep -v '^$' |
while IFS="$(printf '\t')" read -r file re; do
	f="$root/$file"
	if ! sudo grep -Eq -- "$re" "$f"; then
		echo "overlay: '$re' matches nothing in $file (redroid changed?)" >&2
		exit 1
	fi
	# Rewrite in place (same inode): keeps owner, mode and xattrs such as
	# security.selinux, which sed -i would drop with its new file.
	sudo python3 -I -c 'import re, sys
p, rx = sys.argv[1], re.compile(sys.argv[2])
with open(p, "r+") as f:
    lines = f.readlines()
    kept = [l for l in lines if not rx.search(l.rstrip("\n"))]
    if len(kept) == len(lines):
        sys.exit("overlay: python removed nothing (a regex only grep understands?)")
    f.seek(0); f.writelines(kept); f.truncate()' "$f" "$re" || exit 1
	echo "overlay: $file: removed /$re/"
done

# The overlay: add the listed lines that are not there yet (in place).
grep -v '^#' "$here/overlay/redroid/add-lines" | grep -v '^$' |
while IFS="$(printf '\t')" read -r file line; do
	f="$root/$file"
	if ! sudo test -f "$f"; then
		echo "overlay: $file does not exist (redroid changed?)" >&2
		exit 1
	fi
	if sudo grep -Fxq -- "$line" "$f"; then
		echo "overlay: $file: already has '$line'"
		continue
	fi
	sudo python3 -I -c 'import sys
p, line = sys.argv[1], sys.argv[2]
with open(p, "r+") as f:
    text = f.read()
    f.write(("" if text.endswith("\n") or not text else "\n") + line + "\n")' "$f" "$line"
	echo "overlay: $file: added '$line'"
done

# The overlay: whole files under overlay/redroid/files, put at the same path
# in the root (owner root, mode 0644, directories 0755). A file redroid
# already has stops the build: redroid changed, and the overlay must be
# revisited rather than overwrite it.
if [ -d "$here/overlay/redroid/files" ]; then
	(cd "$here/overlay/redroid/files" && find . -type f) | while read -r rel; do
		rel=${rel#./}
		if sudo test -e "$root/$rel"; then
			echo "overlay: $rel already exists in redroid (redroid changed?)" >&2
			exit 1
		fi
		case "$rel" in */bin/*) mode=0755 ;; *) mode=0644 ;; esac
		sudo install -D -m "$mode" -o 0 -g 0 "$here/overlay/redroid/files/$rel" "$root/$rel"
		echo "overlay: added file $rel"
	done || exit 1
	# Replace redroid's single-touch declaration with jazzhand multitouch (FID-2, journal#751)
	# and drop redroid's ethernet feature absent on real smartphones (FID-R1, journal#763).
	if sudo test -f "$root/vendor/etc/permissions/android.hardware.touchscreen.multitouch.jazzhand.xml"; then
		sudo rm -f "$root/vendor/etc/permissions/android.hardware.touchscreen.xml"
	fi
	sudo rm -f "$root/vendor/etc/permissions/android.hardware.ethernet.xml"
fi

# The overlay: small helpers from overlay/redroid/src/*.c, built static for
# arm64 with zig (ZIG, default ~/.local/opt/zig-x86_64-linux-0.16.0/zig) and
# installed as vendor/bin/NAME (root, 0755); an existing file stops the build.
if [ -d "$here/overlay/redroid/src" ]; then
	zig=${ZIG:-$HOME/.local/opt/zig-x86_64-linux-0.16.0/zig}
	tmp=$(mktemp -d)
	for c in "$here"/overlay/redroid/src/*.c; do
		name=$(basename "$c" .c)
		if sudo test -e "$root/vendor/bin/$name"; then
			echo "overlay: vendor/bin/$name already exists in redroid (redroid changed?)" >&2
			exit 1
		fi
		"$zig" cc -target aarch64-linux-musl -static -O2 -s -Wall -o "$tmp/$name" "$c" || exit 1
		sudo install -D -m 0755 -o 0 -g 0 "$tmp/$name" "$root/vendor/bin/$name"
		echo "overlay: built vendor/bin/$name"
	done
	rm -rf "$tmp"
fi

# The GPU mode's composer (--kwdrm), built before it is needed so a missing
# toolchain stops here; an existing file stops the build.
if [ -n "$kwdrm" ]; then
	bash "$here/hal/kwdrm/build.sh"
	if sudo test -e "$root/vendor/lib64/hw/hwcomposer.kwdrm.so"; then
		echo "kwdrm: vendor/lib64/hw/hwcomposer.kwdrm.so already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0644 -o 0 -g 0 "$here/vendor/build/kwdrm/hwcomposer.kwdrm.so" "$root/vendor/lib64/hw/hwcomposer.kwdrm.so"
	echo "kwdrm: installed vendor/lib64/hw/hwcomposer.kwdrm.so"
fi

# Sound (--audio): our primary audio module over unkernel's kwsnd card
# (hal/kwaudio, HW-A1 journal#624, docs/HARDWARE.md), selected by
# ro.hardware.audio.primary; the image's audio.primary.default (a stub that
# plays nothing) stays as it is.
if [ -n "$audio" ]; then
	bash "$here/hal/kwaudio/build.sh"
	if sudo test -e "$root/vendor/lib64/hw/audio.primary.kwsnd.so"; then
		echo "audio: vendor/lib64/hw/audio.primary.kwsnd.so already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0644 -o 0 -g 0 "$here/vendor/build/kwaudio/audio.primary.kwsnd.so" "$root/vendor/lib64/hw/audio.primary.kwsnd.so"
	# Match real smartphone 48000 Hz primary mixer output (FID-R1, journal#763).
	if sudo test -f "$root/vendor/etc/primary_audio_policy_configuration.xml"; then
		sudo sed -i 's/samplingRates="44100"/samplingRates="48000"/' "$root/vendor/etc/primary_audio_policy_configuration.xml"
	fi
	sudo grep -q '^ro.hardware.audio.primary=' "$root/vendor/build.prop" ||
		printf '%s\n' '# android-wasm: the primary audio module over kwsnd (HW-A1)' 'ro.hardware.audio.primary=kwsnd' | sudo tee -a "$root/vendor/build.prop" >/dev/null
	echo "audio: installed vendor/lib64/hw/audio.primary.kwsnd.so, ro.hardware.audio.primary=kwsnd"
fi

# GPS (--gnss): our GNSS HAL (hal/kwgnss, HW-G journal#628, docs/HARDWARE.md),
# an AIDL android.hardware.gnss V2 service whose fixes the page sets; its init
# rc and VINTF fragment come with it. It links the image's own libbinder_ndk.
if [ -n "$gnss" ]; then
	bash "$here/hal/kwgnss/build.sh"
	g=android.hardware.gnss-service.kwgnss
	if sudo test -e "$root/vendor/bin/hw/$g"; then
		echo "gnss: vendor/bin/hw/$g already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwgnss/$g" "$root/vendor/bin/hw/$g"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwgnss/$g.rc" "$root/vendor/etc/init/$g.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwgnss/$g.xml" "$root/vendor/etc/vintf/manifest/$g.xml"
	echo "gnss: installed vendor/bin/hw/$g with its rc and VINTF fragment"
fi

# Bluetooth (--bluetooth): our Bluetooth HAL over hci0 (hal/kwbt, HW-BT journal#629,
# docs/HARDWARE.md), an AIDL android.hardware.bluetooth V1 service; Android's stack
# then uses the page's controller. The image's own HIDL HAL (bluetooth@1.1-service.sim,
# an in-process controller) stays installed but unused: the AIDL one is declared.
if [ -n "$bluetooth" ]; then
	bash "$here/hal/kwbt/build.sh"
	b=android.hardware.bluetooth-service.kwbt
	if sudo test -e "$root/vendor/bin/hw/$b"; then
		echo "bluetooth: vendor/bin/hw/$b already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwbt/$b" "$root/vendor/bin/hw/$b"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwbt/$b.rc" "$root/vendor/etc/init/$b.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwbt/$b.xml" "$root/vendor/etc/vintf/manifest/$b.xml"
	echo "bluetooth: installed vendor/bin/hw/$b with its rc and VINTF fragment"
fi

# Sensors (--sensors): our sensors HAL (hal/kwsensors, HW-S1 journal#669,
# docs/HARDWARE.md), an AIDL android.hardware.sensors V3 service whose values
# the page sets; its init rc and VINTF fragment come with it.
if [ -n "$sensors" ]; then
	bash "$here/hal/kwsensors/build.sh"
	m=android.hardware.sensors-service.kwsensors
	if sudo test -e "$root/vendor/bin/hw/$m"; then
		echo "sensors: vendor/bin/hw/$m already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwsensors/$m" "$root/vendor/bin/hw/$m"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwsensors/$m.rc" "$root/vendor/etc/init/$m.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwsensors/$m.xml" "$root/vendor/etc/vintf/manifest/$m.xml"
	echo "sensors: installed vendor/bin/hw/$m with its rc and VINTF fragment"
fi

# Wi-Fi (--wifi): our combined Wi-Fi + Supplicant HAL (hal/kwwifi, HW-W2
# journal#679, docs/HARDWARE.md), AIDL IWifi V3 + ISupplicant V4 over patched
# virt_wifi, with its early-boot wlan0 setup rc and VINTF fragment.
if [ -n "$wifi" ]; then
	bash "$here/hal/kwwifi/build.sh"
	m=android.hardware.wifi-service.kwwifi
	if sudo test -e "$root/vendor/bin/hw/$m"; then
		echo "wifi: vendor/bin/hw/$m already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwwifi/$m" "$root/vendor/bin/hw/$m"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwwifi/$m.rc" "$root/vendor/etc/init/$m.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwwifi/$m.xml" "$root/vendor/etc/vintf/manifest/$m.xml"
	echo "wifi: installed vendor/bin/hw/$m with its rc and VINTF fragment"
fi

# Radio (--radio): our virtual telephony HAL (hal/kwradio, HW-R1 journal#688,
# docs/HARDWARE.md), AIDL IRadio{Config,Modem,Sim,Network,Data,Messaging,Voice}
# V4, with telephony feature permissions and ro.radio.noril removed.
if [ -n "$radio" ]; then
	bash "$here/hal/kwradio/build.sh"
	m=android.hardware.radio-service.kwradio
	if sudo test -e "$root/vendor/bin/hw/$m"; then
		echo "radio: vendor/bin/hw/$m already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	if sudo grep -Eq '^ro\.radio\.noril=' "$root/vendor/build.prop"; then
		sudo python3 -I -c 'import re, sys
p = sys.argv[1]
with open(p, "r+") as f:
    lines = [l for l in f.readlines() if not re.match(r"^ro\.radio\.noril=", l)]
    f.seek(0); f.writelines(lines); f.truncate()' "$root/vendor/build.prop"
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwradio/$m" "$root/vendor/bin/hw/$m"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwradio/$m.rc" "$root/vendor/etc/init/$m.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwradio/$m.xml" "$root/vendor/etc/vintf/manifest/$m.xml"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwradio/android.hardware.telephony.xml" "$root/vendor/etc/permissions/android.hardware.telephony.xml"
	echo "radio: installed vendor/bin/hw/$m with rc, VINTF fragment, and telephony permissions"
fi

# Camera (--camera): our virtual Camera HAL (hal/kwcam, HW-C1 journal#698,
# docs/HARDWARE.md), AIDL V3 ICameraProvider/external/0 (back + front cameras
# over V4L2 /dev/video0), with ueventd /dev/video0 permissions and camera features.
if [ -n "$camera" ]; then
	bash "$here/hal/kwcam/build.sh"
	m=android.hardware.camera.provider-service.kwcam
	if sudo test -e "$root/vendor/bin/hw/$m"; then
		echo "camera: vendor/bin/hw/$m already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo grep -q '^/dev/video0 ' "$root/vendor/etc/ueventd.rc" ||
		printf '%s\n' '/dev/video0               0660   system     camera' | sudo tee -a "$root/vendor/etc/ueventd.rc" >/dev/null
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwcam/$m" "$root/vendor/bin/hw/$m"
	sudo install -D -m 0644 -o 0 -g 0 "$here/vendor/build/kwcam/gralloc.kw.so" "$root/vendor/lib64/hw/gralloc.kw.so"
	sudo python3 -I -c 'import sys
p = sys.argv[1]
with open(p, "r+") as f:
    s = f.read()
    assert "setprop ro.hardware.gralloc redroid" in s, "gpu_config.sh changed?"
    s = s.replace("setprop ro.hardware.gralloc redroid", "setprop ro.hardware.gralloc kw", 1)
    f.seek(0); f.write(s); f.truncate()' "$root/vendor/bin/gpu_config.sh"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwcam/$m.rc" "$root/vendor/etc/init/$m.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwcam/$m.xml" "$root/vendor/etc/vintf/manifest/$m.xml"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwcam/android.hardware.camera.xml" "$root/vendor/etc/permissions/android.hardware.camera.xml"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwcam/media_profiles_V1_0.xml" "$root/vendor/etc/media_profiles_V1_0.xml"
	sudo grep -q '^media\.settings\.xml=' "$root/vendor/build.prop" ||
		printf '%s\n' 'media.settings.xml=/vendor/etc/media_profiles_V1_0.xml' | sudo tee -a "$root/vendor/build.prop" >/dev/null
	echo "camera: installed vendor/bin/hw/$m with rc, VINTF fragment, ueventd /dev/video0, media_profiles, and camera permissions"
fi

# Vibrator (--vibrator): our virtual Vibrator HAL (hal/kwvibrator, HW-V1
# journal#773, #774, docs/HARDWARE.md), AIDL V3 IVibrator/default streaming
# vibration events over vsock port 7078.
if [ -n "$vibrator" ]; then
	bash "$here/hal/kwvibrator/build.sh"
	m=android.hardware.vibrator-service.kwvibrator
	if sudo test -e "$root/vendor/bin/hw/$m"; then
		echo "vibrator: vendor/bin/hw/$m already exists in redroid (redroid changed?)" >&2
		exit 1
	fi
	sudo install -D -m 0755 -o 0 -g 2000 "$here/vendor/build/kwvibrator/$m" "$root/vendor/bin/hw/$m"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwvibrator/$m.rc" "$root/vendor/etc/init/$m.rc"
	sudo install -D -m 0644 -o 0 -g 0 "$here/hal/kwvibrator/$m.xml" "$root/vendor/etc/vintf/manifest/$m.xml"
	echo "vibrator: installed vendor/bin/hw/$m with its rc and VINTF fragment"
fi

# Open-source Chromium arm64 (--chromium [APK], CHR-1 journal#716, #727, #728):
# replaces AOSP Browser2 with upstream ChromePublic.apk (org.chromium.chrome)
# and disables First Run Experience via /data/local/tmp/chrome-command-line.
if [ -n "$chromium" ]; then
	if [ -z "$chromium_apk" ]; then
		sh "$here/scripts/fetch-chromium.sh"
		chromium_apk="$here/vendor/build/chromium/ChromePublic.apk"
	fi
	if [ ! -s "$chromium_apk" ]; then
		echo "chromium: APK not found: $chromium_apk" >&2
		exit 1
	fi
	sudo rm -rf "$root/system/product/app/Browser2"
	sudo install -d -m 0755 -o 0 -g 0 "$root/system/product/app/Chromium"
	sudo install -m 0644 -o 0 -g 0 "$chromium_apk" "$root/system/product/app/Chromium/Chromium.apk"
	sudo tee "$root/system/bin/kwchromium-init.sh" >/dev/null << 'EOF'
#!/system/bin/sh
# kwchromium-init.sh: seed Chromium SharedPreferences once after boot_completed
# so First Run Experience (FRE) is skipped on user builds (CHR-1, journal#728).
d=/data/user/0/org.chromium.chrome
[ -d "$d" ] || d=/data/data/org.chromium.chrome
f="$d/shared_prefs/org.chromium.chrome_preferences.xml"
if [ -d "$d" ] && [ ! -f "$f" ]; then
	ug=$(stat -c %u:%g "$d")
	mkdir -p "$d/shared_prefs"
	cat > "$f" << 'XML'
<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <boolean name="first_run_flow" value="true" />
    <boolean name="lightweight_first_run_flow" value="true" />
    <boolean name="Chrome.FirstRun.SkippedByPolicy" value="true" />
</map>
XML
	chown -R "$ug" "$d/shared_prefs"
	chmod 0771 "$d/shared_prefs"
	chmod 0660 "$f"
fi
ls="$d/app_chrome/Local State"
if [ -d "$d" ] && [ ! -f "$ls" ]; then
	ug=$(stat -c %u:%g "$d")
	mkdir -p "$d/app_chrome"
	printf '{"browser":{"enabled_labs_experiments":["enable-vulkan@2"]}}\n' > "$ls"
	chown -R "$ug" "$d/app_chrome"
	chmod 0700 "$d/app_chrome"
	chmod 0600 "$ls"
fi
EOF
	sudo chmod 0755 "$root/system/bin/kwchromium-init.sh"
	sudo chown 0:2000 "$root/system/bin/kwchromium-init.sh"
	sudo tee "$root/system/etc/init/kwchromium.rc" >/dev/null << 'EOF'
# kwchromium: skip First Run Experience on open-source Chromium (CHR-1, journal#728).
on property:sys.boot_completed=1
    exec - root root -- /system/bin/sh /system/bin/kwchromium-init.sh
EOF
	sudo chmod 0644 "$root/system/etc/init/kwchromium.rc"
	sudo chown 0:0 "$root/system/etc/init/kwchromium.rc"
	echo "chromium: installed system/product/app/Chromium/Chromium.apk (removed Browser2, added kwchromium.rc + kwchromium-init.sh)"
fi

# The device preset: identity into build.prop, OUT.preset.json beside the image.
rm -f "$out.preset.json"
if [ -n "$preset_json" ]; then
	sudo python3 -I "$here/scripts/preset.py" apply "$root" "$preset_json" "$out.preset.json"
	sudo chown "$(id -u):$(id -g)" "$out.preset.json"
	# The preset's UI defaults as static overlays (spec journal#246): sources
	# from preset.py, compiled with the SDK's build-tools (ANDROID_SDK,
	# default ~/Android/Sdk), signed with a throwaway key kept in WORKDIR
	# (never committed), installed beside AOSP's overlays in /product.
	ov=$(mktemp -d)
	names=$(python3 "$here/scripts/preset.py" overlays "$preset_json" "$ov")
	if [ -n "$names" ] || [ -f "$ov/config.xml" ]; then
		sdk=${ANDROID_SDK:-$HOME/Android/Sdk}
		bt="$sdk/build-tools/36.0.0"
		jar="$sdk/platforms/android-37.0/android.jar"
		ks="$work/preset-overlay.jks"
		[ -f "$ks" ] || keytool -genkeypair -keystore "$ks" -storepass android -keypass android \
			-alias overlay -keyalg RSA -keysize 2048 -validity 10000 -dname CN=preset-overlay >/dev/null 2>&1
		for n in $names; do
			"$bt/aapt2" compile --dir "$ov/$n/res" -o "$ov/$n/res.zip"
			"$bt/aapt2" link -o "$ov/$n/u.apk" --manifest "$ov/$n/AndroidManifest.xml" -I "$jar" \
				--min-sdk-version 36 --target-sdk-version 36 "$ov/$n/res.zip"
			"$bt/zipalign" -f 4 "$ov/$n/u.apk" "$ov/$n/a.apk"
			"$bt/apksigner" sign --ks "$ks" --ks-pass pass:android --out "$ov/$n/$n.apk" "$ov/$n/a.apk"
			if sudo test -e "$root/system/product/overlay/$n"; then
				echo "preset: system/product/overlay/$n already exists" >&2; exit 1
			fi
			sudo install -D -m 0644 -o 0 -g 0 "$ov/$n/$n.apk" "$root/system/product/overlay/$n/$n.apk"
			sudo chmod 0755 "$root/system/product/overlay/$n"
			echo "preset: overlay system/product/overlay/$n/$n.apk"
		done
		if [ -f "$ov/config.xml" ]; then
			if sudo test -e "$root/system/product/overlay/config/config.xml"; then
				echo "preset: system/product/overlay/config/config.xml already exists" >&2; exit 1
			fi
			sudo install -D -m 0644 -o 0 -g 0 "$ov/config.xml" "$root/system/product/overlay/config/config.xml"
			sudo chmod 0755 "$root/system/product/overlay/config"
			echo "preset: overlay config system/product/overlay/config/config.xml"
		fi
	fi
	rm -rf "$ov" "$preset_json"
fi

rm -f "$out"
sudo mke2fs -q -t ext4 -L kwandroid -d "$root" -E root_owner=0:0 "$out" 4G
sudo chown "$(id -u):$(id -g)" "$out"
echo "image: $out ($(sudo grep -E '^ro\.build\.version\.(release|sdk)=' "$root/system/build.prop" | tr '\n' ' '))"
# The unpacked root is rebuilt from the image on every build: drop it, so
# 1.5 GB of it does not stay on the disk between builds (journal#304).
sudo rm -rf "$root"
