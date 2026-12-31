package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const goodOrigin = "https://editor.example"

// A relay whose listed hosts "resolve" to a public address and whose
// connections go to a server of the test's, so that nothing leaves the machine.
type rig struct {
	t        *testing.T
	url      string
	resolved atomic.Int32
	dialed   atomic.Int32
	log      bytes.Buffer
	logMu    sync.Mutex
}

type lockedWriter struct{ r *rig }

func (w lockedWriter) Write(p []byte) (int, error) {
	w.r.logMu.Lock()
	defer w.r.logMu.Unlock()
	return w.r.log.Write(p)
}

func (r *rig) logged() string {
	r.logMu.Lock()
	defer r.logMu.Unlock()
	return r.log.String()
}

func newRig(t *testing.T, upstream func(net.Conn)) *rig {
	t.Helper()
	r := &rig{t: t}
	relay := newRelay(map[string]bool{goodOrigin: true}, map[string]bool{"good.example": true, "other.example": true, "inside.example": true, "down.example": true})
	relay.Log = log.New(lockedWriter{r}, "", 0)
	relay.Resolve = func(_ context.Context, host string) (netip.Addr, error) {
		r.resolved.Add(1)
		if host == "inside.example" {
			return netip.MustParseAddr("10.1.2.3"), nil
		}
		return netip.MustParseAddr("93.184.216.34"), nil
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go upstream(c)
		}
	}()
	relay.Dial = func(ctx context.Context, to netip.AddrPort) (net.Conn, error) {
		r.dialed.Add(1)
		if to.Port() != 443 || to.Addr().String() != "93.184.216.34" {
			return nil, fmt.Errorf("the relay dialled %s", to)
		}
		var d net.Dialer
		return d.DialContext(ctx, "tcp", ln.Addr().String())
	}
	srv := httptest.NewServer(relay)
	t.Cleanup(srv.Close)
	r.url = srv.URL
	return r
}

func echo(c net.Conn) { io.Copy(c, c); c.Close() }

// A WebSocket client, as little of one as the tests need.
type client struct {
	t  *testing.T
	c  net.Conn
	br *bufio.Reader
	// The relay may hang up while this is still writing: a test of what it refuses.
	mayFail bool
}

