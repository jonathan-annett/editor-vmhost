// A WebSocket server (RFC 6455) on this machine's own localhost, for the proof
// of the page's WebSocket (docs/ws-shim-proof.md). It is the server's end by
// hand, on node:http and node:crypto alone, so that it can also do what a
// well-behaved server never does: answer the handshake wrongly, drop the
// connection, send a frame that breaks the protocol.
//
// What it does is named by the path a socket asks for (see `behaviours`). The
// same server is used by the tests (Node) and by the check in a browser
// (scripts/ws-shim-check.mjs), so both ask the same things of it.
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const OP = { CONT: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

/** The Sec-WebSocket-Accept value for a key. */
export const acceptOf = (key) => createHash("sha1").update(key + GUID).digest("base64");

/** One frame as a server sends it (not masked). `first` is the whole first byte: FIN, reserved bits and opcode. */
export function serverFrame(first, payload = Buffer.alloc(0)) {
  const body = typeof payload === "string" ? Buffer.from(payload) : Buffer.from(payload.buffer ?? payload, payload.byteOffset ?? 0, payload.byteLength ?? payload.length);
  const n = body.length;
  let head;
  if (n < 126) head = Buffer.from([first, n]);
  else if (n < 65536) head = Buffer.from([first, 126, n >>> 8, n & 0xff]);
  else {
    head = Buffer.alloc(10);
    head[0] = first;
    head[1] = 127;
    head.writeUInt32BE(n, 6);
  }
  return Buffer.concat([head, body]);
}

/** The payload of a close frame: nothing at all without a code. */
export function closePayload(code, reason = "") {
  if (code === undefined || code === null) return Buffer.alloc(0);
  const text = Buffer.from(reason);
  const out = Buffer.alloc(2 + text.length);
  out.writeUInt16BE(code, 0);
  text.copy(out, 2);
  return out;
}

/** Bytes that tell their place, so that a part lost or moved is seen. */
export function pattern(n) {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >>> 8)) & 0xff;
  return out;
}

/** Bytes as they arrive, to take exact amounts from, without joining them again and again. */
class Inbox {
  parts = [];
  size = 0;
  push(chunk) {
    this.parts.push(chunk);
    this.size += chunk.length;
  }
  /** The first `n` bytes without taking them, or null if there are fewer. */
  peek(n) {
    if (this.size < n) return null;
    if (this.parts[0].length < n) this.parts = [Buffer.concat(this.parts)];
    return this.parts[0].subarray(0, n);
  }
  take(n) {
    const out = Buffer.from(this.peek(n));
    this.parts[0] = this.parts[0].subarray(n);
    if (!this.parts[0].length) this.parts.shift();
    this.size -= n;
    return out;
  }
}

/**
 * The server's end of one WebSocket on `socket`, after the handshake. It
 * joins a client's message sent in pieces, answers nothing by itself (not
 * even a ping or a goodbye): `on` says what to do.
 *   on.message(data, binary)   a whole message: a string, or a Buffer
 *   on.close(code, reason)     the client's goodbye (code undefined if it gave none)
 *   on.ping(payload), on.pong(payload)
 *   on.end()                   the connection is over, however it ended
 */
