#!/bin/bash
# The end of the queue: node touch (journal#301) and events (journal#302) reruns.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
bash .harness/run-w1-touch.sh
cp $P/w1-node-events.log $P/w1-node-events-run2.log 2>/dev/null
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/events.mjs ~/Documents/projects/android-wasm-work/android16.ext4 $P/w1-node-events.jsonl > $P/w1-node-events.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"w1\",\"text\":\"node events.mjs rerun exit $rc ($(grep -E '^\[events\] (ok|FAIL) \(' $P/w1-node-events.log))\"}" "$CB" >/dev/null
