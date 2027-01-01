// A WebSocket client (RFC 6455) over a stream of bytes, for the preview: a
// page from the box opens a WebSocket, and the editor speaks it for that
// page over a connection to the box's own localhost (protocol.ts has the
// picture). No extensions are offered, so none may be used. It imports
// nothing and knows nothing of the preview or of Linux.
//
// Both ends are untrusted: the server is whatever runs in the box, so every
// frame is checked and bounded.

/** A connection: what the other end sends, and where to write to it. */
export interface ByteDuplex {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close?(): Promise<void> | void;
}

export interface SocketRequest {
  /** The Host header: "localhost:8000". */
  host: string;
  /** Path and query, beginning with "/". */
  path: string;
  /** Subprotocols offered, in order of preference. */
  protocols: readonly string[];
  /** The Origin header, if one is sent. */
  origin?: string;
  /** How long the handshake may take, in ms. */
  timeoutMs?: number;
  /** The largest message taken, in bytes. */
  maxMessage?: number;
}

export interface SocketEvents {
  /** The handshake is done. `protocol` is the subprotocol the server chose: one of those offered, or "" if none was offered. */
  onOpen(protocol: string): void;
  onMessage(data: string | ArrayBuffer): void;
  /**
   * Always the last call, and called once. `clean` if both sides said goodbye. Not clean, with a code other
   * than 1006: the server broke the protocol or sent too much, and this is the code it was told and why.
   *
   * `failed` tells the two kinds of ending that are not clean apart, as a browser does for a page (it tells an
   * error for the first and none for the second). Failed: the connection could not be made, the server broke
   * the protocol or sent too much, or this side gave it up (close() before it was open, abort()). Not failed: a
   * connection that was open ended with no goodbye from the server, or with none in answer to ours in time.
   */
  onClose(code: number, reason: string, clean: boolean, failed: boolean): void;
}

export interface Socket {
  /** Sends a message. Ignored before onOpen and after closing began. */
  send(data: string | ArrayBuffer | Uint8Array): void;
  /** Says goodbye (or, before onOpen, gives up). With no code, a goodbye with no code and no reason, as a browser's close(). */
  close(code?: number, reason?: string): void;
  /** Drops the connection at once. */
  abort(): void;
}

export const DEFAULT_MAX_MESSAGE = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10000;
const CLOSE_WAIT_MS = 3000;
const MAX_HEAD = 16 * 1024;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OP = { CONT: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 } as const;

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** The Sec-WebSocket-Accept value a server must answer `key` with. */
export async function acceptFor(key: string): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-1", encoder.encode(key + GUID))));
}

/** One frame as sent by a client: masked, as the RFC requires. */
export function clientFrame(opcode: number, payload: Uint8Array, mask: Uint8Array = crypto.getRandomValues(new Uint8Array(4))): Uint8Array {
  const n = payload.length;
  const head = n < 126 ? 2 : n < 65536 ? 4 : 10;
  const out = new Uint8Array(head + 4 + n);
  out[0] = 0x80 | opcode;
  if (n < 126) out[1] = 0x80 | n;
  else if (n < 65536) {
    out[1] = 0x80 | 126;
    out[2] = n >>> 8;
    out[3] = n & 0xff;
  } else {
    out[1] = 0x80 | 127;
    // Lengths here are far below 2^32; the high four bytes stay zero.
    new DataView(out.buffer).setUint32(6, n);
  }
  out.set(mask, head);
  for (let i = 0; i < n; i++) out[head + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

/** A close code a page may give: 1000, or one of the application's own. */
export function validCloseCode(code: number): boolean {
  return code === 1000 || (Number.isInteger(code) && code >= 3000 && code <= 4999);
}

/** A close code a server may send in a close frame. */
function validWireCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
}

class ProtocolError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Bytes as they arrive, to take exact amounts from. */
class Inbox {
  private parts: Uint8Array[] = [];
  private size = 0;
  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  /** False at the end of the stream. A connection that breaks (it was reset) has ended there. */
  private async more(): Promise<boolean> {
    const { done, value } = await this.reader.read().catch(() => ({ done: true, value: undefined }));
    if (done || !value) return false;
    if (value.length) {
      this.parts.push(value);
      this.size += value.length;
    }
    return true;
  }

  /** Exactly `n` bytes, or null if the stream ends first. */
  async take(n: number): Promise<Uint8Array | null> {
    while (this.size < n) if (!(await this.more())) return null;
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      const first = this.parts[0];
      const use = Math.min(first.length, n - at);
      out.set(first.subarray(0, use), at);
      at += use;
      if (use === first.length) this.parts.shift();
      else this.parts[0] = first.subarray(use);
    }
    this.size -= n;
    return out;
  }

  /** Everything up to and including the first blank line, as text; null if there is none within `max` bytes. */
  async head(max: number): Promise<string | null> {
    let seen = new Uint8Array(0);
    for (;;) {
      for (let i = 3; i < seen.length; i++) {
        if (seen[i] === 10 && seen[i - 1] === 13 && seen[i - 2] === 10 && seen[i - 3] === 13) {
          // Put back what follows the head: it is the first frames.
          this.parts = [seen.subarray(i + 1)];
          this.size = seen.length - i - 1;
          return new TextDecoder("latin1").decode(seen.subarray(0, i + 1));
        }
      }
      if (seen.length > max || !(await this.more())) return null;
      const next = new Uint8Array(this.size);
      let at = 0;
      for (const p of this.parts) {
        next.set(p, at);
        at += p.length;
      }
      seen = next;
    }
  }
}

