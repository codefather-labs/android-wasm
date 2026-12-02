#!/bin/bash
# Report the P2 touch run (its runner was stopped), then the overlay diagnosis.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"touch.mjs done ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/p2-touch.log))\"}" "$CB" >/dev/null
bash .harness/run-overlay-diag.sh
