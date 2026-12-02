#!/bin/bash
# W1 (journal#276): the preset image boots in headless Chrome (tests/browser/boot.mjs).
cd ~/Documents/projects/android-wasm
bash .harness/clean-browser.sh
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"w1\",\"text\":\"$1\"}" "$CB" >/dev/null; }
note "browser boot test starting (load $(cut -d' ' -f1 /proc/loadavg))"
PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH CHROME=/usr/bin/google-chrome timeout 7200 node tests/browser/boot.mjs $P > $P/w1-browser.log 2>&1
note "browser boot.mjs exit $? ($(grep -E '^\[w1\] (ok|FAIL) \(' $P/w1-browser.log)) $(grep -m1 'measured' $P/w1-browser.log | cut -c1-200)"
