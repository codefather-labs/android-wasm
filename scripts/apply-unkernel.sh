#!/bin/sh
# Apply android-wasm's kernel changes to an unkernel checkout:
#   scripts/apply-unkernel.sh /path/to/unkernel
# Then build with UNKERNEL_ANDROID=1 ./setup.sh (or kernel/build.sh): the
# kernel gets kernel/kw_android.config as a third config fragment, and the
# kwemu top-byte-ignore patch (kernel/patches/*.patch) is applied to the
# emulator source. Idempotent: re-running it is a no-op on an applied tree.
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
unk="$(cd "${1:?usage: $0 /path/to/unkernel}" && pwd)"
build="$unk/kernel/build.sh"

# kwemu TBI patch: needed for Android (bionic tagged pointers). Apply each
# patch only if it is not already in (git apply --reverse --check succeeds
# when applied), so the script stays idempotent.
for p in "$here"/kernel/patches/*.patch; do
	[ -e "$p" ] || continue
	if git -C "$unk" apply --reverse --check "$p" 2>/dev/null; then
		continue # already applied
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

grep -q 'kw_android.config' "$build" || python3 -I - "$build" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = ('\tif [ "$variant" = smp ]; then\n\t\tout="$kout_smp"\n\t\tfrags+=(kw_smp.config)\n\tfi\n'
       '\t[ -x "$toolchain/wasm-ld" ] || build_toolchain\n\tprepare_kernel_tree\n')
if old not in s:
    sys.exit("kernel/build.sh: build_kernel changed upstream; update apply-unkernel.sh")
new = old + ('\t# android-wasm: Android options as a last fragment.\n'
             '\tif [ "${UNKERNEL_ANDROID:-0}" = 1 ]; then\n'
             '\t\tcmp -s "$root/kernel/kw_android.config" "$ksrc/arch/wasm/configs/kw_android.config" ||\n'
             '\t\t\tcp "$root/kernel/kw_android.config" "$ksrc/arch/wasm/configs/"\n'
             '\t\tfrags+=(kw_android.config)\n'
             '\tfi\n')
open(p, "w").write(s.replace(old, new, 1))
PY
echo "applied to $unk"
