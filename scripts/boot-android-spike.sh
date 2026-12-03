#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# T2 spike: boot an Android root file system (ext4 image) on unkernel's
# binder kernel, headless, and keep the console log.
#   scripts/boot-android-spike.sh IMAGE.ext4 LOG [SECONDS] [MEM_MIB] [CPUS] [WxH] [DPI]
# Writes stay in memory (--snapshot): the image is never changed.
# When CALLBACK_URL is set, POSTs a notification with the result.
set -u
img="$1" log="$2" secs="${3:-900}" mem="${4:-3072}" cpus="${5:-1}" size="${6:-1440x3120}" dpi="${7:-600}"
unk="${UNKERNEL:-$HOME/Documents/projects/unkernel}"
cmdline="console=hvc0 root=/dev/wda rw init=/init androidboot.hardware=redroid androidboot.redroid_gpu_mode=guest androidboot.selinux=permissive androidboot.redroid_dpi=$dpi"
start=$(date +%s)
(cd "$unk" && node js/cli.ts --disk "$img" --snapshot --append "$cmdline" \
	--mem "$mem" --cpus "$cpus" --timeout "$secs" --display="$size" --stats) > "$log" 2>&1 < /dev/null
rc=$?
dur=$(( $(date +%s) - start ))
summary="android boot spike: exit $rc after ${dur}s; $(grep -c . "$log") log lines; last: $(grep -v '^\s*$' "$log" | tail -1 | cut -c1-160)"
echo "$summary"
if [ -n "${CALLBACK_URL:-}" ]; then
	body=$(python3 -I -c 'import json,sys,uuid; print(json.dumps({"uuid":str(uuid.uuid4()),"type":"notification","label":"android-boot","text":sys.argv[1]}))' "$summary")
	curl -s -X POST "$CALLBACK_URL" -H 'Content-Type: application/json' -d "$body" >/dev/null || true
fi
