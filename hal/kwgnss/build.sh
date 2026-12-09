#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.gnss-service.kwgnss (HW-G, journal#628, #639,
# docs/HARDWARE.md) with the Android NDK:
#   vendor/downloads/android-ndk-r30-linux.zip (as hal/kwdrm/build.sh)
#   vendor/src/interfaces (platform/hardware/interfaces android-16.0.0_r4, gnss/aidl):
#     the frozen android.hardware.gnss V2 API, compiled to NDK stubs by the
#     Android SDK's aidl (build-tools 36.0.0, --lang=ndk)
#   vendor/src/native (platform/frameworks/native android-16.0.0_r4,
#     libs/binder/ndk/include_*): binder_stability.h for VINTF stability
#   IMAGE's /system/lib64/libbinder_ndk.so (linked against: the NDK's stub
#     lacks AIBinder_markVintfStability, which a VINTF HAL needs)
# Usage: hal/kwgnss/build.sh [IMAGE.ext4]   Output: vendor/build/kwgnss/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwgnss
image=${1:-$HOME/Documents/projects/android-wasm-work/android16.ext4}
aidl=${AIDL:-$HOME/Android/Sdk/build-tools/36.0.0/aidl}
api=34 # the image is Android 16 (API 36); the AOSP binder headers need >= 30

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cxx=$tc/aarch64-linux-android$api-clang++
mkdir -p "$out/sysroot"

g=$v/src/interfaces/gnss/aidl/aidl_api/android.hardware.gnss/2
echo "generating the NDK stubs of android.hardware.gnss V2"
rm -rf "$out/gen"
mkdir -p "$out/gen/include"
"$aidl" --lang=ndk --structured --stability=vintf --version=2 --hash="$(cat "$g/.hash")" \
	-I "$g" -o "$out/gen" -h "$out/gen/include" $(find "$g" -name '*.aidl')

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

echo "building android.hardware.gnss-service.kwgnss"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/gnss.cpp" $(find "$out/gen" -name '*.cpp') \
	-L"$out/sysroot" -lbinder_ndk -llog -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.gnss-service.kwgnss"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.gnss-service.kwgnss"
"$tc/llvm-readelf" -d "$out/android.hardware.gnss-service.kwgnss" | grep NEEDED
ls -la "$out/android.hardware.gnss-service.kwgnss"
