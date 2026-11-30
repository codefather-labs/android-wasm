#!/bin/bash
# B7 (journal#148): tests/android/events.mjs alone, milestones to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/events.mjs $W/android16.ext4 $P/b7-events.jsonl > $P/b7-events.log 2>&1
rc=$?
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"events\",\"text\":\"events.mjs exit $rc\"}" $CB
