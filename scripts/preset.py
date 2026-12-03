#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
"""Device presets (devices/*.toml) for the Android image, per spec journal#218.

  preset.py validate PRESET.toml SCHEMA.json > preset.json
      Read the TOML, check it against the JSON Schema, print it as JSON.
      Exits 2 with the failing field named when it is invalid.
  preset.py apply ROOT preset.json OUT.preset.json     (as root: edits ROOT)
      Write the preset's device identity into the image root's build.prop
      files, in place (owners, modes and xattrs kept), and write
      OUT.preset.json: the preset, the image's own version and whether the
      two differ.
  preset.py overlays preset.json OUTDIR
      Write the sources of the static overlays for the preset's [ui]
      (spec journal#246) into OUTDIR, for the builder to compile; prints
      their names.

The device's metadata is the phone's, exactly ([build.metadata]: the
fingerprints, build ids, dates, type, tags, security patch; spec journal#228).
Only the functional version (ro.build.version.release, sdk and their kin)
stays the image's: a version the system does not have breaks apps that read
SDK_INT. ro.board.platform is never
set: HAL lookups by platform name would go looking for the real SoC's vendor
modules, which this AOSP system does not have (journal#219).
"""
import json
import os
import re
import sys

# The partitions' build.prop files in the redroid-based image: each carries
# its own ro.product.<partition>.* identity, from which init derives
# ro.product.{brand,device,manufacturer,model,name}. /product and
# /system_ext are symlinks into /system; /odm is a directory of its own
# beside /vendor/odm. The dlkm partitions have their own files under /vendor
# (/vendor_dlkm/etc -> /vendor/vendor_dlkm/etc), which init reads after
# /vendor/build.prop: their ro.<dlkm>.build.* must be written there, or the
# image's own values win (journal#234).
PARTS = [
    ("system", "system/build.prop"),
    ("vendor", "vendor/build.prop"),
    ("product", "system/product/etc/build.prop"),
    ("system_ext", "system/system_ext/etc/build.prop"),
    ("odm", "vendor/odm/etc/build.prop"),
    ("odm", "odm/etc/build.prop"),
    ("vendor_dlkm", "vendor/vendor_dlkm/etc/build.prop"),
    ("odm_dlkm", "vendor/odm_dlkm/etc/build.prop"),
]


def validate(toml_path, schema_path):
    import tomllib
    import jsonschema
    with open(toml_path, "rb") as f:
        preset = tomllib.load(f)
    with open(schema_path) as f:
        schema = json.load(f)
    errors = sorted(jsonschema.Draft202012Validator(schema).iter_errors(preset), key=lambda e: list(e.path))
    if errors:
        for e in errors:
            field = ".".join(str(p) for p in e.path) or "(top level)"
            print(f"preset {toml_path}: {field}: {e.message}", file=sys.stderr)
        sys.exit(2)
    json.dump(preset, sys.stdout, indent=1)
    print()


def through_link(root, rel):
    """Whether any component of ROOT/REL is a symlink (checked without following one)."""
    at = root
    for part in rel.split("/"):
        at = os.path.join(at, part)
        if os.path.islink(at):
            return True
        if not os.path.exists(at):
            return False
    return False


def read_props(path):
    props = {}
    with open(path) as f:
        for line in f:
            m = re.match(r"^([^#=\s][^=]*)=(.*)$", line.rstrip("\n"))
            if m:
                props[m.group(1)] = m.group(2)
    return props


def set_props(path, values):
    """Set key=value in a build.prop in place: replace a key's line, or append."""
    with open(path, "r+") as f:
        lines = f.read().split("\n")
        if lines and lines[-1] == "":
            lines.pop()
        seen = set()
        for i, line in enumerate(lines):
            key = line.split("=", 1)[0]
            if "=" in line and not line.startswith("#") and key in values:
                lines[i] = f"{key}={values[key]}"
                seen.add(key)
        lines += [f"{k}={v}" for k, v in values.items() if k not in seen]
        f.seek(0)
        f.write("\n".join(lines) + "\n")
        f.truncate()


