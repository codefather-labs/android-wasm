#!/bin/bash
# P1 (journal#220): rebuild the preset image with the dlkm fix (journal#234),
# check the vendor_dlkm build.prop, then preset.mjs and touch.mjs on it.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
W=~/Documents/projects/android-wasm-work
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"p1\",\"text\":\"$1\"}" "$CB" >/dev/null; }
cp $P/p1-preset.log $P/p1-preset-run2.log
bash scripts/build-android-image.sh 16.0.0_64only-latest $W/android16.ext4 $W --preset devices/galaxy-s26-ultra.toml > $P/p1-image-build2.log 2>&1
rc=$?
/sbin/debugfs -R "cat /vendor/vendor_dlkm/etc/build.prop" $W/android16.ext4 2>/dev/null | grep -E '^ro\.(product\.)?vendor_dlkm\.' > $P/p1-dlkm-prop.log
note "image rebuild exit $rc; vendor_dlkm: $(grep -c samsung $P/p1-dlkm-prop.log) samsung lines"
[ $rc -eq 0 ] || exit 1
bash .harness/run-preset.sh
bash .harness/run-touch-p1.sh
