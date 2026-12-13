#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Download and cache upstream open-source Chromium arm64 (ChromePublic.apk) from
# chromium-browser-snapshots/Android_Arm64 into vendor/build/chromium/ChromePublic.apk.
# Usage: scripts/fetch-chromium.sh [REVISION]
set -eu
here="$(cd "$(dirname "$0")/.." && pwd)"
out_dir="$here/vendor/build/chromium"
apk="$out_dir/ChromePublic.apk"
rev_file="$out_dir/revision.txt"
mkdir -p "$out_dir"

base="https://www.googleapis.com/download/storage/v1/b/chromium-browser-snapshots/o"
rev="${1:-}"
if [ -z "$rev" ]; then
	if [ -s "$apk" ] && [ -s "$rev_file" ]; then
		echo "chromium: cached $apk (rev $(cat "$rev_file"))"
		exit 0
	fi
	rev="$(curl -sSf "${base}/Android_Arm64%2FLAST_CHANGE?alt=media" | tr -d '[:space:]')"
fi

if [ -s "$apk" ] && [ -s "$rev_file" ] && [ "$(cat "$rev_file")" = "$rev" ]; then
	echo "chromium: cached $apk (rev $rev)"
	exit 0
fi

tmp_zip="$(mktemp "$out_dir/chrome-android-XXXXXX.zip")"
trap 'rm -f "$tmp_zip"' EXIT
url="${base}/Android_Arm64%2F${rev}%2Fchrome-android.zip?alt=media"
echo "chromium: downloading rev $rev from chromium-browser-snapshots/Android_Arm64..."
curl -fL --retry 3 --retry-delay 2 -o "$tmp_zip" "$url"
echo "chromium: extracting ChromePublic.apk..."
python3 - "$tmp_zip" "$apk.tmp" << 'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    member = next((n for n in z.namelist() if n.endswith("/ChromePublic.apk") or n == "ChromePublic.apk"), None)
    if not member:
        sys.exit("ChromePublic.apk not found in chrome-android.zip")
    with z.open(member) as src, open(sys.argv[2], "wb") as dst:
        while True:
            buf = src.read(1 << 20)
            if not buf:
                break
            dst.write(buf)
PY
mv "$apk.tmp" "$apk"
printf '%s\n' "$rev" > "$rev_file"
ls -lh "$apk"
echo "chromium: ready $apk (rev $rev)"
