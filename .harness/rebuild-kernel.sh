#!/bin/bash
# Rebuild unkernel with the android-wasm patches (UNKERNEL_ANDROID=1), log to
# .harness/build-kernel.log, and post the result to the harness callback.
cd ~/Documents/projects/unkernel
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$HOME/.local/opt/zig-x86_64-linux-0.16.0:/usr/lib/llvm-21/bin:$PATH JOBS=14 UNKERNEL_ANDROID=1
./setup.sh > ~/Documents/projects/android-wasm/.harness/build-kernel.log 2>&1; rc=$?
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"build-kernel\",\"text\":\"setup.sh exit $rc\"}" ${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
