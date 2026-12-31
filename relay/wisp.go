package main

// The relay: Wisp version 1 over a WebSocket, TCP streams only, and only to
// the listed hosts on port 443. Its refusals and their reasons are those of
// the Wisp server for Node (wisp-js) set up the same way, so that either can
// stand in for the other.

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	pktConnect  = 0x01
	pktData     = 0x02
	pktContinue = 0x03
	pktClose    = 0x04

	streamTCP = 0x01
	streamUDP = 0x02

	reasonVoluntary = 0x02
	reasonNetwork   = 0x03
	reasonInvalid   = 0x41
	reasonTimeout   = 0x43
	reasonRefused   = 0x44
	reasonBlocked   = 0x48
	reasonThrottled = 0x49

	allowedPort = 443
	// How many packets a client may send on a stream before it is told to go on.
	bufferSize = 128
	// What a stream holds for a server that is slow to take it. A client that keeps to its credit never fills it.
	queueSize         = 512
	streamsTotal      = 64
	streamsPerHost    = 16
	resolveTimeout    = 10 * time.Second
	dialTimeout       = 15 * time.Second
	queueFullPatience = 60 * time.Second
)

// Relay holds the two lists and how names are resolved and connections made
// (a test gives its own).
type Relay struct {
	Origins map[string]bool
	Hosts   map[string]bool
	Resolve func(ctx context.Context, host string) (netip.Addr, error)
	Dial    func(ctx context.Context, to netip.AddrPort) (net.Conn, error)
	Log     *log.Logger
}

func newRelay(origins, hosts map[string]bool) *Relay {
	return &Relay{
		Origins: origins,
		Hosts:   hosts,
		Resolve: resolveIPv4First,
		Dial: func(ctx context.Context, to netip.AddrPort) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", to.String())
		},
		Log: log.New(os.Stderr, "", log.LstdFlags),
	}
}

// resolveIPv4First gives a name's first IPv4 address, or its first address of any kind.
func resolveIPv4First(ctx context.Context, host string) (netip.Addr, error) {
	addrs, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return netip.Addr{}, err
	}
	for _, a := range addrs {
		if a.Unmap().Is4() {
			return a.Unmap(), nil
		}
	}
	if len(addrs) == 0 {
		return netip.Addr{}, errors.New("no address")
	}
	return addrs[0], nil
}

var blockedNets = func() []netip.Prefix {
	var out []netip.Prefix
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
		"203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4",
		"::/127", "64:ff9b::/96", "100::/64", "2001::/32", "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "ff00::/8",
	} {
		out = append(out, netip.MustParsePrefix(s))
	}
	return out
}()

// blockedAddr says whether an address is one the relay never connects to: this
// machine, a private or local network, or a range that only tunnels to one. A
// listed name that resolves there is refused like an unlisted one.
func blockedAddr(a netip.Addr) bool {
	a = a.Unmap()
	if !a.IsValid() || a.IsLoopback() || a.IsUnspecified() || a.IsPrivate() || a.IsMulticast() || a.IsLinkLocalUnicast() {
		return true
	}
	for _, p := range blockedNets {
		if p.Contains(a) {
			return true
		}
	}
	return false
}

// short quotes text from outside for the log, bounded.
func short(s string) string {
	if len(s) > 200 {
		s = s[:200]
	}
	return fmt.Sprintf("%q", s)
}

func refuse(w http.ResponseWriter, status int) {
	w.Header().Set("Connection", "close")
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(status)
}

func (r *Relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if !isUpgrade(req) {
		refuse(w, http.StatusNotFound)
		return
	}
	origin := req.Header.Get("Origin")
	if origin == "" || !r.Origins[origin] {
		if origin == "" {
			r.Log.Printf("refused origin: (none)")
		} else {
			r.Log.Printf("refused origin: %s", short(origin))
		}
		refuse(w, http.StatusForbidden)
		return
	}
	// Only "/" is the relay, with nothing after it.
	if req.RequestURI != "/" {
		refuse(w, http.StatusNotFound)
		return
	}
	ws, err := upgrade(w, req)
	if err != nil {
		return
	}
	(&conn{relay: r, ws: ws, streams: map[uint32]*stream{}, gone: make(chan struct{})}).run()
}

type conn struct {
	relay   *Relay
	ws      *wsConn
	mu      sync.Mutex
	streams map[uint32]*stream
	gone    chan struct{}
}

type stream struct {
	id   uint32
	host string
	out  chan []byte
	done chan struct{}
	mu   sync.Mutex
	tcp  net.Conn
}

func packet(kind byte, id uint32, payload ...byte) []byte {
	b := make([]byte, 5, 5+len(payload))
	b[0] = kind
	binary.LittleEndian.PutUint32(b[1:], id)
	return append(b, payload...)
}

func continuePacket(id uint32, remaining int) []byte {
	if remaining < 0 {
		remaining = 0
	}
	var n [4]byte
	binary.LittleEndian.PutUint32(n[:], uint32(remaining))
	return packet(pktContinue, id, n[:]...)
}

// send writes a packet to the client; if that fails the client is gone, and so is everything of it.
func (c *conn) send(p []byte) {
	if err := c.ws.write(opBinary, p); err != nil {
		c.ws.close()
	}
}

func (c *conn) run() {
	defer c.cleanup()
	c.send(continuePacket(0, bufferSize))
	go func() {
		t := time.NewTicker(pingEvery)
		defer t.Stop()
		for {
			select {
			case <-c.gone:
				return
			case <-t.C:
				if c.ws.write(opPing, nil) != nil {
					c.ws.close()
					return
				}
			}
		}
	}()
	for {
		msg, err := c.ws.readMessage()
		if err != nil {
			return
		}
		c.route(msg)
	}
}

