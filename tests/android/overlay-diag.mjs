#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// P2 diagnosis (journal#247): why a preset overlay is not enabled.
//   node tests/android/overlay-diag.mjs IMAGE.ext4 [PACKAGE...]
// One cold boot; prints `cmd overlay dump` for each package, the overlay
// list, and what idmap2d / OverlayManager logged about the overlays, then
// the battery state (for the stay-on decision, journal#245).
import { bootAndroid } from "../../scripts/lib/android-vm.mjs";

const [image, ...pkgs] = process.argv.slice(2);
const list = pkgs.length ? pkgs : ["dev.codefather.androidwasm.preset.framework", "dev.codefather.androidwasm.preset.settings"];
const a = await bootAndroid({ image });
try {
	await a.waitBoot();
	for (const p of list) console.log(`== cmd overlay dump ${p}\n${await a.sh0(a.androidCmd(`cmd overlay dump ${p}`))}`);
	console.log(`== cmd overlay list\n${await a.sh0(a.androidCmd("cmd overlay list"))}`);
	console.log(`== logcat idmap2 / overlay\n${await a.sh0("logcat -d | grep -iE 'idmap|OverlayManager|overlay.*(fail|error|refus|polic)|KwPreset|preset\\.framework' | head -80")}`);
	console.log(`== ls /data/resource-cache\n${await a.sh0("ls -l /data/resource-cache/ 2>&1 | head -20")}`);
	console.log(`== dumpsys battery\n${await a.sh0("dumpsys battery")}`);
} catch (e) {
	console.log(`[diag] error: ${e}`);
}
a.stop();
process.exit(0);
