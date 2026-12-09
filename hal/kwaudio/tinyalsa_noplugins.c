// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
//
// tinyalsa v2.0.0 built without plugins (TINYALSA_USES_PLUGINS undefined) still
// calls snd_utils_close_dev_node() from pcm_close() (src/pcm.c:978), outside
// the #ifdef that guards every other plugin call. Without plugins the node is
// always NULL, so closing it is nothing; this stands in for snd_card_plugin.c,
// which would read plugin configuration we do not use.
struct snd_node;
void snd_utils_close_dev_node(struct snd_node *node) { (void)node; }
