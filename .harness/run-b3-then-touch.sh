#!/bin/bash
# B3 (journal#130), then the touch rerun (journal#181), one after the other.
cd ~/Documents/projects/android-wasm
bash .harness/run-apps.sh
bash .harness/run-touch.sh
