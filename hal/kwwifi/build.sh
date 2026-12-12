#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.wifi-service.kwwifi (HW-W2, journal#677, #679,
# docs/HARDWARE.md) with the Android NDK:
#   vendor/downloads/android-ndk-r30-linux.zip
#   vendor/src/interfaces (platform/hardware/interfaces android-16.0.0_r4):
#     android.hardware.wifi V3, android.hardware.wifi.common V2,
#     android.hardware.wifi.supplicant V4 -> compiled to NDK stubs by aidl.
#   vendor/src/native (frameworks/native android-16.0.0_r4): binder headers
#   IMAGE's /system/lib64/libbinder_ndk.so (linked against)
# Usage: hal/kwwifi/build.sh [IMAGE.ext4]   Output: vendor/build/kwwifi/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwwifi
image=${1:-$HOME/Documents/projects/android-wasm-work/android16.ext4}
aidl=${AIDL:-$HOME/Android/Sdk/build-tools/36.0.0/aidl}
api=35

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cxx=$tc/aarch64-linux-android$api-clang++
mkdir -p "$out/sysroot"

i=$v/src/interfaces
w=$i/wifi/aidl/aidl_api/android.hardware.wifi/3
wc=$i/wifi/common/aidl/aidl_api/android.hardware.wifi.common/2
ws=$i/wifi/supplicant/aidl/aidl_api/android.hardware.wifi.supplicant/4

if [ ! -f "$out/gen/.stamp" ] || [ "${REGEN:-0}" = 1 ]; then
	rm -rf "$out/gen"
	mkdir -p "$out/gen/include"
	gen() { # DIR VERSION
		"$aidl" --lang=ndk --structured --stability=vintf --version="$2" --hash="$(cat "$1/.hash")" \
			-I "$1" -I "$w" -I "$wc" -I "$ws" -I "$v/src/native/aidl/binder" -o "$out/gen" -h "$out/gen/include" $(find "$1" -name '*.aidl')
	}
	echo "generating NDK stubs for android.hardware.wifi V3, wifi.common V2, wifi.supplicant V4"
	gen "$wc" 2
	gen "$w" 3
	gen "$ws" 4
	touch "$out/gen/.stamp"
fi

[ "${GEN_ONLY:-0}" = 1 ] && exit 0

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

# Compile generated stubs into a static archive once (faster iteration on wifi.cpp).
mkdir -p "$out/obj"
if [ ! -f "$out/libwifi_aidl.a" ] || [ "${REGEN:-0}" = 1 ]; then
	echo "compiling AIDL stubs..."
	CFLAGS="-std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT -I$out/gen/include -I$v/src/native/libs/binder/ndk/include_cpp -I$v/src/native/libs/binder/ndk/include_ndk -I$v/src/native/libs/binder/ndk/include_platform"
	find "$out/gen" -name '*.cpp' | xargs -P "$(nproc)" -I{} sh -c '
		f="$1"; out="$2"; cxx="$3"; shift 3
		o="$out/obj/$(echo "$f" | md5sum | cut -d" " -f1).o"
		"$cxx" "$@" -c "$f" -o "$o"
	' _ {} "$out" "$cxx" $CFLAGS
	"$tc/llvm-ar" rcs "$out/libwifi_aidl.a" "$out/obj"/*.o
fi

echo "building android.hardware.wifi-service.kwwifi"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/wifi.cpp" "$out/libwifi_aidl.a" \
	-L"$out/sysroot" -lbinder_ndk -llog -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.wifi-service.kwwifi"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.wifi-service.kwwifi"
