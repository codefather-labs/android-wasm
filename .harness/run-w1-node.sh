#!/bin/bash
# W1 (journal#276) item 7: node regressions after the device.mjs refactor.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
I=$W/android16.ext4
A=$W/apks
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
N="env HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node"
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"w1\",\"text\":\"$1\"}" "$CB" >/dev/null; }
$N tests/android/preset.mjs $I $P > $P/w1-node-preset.log 2>&1; note "node preset.mjs exit $? ($(grep -E '^\[preset\] (ok|FAIL) \(' $P/w1-node-preset.log))"
$N tests/android/touch.mjs $I $P > $P/w1-node-touch.log 2>&1; note "node touch.mjs exit $? ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/w1-node-touch.log))"
$N tests/android/events.mjs $I $P/w1-node-events.jsonl > $P/w1-node-events.log 2>&1; note "node events.mjs exit $? ($(grep -E '^\[events\] (ok|FAIL) \(' $P/w1-node-events.log))"
$N tests/android/apps.mjs $I $P $A/org.billthefarmer.editor_198.apk $A/com.dessalines.habitmaker_5801.apk $A/com.termux_1002.apk > $P/w1-node-apps.log 2>&1; note "node apps.mjs exit $? ($(grep -E '^\[apps\] (ok|FAIL) \(' $P/w1-node-apps.log))"
note "W1 node regressions done"
