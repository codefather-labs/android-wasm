#!/bin/bash
# P1 (journal#220): touch.mjs alone on the preset image, with the dump diagnostics.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/touch.mjs ~/Documents/projects/android-wasm-work/android16.ext4 $P > $P/p1-touch2.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p1\",\"text\":\"touch.mjs rerun exit $rc ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/p1-touch2.log))\"}" "$CB" >/dev/null
