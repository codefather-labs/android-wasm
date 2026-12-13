// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)

package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

var (
	errBlocked     = errors.New("blocked by proxy policy")
	errInvalidInfo = errors.New("invalid connect info")
	errUnreachable = errors.New("host unreachable")
)

var extraBlockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT / Tailscale
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF Protocol Assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
	netip.MustParsePrefix("198.18.0.0/15"),   // Benchmarking / Wisp fake DNS range
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
	netip.MustParsePrefix("240.0.0.0/4"),     // Reserved / Broadcast
	netip.MustParsePrefix("2001:db8::/32"),   // Documentation IPv6
}

type Policy struct {
	AllowedOrigins   map[string]struct{}
	BlockedPorts     map[uint16]struct{}
	AllowLoopback    bool
	TrustProxy       bool
	MaxSessionsPerIP int
	MaxStreams       int
	ConnectRate      float64 // connects per second per session
	ConnectBurst     float64
	BandwidthBPS     int64 // bytes per second per session (0 = unlimited)
	IdleTimeout      time.Duration
	DialTimeout      time.Duration
}

func defaultPolicy() Policy {
	return Policy{
		AllowedOrigins: map[string]struct{}{},
		BlockedPorts: map[uint16]struct{}{
			25:  {},
			465: {},
			587: {},
		},
		AllowLoopback:    false,
		TrustProxy:       false,
		MaxSessionsPerIP: 32,
		MaxStreams:       64,
		ConnectRate:      20,
		ConnectBurst:     40,
		BandwidthBPS:     5 * 1024 * 1024, // 5 MiB/s per session
		IdleTimeout:      5 * time.Minute,
		DialTimeout:      10 * time.Second,
	}
}

func (p *Policy) CheckOrigin(r *http.Request) bool {
	if len(p.AllowedOrigins) == 0 {
		return true
	}
	origin := strings.ToLower(strings.TrimSpace(r.Header.Get("Origin")))
	_, ok := p.AllowedOrigins[origin]
	return ok
}

func (p *Policy) ClientIP(r *http.Request) string {
	if p.TrustProxy {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if i := strings.IndexByte(xff, ','); i >= 0 {
				xff = xff[:i]
			}
			if ip := strings.TrimSpace(xff); ip != "" {
				return ip
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func isBlockedIP(addr netip.Addr, allowLoopback bool) bool {
	if !addr.IsValid() {
		return true
	}
	addr = addr.Unmap()
	if addr.IsLoopback() {
		return !allowLoopback
	}
	if addr.IsUnspecified() || addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsInterfaceLocalMulticast() {
		return true
	}
	for _, pfx := range extraBlockedPrefixes {
		if pfx.Contains(addr) {
			return true
		}
	}
	return false
}

// resolveAndFilter resolves host (IP literal or DNS name) and rejects the
// connection if any resolved address is blocked (anti-SSRF & anti-DNS-rebinding).
func (p *Policy) resolveAndFilter(ctx context.Context, host string, port uint16) (netip.Addr, error) {
	if port == 0 || host == "" || len(host) > 255 {
		return netip.Addr{}, errInvalidInfo
	}
	if _, blocked := p.BlockedPorts[port]; blocked {
		return netip.Addr{}, errBlocked
	}

	h := strings.TrimSpace(host)
	// Strip brackets if client passed [::1]
	if strings.HasPrefix(h, "[") && strings.HasSuffix(h, "]") {
		h = h[1 : len(h)-1]
	}

	if ip, err := netip.ParseAddr(h); err == nil {
		if isBlockedIP(ip, p.AllowLoopback) {
			return netip.Addr{}, errBlocked
		}
		return ip.Unmap(), nil
	}

	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", h)
	if err != nil || len(addrs) == 0 {
		return netip.Addr{}, errUnreachable
	}
	var chosen netip.Addr
	for _, a := range addrs {
		if isBlockedIP(a, p.AllowLoopback) {
			return netip.Addr{}, errBlocked
		}
		if !chosen.IsValid() || (chosen.Is6() && a.Is4()) {
			chosen = a.Unmap()
		}
	}
	if !chosen.IsValid() {
		return netip.Addr{}, errUnreachable
	}
	return chosen, nil
}

// tokenBucket is a lightweight thread-safe rate / bandwidth limiter.
type tokenBucket struct {
	mu     sync.Mutex
	rate   float64
	burst  float64
	tokens float64
	last   time.Time
}

func newTokenBucket(rate, burst float64) *tokenBucket {
	return &tokenBucket{
		rate:   rate,
		burst:  burst,
		tokens: burst,
		last:   time.Now(),
	}
}

func (b *tokenBucket) Allow(cost float64) bool {
	if b == nil || b.rate <= 0 {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := time.Now()
	b.tokens += now.Sub(b.last).Seconds() * b.rate
	if b.tokens > b.burst {
		b.tokens = b.burst
	}
	b.last = now
	if b.tokens < cost {
		return false
	}
	b.tokens -= cost
	return true
}

func (b *tokenBucket) Wait(ctx context.Context, cost float64) error {
	if b == nil || b.rate <= 0 || cost <= 0 {
		return nil
	}
	for {
		b.mu.Lock()
		now := time.Now()
		b.tokens += now.Sub(b.last).Seconds() * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = now
		if b.tokens >= cost {
			b.tokens -= cost
			b.mu.Unlock()
			return nil
		}
		need := cost - b.tokens
		wait := time.Duration(need / b.rate * float64(time.Second))
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		b.mu.Unlock()

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}
