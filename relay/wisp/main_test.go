// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)

package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPolicyBlockedIPs(t *testing.T) {
	cases := []struct {
		ip            string
		allowLoopback bool
		blocked       bool
	}{
		{"127.0.0.1", false, true},
		{"127.0.0.1", true, false},
		{"::1", false, true},
		{"::1", true, false},
		{"::ffff:127.0.0.1", false, true},
		{"::ffff:10.0.0.1", false, true},
		{"10.0.0.1", false, true},
		{"172.16.0.1", false, true},
		{"192.168.1.1", false, true},
		{"169.254.169.254", false, true},
		{"100.64.0.1", false, true},
		{"198.18.0.1", false, true},
		{"0.0.0.0", false, true},
		{"224.0.0.1", false, true},
		{"fc00::1", false, true},
		{"fe80::1", false, true},
		{"93.184.216.34", false, false},
		{"1.1.1.1", false, false},
		{"2606:4700:4700::1111", false, false},
	}
	for _, tc := range cases {
		addr := netip.MustParseAddr(tc.ip)
		got := isBlockedIP(addr, tc.allowLoopback)
		if got != tc.blocked {
			t.Errorf("isBlockedIP(%s, allowLoopback=%v) = %v, want %v", tc.ip, tc.allowLoopback, got, tc.blocked)
		}
	}
}

type testWSClient struct {
	conn net.Conn
	br   *bufio.Reader
	mu   sync.Mutex
}

func dialTestWS(t *testing.T, rawURL string, origin string) (*testWSClient, int, error) {
	t.Helper()
	addr := strings.TrimPrefix(rawURL, "http://")
	path := "/"
	if i := strings.IndexByte(addr, '/'); i >= 0 {
		path = addr[i:]
		addr = addr[:i]
	}
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return nil, 0, err
	}
	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	key := base64.StdEncoding.EncodeToString(keyBytes[:])

	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n", path, addr, key)
	if origin != "" {
		req += fmt.Sprintf("Origin: %s\r\n", origin)
	}
	req += "\r\n"
	if _, err := conn.Write([]byte(req)); err != nil {
		conn.Close()
		return nil, 0, err
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		conn.Close()
		return nil, 0, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		conn.Close()
		return nil, resp.StatusCode, fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	return &testWSClient{conn: conn, br: br}, resp.StatusCode, nil
}

func (c *testWSClient) writeBinary(payload []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var hdr [14]byte
	hdr[0] = 0x80 | opBinary
	n := len(payload)
	var hlen int
	switch {
	case n < 126:
		hdr[1] = 0x80 | byte(n)
		hlen = 2
	case n <= 0xffff:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hlen = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hlen = 10
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	copy(hdr[hlen:hlen+4], mask[:])
	hlen += 4
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ mask[i&3]
	}
	if _, err := c.conn.Write(hdr[:hlen]); err != nil {
		return err
	}
	if n > 0 {
		if _, err := c.conn.Write(masked); err != nil {
			return err
		}
	}
	return nil
}

func (c *testWSClient) readBinary(timeout time.Duration) ([]byte, error) {
	_ = c.conn.SetReadDeadline(time.Now().Add(timeout))
	var hdr [2]byte
	if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
		return nil, err
	}
	length := uint64(hdr[1] & 0x7f)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(c.br, ext[:]); err != nil {
			return nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	buf := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(c.br, buf); err != nil {
			return nil, err
		}
	}
	return buf, nil
}

func (c *testWSClient) close() { _ = c.conn.Close() }

func makeConnectPkt(id uint32, stType byte, port uint16, host string) []byte {
	b := make([]byte, 8+len(host))
	b[0] = wispConnect
	binary.LittleEndian.PutUint32(b[1:5], id)
	b[5] = stType
	binary.LittleEndian.PutUint16(b[6:8], port)
	copy(b[8:], host)
	return b
}

func makeDataPkt(id uint32, data []byte) []byte {
	b := make([]byte, 5+len(data))
	b[0] = wispData
	binary.LittleEndian.PutUint32(b[1:5], id)
	copy(b[5:], data)
	return b
}

func startEchoTCP(t *testing.T) (uint16, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	return uint16(ln.Addr().(*net.TCPAddr).Port), func() { _ = ln.Close() }
}

func startEchoUDP(t *testing.T) (uint16, func()) {
	t.Helper()
	pc, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		buf := make([]byte, 4096)
		for {
			n, addr, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = pc.WriteTo(buf[:n], addr)
		}
	}()
	return uint16(pc.LocalAddr().(*net.UDPAddr).Port), func() { _ = pc.Close() }
}

