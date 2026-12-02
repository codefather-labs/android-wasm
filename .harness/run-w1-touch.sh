#!/bin/bash
# W1 (journal#276) item 7: node touch.mjs with the one-dump fix (journal#281).
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
cp $P/w1-node-touch.log $P/w1-node-touch-run1.log 2>/dev/null
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/touch.mjs ~/Documents/projects/android-wasm-work/android16.ext4 $P > $P/w1-node-touch.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"w1\",\"text\":\"node touch.mjs rerun exit $rc ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/w1-node-touch.log))\"}" "$CB" >/dev/null