export function connection(socket, on = {}) {
  const inbox = new Inbox();
  let pieces = [];
  let kind = null;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    on.end?.();
  };
  const conn = {
    socket,
    /** What the client sent, in order: for a behaviour to tell of. */
    got: [],
    sentClose: false,
    gotClose: false,
    /** The code of the client's goodbye, once it came (null if it gave none). */
    closeCode: undefined,
    raw: (bytes) => void (socket.destroyed || socket.write(bytes)),
    text: (s) => conn.raw(serverFrame(0x81, s)),
    binary: (b) => conn.raw(serverFrame(0x82, b)),
    ping: (p = "") => conn.raw(serverFrame(0x89, p)),
    /** Says goodbye: with no code, a close frame with nothing in it. */
    close(code, reason = "") {
      if (conn.sentClose) return;
      conn.sentClose = true;
      conn.raw(serverFrame(0x88, closePayload(code, reason)));
      // The server is the one that ends the connection, once both have said goodbye.
      if (conn.gotClose) socket.end();
    },
    drop: () => socket.destroy(),
  };
  const read = () => {
    for (;;) {
      const head = inbox.peek(2);
      if (!head) return;
      const fin = (head[0] & 0x80) !== 0;
      const opcode = head[0] & 0x0f;
      let n = head[1] & 0x7f;
      let at = 2;
      if (n === 126) {
        const ext = inbox.peek(4);
        if (!ext) return;
        n = ext.readUInt16BE(2);
        at = 4;
      } else if (n === 127) {
        const ext = inbox.peek(10);
        if (!ext) return;
        n = ext.readUInt32BE(6);
        at = 10;
      }
      const masked = (head[1] & 0x80) !== 0;
      const whole = at + (masked ? 4 : 0) + n;
      if (inbox.size < whole) return;
      const frame = inbox.take(whole);
      if (!masked) return conn.drop(); // a client's frame is always masked
      const mask = frame.subarray(at, at + 4);
      const payload = frame.subarray(at + 4);
      for (let i = 0; i < n; i++) payload[i] ^= mask[i & 3];
      if (opcode === OP.PING) on.ping?.(payload);
      else if (opcode === OP.PONG) on.pong?.(payload);
      else if (opcode === OP.CLOSE) {
        conn.gotClose = true;
        const code = n >= 2 ? payload.readUInt16BE(0) : undefined;
        conn.closeCode = code ?? null;
        on.close?.(code, n >= 2 ? payload.subarray(2).toString() : "");
        if (conn.sentClose) socket.end();
      } else {
        if (opcode !== OP.CONT) kind = opcode;
        pieces.push(payload);
        if (!fin) continue;
        const data = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
        const binary = kind === OP.BINARY;
        pieces = [];
        kind = null;
        conn.got.push(binary ? `binary:${data.length}` : `text:${data.length > 20 ? data.length : data.toString()}`);
        on.message?.(binary ? data : data.toString(), binary);
      }
    }
  };
  socket.on("data", (chunk) => {
    inbox.push(chunk);
    read();
  });
  // A client that has ended its side is not kept (a server of node:http keeps a half-open connection unless told).
  socket.on("end", () => socket.end());
  socket.on("error", () => {});
  socket.on("close", end);
  return conn;
}

/**
 * Answers a WebSocket's opening request as a server should. `protocol` is the subprotocol chosen, if any. `said` is
 * for an answer no server should give: each of its entries is one more line that names a subprotocol, as it is given.
 */
