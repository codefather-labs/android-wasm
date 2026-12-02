#!/bin/bash
# P2 (journal#247): apps.mjs on the final image with the driver's wake fix (journal#263).
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
A=$W/apks
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/android/apps.mjs $W/android16.ext4 $P $A/org.billthefarmer.editor_198.apk $A/com.dessalines.habitmaker_5801.apk $A/com.termux_1002.apk > $P/p2-apps.log 2>&1
rc=$?
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"apps.mjs exit $rc ($(grep -E '^\[apps\] (ok|FAIL) \(' $P/p2-apps.log))\"}" "$CB" >/dev/null
