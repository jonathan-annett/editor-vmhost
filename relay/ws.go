package main

// A WebSocket server connection (RFC 6455), as much of it as a Wisp relay
// needs: binary messages, no extensions. Written here rather than taken from a
// library so that the relay is one file to build with nothing to download.

import (
	"bufio"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	opContinuation = 0x0
	opText         = 0x1
	opBinary       = 0x2
	opClose        = 0x8
	opPing         = 0x9
	opPong         = 0xA

	// The kernel's client sends packets of 64 KiB at most; this leaves room and still bounds what one message can hold.
	maxMessage = 1 << 20
	// A client that takes nothing for this long is gone.
	writeTimeout = 60 * time.Second
	// The relay pings every pingEvery; a client that is there answers, so silence for readTimeout means it is not.
	pingEvery   = 30 * time.Second
	readTimeout = 90 * time.Second
)

var errProtocol = errors.New("websocket: protocol error")

type wsConn struct {
	c   net.Conn
	br  *bufio.Reader
	wmu sync.Mutex
}

func headerHas(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for _, t := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(t), token) {
				return true
			}
		}
	}
	return false
}

// isUpgrade says whether a request asks to become a WebSocket at all.
func isUpgrade(r *http.Request) bool {
	return headerHas(r.Header, "Connection", "upgrade") && headerHas(r.Header, "Upgrade", "websocket")
}

// upgrade answers the handshake and takes the connection over.
func upgrade(w http.ResponseWriter, r *http.Request) (*wsConn, error) {
	key := r.Header.Get("Sec-WebSocket-Key")
	if raw, err := base64.StdEncoding.DecodeString(key); r.Method != http.MethodGet || err != nil || len(raw) != 16 ||
		r.Header.Get("Sec-WebSocket-Version") != "13" {
		http.Error(w, "bad websocket handshake", http.StatusBadRequest)
		return nil, errProtocol
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "cannot upgrade", http.StatusInternalServerError)
		return nil, errProtocol
	}
	c, rw, err := hj.Hijack()
	if err != nil {
		return nil, err
	}
	sum := sha1.Sum([]byte(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	resp := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
		base64.StdEncoding.EncodeToString(sum[:]) + "\r\n"
	// A browser that offered subprotocols fails the connection unless one is chosen: take the first.
	if offered := r.Header.Get("Sec-WebSocket-Protocol"); offered != "" {
		first := strings.TrimSpace(strings.Split(offered, ",")[0])
		if first != "" && !strings.ContainsAny(first, "\r\n") {
			resp += "Sec-WebSocket-Protocol: " + first + "\r\n"
		}
	}
	c.SetDeadline(time.Now().Add(writeTimeout))
	if _, err := c.Write([]byte(resp + "\r\n")); err != nil {
		c.Close()
		return nil, err
	}
	c.SetDeadline(time.Time{})
	return &wsConn{c: c, br: rw.Reader}, nil
}

// write sends one whole frame. Safe from several goroutines.
func (w *wsConn) write(op byte, payload []byte) error {
	var head [10]byte
	head[0] = 0x80 | op
	n := 2
	switch {
	case len(payload) < 126:
		head[1] = byte(len(payload))
	case len(payload) < 1<<16:
		head[1] = 126
		binary.BigEndian.PutUint16(head[2:], uint16(len(payload)))
		n = 4
	default:
		head[1] = 127
		binary.BigEndian.PutUint64(head[2:], uint64(len(payload)))
		n = 10
	}
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.c.SetWriteDeadline(time.Now().Add(writeTimeout))
	bufs := net.Buffers{head[:n], payload}
	_, err := bufs.WriteTo(w.c)
	return err
}

// readMessage gives the next binary message. Pings are answered and pongs
// dropped on the way; a close frame, a text message, an unmasked frame or
// anything else out of order ends the connection with an error.
func (w *wsConn) readMessage() ([]byte, error) {
	var msg []byte
	started := false
	for {
		w.c.SetReadDeadline(time.Now().Add(readTimeout))
		var head [2]byte
		if _, err := io.ReadFull(w.br, head[:]); err != nil {
			return nil, err
		}
		fin, op := head[0]&0x80 != 0, head[0]&0x0F
		if head[0]&0x70 != 0 || head[1]&0x80 == 0 { // an extension's bits, or a client frame without a mask
			return nil, errProtocol
		}
		size := uint64(head[1] & 0x7F)
		switch size {
		case 126:
			var b [2]byte
			if _, err := io.ReadFull(w.br, b[:]); err != nil {
				return nil, err
			}
			size = uint64(binary.BigEndian.Uint16(b[:]))
		case 127:
			var b [8]byte
			if _, err := io.ReadFull(w.br, b[:]); err != nil {
				return nil, err
			}
			size = binary.BigEndian.Uint64(b[:])
		}
		control := op >= 0x8
		if (control && (size > 125 || !fin)) || size > maxMessage || uint64(len(msg))+size > maxMessage {
			return nil, errProtocol
		}
		var mask [4]byte
		if _, err := io.ReadFull(w.br, mask[:]); err != nil {
			return nil, err
		}
		payload := make([]byte, size)
		if _, err := io.ReadFull(w.br, payload); err != nil {
			return nil, err
		}
		for i := range payload {
			payload[i] ^= mask[i&3]
		}
		switch op {
		case opPing:
			if err := w.write(opPong, payload); err != nil {
				return nil, err
			}
		case opPong:
		case opClose:
			w.write(opClose, nil)
			return nil, io.EOF
		case opBinary:
			if started {
				return nil, errProtocol
			}
			started, msg = true, payload
			if fin {
				return msg, nil
			}
		case opContinuation:
			if !started {
				return nil, errProtocol
			}
			msg = append(msg, payload...)
			if fin {
				return msg, nil
			}
		default: // text, or an opcode that does not exist
			return nil, errProtocol
		}
	}
}

func (w *wsConn) close() { w.c.Close() }
