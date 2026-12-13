// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 Vladislav Benkovskiy <https://codefather.dev>
// Part of android-wasm, https://github.com/codefather-labs/android-wasm (LICENSE, LICENSE-ATTRIBUTION.md)

package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const (
	wispConnect  = 0x01
	wispData     = 0x02
	wispContinue = 0x03
	wispClose    = 0x04

	wispTCP = 0x01
	wispUDP = 0x02

	closeUnspecified   = 0x01
	closeVoluntary     = 0x02
	closeNetworkError  = 0x03
	closeInvalidInfo   = 0x41
	closeUnreachable   = 0x42
	closeConnectTime   = 0x43
	closeRefused       = 0x44
	closeTransferTime  = 0x47
	closeBlocked       = 0x48
	closeThrottled     = 0x49
	initialStreamCreds = 128
	readChunkSize      = 32 * 1024
)

type Relay struct {
	Policy Policy

	mu       sync.Mutex
	sessions map[string]int
}

func NewRelay(p Policy) *Relay {
	return &Relay{
		Policy:   p,
		sessions: make(map[string]int),
	}
}

func (r *Relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if !r.Policy.CheckOrigin(req) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ip := r.Policy.ClientIP(req)
	if !r.acquireSession(ip) {
		http.Error(w, "too many sessions", http.StatusTooManyRequests)
		return
	}
	ws, err := upgradeWebSocket(w, req)
	if err != nil {
		r.releaseSession(ip)
		return
	}
	defer r.releaseSession(ip)
	defer ws.Close()

	sess := newWispSession(r.Policy, ws)
	sess.run()
}

