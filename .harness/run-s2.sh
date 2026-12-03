#!/bin/bash
# S2 (journal#337): the embed's checks, then W1 and W2 regressions with Start pressed.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"s2\",\"text\":\"$1\"}" "$CB" >/dev/null; }
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH CHROME=/usr/bin/google-chrome
bash .harness/clean-browser.sh
timeout 900 node tests/browser/embed.mjs $P > $P/s2-embed.log 2>&1; note "embed.mjs exit $? ($(grep -E '^\[embed\] (ok|FAIL) \(' $P/s2-embed.log))"
bash .harness/clean-browser.sh
timeout 7200 node tests/browser/boot.mjs $P > $P/s2-w1-browser.log 2>&1; note "W1 boot.mjs exit $? ($(grep -E '^\[w1\] (ok|FAIL) \(' $P/s2-w1-browser.log))"
bash .harness/clean-browser.sh
timeout 7200 node tests/browser/api.mjs $P ~/Documents/projects/android-wasm-work/apks/org.billthefarmer.editor_198.apk > $P/s2-w2-api.log 2>&1; note "W2 api.mjs exit $? ($(grep -E '^\[w2\] (ok|FAIL) \(' $P/s2-w2-api.log))"
bash .harness/clean-browser.sh
note "S2 runs done"
