#!/bin/bash
# E1/E2 (journal#385, #386): the 8bit boot and its home-screen snapshot, in node.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat .harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"e2\",\"text\":\"$1\"}" "$CB" >/dev/null; }
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH
(while sleep 30; do echo "$(date +%T) $(df --output=avail -B1M / | tail -1) MiB free"; done) > $P/e2-df.log 2>&1 & DF=$!
note "8bit snapshot-save starting (load $(cut -d' ' -f1 /proc/loadavg))"
MODE=8bit HARNESS_CALLBACK=$CB timeout 5400 node tests/android/snapshot-save.mjs $W/android16.ext4 $W > $P/e2-snapshot-save-8bit.log 2>&1; rc=$?
kill $DF
note "8bit snapshot-save exit $rc: $(grep '^\[snapsave\]' $P/e2-snapshot-save-8bit.log | cut -c1-600)"
