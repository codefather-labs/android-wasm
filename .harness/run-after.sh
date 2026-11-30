#!/bin/bash
# Run a runner script once the process PID ($1) has exited: run-after.sh PID SCRIPT
cd ~/Documents/projects/android-wasm
while kill -0 "$1" 2>/dev/null; do sleep 10; done
sleep 5
bash "$2"