func (c *conn) cleanup() {
	close(c.gone)
	c.mu.Lock()
	all := c.streams
	c.streams = map[uint32]*stream{}
	c.mu.Unlock()
	for _, s := range all {
		s.shut()
	}
	c.ws.close()
}

func (c *conn) route(msg []byte) {
	if len(msg) < 5 {
		return
	}
	kind, id, body := msg[0], binary.LittleEndian.Uint32(msg[1:5]), msg[5:]
	if id == 0 {
		return
	}
	c.mu.Lock()
	s := c.streams[id]
	c.mu.Unlock()
	switch kind {
	case pktConnect:
		if s == nil {
			c.connect(id, body)
		}
	case pktData:
		if s != nil {
			c.put(s, body)
		}
	case pktClose:
		if s != nil {
			c.closeStream(s, 0)
		}
	}
}

// connect answers a client's wish for a stream. Everything is settled from the
// lists before a name is looked up: an unlisted name causes no DNS query.
func (c *conn) connect(id uint32, body []byte) {
	if len(body) < 3 {
		c.send(packet(pktClose, id, reasonInvalid))
		return
	}
	kind, port, host := body[0], binary.LittleEndian.Uint16(body[1:3]), strings.ToLower(strings.TrimSpace(string(body[3:])))
	if kind != streamTCP && kind != streamUDP {
		c.send(packet(pktClose, id, reasonInvalid))
		return
	}
	if kind != streamTCP || !c.relay.Hosts[host] || port != allowedPort {
		c.relay.Log.Printf("refused stream to %s:%d", short(host), port)
		c.send(packet(pktClose, id, reasonBlocked))
		return
	}
	s := &stream{id: id, host: host, out: make(chan []byte, queueSize), done: make(chan struct{})}
	c.mu.Lock()
	sameHost := 0
	for _, other := range c.streams {
		if other.host == host {
			sameHost++
		}
	}
	full := len(c.streams) >= streamsTotal || sameHost >= streamsPerHost
	if !full {
		c.streams[id] = s
	}
	c.mu.Unlock()
	if full {
		c.relay.Log.Printf("refused stream to %s:%d: too many streams", short(host), port)
		c.send(packet(pktClose, id, reasonThrottled))
		return
	}
	go c.serve(s)
}

func dialReason(err error) byte {
	var ne net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		return reasonRefused
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		return reasonTimeout
	}
	return reasonNetwork
}

// serve connects a stream and carries it until either side ends it.
func (c *conn) serve(s *stream) {
	ctx, cancel := context.WithTimeout(context.Background(), resolveTimeout)
	addr, err := c.relay.Resolve(ctx, s.host)
	cancel()
	if err != nil {
		c.relay.Log.Printf("stream to %s failed: %v", short(s.host), err)
		c.closeStream(s, reasonNetwork)
		return
	}
	if blockedAddr(addr) {
		c.relay.Log.Printf("refused stream to %s: it resolves to %s", short(s.host), addr)
		c.closeStream(s, reasonBlocked)
		return
	}
	ctx, cancel = context.WithTimeout(context.Background(), dialTimeout)
	tcp, err := c.relay.Dial(ctx, netip.AddrPortFrom(addr, allowedPort))
	cancel()
	if err != nil {
		c.relay.Log.Printf("stream to %s failed: %v", short(s.host), err)
		c.closeStream(s, dialReason(err))
		return
	}
	s.mu.Lock()
	select {
	case <-s.done: // closed while it was connecting
		s.mu.Unlock()
		tcp.Close()
		return
	default:
	}
	s.tcp = tcp
	s.mu.Unlock()

	go func() { // server to client
		buf := make([]byte, 5+32*1024)
		buf[0] = pktData
		binary.LittleEndian.PutUint32(buf[1:], s.id)
		for {
			n, err := tcp.Read(buf[5:])
			if n > 0 {
				c.send(buf[:5+n])
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					c.closeStream(s, reasonVoluntary) // the server finished
				} else {
					c.closeStream(s, reasonNetwork) // tells nothing if the stream was closed already
				}
				return
			}
		}
	}()

	sent := 0 // client to server
	for {
		select {
		case <-s.done:
			return
		case data := <-s.out:
			if _, err := tcp.Write(data); err != nil {
				c.closeStream(s, reasonNetwork)
				return
			}
			sent++
			if sent%(bufferSize/2) == 0 {
				c.send(continuePacket(s.id, bufferSize-len(s.out)))
			}
		}
	}
}

// put queues a client's data for the server. A client that keeps to its credit
// never fills the queue; one that does is waited for, and then loses the stream.
func (c *conn) put(s *stream, data []byte) {
	select {
	case s.out <- data:
		return
	case <-s.done:
		return
	default:
	}
	t := time.NewTimer(queueFullPatience)
	defer t.Stop()
	select {
	case s.out <- data:
	case <-s.done:
	case <-c.gone:
	case <-t.C:
		c.closeStream(s, reasonThrottled)
	}
}

func (s *stream) shut() {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.done:
		return
	default:
	}
	close(s.done)
	if s.tcp != nil {
		s.tcp.Close()
	}
}

// closeStream ends a stream, once; with a reason, the client is told.
func (c *conn) closeStream(s *stream, reason byte) {
	c.mu.Lock()
	mine := c.streams[s.id] == s
	if mine {
		delete(c.streams, s.id)
	}
	c.mu.Unlock()
	s.shut()
	if mine && reason != 0 {
		c.send(packet(pktClose, s.id, reason))
	}
}