export function accept(req, socket, protocol, said = []) {
  const lines = ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${acceptOf(req.headers["sec-websocket-key"])}`];
  if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
  for (const value of said) lines.push(`Sec-WebSocket-Protocol:${value}`);
  socket.write(lines.join("\r\n") + "\r\n\r\n");
}

/** As any server: every message comes back as it was, and the client's goodbye is answered with its own words. */
const echo = (conn) => ({
  message: (data, binary) => (binary ? conn.binary(data) : conn.text(data)),
  close: (code, reason) => conn.close(code, reason),
  ping: (payload) => conn.raw(serverFrame(0x8a, payload)),
});

/**
 * What the server does, by the path asked for. Each is given the request's
 * query, and returns what to do with the connection once it is open; or
 * answers the opening request itself (`refuse`).
 */
export const behaviours = {
  "/echo": (conn) => echo(conn),
  // As /echo, but the opening request is answered only after a while (`ms`, 300 if not said): for a client that
  // does not wait for the answer. A client that has gone by then is not answered.
  "/slow": (conn) => echo(conn),
  // Answers the client's goodbye with what it got before it: 4000 and the number of messages, and what they were.
  "/tally": (conn) => ({
    close: () => conn.close(4000 + conn.got.length, conn.got.join(",").slice(0, 120)),
  }),
  // Answers the client's goodbye with all it got before it and the goodbye itself: 4000, and for a reason the number
  // of messages, a sum over them that changes with any byte of any of them, with their kinds and with their order
  // (as `summed` in ws-scenarios.mjs), and the code and reason it was told. With `greet`, it first says hello.
  "/sum": (conn, query) => {
    let n = 0;
    let h = 0x811c9dc5;
    const add = (byte) => void (h = Math.imul(h ^ byte, 0x01000193) >>> 0);
    if (query.has("greet")) conn.text("hello");
    return {
      message: (data, binary) => {
        const bytes = binary ? data : Buffer.from(data);
        n++;
        add(binary ? 98 : 116);
        for (const byte of [bytes.length & 0xff, (bytes.length >>> 8) & 0xff, (bytes.length >>> 16) & 0xff, bytes.length >>> 24]) add(byte);
        for (let i = 0; i < bytes.length; i++) add(bytes[i]);
      },
      close: (code, reason) => conn.close(4000, `${n} #${h.toString(16)}, ${code === undefined ? "no code" : `code ${code} "${reason}"`}`),
    };
  },
  // Answers the client's goodbye with what it was told: 4000, and for a reason the code and the reason it got, or that there was none.
  "/told": (conn) => ({
    close: (code, reason) => conn.close(4000, code === undefined ? "no code" : `code ${code}, reason "${reason}"`),
  }),
  // Chooses the subprotocol named (offered or not), and says which were offered. `pick` is the one chosen, in a line
  // as a server writes it. Each `say` is a line that names a subprotocol with exactly what follows its colon: for a
  // line with nothing in it, one with spaces around the name, a list in one line, or more lines than one.
  "/protocol": (conn, query, req) => {
    conn.text(`offered:${req.headers["sec-websocket-protocol"] ?? ""}`);
    return echo(conn);
  },
  // Says goodbye first: with the code and reason named, or with none.
  "/close": (conn, query) => {
    conn.close(query.has("code") ? Number(query.get("code")) : undefined, query.get("reason") ?? "");
    return {};
  },
  // Ends the connection with no goodbye: at once, or at the first message, or at the client's goodbye, or in the
  // middle of a frame; or resets it.
  "/drop": (conn, query) => {
    if (query.get("after") === "message") return { message: () => conn.drop() };
    if (query.get("after") === "close") return { close: () => conn.drop() };
    if (query.get("at") === "frame") {
      // The head of a text of five bytes, and two of them.
      conn.raw(Buffer.from([0x81, 5, 65, 66]));
      conn.socket.end();
      return {};
    }
    // A reset can take with it what the client has not read yet, the handshake's answer too: the client is seen to
    // have that, by its answer to a ping, before the connection is reset.
    if (query.get("how") === "reset") {
      conn.ping("before the reset");
      return { pong: () => conn.socket.resetAndDestroy() };
    }
    conn.drop();
    return {};
  },
  // Hears the client's goodbye and says nothing.
  "/deaf": () => ({}),
  // One text and one binary message, each in pieces, with a ping between the pieces.
  "/fragments": (conn) => {
    conn.raw(Buffer.concat([serverFrame(0x01, "one "), serverFrame(0x89, "between"), serverFrame(0x00, "two "), serverFrame(0x80, "three")]));
    conn.raw(Buffer.concat([serverFrame(0x02, pattern(300).subarray(0, 100)), serverFrame(0x00, Buffer.alloc(0)), serverFrame(0x80, pattern(300).subarray(100))]));
    return echo(conn);
  },
  // A ping, and when it is answered, a message that says so.
  "/ping": (conn) => {
    conn.ping("are you there");
    return { ...echo(conn), pong: (payload) => conn.text(`pong:${payload}`) };
  },
  // Many messages at once, every fifth binary, then a goodbye.
  "/burst": (conn, query) => {
    const n = Number(query.get("n") ?? 100);
    const frames = [];
    for (let i = 0; i < n; i++) frames.push(i % 5 === 4 ? serverFrame(0x82, Buffer.from([i & 0xff, i >>> 8])) : serverFrame(0x81, `m${i}`));
    conn.raw(Buffer.concat(frames));
    if (query.get("then") !== "stay") conn.close(1000, "done");
    return echo(conn);
  },
  // One binary message of the size named.
  "/big": (conn, query) => {
    conn.binary(pattern(Number(query.get("bytes"))));
    return echo(conn);
  },
  // A frame no server may send: at once, or at the first message, or at the client's goodbye (which is then answered as well).
  "/bad": (conn, query) => {
    const frame = {
      reserved: serverFrame(0xc1, "x"),
      utf8: serverFrame(0x81, Buffer.from([0xff, 0xfe])),
      masked: Buffer.from([0x81, 0x81, 0, 0, 0, 0, 65]),
      opcode: serverFrame(0x83, "x"),
      // A continuation with nothing to continue, and a new message begun before the last ended.
      continuation: serverFrame(0x80, "x"),
      interleaved: Buffer.concat([serverFrame(0x01, "a"), serverFrame(0x81, "b")]),
      // A message in pieces whose whole is not UTF-8, though its first piece is.
      "utf8-pieces": Buffer.concat([serverFrame(0x01, "a"), serverFrame(0x80, Buffer.from([0xff]))]),
      // A ping in pieces, and one longer than a control frame may be.
      "ping-pieces": serverFrame(0x09, "x"),
      "ping-long": serverFrame(0x89, "x".repeat(126)),
      // A goodbye with half a code, and one whose reason is not UTF-8.
      "close-short": serverFrame(0x88, Buffer.from([3])),
      "close-utf8": serverFrame(0x88, Buffer.from([0x03, 0xe8, 0xff, 0xfe])),
    }[query.get("frame")];
    const bad = () => frame && conn.raw(frame);
    if (query.get("when") === "message") return { message: bad };
    if (query.get("when") === "close") return { close: (code, reason) => (bad(), conn.close(code, reason)) };
    bad();
    return {};
  },
};

