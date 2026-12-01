#!/bin/bash
# B5 / T-JIT-1: boot the test kernel (CONFIG_TEST_BPF=y) on the base initramfs
# with the JIT on (bpf_jit_enable is 1 by default here) and keep the console
# until test_bpf prints its summaries. Log: .harness/proofs/b5-testbpf.log.
cd ~/Documents/projects/unkernel
P=~/Documents/projects/android-wasm/.harness/proofs
K=vendor/build/testbpf/kernel/vmlinux32.wasm
( sleep 3500 ) | PATH=$HOME/.nvm/versions/node/v26.13.1/bin:$PATH timeout 3600 node js/cli.ts --kernel $K --distro none --append "console=hvc0" > $P/b5-testbpf.log 2>&1 &
pid=$!
until grep -qE "test_bpf: Summary:.*FAILED|test_bpf: test_skb_segment: Summary|Kernel panic" $P/b5-testbpf.log 2>/dev/null && sleep 30 || ! kill -0 $pid 2>/dev/null; do sleep 10; done
sleep 20
kill $pid 2>/dev/null
CB=${HARNESS_CALLBACK:-$(cat ~/Documents/projects/android-wasm/.harness/callback.local 2>/dev/null)}
[ -n "$CB" ] && curl -s -X POST -H 'Content-Type: application/json' -d "{\"uuid\":\"$(cat /proc/sys/kernel/random/uuid)\",\"type\":\"notification\",\"label\":\"testbpf\",\"text\":\"$(grep -h 'test_bpf: Summary\|test_skb_segment: Summary' $P/b5-testbpf.log | tr -d '\r\"' | tr '\n' ' ' | cut -c1-300)\"}" "$CB" >/dev/null