def apply(root, preset_json, out_json):
    with open(preset_json) as f:
        p = json.load(f)
    b, v = p["build"], p["build"].get("version", {})
    image = read_props(os.path.join(root, "system/build.prop"))
    img_release, img_sdk = image.get("ro.build.version.release"), image.get("ro.build.version.sdk")
    mismatch = str(v.get("release")) != str(img_release) or str(v.get("sdk")) != str(img_sdk)

    done = []
    for part, rel in PARTS:
        path = os.path.join(root, rel)
        # Never follow a symlink of the image: an absolute one ("/vendor/...")
        # would resolve on the host, and this runs as root. A file reached
        # only through a link is another entry of PARTS (e.g. /odm/etc ->
        # /vendor/odm/etc).
        if through_link(root, rel) or not os.path.isfile(path):
            continue
        values = {
            f"ro.product.{part}.brand": b["brand"],
            f"ro.product.{part}.manufacturer": b["manufacturer"],
            f"ro.product.{part}.model": b["model"],
            f"ro.product.{part}.device": b["device"],
            f"ro.product.{part}.name": b["product"],
        }
        # The phone's per-partition software metadata (spec journal#228).
        for key, val in b.get("metadata", {}).items():
            if key.startswith(f"ro.{part}.build."):
                values[key] = val
        set_props(path, values)
        done.append(rel)

    # Top-level ro.build.* metadata goes to /system/build.prop; that of
    # partitions this image does not have (bootimage, the dlkm ones) to
    # /vendor/build.prop, so the whole set reads as on the phone.
    meta = b.get("metadata", {})
    have = {part for part, rel in PARTS if rel in done}
    set_props(os.path.join(root, "system/build.prop"), {k: v for k, v in meta.items() if k.startswith("ro.build.")})
    set_props(os.path.join(root, "vendor/build.prop"),
              {k: v for k, v in meta.items() if not k.startswith("ro.build.") and k.split(".")[1] not in have})

    vendor = {}
    if b.get("board"):
        vendor["ro.product.board"] = b["board"]
    if p.get("soc"):
        vendor["ro.soc.manufacturer"] = p["soc"]["manufacturer"]
        vendor["ro.soc.model"] = p["soc"]["model"]
    if v.get("first_api_level"):
        vendor["ro.product.first_api_level"] = str(v["first_api_level"])
    if p.get("runtime"):
        vendor["dalvik.vm.heapsize"] = p["runtime"]["heapsize"]
        vendor["dalvik.vm.heapgrowthlimit"] = p["runtime"]["heapgrowthlimit"]
    if p.get("locale"):
        vendor["persist.sys.locale"] = p["locale"]["locale"]
        vendor["persist.sys.timezone"] = p["locale"]["timezone"]
    set_props(os.path.join(root, "vendor/build.prop"), vendor)
    system = {}
    if p.get("locale"):
        system["ro.product.locale"] = p["locale"]["locale"]
    set_props(os.path.join(root, "system/build.prop"), system)
    if b.get("characteristics"):
        set_props(os.path.join(root, "system/product/etc/build.prop"), {"ro.build.characteristics": b["characteristics"]})

    warning = None
    if mismatch:
        warning = (f"preset {p['device']['id']} describes Android {v.get('release')} (SDK {v.get('sdk')}), "
                   f"the image is Android {img_release} (SDK {img_sdk}): the device identity is applied, "
                   f"the functional version (release, SDK) stays the image's")
    out = {"preset": p, "image": {"release": img_release, "sdk": img_sdk,
                                   "fingerprint": image.get("ro.system.build.fingerprint")},
           "version_mismatch": mismatch, "warning": warning, "edited": done}
    with open(out_json, "w") as f:
        json.dump(out, f, indent=1)
        f.write("\n")
    print(f"preset: identity written to {', '.join(done)}")
    if warning:
        print(f"preset: WARNING {warning}")


