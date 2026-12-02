#!/bin/bash
# P2 (journal#247): rebuild the preset image with the [ui] overlays, check
# them in the image, then the P2 checks (preset.mjs) and the regressions.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
I=$W/android16.ext4
A=$W/apks
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
N="env HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node"
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p2\",\"text\":\"$1\"}" "$CB" >/dev/null; }
sh tests/devices/check.sh > $P/p2-schema.log 2>&1; note "schema check exit $?"
bash scripts/build-android-image.sh 16.0.0_64only-latest $I $W --preset devices/galaxy-s26-ultra.toml > $P/p2-image-build.log 2>&1
rc=$?
{ for d in KwPresetFramework KwPresetSettings config; do /sbin/debugfs -R "ls -l /system/product/overlay/$d" $I 2>/dev/null; done; /sbin/debugfs -R "cat /system/product/overlay/config/config.xml" $I 2>/dev/null; } > $P/p2-image-overlays.log
note "image build exit $rc; $(grep -c '\.apk' $P/p2-image-overlays.log) overlay apks in the image"
[ $rc -eq 0 ] || exit 1
$N tests/android/preset.mjs $I $P > $P/p2-preset.log 2>&1; note "preset.mjs exit $? ($(grep -E '^\[preset\] (ok|FAIL) \(' $P/p2-preset.log))"
$N tests/android/touch.mjs $I $P > $P/p2-touch.log 2>&1; note "touch.mjs exit $? ($(grep -E '^\[touch\] (ok|FAIL) \(' $P/p2-touch.log))"
$N tests/android/launcher-stable.mjs $I $P > $P/p2-launcher.log 2>&1; note "launcher-stable.mjs exit $? ($(grep -E '^\[launcher\] (ok|FAIL) \(' $P/p2-launcher.log))"
$N tests/android/events.mjs $I $P/p2-events.jsonl > $P/p2-events.log 2>&1; note "events.mjs exit $? ($(grep -E '^\[events\] (ok|FAIL) \(' $P/p2-events.log))"
$N tests/android/apps.mjs $I $P $A/org.billthefarmer.editor_198.apk $A/com.dessalines.habitmaker_5801.apk $A/com.termux_1002.apk > $P/p2-apps.log 2>&1; note "apps.mjs exit $? ($(grep -E '^\[apps\] (ok|FAIL) \(' $P/p2-apps.log))"
note "P2 runs done"
