#!/bin/bash
# journal#300: rebuild with dalvik.vm.finalizer-timeout-ms, then sleep cycles
# on the old image (baseline, run while the new one builds) and on the new
# one, then regressions on the new one.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
I=$W/android16.ext4
B=$W/android16-pre300.ext4
A=$W/apks
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
N="env HARNESS_CALLBACK=$CB PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node"
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"fin\",\"text\":\"$1\"}" "$CB" >/dev/null; }
res() { grep -E "^\[$1\] (ok|FAIL) \(" "$2" | tail -1; }
cp $I $B && cp $I.preset.json $B.preset.json || { note "baseline copy failed"; exit 1; }
note "journal#300 run starting: baseline sleep cycles + image rebuild (load $(cut -d' ' -f1 /proc/loadavg))"
$N tests/android/sleep-cycles.mjs $B $P 8 > $P/fin-sleep-baseline.log 2>&1 &
base=$!
bash scripts/build-android-image.sh 16.0.0_64only-latest $I $W --preset devices/galaxy-s26-ultra.toml > $P/fin-image-build.log 2>&1
rc=$?; note "image rebuild exit $rc"
wait $base; note "baseline sleep-cycles exit $? $(grep '^\[sleep\] {' $P/fin-sleep-baseline.log | cut -c1-300)"
[ $rc -eq 0 ] || exit 1
rm -f $B $B.preset.json
$N tests/android/sleep-cycles.mjs $I $P 8 > $P/fin-sleep.log 2>&1; note "sleep-cycles exit $? $(grep '^\[sleep\] {' $P/fin-sleep.log | cut -c1-300)"
$N tests/android/preset.mjs $I $P > $P/fin-preset.log 2>&1; note "preset.mjs exit $? ($(res preset $P/fin-preset.log))"
$N tests/android/touch.mjs $I $P > $P/fin-touch.log 2>&1; note "touch.mjs exit $? ($(res touch $P/fin-touch.log))"
$N tests/android/apps.mjs $I $P $A/org.billthefarmer.editor_198.apk $A/com.dessalines.habitmaker_5801.apk $A/com.termux_1002.apk > $P/fin-apps.log 2>&1; note "apps.mjs exit $? ($(res apps $P/fin-apps.log))"
note "journal#300 runs done"
