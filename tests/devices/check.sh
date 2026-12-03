#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Device presets (spec journal#218): every devices/*.toml validates against
# devices/schema.json, and broken variants of the first one are refused with
# the failing field named. Prints one line per case; exits 1 on any failure.
#   tests/devices/check.sh
here="$(cd "$(dirname "$0")/../.." && pwd)"
v() { python3 "$here/scripts/preset.py" validate "$1" "$here/devices/schema.json"; }
bad=0
for p in "$here"/devices/*.toml; do
	if v "$p" >/dev/null; then echo "ok   valid: $(basename "$p")"; else echo "FAIL invalid: $p"; bad=1; fi
done
t=$(mktemp -d)
src="$here/devices/galaxy-s26-ultra.toml"
check() { # name, sed expression, field the error must name
	sed "$2" "$src" > "$t/x.toml"
	if v "$t/x.toml" >/dev/null 2>"$t/err"; then echo "FAIL accepted: $1"; bad=1
	elif grep -q "$3" "$t/err"; then echo "ok   refused: $1 ($(head -1 "$t/err" | sed 's/^[^:]*: //'))"
	else echo "FAIL refused without naming $3: $1: $(cat "$t/err")"; bad=1; fi
}
check "unknown key" 's/^\[device\]$/[device]\nbogus = 1/' "device:"
check "density 5000" 's/^density = 600 /density = 5000 /' "display.density"
check "cpus 9" 's/^cpus = [0-9]* /cpus = 9 /' "hardware.cpus"
check "sdk in build.metadata" 's/^"ro.build.id" = /"ro.build.version.sdk" = "37"\n"ro.build.id" = /' "build.metadata"
check "ui.navigation swipe" 's/^navigation = "gestures"/navigation = "swipe"/' "ui.navigation"
check "ui.screen_off_timeout_ms a string" 's/^screen_off_timeout_ms = 60000/screen_off_timeout_ms = "1m"/' "ui.screen_off_timeout_ms"
check "no build.model" '/^model = "SM-S948B"/d' "'model' is a required"
rm -rf "$t"
exit $bad
