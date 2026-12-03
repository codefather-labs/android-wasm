#!/bin/bash
# Q1 (journal#361): the home-screen snapshot, now, beside the running W1.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"q1\",\"text\":\"$1\"}" "$CB" >/dev/null; }
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH
note "snapshot-save starting (load $(cut -d' ' -f1 /proc/loadavg))"
HARNESS_CALLBACK=$CB timeout 5400 node tests/android/snapshot-save.mjs $W/android16.ext4 $W > $P/q1-snapshot-save.log 2>&1; note "snapshot-save exit $?: $(grep '^\[snapsave\]' $P/q1-snapshot-save.log | cut -c1-500)"
