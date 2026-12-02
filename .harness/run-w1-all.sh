#!/bin/bash
# W1 (journal#276): browser run, then the node regressions, after the cheap wake() (journal#292).
cd ~/Documents/projects/android-wasm
bash .harness/run-w1-browser.sh
bash .harness/run-w1-node.sh
