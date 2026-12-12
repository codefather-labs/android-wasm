#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.sensors-service.kwsensors (HW-S1, journal#668,
# #669, docs/HARDWARE.md) with the Android NDK, as hal/kwgnss/build.sh:
#   vendor/downloads/android-ndk-r30-linux.zip
#   vendor/src/interfaces (platform/hardware/interfaces android-16.0.0_r4,
#     sensors/aidl, common/aidl, common/fmq/aidl): the frozen
#     android.hardware.sensors V3, android.hardware.common V2 and
#     android.hardware.common.fmq V1, compiled to NDK stubs by the Android
#     SDK's aidl (build-tools 36.0.0, --lang=ndk)
#   vendor/src/native (frameworks/native android-16.0.0_r4): binder headers
#   IMAGE's /system/lib64/libbinder_ndk.so (linked against)
# The event queue is written by the HAL itself (no libfmq, journal#666, #667).
# Usage: hal/kwsensors/build.sh [IMAGE.ext4]   Output: vendor/build/kwsensors/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwsensors
image=${1:-$HOME/Documents/projects/android-wasm-work/android16.ext4}
aidl=${AIDL:-$HOME/Android/Sdk/build-tools/36.0.0/aidl}
api=34

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cxx=$tc/aarch64-linux-android$api-clang++
mkdir -p "$out/sysroot"

i=$v/src/interfaces
s=$i/sensors/aidl/aidl_api/android.hardware.sensors/3
c=$i/common/aidl/aidl_api/android.hardware.common/2
f=$i/common/fmq/aidl/aidl_api/android.hardware.common.fmq/1
rm -rf "$out/gen"
mkdir -p "$out/gen/include"
gen() { # DIR VERSION: one frozen package; imports from the others
	"$aidl" --lang=ndk --structured --stability=vintf --version="$2" --hash="$(cat "$1/.hash")" \
		-I "$1" -I "$s" -I "$c" -I "$f" -o "$out/gen" -h "$out/gen/include" $(find "$1" -name '*.aidl')
}
echo "generating the NDK stubs of android.hardware.sensors V3, common V2, common.fmq V1"
gen "$s" 3
gen "$c" 2
gen "$f" 1

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

echo "building android.hardware.sensors-service.kwsensors"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/sensors.cpp" $(find "$out/gen" -name '*.cpp') \
	-L"$out/sysroot" -lbinder_ndk -llog -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.sensors-service.kwsensors"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.sensors-service.kwsensors"
"$tc/llvm-readelf" -d "$out/android.hardware.sensors-service.kwsensors" | grep NEEDED
ls -la "$out/android.hardware.sensors-service.kwsensors"
