#!/bin/bash
# SPDX-License-Identifier: GPL-2.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Host-side check of the JIT emitter: extract it from the kernel source,
# generate N programs with jit_alu's generator, emit and validate every
# module for each memory flavour (memory64/32, shared or not).
set -e
here=$(cd "$(dirname "$0")" && pwd)
src=${KSRC:-$HOME/Documents/projects/unkernel/vendor/src/linux-wasm-kernel}/arch/wasm/net/bpf_jit_comp.c
n=${1:-500}
w=$(mktemp -d)
awk '/^\/\* The emitter\./{on=1} /^static u32 bw_caps;/{on=0} on' "$src" > "$here/emitter.inc"
cc -O1 -Wall -Wno-unused-function -o "$w/emit_check" "$here/emit_check.c" -I"$here"
cc -O1 -w -o "$w/gen" "$here/../jit_alu.c"
"$w/gen" dump "$n" "$w" "${2:-1}"
for m in "0 0" "0 1" "1 0" "1 1"; do
	rm -f "$w"/*.wasm
	for p in "$w"/prog*.bin; do
		"$w/emit_check" $m "$p" "${p%.bin}.wasm" || echo "declined: $p"
	done
	echo "mem32/shared = $m"
	node "$here/validate.mjs" "$w"/*.wasm || { echo "kept in $w"; exit 1; }
done
rm -rf "$w"
