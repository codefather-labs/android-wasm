#!/bin/bash
# B7 (journal#148): events.mjs, then the event-driven touch.mjs, one after
# the other on Android 16; each exit goes to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
N=$HOME/.nvm/versions/node/v26.13.1/bin
note() { curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"$1\",\"text\":\"$2\"}" $CB >/dev/null; }
HARNESS_CALLBACK=$CB PATH=$N:$PATH timeout 5400 node tests/android/events.mjs $W/android16.ext4 $P/b7-events.jsonl > $P/b7-events.log 2>&1
note events "events.mjs exit $? ($(grep -E '^\[events\] (ok|FAIL) \(' $P/b7-events.log))"
PATH=$N:$PATH timeout 5400 node tests/android/touch.mjs $W/android16.ext4 $P > $P/b7-touch.log 2>&1
note touch "touch.mjs exit $? ($(grep -E '^\[touch\] (ok|FAIL)' $P/b7-touch.log | tail -1))"
