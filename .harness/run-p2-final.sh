#!/bin/bash
# P2 (journal#247): rebuild with the light default (journal#259), then the
# preset checks and events (the driver's wake-while-waiting, journal#263).
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
I=$W/android16.ext4
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
N="env HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node"
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"$1\"}" "$CB" >/dev/null; }
cp $P/p2-preset.log $P/p2-preset-run3.log; cp $P/p2-events.log $P/p2-events-run1.log
bash scripts/build-android-image.sh 16.0.0_64only-latest $I $W --preset devices/galaxy-s26-ultra.toml > $P/p2-image-build-final.log 2>&1
rc=$?; note "image rebuild exit $rc"; [ $rc -eq 0 ] || exit 1
$N tests/android/preset.mjs $I $P > $P/p2-preset.log 2>&1; note "preset.mjs exit $? ($(grep -E '^\[preset\] (ok|FAIL) \(' $P/p2-preset.log))"
$N tests/android/events.mjs $I $P/p2-events.jsonl > $P/p2-events.log 2>&1; note "events.mjs exit $? ($(grep -E '^\[events\] (ok|FAIL) \(' $P/p2-events.log))"
note "P2 final runs done"