NIGHT = {"auto": 0, "light": 1, "dark": 2}


def xml_escape(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', '\\"')


def overlays(preset_json, outdir):
    """Write the sources of the static overlays for the preset's [ui] (spec journal#246).

    OUTDIR/<Name>/AndroidManifest.xml and res/values/values.xml for each overlay,
    and OUTDIR/config.xml for /product/overlay/config when navigation is
    gestures. The builder compiles them (aapt2), signs them and installs
    them in /system/product/overlay. Prints the overlay names, one a line.
    """
    with open(preset_json) as f:
        ui = json.load(f).get("ui")
    if not ui:
        return
    sets = {
        # Framework-res defaults, read when system_server starts.
        ("KwPresetFramework", "android"): [],
        # SettingsProvider's first-boot defaults of Settings.System/Global.
        ("KwPresetSettings", "com.android.providers.settings"): [],
    }
    fw, st = sets.values()
    enabled = []  # overlays config.xml enables from the first boot
    if "night_mode" in ui:
        fw.append(("integer", "config_defaultNightMode", str(NIGHT[ui["night_mode"]])))
    if "cutout" in ui:
        fw.append(("string", "config_mainBuiltInDisplayCutout", ui["cutout"]))
        fw.append(("string", "config_mainBuiltInDisplayCutoutRectApproximation", ui["cutout"]))
    if "screen_off_timeout_ms" in ui:
        st.append(("integer", "def_screen_off_timeout", str(ui["screen_off_timeout_ms"])))
    if "auto_rotate" in ui:
        st.append(("bool", "def_accelerometer_rotation", "true" if ui["auto_rotate"] else "false"))
    for (name, target), values in sets.items():
        if not values:
            continue
        d = os.path.join(outdir, name)
        os.makedirs(os.path.join(d, "res", "values"), exist_ok=True)
        pkg = "dev.codefather.androidwasm.preset." + name[len("KwPreset"):].lower()
        # A static overlay on "android" gets its idmap only from zygote's
        # native path, which made none here (STATE_NO_IDMAP, journal#252);
        # the framework one is a regular overlay enabled by config.xml, as
        # AOSP's gestural overlay is, so OverlayManager maps it.
        static = target != "android"
        if not static:
            enabled.append(pkg)
        attrs = ' android:isStatic="true" android:priority="100"' if static else ""
        with open(os.path.join(d, "AndroidManifest.xml"), "w") as f:
            f.write(f'''<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="{pkg}">
    <overlay android:targetPackage="{target}"{attrs} />
    <application android:hasCode="false" />
</manifest>
''')
        with open(os.path.join(d, "res", "values", "values.xml"), "w") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<resources>\n')
            for kind, key, val in values:
                f.write(f'    <{kind} name="{key}">{xml_escape(val) if kind == "string" else val}</{kind}>\n')
            f.write("</resources>\n")
        print(name)
    if ui.get("navigation") == "gestures":
        # AOSP's own gestural overlay, enabled from the first boot.
        enabled.append("com.android.internal.systemui.navbar.gestural")
    if enabled:
        with open(os.path.join(outdir, "config.xml"), "w") as f:
            f.write('<?xml version="1.0" encoding="utf-8"?>\n<config>\n')
            for pkg in enabled:
                f.write(f'    <overlay package="{pkg}" enabled="true" />\n')
            f.write("</config>\n")


if __name__ == "__main__":
    if len(sys.argv) == 4 and sys.argv[1] == "validate":
        validate(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 4 and sys.argv[1] == "overlays":
        overlays(sys.argv[2], sys.argv[3])
    elif len(sys.argv) == 5 and sys.argv[1] == "apply":
        apply(sys.argv[2], sys.argv[3], sys.argv[4])
    else:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
