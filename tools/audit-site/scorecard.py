# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
# Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
"""Fidelity Scorecard: compares captured server+client session telemetry against
a physical Samsung Galaxy S26 Ultra (SM-S948B) reference profile."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

REF_PATH = Path(__file__).with_name("reference-s26-ultra.json")


def load_reference(path: Path = REF_PATH) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _check(category: str, name: str, status: str, actual: Any, expected: Any, note: str = "") -> dict[str, Any]:
    return {
        "category": category,
        "name": name,
        "status": status,  # PASS | WARN | DIFF
        "actual": actual,
        "expected": expected,
        "note": note,
    }


def evaluate_session(session: dict[str, Any], ref: dict[str, Any] | None = None) -> dict[str, Any]:
    if ref is None:
        ref = load_reference()
    exp = ref["expected"]
    checks: list[dict[str, Any]] = []

    http_reqs = session.get("http_requests", [])
    doc_req = next((r for r in http_reqs if r.get("path") in ("/", "/index.html")), http_reqs[0] if http_reqs else {})
    api_reqs = [r for r in http_reqs if str(r.get("path", "")).startswith("/api/")]
    hdrs = {k.lower(): v for k, v in doc_req.get("headers", [])}
    # Merge later API request headers (they carry Accept-CH hints on subsequent requests)
    latest_hdrs = dict(hdrs)
    for r in api_reqs:
        for k, v in r.get("headers", []):
            latest_hdrs[k.lower()] = v

    client = session.get("telemetry") or {}
    nav = client.get("navigator") or {}
    uad = client.get("userAgentData") or {}
    scr = client.get("screen") or {}
    mq = client.get("mediaQueries") or {}
    gl = client.get("webgl") or {}
    gl2 = client.get("webgl2") or {}
    aud = client.get("audio") or {}
    bat = client.get("battery") or {}
    mdev = client.get("mediaDevices") or {}
    env = client.get("environment") or {}
    auto = client.get("automation") or {}
    inter = client.get("interactions") or {}
    ws_info = session.get("websocket") or {}

    # 1. HTTP Headers & Client Hints
    ua = latest_hdrs.get("user-agent", nav.get("userAgent", ""))
    ua_missing = [tok for tok in exp["ua_contains"] if tok not in ua]
    ua_bad = [tok for tok in exp["ua_forbidden"] if tok.lower() in ua.lower()]
    if ua and not ua_missing and not ua_bad:
        checks.append(_check("headers", "User-Agent mobile Chrome shape", "PASS", ua, exp["ua_contains"]))
    else:
        checks.append(_check(
            "headers", "User-Agent mobile Chrome shape", "DIFF", ua,
            {"contains": exp["ua_contains"], "forbidden": exp["ua_forbidden"]},
            f"missing={ua_missing} forbidden={ua_bad}",
        ))

    ch_mobile = latest_hdrs.get("sec-ch-ua-mobile")
    ch_plat = latest_hdrs.get("sec-ch-ua-platform")
    ch_model = latest_hdrs.get("sec-ch-ua-model")
    if ch_mobile == exp["sec_ch_ua_mobile"] and ch_plat == exp["sec_ch_ua_platform"]:
        checks.append(_check("headers", "Sec-CH-UA Mobile & Platform", "PASS",
                             {"mobile": ch_mobile, "platform": ch_plat},
                             {"mobile": exp["sec_ch_ua_mobile"], "platform": exp["sec_ch_ua_platform"]}))
    else:
        checks.append(_check("headers", "Sec-CH-UA Mobile & Platform", "WARN" if ch_mobile is None else "DIFF",
                             {"mobile": ch_mobile, "platform": ch_plat},
                             {"mobile": exp["sec_ch_ua_mobile"], "platform": exp["sec_ch_ua_platform"]},
                             "Client Hints require secure context (HTTPS/localhost) for high-entropy headers"))

    he_model = (uad.get("highEntropy") or {}).get("model") or (ch_model.strip('"') if isinstance(ch_model, str) else None)
    if he_model == exp["sec_ch_ua_model"]:
        checks.append(_check("headers", "Device model (Client Hints / userAgentData)", "PASS", he_model, exp["sec_ch_ua_model"]))
    elif he_model:
        checks.append(_check("headers", "Device model (Client Hints / userAgentData)", "DIFF", he_model, exp["sec_ch_ua_model"]))
    else:
        checks.append(_check("headers", "Device model (Client Hints / userAgentData)", "WARN", he_model, exp["sec_ch_ua_model"],
                             "Empty on plain HTTP (non-secure origin); test over HTTPS/localhost for full Client Hints"))

    cookie_ok = any(r.get("cookie_present") for r in api_reqs)
    checks.append(_check("headers", "Session cookie roundtrip", "PASS" if cookie_ok else "DIFF", cookie_ok, True))

    # 2. Navigator & Hardware
    plat = nav.get("platform")
    valid_plats = [exp["navigator_platform"], *exp["navigator_platform_alt"]]
    checks.append(_check("navigator", "navigator.platform",
                         "PASS" if plat in valid_plats else "DIFF", plat, valid_plats))

    mtp = nav.get("maxTouchPoints", 0)
    checks.append(_check("navigator", "navigator.maxTouchPoints",
                         "PASS" if isinstance(mtp, (int, float)) and mtp >= exp["max_touch_points_min"] else "DIFF",
                         mtp, f">={exp['max_touch_points_min']}"))

    hc = nav.get("hardwareConcurrency")
    if hc == exp["hardware_concurrency_real"]:
        checks.append(_check("navigator", "navigator.hardwareConcurrency", "PASS", hc, exp["hardware_concurrency_real"]))
    elif isinstance(hc, (int, float)) and hc >= 4:
        checks.append(_check("navigator", "navigator.hardwareConcurrency", "WARN", hc, exp["hardware_concurrency_real"],
                             "Wasm guest runs 4 vCPUs vs 8 physical cores on S26 Ultra"))
    else:
        checks.append(_check("navigator", "navigator.hardwareConcurrency", "DIFF", hc, exp["hardware_concurrency_real"]))

    dm = nav.get("deviceMemory")
    if dm == exp["device_memory_real_gb"]:
        checks.append(_check("navigator", "navigator.deviceMemory (GB)", "PASS", dm, exp["device_memory_real_gb"]))
    elif isinstance(dm, (int, float)) and dm >= 2:
        checks.append(_check("navigator", "navigator.deviceMemory (GB)", "WARN", dm, exp["device_memory_real_gb"],
                             "Wasm32 3 GiB guest RAM reports lower deviceMemory than 12 GB physical phone"))
    else:
        checks.append(_check("navigator", "navigator.deviceMemory (GB)", "WARN" if dm is None else "DIFF", dm, exp["device_memory_real_gb"],
                             "deviceMemory is only exposed in secure contexts (HTTPS/localhost)"))

    # 3. Screen, DPR & Media Queries
    dpr = scr.get("devicePixelRatio")
    dpr_ok = isinstance(dpr, (int, float)) and abs(dpr - exp["dpr_expected"]) < 0.05
    checks.append(_check("display", "devicePixelRatio", "PASS" if dpr_ok else "DIFF", dpr, exp["dpr_expected"]))

    sw, sh = scr.get("width"), scr.get("height")
    exp_w, exp_h = exp["screen_css"]["width"], exp["screen_css"]["height"]
    # Chromium Blink computes ScreenInfo::rect via ScaleToCeiledSize(px, 1.0f / dpr);
    # for 1440x3120 @ dpr=3.75, float32(1/3.75)=0.26666668 yields 385x833 (+1 CSS px).
    scr_ok = (isinstance(sw, (int, float)) and isinstance(sh, (int, float))
              and abs(sw - exp_w) <= 1 and abs(sh - exp_h) <= 1)
    checks.append(_check("display", "screen CSS dimensions (width x height)", "PASS" if scr_ok else "DIFF",
                         f"{sw}x{sh}", f"{exp_w}x{exp_h} (±1 Blink ceil rounding)"))

    pointer_ok = mq.get("pointerCoarse") is True and mq.get("hoverNone") is True
    checks.append(_check("display", "CSS media (pointer: coarse) & (hover: none)", "PASS" if pointer_ok else "DIFF",
                         {"pointerCoarse": mq.get("pointerCoarse"), "hoverNone": mq.get("hoverNone")},
                         {"pointerCoarse": True, "hoverNone": True}))

    # 4. WebGL & Graphics
    unmasked_renderer = gl.get("unmaskedRenderer") or gl2.get("unmaskedRenderer") or gl.get("renderer") or ""
    unmasked_vendor = gl.get("unmaskedVendor") or gl2.get("unmaskedVendor") or gl.get("vendor") or ""
    bad_gpu = [tok for tok in exp["webgl_renderer_forbidden"] if tok.lower() in str(unmasked_renderer).lower()]
    if unmasked_renderer and not bad_gpu and exp["webgl_renderer_real"].lower() in str(unmasked_renderer).lower():
        checks.append(_check("graphics", "WebGL UNMASKED_RENDERER", "PASS",
                             {"vendor": unmasked_vendor, "renderer": unmasked_renderer},
                             f"{exp['webgl_vendor_real']} / {exp['webgl_renderer_real']}"))
    else:
        checks.append(_check("graphics", "WebGL UNMASKED_RENDERER", "DIFF",
                             {"vendor": unmasked_vendor, "renderer": unmasked_renderer},
                             f"{exp['webgl_vendor_real']} / {exp['webgl_renderer_real']}",
                             f"virtual/desktop GPU exposed: matched={bad_gpu}"))

    canvas_hash = (client.get("canvas") or {}).get("hash")
    checks.append(_check("graphics", "Canvas 2D readback hash", "PASS" if canvas_hash else "DIFF",
                         canvas_hash, "non-empty deterministic hash"))

    # 5. Audio
    sr = aud.get("sampleRate")
    checks.append(_check("audio", "AudioContext sampleRate",
                         "PASS" if sr in exp["audio_sample_rate"] else "DIFF", sr, exp["audio_sample_rate"]))

    # 6. Battery & MediaDevices
    blevel = bat.get("level")
    bdis = bat.get("dischargingTime")
    bdis_ok = bdis is None or (isinstance(bdis, (int, float)) and bdis > 0)
    bat_ok = isinstance(blevel, (int, float)) and exp["battery_level_range"][0] <= blevel <= exp["battery_level_range"][1] and bdis_ok
    checks.append(_check("hardware", "Battery API (getBattery)", "PASS" if bat_ok else "WARN",
                         bat, "present with realistic level 5%-100% and positive dischargingTime"))

    v_in = mdev.get("videoinput", 0)
    a_in = mdev.get("audioinput", 0)
    md_ok = v_in >= exp["media_devices_min_video"] and a_in >= exp["media_devices_min_audio_in"]
    checks.append(_check("hardware", "MediaDevices (camera + mic enumerated)", "PASS" if md_ok else "WARN",
                         mdev, {"videoinput": ">=1", "audioinput": ">=1"},
                         "Requires secure context (HTTPS/localhost) on some Chromium builds"))

    # 7. Automation & Emulator markers
    wd = auto.get("webdriver")
    cdc = auto.get("cdcProps") or []
    auto_ok = (wd is False) and (len(cdc) == 0)
    checks.append(_check("automation", "No webdriver / cdc_* markers", "PASS" if auto_ok else "DIFF",
                         {"webdriver": wd, "cdcProps": cdc}, {"webdriver": False, "cdcProps": []}))

    # 8. Timezone & Locale
    tz = env.get("timeZone")
    locale = env.get("locale")
    tz_status = "PASS" if tz and tz != "UTC" and tz != "Etc/UTC" else "WARN"
    checks.append(_check("environment", "Intl timeZone & locale", tz_status,
                         {"timeZone": tz, "locale": locale}, "non-UTC regional timezone (e.g. Europe/Bucharest)",
                         "" if tz_status == "PASS" else "UTC timezone is a common emulator/server signal"))

    # 9. Reactive SPA, REST API, WebSocket & Touch interaction
    ws_pongs = ws_info.get("pongs", 0)
    checks.append(_check("transport", "WebSocket bidirectional echo + RTT",
                         "PASS" if ws_pongs >= 2 else "DIFF",
                         {"connected": ws_info.get("connected", False), "pongs": ws_pongs, "avgRttMs": ws_info.get("avg_rtt_ms")},
                         ">=2 pongs with RTT"))

    api_actions = session.get("actions", [])
    checks.append(_check("transport", "REST API /api/feed + /api/action roundtrip",
                         "PASS" if len(api_reqs) >= 2 and len(api_actions) >= 1 else "DIFF",
                         {"apiRequests": len(api_reqs), "actions": len(api_actions)},
                         "feed fetched and interactive action submitted"))

    ptypes = inter.get("pointerTypes") or []
    touch_ok = "touch" in ptypes or inter.get("touchEvents", 0) > 0
    checks.append(_check("interaction", "Real touch PointerEvent/TouchEvent",
                         "PASS" if touch_ok else "WARN", inter, {"pointerType": "touch"}))

    summary = {
        "pass": sum(1 for c in checks if c["status"] == "PASS"),
        "warn": sum(1 for c in checks if c["status"] == "WARN"),
        "diff": sum(1 for c in checks if c["status"] == "DIFF"),
        "total": len(checks),
    }
    return {
        "reference": ref["device"],
        "summary": summary,
        "checks": checks,
    }


def format_scorecard(scorecard: dict[str, Any]) -> str:
    s = scorecard["summary"]
    lines = [
        f"=== Device Fidelity Scorecard vs {scorecard['reference']} ===",
        f"PASS: {s['pass']} | WARN: {s['warn']} | DIFF: {s['diff']} (total {s['total']})",
        "",
    ]
    for c in scorecard["checks"]:
        tag = f"[{c['status']:4s}]"
        line = f"{tag} ({c['category']}) {c['name']}: actual={json.dumps(c['actual'], ensure_ascii=False)}"
        if c["status"] != "PASS":
            line += f" | expected={json.dumps(c['expected'], ensure_ascii=False)}"
        if c.get("note"):
            line += f" -- {c['note']}"
        lines.append(line)
    return "\n".join(lines) + "\n"
