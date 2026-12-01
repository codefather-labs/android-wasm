#!/bin/bash
# T-JIT-2 / B5: tests/bpf/browser-jit.mjs in headless Chrome, exit to the harness.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
CHROME=/usr/bin/google-chrome PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 5400 node tests/bpf/browser-jit.mjs ~/Documents/projects/unkernel 2 300 > $P/b5-browser-jit.log 2>&1
rc=$?
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"browser-jit\",\"text\":\"browser-jit.mjs exit $rc ($(tail -1 $P/b5-browser-jit.log))\"}" "$CB" >/dev/null
