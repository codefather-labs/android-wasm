#!/bin/bash
# B4 (journal#131): tests/android/beta.sh on Android 16, exit to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH bash tests/android/beta.sh $W/android16.ext4 $P 5 30 > $P/b4-run.out 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"beta\",\"text\":\"beta.sh exit $rc ($(tail -1 $P/b4-run.out))\"}" "$CB" >/dev/null
