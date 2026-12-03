#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# B4 (journal#131): the beta's stability check.
#   tests/android/beta.sh IMAGE.ext4 OUTDIR [BOOTS=5] [SOAK_MINUTES=30]
# BOOTS cold boots to a launcher-visible frame (beta-boot.mjs), one after the
# other, then a monkey soak (soak.mjs). Writes OUTDIR/b4-report.jsonl (one
# line per boot, then the soak's summary) and OUTDIR/b4-beta.log, and prints
# the verdict. Node from PATH; HARNESS_CALLBACK, when set, gets the bridge's
# milestones.
set -u
here="$(cd "$(dirname "$0")/../.." && pwd)"
image="${1:?usage: beta.sh IMAGE.ext4 OUTDIR [BOOTS] [SOAK_MINUTES]}"
out="${2:?usage: beta.sh IMAGE.ext4 OUTDIR [BOOTS] [SOAK_MINUTES]}"
boots="${3:-5}"
soak="${4:-30}"
report="$out/b4-report.jsonl"
log="$out/b4-beta.log"
: > "$report"
: > "$log"
ok=0
for n in $(seq 1 "$boots"); do
	line=$(timeout 3600 node "$here/tests/android/beta-boot.mjs" "$image" "$out" "$n" 2>>"$log" | tail -1)
	[ -n "$line" ] || line="{\"boot\":$n,\"ok\":false,\"error\":\"no result\"}"
	echo "$line" >> "$report"
	echo "[beta] boot $n: $line" | tee -a "$log"
	case "$line" in *'"ok":true'*) ok=$((ok + 1)) ;; esac
done
timeout $(( soak * 60 + 3600 )) node "$here/tests/android/soak.mjs" "$image" "$out" "$soak" >> "$log" 2>&1
soakline=$(grep -E '^\{"minutes"' "$log" | tail -1)
[ -n "$soakline" ] || soakline='{"ok":false,"error":"no soak result"}'
echo "$soakline" >> "$report"
echo "[beta] soak: $soakline" | tee -a "$log"
verdict=FAIL
[ "$ok" -eq "$boots" ] && case "$soakline" in *'"ok":true'*) verdict=ok ;; esac
echo "[beta] $verdict: $ok/$boots boots to the launcher; soak $( [ "$verdict" = ok ] && echo passed || echo see report)" | tee -a "$log"
[ "$verdict" = ok ]
