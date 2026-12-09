#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
# Builds kwble.apk with the Android SDK (platforms/android-37.0, build-tools 36.0.0) and a JDK.
# Output: vendor/build/apps/kwble.apk (signed with a throwaway key made here).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
sdk=${ANDROID_SDK:-$HOME/Android/Sdk}
bt=$sdk/build-tools/36.0.0
jar=$sdk/platforms/android-37.0/android.jar
out=$root/vendor/build/apps/kwble
rm -rf "$out"; mkdir -p "$out/classes" "$out/dex"
javac -source 11 -target 11 -nowarn -classpath "$jar" -d "$out/classes" $(find "$here/src" -name '*.java') 2>&1 | grep -v 'warning' || true
"$bt/d8" --min-api 31 --lib "$jar" --output "$out/dex" $(find "$out/classes" -name '*.class')
"$bt/aapt2" link -o "$out/unsigned.apk" -I "$jar" --manifest "$here/AndroidManifest.xml"
(cd "$out/dex" && zip -q "$out/unsigned.apk" classes.dex)
"$bt/zipalign" -f 4 "$out/unsigned.apk" "$out/aligned.apk"
[ -f "$out/../kwble.jks" ] || keytool -genkeypair -keystore "$out/../kwble.jks" -storepass kwbletest -keypass kwbletest -alias kwble -keyalg RSA -keysize 2048 -validity 3650 -dname CN=kwble >/dev/null 2>&1
"$bt/apksigner" sign --ks "$out/../kwble.jks" --ks-pass pass:kwbletest --out "$out/../kwble.apk" "$out/aligned.apk"
ls -la "$out/../kwble.apk"