// handshake asks for an upgrade and gives the status of the answer.
func handshake(t *testing.T, url, path string, headers map[string]string) (int, net.Conn, *bufio.Reader) {
	t.Helper()
	c, err := net.Dial("tcp", strings.TrimPrefix(url, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	key := make([]byte, 16)
	rand.Read(key)
	req := "GET " + path + " HTTP/1.1\r\nHost: relay\r\n"
	all := map[string]string{"Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": base64.StdEncoding.EncodeToString(key)}
	for k, v := range headers {
		if v == "" {
			delete(all, k)
		} else {
			all[k] = v
		}
	}
	for k, v := range all {
		req += k + ": " + v + "\r\n"
	}
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.Write([]byte(req + "\r\n")); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(c)
	resp, err := http.ReadResponse(br, nil)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, c, br
}

func connect(t *testing.T, r *rig) *client {
	t.Helper()
	status, c, br := handshake(t, r.url, "/", map[string]string{"Origin": goodOrigin})
	if status != 101 {
		t.Fatalf("handshake: status %d", status)
	}
	cl := &client{t: t, c: c, br: br}
	if kind, id, body := cl.read(); kind != pktContinue || id != 0 || binary.LittleEndian.Uint32(body) != bufferSize {
		t.Fatalf("first packet: kind %d, stream %d, %v", kind, id, body)
	}
	return cl
}

func (cl *client) frame(op byte, fin, masked bool, payload []byte) {
	cl.t.Helper()
	b := []byte{op}
	if fin {
		b[0] |= 0x80
	}
	m := byte(0)
	if masked {
		m = 0x80
	}
	switch {
	case len(payload) < 126:
		b = append(b, m|byte(len(payload)))
	case len(payload) < 1<<16:
		b = append(b, m|126, 0, 0)
		binary.BigEndian.PutUint16(b[2:], uint16(len(payload)))
	default:
		b = append(b, m|127, 0, 0, 0, 0, 0, 0, 0, 0)
		binary.BigEndian.PutUint64(b[2:], uint64(len(payload)))
	}
	if masked {
		mask := []byte{1, 2, 3, 4}
		b = append(b, mask...)
		for i, v := range payload {
			b = append(b, v^mask[i&3])
		}
	} else {
		b = append(b, payload...)
	}
	cl.c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if _, err := cl.c.Write(b); err != nil && !cl.mayFail {
		cl.t.Fatal(err)
	}
}

func (cl *client) send(p []byte) { cl.t.Helper(); cl.frame(opBinary, true, true, p) }

func (cl *client) open(id uint32, kind byte, port uint16, host string) {
	cl.t.Helper()
	body := []byte{kind, 0, 0}
	binary.LittleEndian.PutUint16(body[1:], port)
	cl.send(packet(pktConnect, id, append(body, host...)...))
}

// readFrame gives the next frame from the relay, or an error when it has gone.
func (cl *client) readFrame() (byte, []byte, error) {
	cl.c.SetReadDeadline(time.Now().Add(10 * time.Second))
	var head [2]byte
	if _, err := io.ReadFull(cl.br, head[:]); err != nil {
		return 0, nil, err
	}
	if head[1]&0x80 != 0 {
		return 0, nil, errors.New("a masked frame from the server")
	}
	size := uint64(head[1])
	switch size {
	case 126:
		var b [2]byte
		io.ReadFull(cl.br, b[:])
		size = uint64(binary.BigEndian.Uint16(b[:]))
	case 127:
		var b [8]byte
		io.ReadFull(cl.br, b[:])
		size = binary.BigEndian.Uint64(b[:])
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(cl.br, payload); err != nil {
		return 0, nil, err
	}
	return head[0] & 0x0F, payload, nil
}

// read gives the next Wisp packet.
func (cl *client) read() (kind byte, id uint32, body []byte) {
	cl.t.Helper()
	for {
		op, payload, err := cl.readFrame()
		if err != nil {
			cl.t.Fatalf("reading from the relay: %v", err)
		}
		if op == opPing || op == opPong {
			continue
		}
		if op != opBinary || len(payload) < 5 {
			cl.t.Fatalf("frame %d of %d bytes", op, len(payload))
		}
		return payload[0], binary.LittleEndian.Uint32(payload[1:5]), payload[5:]
	}
}

func (cl *client) wantClose(id uint32, reason byte) {
	cl.t.Helper()
	kind, got, body := cl.read()
	if kind != pktClose || got != id || len(body) != 1 || body[0] != reason {
		cl.t.Fatalf("want CLOSE 0x%02x on stream %d; got kind %d, stream %d, %x", reason, id, kind, got, body)
	}
}

func TestWhoMayUseIt(t *testing.T) {
	r := newRig(t, echo)
	for _, c := range []struct {
		name    string
		path    string
		headers map[string]string
		want    int
	}{
		{"no origin", "/", nil, 403},
		{"another site", "/", map[string]string{"Origin": "https://elsewhere.example"}, 403},
		{"the same host by http", "/", map[string]string{"Origin": "http://editor.example"}, 403},
		{"the origin with a slash", "/", map[string]string{"Origin": goodOrigin + "/"}, 403},
		{"the origin in capitals", "/", map[string]string{"Origin": "https://EDITOR.example"}, 403},
		{"another path", "/wisp/", map[string]string{"Origin": goodOrigin}, 404},
		{"a query", "/?x=1", map[string]string{"Origin": goodOrigin}, 404},
		{"a host to proxy to in the path", "/good.example:443", map[string]string{"Origin": goodOrigin}, 404},
		{"not a websocket", "/", map[string]string{"Origin": goodOrigin, "Upgrade": ""}, 404},
		{"an old websocket version", "/", map[string]string{"Origin": goodOrigin, "Sec-WebSocket-Version": "8"}, 400},
		{"the listed origin", "/", map[string]string{"Origin": goodOrigin}, 101},
	} {
		if status, _, _ := handshake(t, r.url, c.path, c.headers); status != c.want {
			t.Errorf("%s: status %d, want %d", c.name, status, c.want)
		}
	}
	if !strings.Contains(r.logged(), `refused origin: "https://elsewhere.example"`) || !strings.Contains(r.logged(), "refused origin: (none)") {
		t.Errorf("the log does not say who was refused:\n%s", r.logged())
	}
}

func TestWhereItConnects(t *testing.T) {
	r := newRig(t, echo)
	cl := connect(t, r)
	id := uint32(0)
	refused := func(kind byte, port uint16, host string, reason byte) {
		t.Helper()
		id++
		cl.open(id, kind, port, host)
		cl.wantClose(id, reason)
	}
	refused(streamTCP, 443, "unlisted.example", reasonBlocked)
	refused(streamTCP, 443, "good.example.", reasonBlocked)
	refused(streamTCP, 443, "sub.good.example", reasonBlocked)
	refused(streamTCP, 443, "good.example.evil.example", reasonBlocked)
	refused(streamTCP, 443, "127.0.0.1", reasonBlocked)
	refused(streamTCP, 443, "93.184.216.34", reasonBlocked)
	refused(streamTCP, 443, "", reasonBlocked)
	refused(streamTCP, 80, "good.example", reasonBlocked)
	refused(streamTCP, 22, "good.example", reasonBlocked)
	refused(streamUDP, 443, "good.example", reasonBlocked)
	refused(9, 443, "good.example", reasonInvalid)
	if n := r.resolved.Load(); n != 0 {
		t.Errorf("%d names were looked up for streams that the lists refuse", n)
	}
	// A listed name that resolves into a private network is refused too, and never dialled.
	refused(streamTCP, 443, "inside.example", reasonBlocked)
	if n := r.dialed.Load(); n != 0 {
		t.Errorf("%d connections were made for refused streams", n)
	}
	// And the listed one, in any case of letters, is carried.
	id++
	cl.open(id, streamTCP, 443, " Good.Example ")
	cl.send(packet(pktData, id, []byte("hello")...))
	if kind, got, body := cl.read(); kind != pktData || got != id || string(body) != "hello" {
		t.Fatalf("kind %d, stream %d, %q", kind, got, body)
	}
}

func TestCarriesAStream(t *testing.T) {
	r := newRig(t, echo)
	cl := connect(t, r)
	cl.open(7, streamTCP, 443, "good.example")
	var want bytes.Buffer
	for i := 0; i < bufferSize; i++ {
		part := bytes.Repeat([]byte{byte(i)}, 1000)
		want.Write(part)
		cl.send(packet(pktData, 7, part...))
	}
	var got bytes.Buffer
	continues := 0
	for got.Len() < want.Len() || continues < 2 {
		kind, id, body := cl.read()
		if id != 7 {
			t.Fatalf("stream %d", id)
		}
		switch kind {
		case pktData:
			got.Write(body)
		case pktContinue:
			continues++
			if n := binary.LittleEndian.Uint32(body); n == 0 || n > bufferSize {
				t.Fatalf("CONTINUE with %d", n)
			}
		default:
			t.Fatalf("kind %d", kind)
		}
	}
	if !bytes.Equal(got.Bytes(), want.Bytes()) {
		t.Fatal("what came back is not what was sent")
	}
	// The client closes: the relay says nothing more of the stream, and data for it is dropped.
	cl.send(packet(pktClose, 7, reasonVoluntary))
	cl.send(packet(pktData, 7, 'x'))
	cl.open(8, streamTCP, 443, "unlisted.example")
	cl.wantClose(8, reasonBlocked)
}

func TestTheServerEnds(t *testing.T) {
	r := newRig(t, func(c net.Conn) { c.Write([]byte("bye")); c.Close() })
	cl := connect(t, r)
	cl.open(3, streamTCP, 443, "good.example")
	if kind, _, body := cl.read(); kind != pktData || string(body) != "bye" {
		t.Fatalf("kind %d, %q", kind, body)
	}
	cl.wantClose(3, reasonVoluntary)
}

func TestAMessageInParts(t *testing.T) {
	r := newRig(t, echo)
	cl := connect(t, r)
	cl.open(1, streamTCP, 443, "good.example")
	p := packet(pktData, 1, []byte("in three parts")...)
	cl.frame(opBinary, false, true, p[:3])
	cl.frame(opPing, true, true, []byte("between"))
	cl.frame(opContinuation, false, true, p[3:9])
	cl.frame(opContinuation, true, true, p[9:])
	if op, payload, err := cl.readFrame(); err != nil || op != opPong || string(payload) != "between" {
		t.Fatalf("frame %d %q %v", op, payload, err)
	}
	if kind, _, body := cl.read(); kind != pktData || string(body) != "in three parts" {
		t.Fatalf("kind %d, %q", kind, body)
	}
}

func TestBadFramesEndTheConnection(t *testing.T) {
	r := newRig(t, echo)
	for name, bad := range map[string]func(*client){
		"not masked":        func(cl *client) { cl.frame(opBinary, true, false, packet(pktData, 1, 'x')) },
		"text":              func(cl *client) { cl.frame(opText, true, true, []byte("hello")) },
		"too large":         func(cl *client) { cl.frame(opBinary, true, true, make([]byte, maxMessage+1)) },
		"a part of nothing": func(cl *client) { cl.frame(opContinuation, true, true, []byte("x")) },
	} {
		cl := connect(t, r)
		cl.mayFail = true
		bad(cl)
		for {
			_, _, err := cl.readFrame()
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				t.Errorf("%s: the relay went on", name)
			}
			if err != nil {
				break
			}
		}
	}
}

func TestStreamLimits(t *testing.T) {
	r := newRig(t, echo)
	cl := connect(t, r)
	for id := uint32(1); id <= streamsPerHost; id++ {
		cl.open(id, streamTCP, 443, "good.example")
	}
	cl.open(100, streamTCP, 443, "good.example")
	cl.wantClose(100, reasonThrottled)
	// Another host still has room, and a closed stream gives its place back.
	cl.open(101, streamTCP, 443, "other.example")
	cl.send(packet(pktData, 101, 'a'))
	if kind, id, body := cl.read(); kind != pktData || id != 101 || string(body) != "a" {
		t.Fatalf("kind %d, stream %d, %q", kind, id, body)
	}
	cl.send(packet(pktClose, 1, reasonVoluntary))
	cl.send(packet(pktData, 101, 'b')) // answered only after the close was handled
	cl.read()
	cl.open(102, streamTCP, 443, "good.example")
	cl.send(packet(pktData, 102, 'c'))
	if kind, id, body := cl.read(); kind != pktData || id != 102 || string(body) != "c" {
		t.Fatalf("kind %d, stream %d, %q", kind, id, body)
	}
}

func TestBlockedAddresses(t *testing.T) {
	for _, a := range []string{"127.0.0.1", "10.0.0.1", "172.16.5.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1",
		"255.255.255.255", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::", "2001:db8::1"} {
		if !blockedAddr(netip.MustParseAddr(a)) {
			t.Errorf("%s is not blocked", a)
		}
	}
	for _, a := range []string{"93.184.216.34", "104.16.0.1", "2606:4700::6810:1", "::ffff:93.184.216.34"} {
		if blockedAddr(netip.MustParseAddr(a)) {
			t.Errorf("%s is blocked", a)
		}
	}
}

func TestLists(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) { os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644) }
	write("allowed-origins.txt", "# pages\n\nhttps://a.example\nhttp://localhost:5173  # a comment after\n")
	write("allowed-hosts.txt", "# hosts\nRegistry.Example\n  b.example  \n")
	relay, err := load(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(relay.Origins) != 2 || !relay.Origins["https://a.example"] || !relay.Origins["http://localhost:5173"] {
		t.Errorf("origins: %v", relay.Origins)
	}
	if len(relay.Hosts) != 2 || !relay.Hosts["registry.example"] || !relay.Hosts["b.example"] {
		t.Errorf("hosts: %v", relay.Hosts)
	}
	for _, bad := range []string{"https://a.example/", "a.example", "https://A.example", "https://a.example:443", "https://a.example/path", "ftp://a.example", "https://*.example", "*"} {
		if _, err := parseOrigins([]string{bad}); err == nil {
			t.Errorf("origin %q was taken", bad)
		}
	}
	for _, bad := range []string{"*.example", "a.example:443", "https://a.example", "1.2.3.4", "a example", "a.example/x"} {
		if _, err := parseHosts([]string{bad}); err == nil {
			t.Errorf("host %q was taken", bad)
		}
	}
	// The examples here are lists the relay takes. The pages' one names nobody's site
	// (only .example); the hosts' one names public services, which the owner allowed.
	for _, name := range []string{"allowed-origins", "allowed-hosts"} {
		text, err := os.ReadFile(name + ".example.txt")
		if err != nil {
			t.Fatal(err)
		}
		write(name+".txt", string(text))
		for _, line := range strings.Split(string(text), "\n") {
			if line = strings.TrimSpace(line); name == "allowed-origins" && line != "" && !strings.HasPrefix(line, "#") && !strings.HasSuffix(line, ".example") {
				t.Errorf("%s.example.txt names %q: it names only .example sites", name, line)
			}
		}
	}
	if _, err := load(dir); err != nil {
		t.Errorf("the example lists: %v", err)
	}
}

// TestARunningRelay asks a relay that is already running (RELAY=127.0.0.1:5001,
// with ORIGIN one of its listed origins) what any relay here must answer
// without connecting anywhere: so another Wisp server set up the same way and
// this one can be put to the same questions.
func TestARunningRelay(t *testing.T) {
	addr, origin := os.Getenv("RELAY"), os.Getenv("ORIGIN")
	if addr == "" || origin == "" {
		t.Skip("set RELAY and ORIGIN to ask a running relay")
	}
	url := "http://" + addr
	for _, c := range []struct {
		name    string
		path    string
		headers map[string]string
		want    int
	}{
		{"no origin", "/", nil, 403},
		{"another site", "/", map[string]string{"Origin": "https://elsewhere.example"}, 403},
		{"the origin with a slash", "/", map[string]string{"Origin": origin + "/"}, 403},
		{"another path", "/wisp/", map[string]string{"Origin": origin}, 404},
		{"a host to proxy to in the path", "/listed.example:443", map[string]string{"Origin": origin}, 404},
		{"the listed origin", "/", map[string]string{"Origin": origin}, 101},
	} {
		if status, _, _ := handshake(t, url, c.path, c.headers); status != c.want {
			t.Errorf("%s: status %d, want %d", c.name, status, c.want)
		}
	}
	status, c, br := handshake(t, url, "/", map[string]string{"Origin": origin})
	if status != 101 {
		t.Fatalf("status %d", status)
	}
	cl := &client{t: t, c: c, br: br}
	if kind, id, body := cl.read(); kind != pktContinue || id != 0 || binary.LittleEndian.Uint32(body) != bufferSize {
		t.Fatalf("first packet: kind %d, stream %d, %v", kind, id, body)
	}
	for i, c := range []struct {
		kind   byte
		port   uint16
		host   string
		reason byte
	}{
		{streamTCP, 443, "unlisted.example", reasonBlocked},
		{streamTCP, 443, "listed.example.evil.example", reasonBlocked},
		{streamTCP, 443, "127.0.0.1", reasonBlocked},
		{streamTCP, 443, "1.1.1.1", reasonBlocked},
		{streamTCP, 80, "unlisted.example", reasonBlocked},
		{streamUDP, 443, "unlisted.example", reasonBlocked},
		{9, 443, "unlisted.example", reasonInvalid},
	} {
		cl.open(uint32(i+1), c.kind, c.port, c.host)
		cl.wantClose(uint32(i+1), c.reason)
	}
}
