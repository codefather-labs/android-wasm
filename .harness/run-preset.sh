#!/bin/bash
# P1 (journal#220): tests/android/preset.mjs alone on the preset image.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/preset.mjs ~/Documents/projects/android-wasm-work/android16.ext4 $P > $P/p1-preset.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p1\",\"text\":\"preset.mjs rerun exit $rc ($(grep -E '^\[preset\] (ok|FAIL) \(' $P/p1-preset.log))\"}" "$CB" >/dev/null
