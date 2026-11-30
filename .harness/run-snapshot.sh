#!/bin/bash
# B6 (journal#140): tests/android/snapshot.mjs, milestones to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
HARNESS_CALLBACK=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)} PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH REUSE=${REUSE:-0} timeout 9000 node tests/android/snapshot.mjs $W/android16.ext4 $W $P 3 > $P/b6-snapshot.log 2>&1
rc=$?
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"snapshot\",\"text\":\"snapshot.mjs exit $rc\"}" ${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
