#!/bin/bash
# B2/B7: the event-driven tests/android/touch.mjs on Android 16.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/touch.mjs $W/android16.ext4 $P > $P/b7-touch.log 2>&1
rc=$?
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"touch\",\"text\":\"touch.mjs exit $rc ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/b7-touch.log))\"}" $CB >/dev/null
