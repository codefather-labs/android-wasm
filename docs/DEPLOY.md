# Deploying android-wasm on your own site

This guide puts the emulator on your own static host, the way
[android-wasm.dev](https://android-wasm.dev) runs it. Everything runs in the
visitor's browser tab; your server only sends files. Visitors of your site
download from **your** host, never from android-wasm.dev.

> **Licence.** android-wasm is AGPL-3.0 with an attribution term: wherever the
> emulator is shown, keep **"Android on WebAssembly by
> [codefather.dev](https://codefather.dev)"** visible next to it. The embed
> draws it for you. See [LICENSE-ATTRIBUTION.md](../LICENSE-ATTRIBUTION.md);
> a licence without it: [COMMERCIAL.md](../COMMERCIAL.md).

## What you deploy

| File | Size | Built by |
|---|---|---|
| the page: `index.html` + `assets/` (JS, the kernel `unkernel-*.wasm`) | ~16 MB | step 3 |
| `image/android.ext4`: the Android disk, sparse | 4 GiB file, ~1.6 GB used; a visitor reads ~1.3 GB | step 2 |
| `image/android.ext4.preset.json`: screen, CPUs, memory | 6 KB | step 2 |

## 1. The kernel

android-wasm runs on [unkernel](https://github.com/pithings/unkernel)'s Linux
for WebAssembly, rebuilt with Android's options (binder and more). It is
pinned as the submodule `vendor/unkernel`.

```sh
git clone --recursive https://github.com/codefather-labs/android-wasm
cd android-wasm
scripts/apply-unkernel.sh vendor/unkernel
(cd vendor/unkernel && ./setup.sh --check && UNKERNEL_ANDROID=1 ./setup.sh)
```

`setup.sh --check` lists what the build needs: Zig 0.16, LLVM/clang 21,
Node 26 or newer (for WebAssembly JSPI), flex, bison and about 5 GB of disk.
The first build takes about 15 minutes.

## 2. The Android image

```sh
scripts/build-android-image.sh 16.0.0_64only-latest out/android.ext4 out \
  --preset devices/galaxy-s26-ultra.toml
```

It needs docker (it pulls the AOSP-based `redroid/redroid` image for arm64),
sudo to keep file owners, `mke2fs` 1.47 or newer, Python 3.11+ with
`jsonschema`, and the Android SDK's build-tools 36 and platform android-37 for
the preset's UI overlays (`ANDROID_SDK`, default `~/Android/Sdk`). It writes
`out/android.ext4` and `out/android.ext4.preset.json`. A preset is one TOML in
`devices/`; see `devices/README.md` to describe another phone.

For the GPU mode, add `--kwdrm` (it builds the composer with the Android NDK;
see [GPU.md](GPU.md)). For the virtual hardware (sound, GPS, Bluetooth, motion
sensors, Wi-Fi, mobile network, and camera fed by the page), add
`--audio --gnss --bluetooth --sensors --wifi --radio --camera`; they also need
the NDK and the sources that `hal/*/build.sh` name (see
[HARDWARE.md](HARDWARE.md)). Add `--chromium` (or `--chromium /path/to/custom.apk`)
to replace AOSP `Browser2` with upstream open-source Chromium arm64
(`ChromePublic.apk`, `org.chromium.chrome`, fetched by `scripts/fetch-chromium.sh`).
The image android-wasm.dev serves is built with `--kwdrm`, all seven hardware
flags, and `--chromium`, with the Wisp v1 relay (`/wisp/`) enabled by default.
The quick starts are optional snapshots made from a booted image: the CPU one
with `WITH_NET=1 tests/android/snapshot-save.mjs` and `scripts/snapshot-rebind.mjs`,
the GPU one in a browser (`G6A_WISP=... tests/browser/g6a.mjs`) as GPU.md,
"Making one", describes.

## 3. The page

```sh
UNKERNEL=$PWD/vendor/unkernel vendor/unkernel/web/node_modules/.bin/vite build --config site/vite.config.mjs
```

This writes the android-wasm.dev landing to `site/dist/`. For a page of your
own, mount the embed yourself: see [EMBED.md](EMBED.md).

## 4. The host

Copy `site/dist/*` to your web root, and `out/android.ext4` and its
`.preset.json` to `image/` in it. Use `rsync --sparse` or `cp --sparse=always`
so the 4 GiB file stays sparse on disk.

Your host must send:

- on **every** response: `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`. Without them the browser
  gives no `SharedArrayBuffer`, and the kernel's CPUs cannot run;
- for `image/`: support for HTTP `Range` (206 responses), a stable `ETag` or
  `Last-Modified`, and `Cross-Origin-Resource-Policy: same-origin`. If the
  image lives on another origin, use `cross-origin` plus
  `Access-Control-Allow-Origin` for your page's origin;
- `.wasm` as `application/wasm`, and `.mjs` as `application/javascript`
  (the GPU mode loads its renderer, `assets/virgl-*.mjs`, as an ES module, and
  a browser refuses a module served with any other type).

### nginx

```nginx
server {
    server_name example.com;
    root /srv/example.com;
    add_header Cross-Origin-Opener-Policy same-origin always;
    add_header Cross-Origin-Embedder-Policy require-corp always;
    location / { try_files $uri $uri/ =404; }
    # nginx 1.24's mime.types knows .js but not .mjs
    location ~ \.mjs$ { types { } default_type application/javascript; }
    location /image/ {
        add_header Cross-Origin-Opener-Policy same-origin always;
        add_header Cross-Origin-Embedder-Policy require-corp always;
        add_header Cross-Origin-Resource-Policy same-origin always;
        add_header Cache-Control "public, max-age=86400" always;
        sendfile on;
        tcp_nopush on;
        # each visitor's boot reads ~1.3 GB: cap one visitor's share
        limit_rate 25m;
    }
    # Optional: Wisp v1 WebSocket relay for outbound guest internet (relay/wisp/)
    location /wisp/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

### Outbound networking (Wisp v1 relay)

Browsers cannot open raw TCP/UDP sockets, so outbound internet from the guest
goes through a [Wisp v1](https://github.com/MercuryWorkshop/wisp-protocol)
WebSocket relay (`relay/wisp/`, zero-dependency Go binary):

```sh
(cd relay/wisp && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o android-wasm-wisp .)
```

Run it behind nginx on `127.0.0.1:8787` (see `relay/wisp/android-wasm-wisp.service`)
with `--allowed-origins https://example.com --trust-proxy`. By default it blocks
all private, loopback, link-local, CGNAT, and multicast IPv4/IPv6 ranges after
DNS resolution (preventing SSRF and DNS rebinding), blocks SMTP ports (25, 465,
587), and enforces per-IP session, stream, connect-rate, and bandwidth limits.
Pass `wisp: "/wisp/"` to `mountAndroid()` (or `?wisp=/wisp/` in the URL) to
enable guest networking; `androidEmu.call("net.proxy.set", { proxy: "host:port" })`
configures Android's global HTTP proxy.

nginx answers `Range` on static files by itself. `add_header` in a `location`
replaces the server's headers, so they are repeated there. If
`/etc/nginx/mime.types` has no `wasm` line, add `application/wasm wasm;`
there. Do not put a `types { }` block in the server: it replaces the whole
type map; inside the one `location` for `.mjs`, as above, it changes only
those files.

### Caddy

```caddy
example.com {
    root * /srv/example.com
    header Cross-Origin-Opener-Policy same-origin
    header Cross-Origin-Embedder-Policy require-corp
    header /image/* Cross-Origin-Resource-Policy same-origin
    file_server
}
```

### Static platforms

Netlify and Cloudflare Pages take a `_headers` file:

```
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
/image/*
  Cross-Origin-Resource-Policy: same-origin
```

Check their limits on file size: a 4 GiB file is above many free tiers. Host
the image elsewhere, with CORS, if needed.

## 5. Your app in it

After Android is ready, install and start your APK through the API. The embed
does this for you with its `apps` option ([EMBED.md](EMBED.md)), or do it by
hand:

```js
await androidEmu.call("apps.install", { url: "/apps/my-app.apk" }); // served by your host
await androidEmu.call("apps.launch", { package: "com.example.myapp" });
```

Preinstalling an APK inside the image, so it is there with no install step,
is not supported yet.

## Limits to tell your visitors

- Desktop Chrome or Edge (WebAssembly JSPI and cross-origin isolation); about
  4 GB of free memory.
- The first start downloads about 1.3 GB and boots in several minutes.
- Graphics are software-rendered on the CPU: usable, not fast.
