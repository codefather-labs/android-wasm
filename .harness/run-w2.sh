#!/bin/bash
# W2 (journal#277): the AI router in headless Chrome (tests/browser/api.mjs).
cd ~/Documents/projects/android-wasm
bash .harness/clean-browser.sh
P=.harness/proofs
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
note() { [ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"w2\",\"text\":\"$1\"}" "$CB" >/dev/null; }
note "W2 API test starting (load $(cut -d' ' -f1 /proc/loadavg))"
PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH CHROME=/usr/bin/google-chrome timeout 7200 node tests/browser/api.mjs $P ~/Documents/projects/android-wasm-work/apks/org.billthefarmer.editor_198.apk > $P/w2-api.log 2>&1
note "W2 api.mjs exit $? ($(grep -E '^\[w2\] (ok|FAIL) \(' $P/w2-api.log))"
