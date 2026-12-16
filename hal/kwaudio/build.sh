#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds audio.primary.kwsnd.so (HW-A1, journal#624, docs/HARDWARE.md) with the
# Android NDK, against tinyalsa built static and the AOSP headers under vendor/:
#   vendor/downloads/android-ndk-r30-linux.zip (as hal/kwdrm/build.sh)
#   vendor/src/tinyalsa  (github.com/tinyalsa/tinyalsa, tag v2.0.0, BSD-3-Clause)
#   vendor/src/media     (platform/system/media android-16.0.0_r4, audio/include only)
#   vendor/src/libhardware, vendor/src/core (android-16.0.0_r4)
# Output: vendor/build/kwaudio/audio.primary.kwsnd.so
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
v=$root/vendor
ndk=$v/ndk/android-ndk-r30
out=$v/build/kwaudio
api=29

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	echo "unpacking the NDK"
	mkdir -p "$v/ndk"
	unzip -q "$v/downloads/android-ndk-r30-linux.zip" -d "$v/ndk"
fi
tc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin
cc=$tc/aarch64-linux-android$api-clang
mkdir -p "$out"

ta=$v/src/tinyalsa
# tinyalsa v2.0.0 pcm_state() bug: sync_ptr(pcm, 0) overwrites kernel appl_ptr with stale 0 on non-mmap status (journal#636).
if grep -q 'int err = pcm_sync_ptr(pcm, 0);' "$ta/src/pcm.c"; then
	patch -p1 -d "$ta" < "$here/tinyalsa-pcm-state-sync-ptr.patch"
fi
# tinyalsa's core only (no plugins: no dlopen of ALSA plugins in the vendor HAL).
echo "building tinyalsa (static)"
rm -f "$out"/tinyalsa-*.o
for f in pcm pcm_hw mixer mixer_hw limits; do
	"$cc" -O2 -fPIC -c -Wall -Wno-unused-parameter -I"$ta/include" "$ta/src/$f.c" -o "$out/tinyalsa-$f.o"
done

inc=(-I"$v/src/libhardware/include_all" -I"$v/src/media/audio/include" -I"$v/src/core/libcutils/include"
	-I"$v/src/core/libsystem/include" -I"$ta/include")
echo "building audio.primary.kwsnd.so"
"$cc" -std=c11 -O2 -fPIC -shared -Wall -Wextra -Wno-unused-parameter -Wno-missing-field-initializers \
	"${inc[@]}" "$here/audio_hw.c" "$here/tinyalsa_noplugins.c" "$out"/tinyalsa-*.o \
	-llog -Wl,--no-undefined -Wl,-z,defs -o "$out/audio.primary.kwsnd.so"
"$tc/llvm-strip" --strip-unneeded "$out/audio.primary.kwsnd.so"
"$tc/llvm-readelf" -d "$out/audio.primary.kwsnd.so" | grep NEEDED
ls -la "$out/audio.primary.kwsnd.so"
echo "building kwaudio-test (AAudio play/record check)"
"$cc" -O2 -Wall "$here/aaudio_test.c" -o "$out/kwaudio-test" -laaudio -lm
"$tc/llvm-strip" --strip-unneeded "$out/kwaudio-test"
ls -la "$out/kwaudio-test"