func (r *Relay) acquireSession(ip string) bool {
	if r.Policy.MaxSessionsPerIP <= 0 {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sessions[ip] >= r.Policy.MaxSessionsPerIP {
		return false
	}
	r.sessions[ip]++
	return true
}

func (r *Relay) releaseSession(ip string) {
	if r.Policy.MaxSessionsPerIP <= 0 {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sessions[ip] <= 1 {
		delete(r.sessions, ip)
	} else {
		r.sessions[ip]--
	}
}

type wispStream struct {
	id     uint32
	udp    bool
	outCh  chan []byte
	cancel context.CancelFunc
	mu     sync.Mutex
	conn   net.Conn
	closed bool
}

func (s *wispStream) closeConn() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	conn := s.conn
	s.mu.Unlock()
	s.cancel()
	if conn != nil {
		_ = conn.Close()
	}
}

type wispSession struct {
	policy Policy
	ws     *wsConn
	ctx    context.Context
	cancel context.CancelFunc

	connectLim *tokenBucket
	bwLim      *tokenBucket

	mu      sync.Mutex
	streams map[uint32]*wispStream
}

func newWispSession(p Policy, ws *wsConn) *wispSession {
	ctx, cancel := context.WithCancel(context.Background())
	var bwLim *tokenBucket
	if p.BandwidthBPS > 0 {
		bwLim = newTokenBucket(float64(p.BandwidthBPS), float64(p.BandwidthBPS))
	}
	return &wispSession{
		policy:     p,
		ws:         ws,
		ctx:        ctx,
		cancel:     cancel,
		connectLim: newTokenBucket(p.ConnectRate, p.ConnectBurst),
		bwLim:      bwLim,
		streams:    make(map[uint32]*wispStream),
	}
}

func (s *wispSession) run() {
	defer s.closeAll()

	// Wisp v1 handshake: server sends CONTINUE on stream 0 with initial buffer credit.
	if err := s.sendContinue(0, initialStreamCreds); err != nil {
		return
	}

	for {
		op, msg, err := s.ws.ReadMessage(s.policy.IdleTimeout)
		if err != nil {
			return
		}
		if op != opBinary || len(msg) < 5 {
			continue
		}
		pktType := msg[0]
		streamID := binary.LittleEndian.Uint32(msg[1:5])
		payload := msg[5:]

		switch pktType {
		case wispConnect:
			s.handleConnect(streamID, payload)
		case wispData:
			s.handleData(streamID, payload)
		case wispClose:
			s.closeStream(streamID, 0, false)
		}
	}
}

func (s *wispSession) handleConnect(id uint32, payload []byte) {
	if id == 0 || len(payload) < 4 {
		_ = s.sendClose(id, closeInvalidInfo)
		return
	}
	streamType := payload[0]
	if streamType != wispTCP && streamType != wispUDP {
		_ = s.sendClose(id, closeInvalidInfo)
		return
	}
	port := binary.LittleEndian.Uint16(payload[1:3])
	host := string(payload[3:])

	if !s.connectLim.Allow(1) {
		_ = s.sendClose(id, closeThrottled)
		return
	}

	s.mu.Lock()
	if _, exists := s.streams[id]; exists {
		s.mu.Unlock()
		_ = s.sendClose(id, closeInvalidInfo)
		return
	}
	if s.policy.MaxStreams > 0 && len(s.streams) >= s.policy.MaxStreams {
		s.mu.Unlock()
		_ = s.sendClose(id, closeThrottled)
		return
	}
	stCtx, stCancel := context.WithCancel(s.ctx)
	st := &wispStream{
		id:     id,
		udp:    streamType == wispUDP,
		outCh:  make(chan []byte, initialStreamCreds),
		cancel: stCancel,
	}
	s.streams[id] = st
	s.mu.Unlock()

	go s.dialAndPump(stCtx, st, host, port)
}

func (s *wispSession) dialAndPump(ctx context.Context, st *wispStream, host string, port uint16) {
	dialCtx, cancel := context.WithTimeout(ctx, s.policy.DialTimeout)
	ip, err := s.policy.resolveAndFilter(dialCtx, host, port)
	if err != nil {
		cancel()
		s.closeStream(st.id, mapPolicyErr(err), true)
		return
	}

	network := "tcp"
	if st.udp {
		network = "udp"
	}
	addr := net.JoinHostPort(ip.String(), strconv.Itoa(int(port)))
	var d net.Dialer
	conn, err := d.DialContext(dialCtx, network, addr)
	cancel()
	if err != nil {
		s.closeStream(st.id, mapDialErr(err), true)
		return
	}

	st.mu.Lock()
	if st.closed {
		st.mu.Unlock()
		_ = conn.Close()
		return
	}
	st.conn = conn
	st.mu.Unlock()

	// Writer goroutine: client -> upstream socket
	go func() {
		consumed := 0
		for {
			select {
			case <-ctx.Done():
				return
			case data := <-st.outCh:
				if err := s.bwLim.Wait(ctx, float64(len(data))); err != nil {
					return
				}
				if _, err := conn.Write(data); err != nil {
					s.closeStream(st.id, closeNetworkError, true)
					return
				}
				if !st.udp {
					consumed++
					if consumed >= initialStreamCreds/2 {
						consumed = 0
						rem := uint32(cap(st.outCh) - len(st.outCh))
						_ = s.sendContinue(st.id, rem)
					}
				}
			}
		}
	}()

	// Reader loop: upstream socket -> client
	buf := make([]byte, readChunkSize)
	for {
		if s.policy.IdleTimeout > 0 {
			_ = conn.SetReadDeadline(time.Now().Add(s.policy.IdleTimeout))
		}
		n, rerr := conn.Read(buf)
		if n > 0 {
			if err := s.bwLim.Wait(ctx, float64(n)); err != nil {
				s.closeStream(st.id, closeVoluntary, false)
				return
			}
			if err := s.sendData(st.id, buf[:n]); err != nil {
				s.closeStream(st.id, closeNetworkError, false)
				return
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				s.closeStream(st.id, closeVoluntary, true)
			} else if ne, ok := rerr.(net.Error); ok && ne.Timeout() {
				s.closeStream(st.id, closeTransferTime, true)
			} else {
				s.closeStream(st.id, closeNetworkError, true)
			}
			return
		}
	}
}

func (s *wispSession) handleData(id uint32, payload []byte) {
	s.mu.Lock()
	st := s.streams[id]
	s.mu.Unlock()
	if st == nil {
		return
	}
	cp := make([]byte, len(payload))
	copy(cp, payload)
	select {
	case st.outCh <- cp:
	default:
		if !st.udp {
			// Client violated flow control credit.
			s.closeStream(id, closeThrottled, true)
		}
	}
}

func (s *wispSession) closeStream(id uint32, reason byte, notify bool) {
	s.mu.Lock()
	st, ok := s.streams[id]
	if ok {
		delete(s.streams, id)
	}
	s.mu.Unlock()
	if ok {
		st.closeConn()
		if notify {
			_ = s.sendClose(id, reason)
		}
	}
}

func (s *wispSession) closeAll() {
	s.cancel()
	s.mu.Lock()
	list := make([]*wispStream, 0, len(s.streams))
	for id, st := range s.streams {
		list = append(list, st)
		delete(s.streams, id)
	}
	s.mu.Unlock()
	for _, st := range list {
		st.closeConn()
	}
}

func (s *wispSession) sendContinue(id uint32, credit uint32) error {
	var pkt [9]byte
	pkt[0] = wispContinue
	binary.LittleEndian.PutUint32(pkt[1:5], id)
	binary.LittleEndian.PutUint32(pkt[5:9], credit)
	return s.ws.WriteBinary(pkt[:])
}

func (s *wispSession) sendData(id uint32, data []byte) error {
	pkt := make([]byte, 5+len(data))
	pkt[0] = wispData
	binary.LittleEndian.PutUint32(pkt[1:5], id)
	copy(pkt[5:], data)
	return s.ws.WriteBinary(pkt)
}

func (s *wispSession) sendClose(id uint32, reason byte) error {
	var pkt [6]byte
	pkt[0] = wispClose
	binary.LittleEndian.PutUint32(pkt[1:5], id)
	pkt[5] = reason
	return s.ws.WriteBinary(pkt[:])
}

func mapPolicyErr(err error) byte {
	switch {
	case errors.Is(err, errInvalidInfo):
		return closeInvalidInfo
	case errors.Is(err, errBlocked):
		return closeBlocked
	default:
		return closeUnreachable
	}
}

func mapDialErr(err error) byte {
	if errors.Is(err, context.DeadlineExceeded) {
		return closeConnectTime
	}
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		return closeConnectTime
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return closeRefused
	}
	if errors.Is(err, syscall.EHOSTUNREACH) || errors.Is(err, syscall.ENETUNREACH) {
		return closeUnreachable
	}
	log.Printf("[wisp] dial error: %v", err)
	return closeUnreachable
}
