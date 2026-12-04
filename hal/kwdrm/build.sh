#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds hwcomposer.kwdrm.so (docs/GPU.md, G5 journal#464) with the Android
# NDK, against static libdrm and the AOSP headers fetched under vendor/:
#   vendor/downloads/android-ndk-r30-linux.zip (SHA-1 5107f898…, dl.google.com)
#   vendor/src/libdrm (libdrm-2.4.129), libhardware and core (android-16.0.0_r4)
# Output: vendor/build/kwdrm/hwcomposer.kwdrm.so (+ the test probe).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwdrm
api=29
export PATH=$HOME/.local/bin:$PATH  # meson (uv tool)

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	echo "unpacking the NDK"
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cc=$tc/aarch64-linux-android$api-clang
cxx=$tc/aarch64-linux-android$api-clang++

mkdir -p "$out"
if [ ! -f "$out/libdrm/lib/libdrm.a" ]; then
	echo "building libdrm (static, aarch64 Android)"
	cat >"$out/cross.ini" <<EOF
[binaries]
c = '$cc'
cpp = '$cxx'
ar = '$tc/llvm-ar'
strip = '$tc/llvm-strip'
[host_machine]
system = 'android'
cpu_family = 'aarch64'
cpu = 'armv8-a'
endian = 'little'
EOF
	rm -rf "$out/libdrm-build"
	meson setup "$out/libdrm-build" "$v/src/libdrm" --cross-file "$out/cross.ini" \
		--prefix "$out/libdrm" --libdir lib -Ddefault_library=static -Dbuildtype=release \
		-Dintel=disabled -Dradeon=disabled -Damdgpu=disabled -Dnouveau=disabled -Dvmwgfx=disabled \
		-Domap=disabled -Dexynos=disabled -Dfreedreno=disabled -Dtegra=disabled -Dvc4=disabled \
		-Detnaviv=disabled -Dcairo-tests=disabled -Dman-pages=disabled -Dvalgrind=disabled \
		-Dtests=false -Dudev=false -Dinstall-test-programs=false >/dev/null
	ninja -C "$out/libdrm-build" install >/dev/null
fi

inc=(-I"$v/src/libhardware/include" -I"$v/src/core/libcutils/include" -I"$v/src/core/libsystem/include"
	-I"$v/src/core/libsync/include" -I"$v/src/libdrm" -I"$out/libdrm/include" -I"$out/libdrm/include/libdrm")
echo "building hwcomposer.kwdrm.so"
"$cxx" -std=c++17 -O2 -fPIC -shared -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers \
	"${inc[@]}" "$here/hwcomposer_kwdrm.cpp" "$out/libdrm/lib/libdrm.a" \
	-static-libstdc++ -llog -Wl,--no-undefined -Wl,-z,defs -o "$out/hwcomposer.kwdrm.so"
"$tc/llvm-strip" --strip-unneeded "$out/hwcomposer.kwdrm.so"
echo "building the probe"
"$cc" -O2 -Wall "$here/probe.c" -o "$out/kwdrm-probe" -ldl
ls -la "$out/hwcomposer.kwdrm.so" "$out/kwdrm-probe"
