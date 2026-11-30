#!/bin/bash
# The touch rerun (journal#183), then the B3 rerun (journal#182), in turn.
cd ~/Documents/projects/android-wasm
bash .harness/run-touch.sh
bash .harness/run-apps.sh
