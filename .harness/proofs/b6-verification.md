Verifies journal#170 (B6, journal#140): tests/android/snapshot.mjs passed 16/16.
Run: .harness/run-snapshot.sh with REUSE=1, 2026-11-30 about 18:00, exit 0. Proofs commit d8ff09c.
Android 16 at 1440x3120 density 600, 3 restores of home.kwsnap in a row, quiet host.
Log .harness/proofs/b6-snapshot.log; frames b6-saved.png and b6-restore1.png.

Against journal#140's protocol:
(1) Start to a frame with icons after restore: 8.6 s, 6.3 s, 6.5 s. Cold boot: 506-572 s to the home frame on the same host (journal#164, journal#167).
(2) The frame right after each restore shows the home screen with its hotseat icons.
(3) Touch (swipe up, tap Settings) opens Settings in all 3 restores. am start -W Settings: Status ok in 18.8, 21.0, 22.5 s.
(4) netd (256) and system_server (421) alive after each restore; 0 bpf_jit warnings in dmesg.
(5) Snapshot 1741 MiB: too large for a browser download as it is.
(6) 3 of 3 restores reach a usable home screen.

Not covered: the browser; the save phase was not rerun in this pass (proved by journal#168: 1741 MiB, 520 s after a cold start).
Side observation: right after a restore the launcher spends 10-14 s per touch event.
