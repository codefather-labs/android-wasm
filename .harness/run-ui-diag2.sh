#!/bin/bash
# P2 (journal#254): the UI values and the uiautomator failure on the preset image.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/ui-diag2.mjs ~/Documents/projects/android-wasm-work/android16.ext4 > $P/p2-ui-diag2.log 2>&1
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"ui diagnosis 2 done ($(wc -l < $P/p2-ui-diag2.log) lines)\"}" "$CB" >/dev/null
