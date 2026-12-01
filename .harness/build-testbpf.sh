#!/bin/bash
# B5 (journal#132): a test kernel with CONFIG_TEST_BPF=y, built beside the
# production kernel (its own KOUT, base and distro outputs), then booted to
# print test_bpf's results. Log: .harness/proofs/b5-testbpf-build.log.
cd ~/Documents/projects/unkernel
export PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$HOME/.local/opt/zig-x86_64-linux-0.16.0:/usr/lib/llvm-21/bin:$PATH JOBS=14
T=$PWD/vendor/build/testbpf   # absolute: make runs with -C on the kernel tree
mkdir -p $T/base $T/distro
UNKERNEL_ANDROID=1 UNKERNEL_EXTRA_CONFIG=$HOME/Documents/projects/android-wasm/kernel/test-bpf.config \
KOUT=$T/kernel KW_BASE_OUT=$T/base KW_DISTRO_OUT=$T/distro \
	kernel/build.sh kernel > ~/Documents/projects/android-wasm/.harness/proofs/b5-testbpf-build.log 2>&1
rc=$?
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"build-testbpf\",\"text\":\"test kernel build exit $rc\"}" "$CB" >/dev/null
