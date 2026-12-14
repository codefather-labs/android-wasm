// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)
// Realistic reactive mobile SPA + full client-side device fidelity telemetry probe.
(() => {
  const state = {
    tab: "feed",
    wsStatus: "connecting",
    wsPongs: 0,
    wsRtts: [],
    feed: [],
    likes: 0,
    actionCount: 0,
    telemetrySent: false,
    scorecard: null,
    interactions: {
      pointerTypes: [],
      touchEvents: 0,
      pointerSamples: [],
    },
  };

  function setState(patch) {
    Object.assign(state, patch);
    render();
  }

  function recordPointer(ev) {
    if (ev.pointerType && !state.interactions.pointerTypes.includes(ev.pointerType)) {
      state.interactions.pointerTypes.push(ev.pointerType);
    }
    if (state.interactions.pointerSamples.length < 10) {
      state.interactions.pointerSamples.push({
        type: ev.type,
        pointerType: ev.pointerType,
        width: Math.round((ev.width || 0) * 100) / 100,
        height: Math.round((ev.height || 0) * 100) / 100,
        pressure: Math.round((ev.pressure || 0) * 1000) / 1000,
        isPrimary: !!ev.isPrimary,
      });
    }
  }

  window.addEventListener("pointerdown", recordPointer, { passive: true });
  window.addEventListener("touchstart", () => { state.interactions.touchEvents++; }, { passive: true });

  async function sha256Hex(str) {
    try {
      if (crypto && crypto.subtle) {
        const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
        return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
      }
    } catch {}
    // FNV-1a fallback on non-secure HTTP origins where crypto.subtle is unavailable
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return "fnv-" + h.toString(16).padStart(8, "0");
  }

  function probeWebGL(kind) {
    try {
      const c = document.createElement("canvas");
      c.width = 64; c.height = 64;
      const gl = c.getContext(kind);
      if (!gl) return { supported: false };
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      return {
        supported: true,
        vendor: gl.getParameter(gl.VENDOR),
        renderer: gl.getParameter(gl.RENDERER),
        version: gl.getParameter(gl.VERSION),
        shadingLanguageVersion: gl.getParameter(gl.SHADING_LANGUAGE_VERSION),
        unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
        unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
        maxViewportDims: Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) || []),
        extensionsCount: (gl.getSupportedExtensions() || []).length,
      };
    } catch (e) {
      return { supported: false, error: String(e) };
    }
  }

  async function probeCanvas() {
    try {
      const c = document.createElement("canvas");
      c.width = 240; c.height = 60;
      const ctx = c.getContext("2d");
      const g = ctx.createLinearGradient(0, 0, 240, 0);
      g.addColorStop(0, "#ff4d4f");
      g.addColorStop(0.5, "#3ddc84");
      g.addColorStop(1, "#3b82f6");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 240, 60);
      ctx.fillStyle = "#111";
      ctx.font = "16px Roboto, sans-serif";
      ctx.fillText("Galaxy S26 Ultra 12345", 10, 26);
      ctx.font = "14px serif";
      ctx.fillText("Audit Probe \u2605 \u2764", 10, 48);
      const dataUrl = c.toDataURL();
      return { length: dataUrl.length, hash: await sha256Hex(dataUrl) };
    } catch (e) {
      return { error: String(e) };
    }
  }

  async function probeAudio() {
    const out = { supported: false };
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        const ctx = new AC();
        out.supported = true;
        out.sampleRate = ctx.sampleRate;
        out.baseLatency = ctx.baseLatency ?? null;
        out.maxChannelCount = ctx.destination?.maxChannelCount ?? null;
        ctx.close().catch(() => {});
      }
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (OAC) {
        const octx = new OAC(1, 4410, 44100);
        const osc = octx.createOscillator();
        osc.type = "triangle";
        osc.frequency.value = 1000;
        const comp = octx.createDynamicsCompressor();
        osc.connect(comp);
        comp.connect(octx.destination);
        osc.start(0);
        const rendered = await octx.startRendering();
        const ch = rendered.getChannelData(0);
        let sum = 0;
        for (let i = 1000; i < 1500; i++) sum += Math.abs(ch[i]);
        out.offlineSum = Math.round(sum * 1e6) / 1e6;
      }
    } catch (e) {
      out.error = String(e);
    }
    return out;
  }

  function probeFonts() {
    const families = ["Roboto", "Noto Sans", "Droid Sans", "SamsungOne", "Arial", "Helvetica", "Times New Roman", "DejaVu Sans"];
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const sample = "mmmmmmmmmmlli1234567890";
    ctx.font = "24px monospace";
    const baseW = ctx.measureText(sample).width;
    const widths = {};
    for (const f of families) {
      ctx.font = `24px "${f}", monospace`;
      widths[f] = Math.round((ctx.measureText(sample).width - baseW) * 100) / 100;
    }
    return { baseMonospaceWidth: Math.round(baseW * 100) / 100, deltas: widths };
  }

  async function probeRaf(frames = 6) {
    return new Promise((resolve) => {
      const ts = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const deltas = [];
        for (let i = 1; i < ts.length; i++) deltas.push(Math.round((ts[i] - ts[i - 1]) * 100) / 100);
        const avg = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null;
        resolve({ deltasMs: deltas, avgDeltaMs: avg === null ? null : Math.round(avg * 100) / 100 });
      };
      const timer = setTimeout(finish, 4000);
      function step(t) {
        if (done) return;
        ts.push(t);
        if (ts.length >= frames) {
          clearTimeout(timer);
          finish();
          return;
        }
        requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }

  async function collectTelemetry() {
    let highEntropy = null;
    try {
      if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
        highEntropy = await navigator.userAgentData.getHighEntropyValues([
          "architecture", "bitness", "brands", "formFactors", "fullVersionList",
          "mobile", "model", "platform", "platformVersion", "wow64",
        ]);
      }
    } catch (e) {
      highEntropy = { error: String(e) };
    }

    let battery = null;
    try {
      if (typeof navigator.getBattery === "function") {
        const b = await navigator.getBattery();
        battery = { level: b.level, charging: b.charging, chargingTime: b.chargingTime, dischargingTime: b.dischargingTime };
      }
    } catch (e) {
      battery = { error: String(e) };
    }

    let mediaDevices = { supported: false };
    try {
      if (navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === "function") {
        const list = await navigator.mediaDevices.enumerateDevices();
        mediaDevices = {
          supported: true,
          total: list.length,
          videoinput: list.filter((d) => d.kind === "videoinput").length,
          audioinput: list.filter((d) => d.kind === "audioinput").length,
          audiooutput: list.filter((d) => d.kind === "audiooutput").length,
        };
      }
    } catch (e) {
      mediaDevices = { supported: false, error: String(e) };
    }

    let storage = {};
    try {
      localStorage.setItem("audit_ls", "1");
      storage.localStorage = localStorage.getItem("audit_ls") === "1";
    } catch { storage.localStorage = false; }
    storage.indexedDB = typeof indexedDB !== "undefined";
    try {
      if (navigator.storage && typeof navigator.storage.estimate === "function") {
        const est = await navigator.storage.estimate();
        storage.quotaMB = Math.round((est.quota || 0) / 1048576);
        storage.usageMB = Math.round((est.usage || 0) / 1048576);
      }
    } catch {}

    const cdcProps = Object.keys(window).filter((k) => /^cdc_|^__webdriver|^_phantom|^__nightmare/.test(k));
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    const dtf = Intl.DateTimeFormat().resolvedOptions();

    return {
      collectedAtMs: Date.now(),
      isSecureContext: !!window.isSecureContext,
      crossOriginIsolated: !!window.crossOriginIsolated,
      navigator: {
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        vendor: navigator.vendor,
        language: navigator.language,
        languages: Array.from(navigator.languages || []),
        hardwareConcurrency: navigator.hardwareConcurrency ?? null,
        deviceMemory: navigator.deviceMemory ?? null,
        maxTouchPoints: navigator.maxTouchPoints ?? 0,
        cookieEnabled: !!navigator.cookieEnabled,
        pdfViewerEnabled: navigator.pdfViewerEnabled ?? null,
        pluginsCount: navigator.plugins ? navigator.plugins.length : 0,
        connection: conn ? { effectiveType: conn.effectiveType, type: conn.type, downlink: conn.downlink, rtt: conn.rtt } : null,
      },
      userAgentData: navigator.userAgentData ? {
        mobile: navigator.userAgentData.mobile,
        platform: navigator.userAgentData.platform,
        brands: navigator.userAgentData.brands,
        highEntropy,
      } : null,
      screen: {
        width: screen.width,
        height: screen.height,
        availWidth: screen.availWidth,
        availHeight: screen.availHeight,
        colorDepth: screen.colorDepth,
        pixelDepth: screen.pixelDepth,
        devicePixelRatio: window.devicePixelRatio,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        orientation: screen.orientation ? { type: screen.orientation.type, angle: screen.orientation.angle } : null,
      },
      mediaQueries: {
        pointerCoarse: matchMedia("(pointer: coarse)").matches,
        pointerFine: matchMedia("(pointer: fine)").matches,
        hoverNone: matchMedia("(hover: none)").matches,
        hoverHover: matchMedia("(hover: hover)").matches,
        prefersDark: matchMedia("(prefers-color-scheme: dark)").matches,
        colorGamutP3: matchMedia("(color-gamut: p3)").matches,
      },
      webgl: probeWebGL("webgl"),
      webgl2: probeWebGL("webgl2"),
      canvas: await probeCanvas(),
      audio: await probeAudio(),
      battery,
      mediaDevices,
      storage,
      fonts: probeFonts(),
      raf: await probeRaf(6),
      environment: {
        timeZone: dtf.timeZone,
        locale: dtf.locale,
        timezoneOffsetMin: new Date().getTimezoneOffset(),
        hasChromeObj: typeof window.chrome === "object" && window.chrome !== null,
        hasDeviceMotion: "DeviceMotionEvent" in window,
        hasDeviceOrientation: "DeviceOrientationEvent" in window,
        hasGeolocation: "geolocation" in navigator,
        hasBluetooth: "bluetooth" in navigator,
        hasRTCPeerConnection: typeof RTCPeerConnection === "function",
      },
      automation: {
        webdriver: navigator.webdriver === true,
        cdcProps,
      },
      interactions: state.interactions,
    };
  }

  let cachedPayload = null;
  async function sendTelemetry(reuseBase = false) {
    const payload = (reuseBase && cachedPayload)
      ? { ...cachedPayload, collectedAt: new Date().toISOString(), interactions: state.interactions }
      : await collectTelemetry();
    cachedPayload = payload;
    const res = await fetch("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    setState({ telemetrySent: true, scorecard: json.scorecard });
  }

  async function onActionClick() {
    const nextLikes = state.likes + 1;
    setState({ likes: nextLikes });
    const res = await fetch("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "like", likes: nextLikes, pointerTypes: state.interactions.pointerTypes }),
    });
    const json = await res.json();
    setState({ actionCount: json.actionCount });
    await sendTelemetry(true);
  }

  function startWebSocket() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    let seq = 0;
    let sentAt = 0;

    ws.onopen = () => {
      setState({ wsStatus: "open" });
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "welcome") {
        seq = 1;
        sentAt = performance.now();
        ws.send(JSON.stringify({ type: "ping", seq, clientSentMs: Date.now() }));
      } else if (msg.type === "pong") {
        const rtt = Math.round((performance.now() - sentAt) * 100) / 100;
        const rtts = [...state.wsRtts, rtt];
        setState({ wsPongs: state.wsPongs + 1, wsRtts: rtts });
        if (seq < 3) {
          seq++;
          sentAt = performance.now();
          setTimeout(() => ws.send(JSON.stringify({ type: "ping", seq, clientSentMs: Date.now(), lastRttMs: rtt })), 250);
        } else {
          ws.send(JSON.stringify({ type: "rtt_report", rttsMs: rtts }));
          setState({ wsStatus: `ok (${rtts.length} pongs)` });
        }
      }
    };
    ws.onerror = () => setState({ wsStatus: "error" });
    ws.onclose = () => {
      if (state.wsPongs === 0) setState({ wsStatus: "closed" });
    };
  }

  function render() {
    const root = document.getElementById("app");
    const sc = state.scorecard;
    const sum = sc ? `PASS ${sc.summary.pass} · WARN ${sc.summary.warn} · DIFF ${sc.summary.diff}` : "probing…";
    root.innerHTML = `
      <header>
        <h1>Device Fidelity Audit</h1>
        <span class="badge">WS: ${state.wsStatus}</span>
      </header>
      <div class="tabs">
        <button data-tab="feed" class="${state.tab === "feed" ? "active" : ""}">Feed (${state.feed.length})</button>
        <button data-tab="score" class="${state.tab === "score" ? "active" : ""}">Scorecard</button>
      </div>
      <div class="card">
        <h2>Interactive Reactive Probe</h2>
        <div class="meta">Summary: ${sum} · Actions: ${state.actionCount} · Pointers: ${state.interactions.pointerTypes.join(",") || "none"}</div>
        <button id="likeBtn" class="action-btn">Tap Audit Action (${state.likes})</button>
      </div>
      ${state.tab === "feed" ? state.feed.map((it) => `
        <div class="card">
          <h2>${it.title}</h2>
          <div class="meta">tag: ${it.tag} · likes: ${it.likes + state.likes}</div>
        </div>
      `).join("") : `
        <div class="card">
          <h2>Fidelity Checks (${sum})</h2>
          ${(sc?.checks || []).map((c) => `
            <div class="row">
              <div><span class="st-${c.status}">[${c.status}]</span> ${c.name}</div>
              <div class="mono">${String(JSON.stringify(c.actual)).slice(0, 60)}</div>
            </div>
          `).join("")}
        </div>
      `}
    `;
    root.querySelectorAll("[data-tab]").forEach((b) => {
      b.onclick = () => setState({ tab: b.dataset.tab });
    });
    const btn = document.getElementById("likeBtn");
    if (btn) btn.onclick = onActionClick;
  }

  async function boot() {
    render();
    try {
      const feedRes = await fetch("/api/feed");
      const feed = await feedRes.json();
      setState({ feed: feed.items || [] });
    } catch {}
    startWebSocket();
    await sendTelemetry();
  }

  boot();
})();
