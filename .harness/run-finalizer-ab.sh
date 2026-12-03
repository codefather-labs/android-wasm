#!/bin/bash
# journal#316: finalizer A/B reproducer on the rebuilt image.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
I=~/Documents/projects/android-wasm-work/android16.ext4
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"ab\",\"text\":\"$1\"}" "$CB" >/dev/null; }
note "finalizer A/B starting (load $(cut -d' ' -f1 /proc/loadavg))"
env HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 14400 node tests/android/finalizer-ab.mjs $I $P 12 10000 > $P/finalizer-ab.log 2>&1
rc=$?
note "finalizer-ab exit $rc: $(grep '"reproduced"' $P/finalizer-ab.log | sed 's/"crashes":\[[^]]*\]//g' | cut -c1-600)"
