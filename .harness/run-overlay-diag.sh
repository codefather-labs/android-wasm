#!/bin/bash
# P2 (journal#247): diagnose the framework overlay on the preset image.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/overlay-diag.mjs ~/Documents/projects/android-wasm-work/android16.ext4 > $P/p2-overlay-diag.log 2>&1
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"overlay diagnosis done ($(wc -l < $P/p2-overlay-diag.log) lines)\"}" "$CB" >/dev/null
