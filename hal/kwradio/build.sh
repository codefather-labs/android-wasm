#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds android.hardware.radio-service.kwradio (HW-R1, journal#687, #688)
# with the Android NDK r30 (API 35):
#   vendor/src/interfaces/radio/aidl/aidl_api/android.hardware.radio{,.config,.modem,.sim,.network,.data,.messaging,.voice}/4
# Usage: hal/kwradio/build.sh [IMAGE.ext4]   Output: vendor/build/kwradio/
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwradio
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

r=$v/src/interfaces/radio/aidl/aidl_api
pkgs=(
	android.hardware.radio
	android.hardware.radio.config
	android.hardware.radio.modem
	android.hardware.radio.sim
	android.hardware.radio.network
	android.hardware.radio.data
	android.hardware.radio.messaging
	android.hardware.radio.voice
)

if [ ! -f "$out/gen/.stamp" ] || [ "${REGEN:-0}" = 1 ]; then
	rm -rf "$out/gen"
	mkdir -p "$out/gen/include"
	incs=()
	for p in "${pkgs[@]}"; do incs+=(-I "$r/$p/4"); done
	echo "generating NDK stubs for android.hardware.radio.* V4"
	for p in "${pkgs[@]}"; do
		d="$r/$p/4"
		"$aidl" --lang=ndk --structured --stability=vintf --version=4 --hash="$(cat "$d/.hash")" \
			"${incs[@]}" -o "$out/gen" -h "$out/gen/include" $(find "$d" -name '*.aidl')
	done
	touch "$out/gen/.stamp"
fi

[ "${GEN_ONLY:-0}" = 1 ] && exit 0

[ -f "$out/sysroot/libbinder_ndk.so" ] || debugfs -R "dump /system/lib64/libbinder_ndk.so $out/sysroot/libbinder_ndk.so" "$image" 2>/dev/null
[ -s "$out/sysroot/libbinder_ndk.so" ] || { echo "no libbinder_ndk.so from $image" >&2; exit 1; }

mkdir -p "$out/obj"
if [ ! -f "$out/libradio_aidl.a" ] || [ "${REGEN:-0}" = 1 ]; then
	echo "compiling radio AIDL stubs..."
	CFLAGS="-std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT -I$out/gen/include -I$v/src/native/libs/binder/ndk/include_cpp -I$v/src/native/libs/binder/ndk/include_ndk -I$v/src/native/libs/binder/ndk/include_platform"
	find "$out/gen" -name '*.cpp' | xargs -P "$(nproc)" -I{} sh -c '
		f="$1"; out="$2"; cxx="$3"; shift 3
		o="$out/obj/$(echo "$f" | md5sum | cut -d" " -f1).o"
		"$cxx" "$@" -c "$f" -o "$o"
	' _ {} "$out" "$cxx" $CFLAGS
	"$tc/llvm-ar" rcs "$out/libradio_aidl.a" "$out/obj"/*.o
fi

echo "building android.hardware.radio-service.kwradio"
"$cxx" -std=c++17 -O2 -Wall -Wno-unused-parameter -DBINDER_STABILITY_SUPPORT \
	-I"$out/gen/include" -I"$v/src/native/libs/binder/ndk/include_cpp" -I"$v/src/native/libs/binder/ndk/include_ndk" -I"$v/src/native/libs/binder/ndk/include_platform" \
	"$here/radio.cpp" "$out/libradio_aidl.a" \
	-L"$out/sysroot" -lbinder_ndk -llog -static-libstdc++ -Wl,--no-undefined \
	-o "$out/android.hardware.radio-service.kwradio"
"$tc/llvm-strip" --strip-unneeded "$out/android.hardware.radio-service.kwradio"
