#!/bin/bash
# B1 (journal#128): tests/android/launcher-stable.mjs on Android 16, exit to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/launcher-stable.mjs $W/android16.ext4 $P > $P/b1-launcher.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"launcher\",\"text\":\"launcher-stable.mjs exit $rc ($(grep -E '^\[launcher\] (ok|FAIL) \(' $P/b1-launcher.log))\"}" "$CB" >/dev/null
