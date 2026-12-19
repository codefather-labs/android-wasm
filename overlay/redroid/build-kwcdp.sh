#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
#
# Builds kwcdp (AF_VSOCK:7080 <-> Chromium DevTools socket bridge) with NDK r30.
# Output: vendor/build/kwcdp/kwcdp (aarch64 Android ELF).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
ndk=$root/vendor/ndk/android-ndk-r30
out=$root/vendor/build/kwcdp
api=35

if [ ! -x "$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" ]; then
	mkdir -p "$root/vendor/ndk"
	unzip -q "$root/vendor/downloads/android-ndk-r30-linux.zip" -d "$root/vendor/ndk"
fi
cc=$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android$api-clang
mkdir -p "$out"
"$cc" -O2 -Wall -Wextra -Werror -o "$out/kwcdp" "$here/src/kwcdp.c"
"$ndk/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-strip" "$out/kwcdp"
ls -lh "$out/kwcdp"
file "$out/kwcdp"
