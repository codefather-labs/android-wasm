#!/bin/bash
cd ~/Documents/projects/android-wasm
PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 3600 node tests/android/park-diag.mjs ~/Documents/projects/android-wasm-work/android16.ext4 > .harness/proofs/b6-park-diag.log 2>&1
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"park-diag\",\"text\":\"park diag done\"}" ${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
