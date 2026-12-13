#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.camera.provider-service.kwcam (HW-C1, journal#697, #698)
# with the Android NDK r30 (API 35).
# Usage: hal/kwcam/build.sh [IMAGE.ext4]   Output: vendor/build/kwcam/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwcam
image=${1:-$HOME/Documents/projects/android-wasm-work/android16-hwr.ext4}
aidl=${AIDL:-$HOME/Android/Sdk/build-tools/36.0.0/aidl}
api=35

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cxx=$tc/aarch64-linux-android$api-clang++
mkdir -p "$out/sysroot"

if_dir=$v/src/interfaces
# Package list: "relpath:version"
pkgs=(
	"common/aidl/aidl_api/android.hardware.common/2:2"
	"common/fmq/aidl/aidl_api/android.hardware.common.fmq/1:1"
	"graphics/common/aidl/aidl_api/android.hardware.graphics.common/6:6"
	"camera/common/aidl/aidl_api/android.hardware.camera.common/1:1"
	"camera/metadata/aidl/aidl_api/android.hardware.camera.metadata/3:3"
	"camera/device/aidl/aidl_api/android.hardware.camera.device/3:3"
	"camera/provider/aidl/aidl_api/android.hardware.camera.provider/3:3"
)

if [ ! -f "$out/gen/.stamp" ] || [ "${REGEN:-0}" = 1 ]; then
	rm -rf "$out/gen"
	mkdir -p "$out/gen/include"
	incs=()
	for spec in "${pkgs[@]}"; do
		d="$if_dir/${spec%%:*}"
		incs+=(-I "$d")
	done
	echo "generating NDK stubs for android.hardware.camera.{provider,device,common,metadata} V3"
	for spec in "${pkgs[@]}"; do
		d="$if_dir/${spec%%:*}"
		ver="${spec##*:}"
		"$aidl" --lang=ndk --structured --stability=vintf --version="$ver" --hash="$(cat "$d/.hash")" \
			"${incs[@]}" -o "$out/gen" -h "$out/gen/include" $(find "$d" -name '*.aidl')
	done
	touch "$out/gen/.stamp"
fi

[ "${GEN_ONLY:-0}" = 1 ] && exit 0

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

mkdir -p "$out/obj"
if [ ! -f "$out/libcamera_aidl.a" ] || [ "${REGEN:-0}" = 1 ]; then
	echo "compiling camera AIDL stubs..."
	CFLAGS="-std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT -I$out/gen/include -I$v/src/native/libs/binder/ndk/include_cpp -I$v/src/native/libs/binder/ndk/include_ndk -I$v/src/native/libs/binder/ndk/include_platform"
	find "$out/gen" -name '*.cpp' | xargs -P "$(nproc)" -I{} sh -c '
		f="$1"; out="$2"; cxx="$3"; shift 3
		o="$out/obj/$(echo "$f" | md5sum | cut -d" " -f1).o"
		"$cxx" "$@" -c "$f" -o "$o"
	' _ {} "$out" "$cxx" $CFLAGS
	"$tc/llvm-ar" rcs "$out/libcamera_aidl.a" "$out/obj"/*.o
fi

echo "building android.hardware.camera.provider-service.kwcam"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/camera.cpp" "$out/libcamera_aidl.a" \
	-L"$out/sysroot" -lbinder_ndk -llog -lm -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.camera.provider-service.kwcam"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.camera.provider-service.kwcam"

echo "building gralloc.kw.so"
"$tc/aarch64-linux-android29-clang" -O2 -fPIC -shared -Wall -Wextra -Wno-unused-parameter \
	-I"$v/src/libhardware/include" -I"$v/src/core/libcutils/include" -I"$v/src/core/libsystem/include" \
	"$here/gralloc_kw.c" -llog -ldl -Wl,--no-undefined -Wl,-z,defs \
	-o "$out/gralloc.kw.so"
"$tc/llvm-strip" --strip-unneeded "$out/gralloc.kw.so"
