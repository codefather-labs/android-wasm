#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Apply android-wasm's kernel changes to an unkernel checkout:
#   scripts/apply-unkernel.sh /path/to/unkernel
# Then build with UNKERNEL_ANDROID=1 ./setup.sh (or kernel/build.sh). It
# - applies the kwemu patches (kernel/patches/*.patch) to the emulator source;
# - copies kernel/kw_android.config and the Linux patches
#   (kernel/patches/linux/*.patch) into the checkout;
# - hooks kernel/build.sh's build_kernel so that, with UNKERNEL_ANDROID=1, the
#   Linux patches are applied to the kernel tree and kw_android.config is added
#   as a config fragment, and UNKERNEL_EXTRA_CONFIG=FILE adds FILE as the last
#   one (for test kernels; give them their own KOUT/KOUT_SMP).
# Idempotent: re-running it on an applied tree changes nothing.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
unk="$(cd "${1:?usage: $0 /path/to/unkernel}" && pwd)"
build="$unk/kernel/build.sh"

# kwemu patches (top-byte-ignore for bionic's tagged pointers). Skip a patch
# that is already in (its reverse applies).
for p in "$here"/kernel/patches/*.patch; do
	[ -e "$p" ] || continue
	if git -C "$unk" apply --reverse --check "$p" 2>/dev/null; then
		continue
	fi
	git -C "$unk" apply --check "$p" || {
		echo "patch does not apply cleanly (unkernel moved?): $p" >&2
		exit 1
	}
	git -C "$unk" apply "$p"
	echo "applied patch $(basename "$p")"
done

# Copy only on a change: the new mtime is what makes build.sh reconfigure.
cmp -s "$here/kernel/kw_android.config" "$unk/kernel/kw_android.config" ||
	cp "$here/kernel/kw_android.config" "$unk/kernel/kw_android.config"
mkdir -p "$unk/kernel/android-linux"
for p in "$here"/kernel/patches/linux/*.patch; do
	[ -e "$p" ] || continue
	cmp -s "$p" "$unk/kernel/android-linux/$(basename "$p")" ||
		cp "$p" "$unk/kernel/android-linux/"
done
# A patch dropped here leaves android-linux too. The build hook only applies
# patches, so one already applied to the kernel tree has to be reverted there
# by hand (git apply -R); the build fails loudly if it conflicts.
for p in "$unk"/kernel/android-linux/*.patch; do
	[ -e "$p" ] || continue
	[ -e "$here/kernel/patches/linux/$(basename "$p")" ] || rm "$p"
done

# The build_kernel hook. An older android-wasm hook (fragment only) is replaced
# by restoring build.sh first; the hook is the only change made to that file.
marker='# android-wasm hook v3'
if ! grep -q "$marker" "$build"; then
	if grep -q 'kw_android.config' "$build"; then
		git -C "$unk" checkout -- kernel/build.sh
	fi
	python3 -I - "$build" "$marker" <<'PY'
import sys
p, marker = sys.argv[1], sys.argv[2]
s = open(p).read()
old = ('\tif [ "$variant" = smp ]; then\n\t\tout="$kout_smp"\n\t\tfrags+=(kw_smp.config)\n\tfi\n'
       '\t[ -x "$toolchain/wasm-ld" ] || build_toolchain\n\tprepare_kernel_tree\n')
if old not in s:
    sys.exit("kernel/build.sh: build_kernel changed upstream; update apply-unkernel.sh")
new = old + (
    '\t' + marker + ': Linux patches, then Android options as a last fragment.\n'
    '\tif [ "${UNKERNEL_ANDROID:-0}" = 1 ]; then\n'
    '\t\tlocal ap\n'
    '\t\tfor ap in "$root"/kernel/android-linux/*.patch; do\n'
    '\t\t\t[ -e "$ap" ] || continue\n'
    '\t\t\tgit -C "$ksrc" apply --reverse --check "$ap" 2>/dev/null && continue\n'
    '\t\t\tgit -C "$ksrc" apply "$ap" || { echo "android-wasm: $ap does not apply" >&2; exit 1; }\n'
    '\t\tdone\n'
    '\t\tcmp -s "$root/kernel/kw_android.config" "$ksrc/arch/wasm/configs/kw_android.config" ||\n'
    '\t\t\tcp "$root/kernel/kw_android.config" "$ksrc/arch/wasm/configs/"\n'
    '\t\tfrags+=(kw_android.config)\n'
    '\tfi\n'
    '\t# An optional extra fragment for test kernels (e.g. CONFIG_TEST_BPF), built\n'
    '\t# into their own KOUT/KOUT_SMP so the production kernel stays as it is.\n'
    '\tif [ -n "${UNKERNEL_EXTRA_CONFIG:-}" ]; then\n'
    '\t\tcmp -s "$UNKERNEL_EXTRA_CONFIG" "$ksrc/arch/wasm/configs/kw_extra.config" ||\n'
    '\t\t\tcp "$UNKERNEL_EXTRA_CONFIG" "$ksrc/arch/wasm/configs/kw_extra.config"\n'
    '\t\tfrags+=(kw_extra.config)\n'
    '\tfi\n')
open(p, "w").write(s.replace(old, new, 1))
PY
fi
echo "applied to $unk"