/** The opening requests that are not answered as a server should. */
const refusals = {
  "/404": (req, socket) => socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot found"),
  "/bad-accept": (req, socket) => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: bm90IHRoZSByaWdodCBhbnN3ZXI=\r\n\r\n"),
  // Never answered: the socket is held until the server closes.
  "/hang": () => {},
};

/**
 * Starts the server on a free port of 127.0.0.1. `pages` answers what is not
 * a WebSocket (the check in a browser serves its pages with it).
 */
export async function wsServer(pages = (req, res) => void res.writeHead(404).end()) {
  const sockets = new Set();
  /** Every WebSocket asked for, as { path, protocols, origin }: for a test to look at. */
  const asked = [];
  /** Every WebSocket that is over, as { path, goodbye }: the code the client said goodbye with, "no code", or "none" if it just went. */
  const ended = [];
  /** The WebSockets that are open now. */
  const live = new Set();
  const server = http.createServer(pages);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://localhost");
    asked.push({ path: req.url, protocols: req.headers["sec-websocket-protocol"] ?? null, origin: req.headers.origin ?? null });
    socket.on("error", () => {});
    const refuse = refusals[url.pathname];
    if (refuse) return refuse(req, socket);
    const behave = behaviours[url.pathname];
    if (!behave) return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    const open = () => {
      if (socket.destroyed) return;
      accept(req, socket, url.searchParams.get("pick"), url.searchParams.getAll("say"));
      const on = {};
      const conn = connection(socket, on);
      conn.path = req.url;
      conn.origin = req.headers.origin ?? null;
      live.add(conn);
      const end = () => {
        live.delete(conn);
        ended.push({ path: req.url, goodbye: conn.closeCode === undefined ? "none" : (conn.closeCode ?? "no code") });
      };
      Object.assign(on, behave(conn, url.searchParams, req), { end });
    };
    if (url.pathname !== "/slow") return open();
    // A client that ends its side while it waits has gone.
    socket.on("end", () => socket.destroy());
    setTimeout(open, Number(url.searchParams.get("ms") ?? 300));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    asked,
    ended,
    /** The WebSockets that are open now, by the path each asked for: all of them, or those of the page named by its origin. */
    live: (origin) => [...live].filter((conn) => origin === undefined || conn.origin === origin).map((conn) => conn.path),
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A port of 127.0.0.1 on which nothing listens: one that was free a moment ago. */
export async function deadPort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
