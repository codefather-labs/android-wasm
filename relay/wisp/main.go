// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)

package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func main() {
	p := defaultPolicy()
	var (
		listen         = flag.String("listen", "127.0.0.1:8787", "address to listen on")
		path           = flag.String("path", "/wisp/", "WebSocket endpoint path")
		allowedOrigins = flag.String("allowed-origins", "", "comma-separated allowed Origin headers (empty = any)")
		blockedPorts   = flag.String("blocked-ports", "25,465,587", "comma-separated blocked destination ports")
		maxSessions    = flag.Int("max-sessions-per-ip", p.MaxSessionsPerIP, "max concurrent WebSocket sessions per client IP")
		maxStreams     = flag.Int("max-streams", p.MaxStreams, "max concurrent streams per session")
		connectRate    = flag.Float64("connect-rate", p.ConnectRate, "CONNECT requests per second per session")
		bandwidthBPS   = flag.Int64("bandwidth-bps", p.BandwidthBPS, "per-session bandwidth cap in bytes/sec (0 = unlimited)")
		idleTimeout    = flag.Duration("idle-timeout", p.IdleTimeout, "per-session/stream idle timeout")
		trustProxy     = flag.Bool("trust-proxy", false, "trust X-Forwarded-For / X-Real-IP headers from reverse proxy")
		allowLoopback  = flag.Bool("allow-loopback", false, "allow connections to loopback (127.0.0.0/8, ::1) — local testing only")
	)
	flag.Parse()

	p.AllowedOrigins = map[string]struct{}{}
	for _, s := range strings.Split(*allowedOrigins, ",") {
		if t := strings.ToLower(strings.TrimSpace(s)); t != "" {
			p.AllowedOrigins[t] = struct{}{}
		}
	}
	p.BlockedPorts = map[uint16]struct{}{}
	for _, s := range strings.Split(*blockedPorts, ",") {
		if t := strings.TrimSpace(s); t != "" {
			if n, err := strconv.Atoi(t); err == nil && n > 0 && n <= 65535 {
				p.BlockedPorts[uint16(n)] = struct{}{}
			}
		}
	}
	p.MaxSessionsPerIP = *maxSessions
	p.MaxStreams = *maxStreams
	p.ConnectRate = *connectRate
	p.ConnectBurst = *connectRate * 2
	p.BandwidthBPS = *bandwidthBPS
	p.IdleTimeout = *idleTimeout
	p.TrustProxy = *trustProxy
	p.AllowLoopback = *allowLoopback

	relay := NewRelay(p)
	mux := http.NewServeMux()
	mux.Handle(*path, relay)
	// Also serve without trailing slash if path ends with "/".
	if strings.HasSuffix(*path, "/") && len(*path) > 1 {
		mux.Handle(strings.TrimSuffix(*path, "/"), relay)
	}
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok\n"))
	})

	srv := &http.Server{
		Addr:              *listen,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		<-ctx.Done()
		shCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shCtx)
	}()

	log.Printf("[wisp] listening on %s path=%s origins=%q allowLoopback=%v bw=%d B/s",
		*listen, *path, *allowedOrigins, p.AllowLoopback, p.BandwidthBPS)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[wisp] server error: %v", err)
	}
	os.Exit(0)
}
