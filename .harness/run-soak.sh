#!/bin/bash
# B4 (journal#131): the 30-minute monkey soak alone (tests/android/soak.mjs).
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/soak.mjs $W/android16.ext4 $P 30 > $P/b4-soak.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"soak\",\"text\":\"soak.mjs exit $rc\"}" "$CB" >/dev/null