/**
 * Opens a WebSocket over `stream` and runs it until it closes. Events come
 * in order: onOpen (unless the handshake fails), messages, then onClose.
 */
export function runWebSocket(stream: ByteDuplex, request: SocketRequest, events: SocketEvents): Socket {
  const maxMessage = request.maxMessage ?? DEFAULT_MAX_MESSAGE;
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const inbox = new Inbox(reader);
  let state: "connecting" | "open" | "closing" | "closed" = "connecting";
  let sentClose = false;
  let writes: Promise<void> = Promise.resolve();
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  const write = (bytes: Uint8Array) => {
    writes = writes.then(() => writer.write(bytes)).catch(() => {});
  };

  const finish = (code: number, reason: string, clean: boolean, failed: boolean) => {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(closeTimer);
    void writes.then(async () => {
      await writer.close().catch(() => {});
      await reader.cancel().catch(() => {});
      await Promise.resolve(stream.close?.()).catch(() => {});
    });
    events.onClose(code, reason, clean, failed);
  };
  /** The connection could not be made, or is given up: not clean, and a failure. */
  const fail = () => finish(1006, "", false, true);
  /** A connection that was open is over with no goodbye from the server: not clean, and no failure. */
  const ended = () => finish(1006, "", false, false);

  /** The goodbye: a close frame with the code and the reason, or with nothing in it if there is no code. */
  const sendClose = (code: number | undefined, reason: string) => {
    if (sentClose) return;
    sentClose = true;
    if (code === undefined) return write(clientFrame(OP.CLOSE, new Uint8Array(0)));
    const text = encoder.encode(reason).subarray(0, 123);
    const payload = new Uint8Array(2 + text.length);
    payload[0] = code >>> 8;
    payload[1] = code & 0xff;
    payload.set(text, 2);
    write(clientFrame(OP.CLOSE, payload));
  };

  async function handshake(): Promise<string> {
    const key = base64(crypto.getRandomValues(new Uint8Array(16)));
    const lines = [`GET ${request.path} HTTP/1.1`, `Host: ${request.host}`, "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13"];
    if (request.origin) lines.push(`Origin: ${request.origin}`);
    if (request.protocols.length) lines.push(`Sec-WebSocket-Protocol: ${request.protocols.join(", ")}`);
    write(encoder.encode(lines.join("\r\n") + "\r\n\r\n"));
    const head = await inbox.head(MAX_HEAD);
    if (head === null) throw new ProtocolError(1006, "the server did not answer the WebSocket handshake");
    const [status, ...rest] = head.split("\r\n");
    if (!/^HTTP\/1\.1 101(\s|$)/.test(status)) throw new ProtocolError(1006, `the server answered "${status.slice(0, 80)}", not a WebSocket`);
    const headers = new Map<string, string>();
    // Every line that names a subprotocol, with what it names: none of them is taken for another.
    const chosen: string[] = [];
    for (const line of rest) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      headers.set(name, value);
      if (name === "sec-websocket-protocol") chosen.push(value);
    }
    if ((headers.get("upgrade") ?? "").toLowerCase() !== "websocket") throw new ProtocolError(1006, "the server did not upgrade to a WebSocket");
    if (headers.get("sec-websocket-accept") !== (await acceptFor(key))) throw new ProtocolError(1006, "the server's WebSocket answer does not match the request");
    if (headers.get("sec-websocket-extensions")) throw new ProtocolError(1006, "the server uses a WebSocket extension that was not offered");
    // The subprotocol, as a browser judges it. With none offered the answer names none. With some offered it
    // names one of them, once, and as it was offered, case and all: an answer that names none, names nothing,
    // names one twice or names a list is no answer to what was asked.
    if (chosen.length > 1) throw new ProtocolError(1006, "the server named a subprotocol more than once");
    if (!chosen.length) {
      if (request.protocols.length) throw new ProtocolError(1006, "the server chose none of the subprotocols offered");
      return "";
    }
    if (!request.protocols.includes(chosen[0])) throw new ProtocolError(1006, "the server chose a subprotocol that was not offered");
    return chosen[0];
  }

  async function frames(): Promise<void> {
    let parts: Uint8Array[] = [];
    let total = 0;
    let kind: number | null = null;
    for (;;) {
      const head = await inbox.take(2);
      if (!head) return ended();
      const fin = (head[0] & 0x80) !== 0;
      const opcode = head[0] & 0x0f;
      if (head[0] & 0x70) throw new ProtocolError(1002, "reserved bits set");
      if (head[1] & 0x80) throw new ProtocolError(1002, "a server's frame must not be masked");
      let length = head[1] & 0x7f;
      if (opcode >= 8 && (!fin || length > 125)) throw new ProtocolError(1002, "bad control frame");
      if (length === 126) {
        const ext = await inbox.take(2);
        if (!ext) return ended();
        length = (ext[0] << 8) | ext[1];
      } else if (length === 127) {
        const ext = await inbox.take(8);
        if (!ext) return ended();
        const view = new DataView(ext.buffer);
        if (view.getUint32(0) !== 0) throw new ProtocolError(1009, "message too big");
        length = view.getUint32(4);
      }
      if (opcode < 8 && total + length > maxMessage) throw new ProtocolError(1009, "message too big");
      const payload = await inbox.take(length);
      if (!payload) return ended();

      if (opcode === OP.PING) {
        if (!sentClose) write(clientFrame(OP.PONG, payload));
      } else if (opcode === OP.PONG) {
        // unasked or late: nothing to do
      } else if (opcode === OP.CLOSE) {
        let code = 1005;
        let reason = "";
        if (payload.length === 1) throw new ProtocolError(1002, "bad close frame");
        if (payload.length >= 2) {
          code = (payload[0] << 8) | payload[1];
          if (!validWireCode(code)) throw new ProtocolError(1002, "bad close code");
          try {
            reason = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2));
          } catch {
            throw new ProtocolError(1007, "close reason is not UTF-8");
          }
        }
        sendClose(code === 1005 ? 1000 : code, "");
        return finish(code, reason, true, false);
      } else if (opcode === OP.TEXT || opcode === OP.BINARY || opcode === OP.CONT) {
        // After our own goodbye, what still arrives of messages is dropped unread, as by a browser, also if it is
        // out of order or not text: only the server's goodbye is waited for.
        if (state !== "open") {
          parts = [];
          total = 0;
          kind = null;
          continue;
        }
        if (opcode === OP.CONT ? kind === null : kind !== null) throw new ProtocolError(1002, "frames out of order");
        if (opcode !== OP.CONT) kind = opcode;
        parts.push(payload);
        total += length;
        if (!fin) continue;
        const whole = new Uint8Array(total);
        let at = 0;
        for (const p of parts) {
          whole.set(p, at);
          at += p.length;
        }
        const text = kind === OP.TEXT;
        parts = [];
        total = 0;
        kind = null;
        if (text) {
          let s: string;
          try {
            s = new TextDecoder("utf-8", { fatal: true }).decode(whole);
          } catch {
            throw new ProtocolError(1007, "text message is not UTF-8");
          }
          events.onMessage(s);
        } else {
          events.onMessage(whole.buffer);
        }
      } else {
        throw new ProtocolError(1002, "unknown frame type");
      }
    }
  }

  void (async () => {
    const timer = setTimeout(fail, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const protocol = await handshake();
      clearTimeout(timer);
      if (state !== "connecting") return;
      state = "open";
      events.onOpen(protocol);
      await frames();
    } catch (err) {
      clearTimeout(timer);
      // Other calls change `state` while this one waits, which the compiler cannot see.
      const now = state as "connecting" | "open" | "closing" | "closed";
      if (now === "closed") return;
      if (err instanceof ProtocolError && now !== "connecting" && err.code !== 1006) {
        // Tell the server why, then go: it broke the protocol, so its goodbye is not waited for.
        sendClose(err.code, err.message);
        finish(err.code, err.message, false, true);
      } else {
        fail();
      }
    }
  })();

  return {
    send(data) {
      if (state !== "open") return;
      if (typeof data === "string") write(clientFrame(OP.TEXT, encoder.encode(data)));
      else write(clientFrame(OP.BINARY, data instanceof Uint8Array ? data : new Uint8Array(data)));
    },
    close(code, reason = "") {
      if (state === "connecting") return fail();
      if (state !== "open") return;
      state = "closing";
      sendClose(code, reason);
      // A server that never says goodbye is not waited for long. No answer is no failure: a browser, which waits
      // longer, then tells a page a close that is not clean and no error. The wait is for the answer to the
      // goodbye, so it begins when the goodbye is written: what was sent before it is written first, and a
      // stream that is slow to take a large message is given the time it needs.
      void writes.then(() => {
        if (state === "closing") closeTimer = setTimeout(ended, CLOSE_WAIT_MS);
      });
    },
    abort() {
      fail();
    },
  };
}
