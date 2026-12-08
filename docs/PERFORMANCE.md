# Emulator speed

Android runs on unkernel's arm64 emulator, kwemu, compiled to WebAssembly.
kwemu interprets a block of arm64 code until the block has run 2^17
instructions, then compiles it to WebAssembly (its JIT). Android's start-up
and an app's first open are mostly code that never gets that warm, so most
of the time goes to the interpreter, and in it every floating-point and
SIMD instruction is decoded again each time it runs. A profile of two app
opens (journal#413) put only about 4% of the time in compiled code.

## How it is measured

`tests/android/speed.mjs IMAGE OUT [LABEL]` runs the same procedure on any
unkernel build (`UNKERNEL` selects the checkout): a cold boot to
`sys.boot_completed` and to the launcher, a minute's settle, then three cold
opens each of Settings and Gallery. It writes `OUT/speed-LABEL.json` and the
guest console. Under `node --cpu-prof`, `tests/android/cpuprof-slice.mjs`
cuts the profile to the app opens. Two builds are compared only on the same
host in one sitting, in alternating order, with the host load noted: on a
shared host one build's runs differ by 15-20% at boot.

## Upstream unkernel (journal#571-#597)

Moving from unkernel df6d726 to 7bd38d8 (JIT chaining, wider floating-point
and SIMD coverage in the JIT, a larger translation cache) measured, over two
pairs of runs:

| | 7bd38d8 | df6d726 | change |
|---|---|---|---|
| cold boot to `boot_completed` | 608 s | 753 s | -19% |
| cold boot to the launcher | 738 s | 929 s | -20.5% |
| Settings, cold open (6 opens) | 28.3 s | 34.1 s | -17% |
| Gallery, cold open (6 opens) | 27.2 s | 27.0 s | no change |

On android-wasm.dev, the GPU quick start went from 287 s to 227 s. The CPU
quick start stayed at 64 s: it is bound by downloading the 367 MB snapshot.

Carrying android-wasm's patches over needed three fixes, now in this repo:
top-byte-ignore also in upstream's new interpreter fast paths (patch 0001),
`# CONFIG_BPF_CGDEV_ONLY is not set` in `kernel/kw_android.config` (upstream's
SMP config turns it on, and Android needs the full `bpf()`), and the eBPF
JIT (`kernel/patches/linux/0005`) reading `kw_host_jit_compile`'s result as
the contract says: below 0 is a failure, above 0 is installed with a cost
hint. Without that last one, netd aborted and Android restarted forever.

## The JIT's threshold (journal#605)

kwemu compiles a block after 2^17 retired instructions
(`-Dkwemu-jit-threshold`); its host may double that when compiles are slow.
Two runs each, in rotating order:

| threshold | boot | launcher | Settings | Gallery | modules compiled |
|---|---|---|---|---|---|
| 2^16 | 694 s | 866 s | 31.4 s | 26.4 s | ~66,000 |
| 2^17 (shipped) | 664 s | 859 s | 24.1 s | 20.3 s | ~23,600 |
| 2^18 | 508 s | 676 s | 24.3 s | 20.0 s | ~11,400 |

Compiling sooner costs more than it saves. 2^18 halves compiling and speeds
a cold boot up, but leaves app opens as they are; visitors start from
snapshots, so it was not adopted.

## Where the interpreter's time goes (journal#608)

kwemu's statistics build, over a cold boot and the app opens: 74% of the
instructions run as compiled code; of the 26% interpreted, almost all are
in blocks still counting towards the threshold. The `generic` operations,
re-decoded on every run (floating point and SIMD among them), are 0.9% of
all instructions, so pre-decoding them could save about 5% at most. It was
not done.

Numbers here are only ever measured ones, with the host load noted.