func TestWispTCPAndUDPEcho(t *testing.T) {
	tcpPort, stopTCP := startEchoTCP(t)
	defer stopTCP()
	udpPort, stopUDP := startEchoUDP(t)
	defer stopUDP()

	p := defaultPolicy()
	p.AllowLoopback = true
	srv := httptest.NewServer(NewRelay(p))
	defer srv.Close()

	ws, _, err := dialTestWS(t, srv.URL, "")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.close()

	// Expect initial CONTINUE on stream 0
	pkt, err := ws.readBinary(2 * time.Second)
	if err != nil || len(pkt) != 9 || pkt[0] != wispContinue || binary.LittleEndian.Uint32(pkt[1:5]) != 0 {
		t.Fatalf("bad initial CONTINUE: %x err=%v", pkt, err)
	}

	// TCP echo
	if err := ws.writeBinary(makeConnectPkt(1, wispTCP, tcpPort, "127.0.0.1")); err != nil {
		t.Fatal(err)
	}
	msg := []byte("hello-wisp-tcp")
	if err := ws.writeBinary(makeDataPkt(1, msg)); err != nil {
		t.Fatal(err)
	}
	got, err := ws.readBinary(2 * time.Second)
	if err != nil || got[0] != wispData || binary.LittleEndian.Uint32(got[1:5]) != 1 || !bytes.Equal(got[5:], msg) {
		t.Fatalf("bad TCP echo: %x err=%v", got, err)
	}

	// UDP echo
	if err := ws.writeBinary(makeConnectPkt(2, wispUDP, udpPort, "127.0.0.1")); err != nil {
		t.Fatal(err)
	}
	umsg := []byte("hello-wisp-udp")
	if err := ws.writeBinary(makeDataPkt(2, umsg)); err != nil {
		t.Fatal(err)
	}
	ugot, err := ws.readBinary(2 * time.Second)
	if err != nil || ugot[0] != wispData || binary.LittleEndian.Uint32(ugot[1:5]) != 2 || !bytes.Equal(ugot[5:], umsg) {
		t.Fatalf("bad UDP echo: %x err=%v", ugot, err)
	}
}

func TestWispAbuseRefusals(t *testing.T) {
	p := defaultPolicy()
	p.AllowedOrigins = map[string]struct{}{"https://android-wasm.dev": {}}
	p.AllowLoopback = false
	srv := httptest.NewServer(NewRelay(p))
	defer srv.Close()

	// Wrong origin -> 403
	_, code, err := dialTestWS(t, srv.URL, "https://evil.example")
	if err == nil || code != http.StatusForbidden {
		t.Fatalf("expected 403 for wrong origin, got code=%d err=%v", code, err)
	}

	// Valid origin -> connected
	ws, _, err := dialTestWS(t, srv.URL, "https://android-wasm.dev")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.close()
	_, _ = ws.readBinary(2 * time.Second) // stream 0 CONTINUE

	blockedTargets := []struct {
		id   uint32
		host string
		port uint16
	}{
		{1, "10.0.0.1", 80},
		{2, "127.0.0.1", 80},
		{3, "169.254.169.254", 80},
		{4, "::1", 80},
		{5, "1.1.1.1", 25},
		{6, "1.1.1.1", 587},
	}
	for _, bt := range blockedTargets {
		if err := ws.writeBinary(makeConnectPkt(bt.id, wispTCP, bt.port, bt.host)); err != nil {
			t.Fatal(err)
		}
		pkt, err := ws.readBinary(2 * time.Second)
		if err != nil {
			t.Fatalf("target %s:%d: read err=%v", bt.host, bt.port, err)
		}
		if len(pkt) != 6 || pkt[0] != wispClose || binary.LittleEndian.Uint32(pkt[1:5]) != bt.id || pkt[5] != closeBlocked {
			t.Fatalf("target %s:%d: expected CLOSE 0x48, got %x", bt.host, bt.port, pkt)
		}
	}
}

func TestWisp20ParallelSessions(t *testing.T) {
	tcpPort, stopTCP := startEchoTCP(t)
	defer stopTCP()

	p := defaultPolicy()
	p.AllowLoopback = true
	p.MaxSessionsPerIP = 32
	srv := httptest.NewServer(NewRelay(p))
	defer srv.Close()

	const N = 20
	var wg sync.WaitGroup
	errCh := make(chan error, N)
	for i := 0; i < N; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ws, _, err := dialTestWS(t, srv.URL, "")
			if err != nil {
				errCh <- fmt.Errorf("sess %d dial: %w", idx, err)
				return
			}
			defer ws.close()
			if _, err := ws.readBinary(3 * time.Second); err != nil {
				errCh <- fmt.Errorf("sess %d init: %w", idx, err)
				return
			}
			if err := ws.writeBinary(makeConnectPkt(1, wispTCP, tcpPort, "127.0.0.1")); err != nil {
				errCh <- fmt.Errorf("sess %d connect: %w", idx, err)
				return
			}
			want := []byte(fmt.Sprintf("session-%02d-ok", idx))
			if err := ws.writeBinary(makeDataPkt(1, want)); err != nil {
				errCh <- fmt.Errorf("sess %d data: %w", idx, err)
				return
			}
			got, err := ws.readBinary(3 * time.Second)
			if err != nil || len(got) < 5 || got[0] != wispData || !bytes.Equal(got[5:], want) {
				errCh <- fmt.Errorf("sess %d echo mismatch: got=%x err=%v", idx, got, err)
				return
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Error(err)
	}
}
