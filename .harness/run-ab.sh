#!/bin/bash
# A/B of the kwevents bridge's cost (journal#157): the image with it, then
# the one built just before it, one after the other.
cd ~/Documents/projects/android-wasm
P=.harness/proofs
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH
timeout 5400 node tests/android/boottime.mjs /home/codefather-server/Documents/projects/android-wasm-work/android16.ext4 with-kwevents >> $P/ab-boottime.jsonl 2>>$P/ab-boottime.err
timeout 5400 node tests/android/boottime.mjs /home/codefather-server/Documents/projects/android-wasm-work/android16-prev.ext4 without-kwevents >> $P/ab-boottime.jsonl 2>>$P/ab-boottime.err
curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"ab-boottime\",\"text\":\"A/B done\"}" ${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
