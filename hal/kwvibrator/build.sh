#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.vibrator-service.kwvibrator (HW-V1, journal#773,
# #774, docs/HARDWARE.md) with the Android NDK, mirroring hal/kwsensors/build.sh:
#   vendor/downloads/android-ndk-r30-linux.zip
#   vendor/src/interfaces (platform/hardware/interfaces android-16.0.0_r4,
#     vibrator/aidl): the frozen android.hardware.vibrator V3, compiled to NDK
#     stubs by the Android SDK's aidl (build-tools 36.0.0, --lang=ndk)
#   vendor/src/native (frameworks/native android-16.0.0_r4): binder & PersistableBundle headers
#   IMAGE's /system/lib64/libbinder_ndk.so (linked against)
# Usage: hal/kwvibrator/build.sh [IMAGE.ext4]   Output: vendor/build/kwvibrator/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwvibrator
image=${1:-$HOME/Documents/projects/android-wasm-work/android16.ext4}
if [ ! -f "$image" ] && [ -f "$HOME/Documents/projects/android-wasm-work/fid-r/android.ext4" ]; then
	image="$HOME/Documents/projects/android-wasm-work/fid-r/android.ext4"
fi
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
vib=$i/vibrator/aidl/aidl_api/android.hardware.vibrator/3
rm -rf "$out/gen"
mkdir -p "$out/gen/include"
echo "generating the NDK stubs of android.hardware.vibrator V3"
"$aidl" --lang=ndk --structured --stability=vintf --min_sdk_version=35 --version=3 --hash="$(cat "$vib/.hash")" \
	-I "$vib" -I "$v/src/native/aidl/binder" -o "$out/gen" -h "$out/gen/include" $(find "$vib" -name '*.aidl')

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

echo "building android.hardware.vibrator-service.kwvibrator"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/vibrator.cpp" $(find "$out/gen" -name '*.cpp') \
	-L"$out/sysroot" -lbinder_ndk -llog -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.vibrator-service.kwvibrator"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.vibrator-service.kwvibrator"
"$tc/llvm-readelf" -d "$out/android.hardware.vibrator-service.kwvibrator" | grep NEEDED
ls -la "$out/android.hardware.vibrator-service.kwvibrator"
