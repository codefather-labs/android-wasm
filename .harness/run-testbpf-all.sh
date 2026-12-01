#!/bin/bash
# Build the test_bpf kernel, then boot it (B5, journal#132).
cd ~/Documents/projects/android-wasm
bash .harness/build-testbpf.sh && bash .harness/run-testbpf.sh
