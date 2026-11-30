#!/bin/bash
# B3 (journal#130): tests/android/apps.mjs with three F-Droid APKs.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
A=$W/apks
HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 7200 node tests/android/apps.mjs $W/android16.ext4 $P \
	$A/org.billthefarmer.editor_198.apk $A/com.dessalines.habitmaker_5801.apk $A/de.markusfisch.android.binaryeye_184.apk $A/com.termux_1002.apk > $P/b3-apps.log 2>&1
rc=$?
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"apps\",\"text\":\"apps.mjs exit $rc ($(grep -E '^\[apps\] (ok|FAIL) \(' $P/b3-apps.log))\"}" $CB >/dev/null
