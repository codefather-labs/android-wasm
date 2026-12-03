#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Why does a task not park for a snapshot (journal#156)? Boots to the
// launcher, then for the provisioning app (or PKG): its threads' states,
// wait channels and CPU time, twice 20 s apart, and a park cycle requested
// from inside the guest through /proc/kwpark with its result.
//   node tests/android/park-diag.mjs IMAGE.ext4 [PKG=com.android.provision]
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, pkg = "com.android.provision"] = process.argv.slice(2);
const a = await bootAndroid({ image, events: false });
try {
	await a.waitBoot();
	await a.sh("input keyevent KEYCODE_HOME");
	await a.until("logcat -d | grep -c 'Displayed com.android.launcher3'", (o) => /^[1-9]/m.test(o), { what: "launcher" });
	const probe = `p=$(pidof ${pkg}); echo PID=$p; ` +
		"for t in /proc/$p/task/*; do echo \"$(cat $t/comm) $(cut -d' ' -f3,14,15,39 $t/stat) wchan=$(cat $t/wchan)\"; done; " +
		"cat /proc/$p/status | grep -E 'State|voluntary'";
	console.log("[park] first look\n" + await a.sh0(probe));
	await new Promise((r) => setTimeout(r, 20000));
	console.log("[park] 20 s later\n" + await a.sh0(probe));
	console.log("[park] logcat of the app\n" + await a.sh0(`logcat -d --pid=$(pidof ${pkg}) | tail -25`));
	console.log("[park] dumpsys activity for it\n" + await a.sh0(`dumpsys activity processes ${pkg} | head -30`));
	// Android's app freezer (cgroup v2 cgroup.freeze) freezes cached apps;
	// a frozen task cannot reach the park point (journal#160).
	const frozen = `p=$(pidof ${pkg}); c=$(grep '^0::' /proc/$p/cgroup | cut -d: -f3); echo cgroup=$c; cat /sys/fs/cgroup$c/cgroup.events 2>&1; cat /sys/fs/cgroup$c/cgroup.freeze 2>&1`;
	console.log("[park] freezer state\n" + await a.sh0(frozen));
	await a.sh0("echo 1 > /proc/kwpark; sleep 10");
	console.log("[park] /proc/kwpark after a cycle (frozen)\n" + await a.sh0("cat /proc/kwpark"));
	console.log("[park] am unfreeze\n" + await a.sh0(`am unfreeze --sticky ${pkg} 2>&1; sleep 3`));
	// Every frozen app, as android-vm.mjs save() does, then the blocker's details.
	console.log("[park] thaw all\n" + await a.sh0("for e in /sys/fs/cgroup/*/uid_*/pid_*/cgroup.events; do " +
		"grep -q '^frozen 1' $e || continue; p=${e%/cgroup.events}; p=${p##*/pid_}; " +
		"echo thaw $p $(cat /proc/$p/cmdline | tr '\\0' ' '); am unfreeze --sticky $p >/dev/null 2>&1; done; sleep 5", 900));
	await a.sh0("echo 1 > /proc/kwpark; sleep 10");
	const k = await a.sh0("cat /proc/kwpark");
	console.log("[park] /proc/kwpark after thawing all\n" + k);
	const bp = k.match(/blocker \S+\[(\d+)\]/)?.[1];
	if (bp) console.log(`[park] blocker ${bp}\n` + await a.sh0(`cat /proc/${bp}/cmdline | tr '\\0' ' '; echo; cat /proc/${bp}/cgroup; ` +
		`c=$(grep '^0::' /proc/${bp}/cgroup | cut -d: -f3); for d in /sys/fs/cgroup$c /sys/fs/cgroup\${c%/*}; do echo $d; cat $d/cgroup.events $d/cgroup.freeze 2>&1; done; ` +
		`grep -E 'State|SigBlk|SigPnd|ShdPnd' /proc/${bp}/status; for t in /proc/${bp}/task/*; do echo "$(cat $t/comm) $(cut -d' ' -f3 $t/stat)"; done | sort | uniq -c | sort -rn | head`));
	console.log("[park] freezer state after unfreeze\n" + await a.sh0(frozen));
	await a.sh0("echo 1 > /proc/kwpark; sleep 10");
	console.log("[park] /proc/kwpark after a cycle (thawed)\n" + await a.sh0("cat /proc/kwpark"));
} catch (e) {
	console.log("[park] error " + e);
}
a.stop();
process.exit(0);
