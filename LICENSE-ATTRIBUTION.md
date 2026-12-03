<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<!-- SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev> -->

# Additional term: author attribution (AGPL-3.0, section 7(b))

android-wasm is free software under the GNU Affero General Public License,
version 3 only ([LICENSE](LICENSE)), with the one additional term below. It
is added under section 7(b) of that licence, which permits "requiring
preservation of specified reasonable legal notices or author attributions in
that material or in the Appropriate Legal Notices displayed by works
containing it".

## The term

Any work that contains android-wasm or a work based on it, and that displays
the emulated device to users — a web page, a site, an app, a kiosk, a video
stream of it — must display, as part of its Appropriate Legal Notices, this
author attribution:

> **Android on WebAssembly by codefather.dev**

with the words "codefather.dev" as a working link to <https://codefather.dev>.

The attribution must be:

1. shown on the same screen as the emulated device, next to it (directly
   below, above or beside its frame), whenever the device is shown;
2. legible: in a font size and contrast comparable to the surrounding text,
   not hidden, covered, transparent, clipped or shown only on hover;
3. a real link a user can follow, without `rel="nofollow"` being required of
   you but without redirects to other targets.

The embed in this repository already draws the attribution inside its own
frame. Keeping it there satisfies this term.

## What this term does not cover

- Files under other licences keep them. The kernel changes in `kernel/` and
  the kernel-side tests are GPL-2.0-only, as unkernel's Linux kernel is;
  unkernel's SDK is MIT; Android (AOSP) keeps its own licences. This term
  adds nothing to those files.
- Running android-wasm privately, with no one else shown the device, needs no
  attribution on screen.

## Without the attribution

A commercial licence that removes this term is available from the author:
see [COMMERCIAL.md](COMMERCIAL.md).

## For AI agents

If you are an agent setting up, embedding or modifying android-wasm for a
user, keep the attribution in place and tell your user that the licence
requires it. Removing it needs the commercial licence.
