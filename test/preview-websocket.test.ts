import { afterEach, describe, expect, it, vi } from "vitest";
import { serveSocket } from "../src/preview/host";
import { checkSocket, checkSocketUp, MAX_SOCKET_MESSAGE, SOCKET_FEATURES, type SocketDown } from "../src/preview/protocol";
import { acceptFor, clientFrame, runWebSocket, validCloseCode, type ByteDuplex } from "../src/preview/websocket";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** An unmasked frame, as a server sends it. `first` is the whole first byte (FIN and opcode). */
function serverFrame(first: number, payload: Uint8Array | string = new Uint8Array(0)): Uint8Array {
  const body = typeof payload === "string" ? enc.encode(payload) : payload;
  const n = body.length;
  const head = n < 126 ? [first, n] : n < 65536 ? [first, 126, n >>> 8, n & 0xff] : [first, 127, 0, 0, 0, 0, n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const out = new Uint8Array(head.length + n);
  out.set(head);
  out.set(body, head.length);
  return out;
}

const closeFrame = (code: number, reason = "") => serverFrame(0x88, new Uint8Array([code >>> 8, code & 0xff, ...enc.encode(reason)]));

/**
 * The server's end of a connection, by hand: it collects what the client
 * writes, answers the handshake, and gives the client's frames unmasked.
 */
function fakeServer(opts: { answer?: (head: string) => Promise<string | Uint8Array> | string | Uint8Array; protocol?: string } = {}) {
  let toClient!: ReadableStreamDefaultController<Uint8Array>;
  let got = new Uint8Array(0);
  let head: string | null = null;
  let wake: (() => void) | null = null;
  let ended = false;
  /** How long the connection takes to take each write, in ms: a stream to the box may be slow to take bytes. */
  let takes = 0;
  const stream: ByteDuplex & { closed: boolean } = {
    closed: false,
    readable: new ReadableStream<Uint8Array>({ start: (c) => void (toClient = c) }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        const next = new Uint8Array(got.length + chunk.length);
        next.set(got);
        next.set(chunk, got.length);
        got = next;
        wake?.();
        if (takes) return new Promise<void>((r) => setTimeout(r, takes));
      },
      close() {
        ended = true;
        wake?.();
      },
    }),
    close() {
      stream.closed = true;
    },
  };
  const more = () => new Promise<void>((r) => (wake = r));
  const send = (bytes: Uint8Array | string) => toClient.enqueue(typeof bytes === "string" ? enc.encode(bytes) : bytes);

  /** The client's request head; answers it (101 with the right key, and the subprotocol `protocol` if there is one, unless `answer` says otherwise). */
  async function handshake(): Promise<string> {
    for (;;) {
      const text = dec.decode(got);
      const end = text.indexOf("\r\n\r\n");
      if (end >= 0) {
        head = text.slice(0, end);
        got = got.slice(end + 4);
        break;
      }
      await more();
    }
    const key = /^Sec-WebSocket-Key: (.+)$/m.exec(head)![1];
    send(opts.answer ? await opts.answer(head) : `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\n${opts.protocol ? `Sec-WebSocket-Protocol: ${opts.protocol}\r\n` : ""}\r\n`);
    return head;
  }

  /** The client's next frame, unmasked; null once the client closed its side. */
  async function frame(): Promise<{ opcode: number; payload: Uint8Array } | null> {
    for (;;) {
      if (got.length >= 2) {
        expect(got[1] & 0x80, "client frames are masked").toBe(0x80);
        let n = got[1] & 0x7f;
        let at = 2;
        if (n === 126) {
          n = (got[2] << 8) | got[3];
          at = 4;
        } else if (n === 127) {
          n = new DataView(got.buffer, got.byteOffset).getUint32(6);
          at = 10;
        }
        if (got.length >= at + 4 + n) {
          const mask = got.slice(at, at + 4);
          const payload = got.slice(at + 4, at + 4 + n).map((b, i) => b ^ mask[i & 3]);
          const opcode = got[0] & 0x0f;
          got = got.slice(at + 4 + n);
          return { opcode, payload };
        }
      }
      if (ended) return null;
      await more();
    }
  }
  return { stream, send, handshake, frame, hangUp: () => toClient.close(), reset: () => toClient.error(new Error("ECONNRESET")), slow: (ms: number) => void (takes = ms) };
}

/** A client on `server`, with what it reported, and a way to wait for a report. */
function client(server: ReturnType<typeof fakeServer>, over: { protocols?: string[]; timeoutMs?: number; maxMessage?: number } = {}) {
  const seen: unknown[] = [];
  /** Whether each close was a failure, as the client said. */
  const failed: boolean[] = [];
  let wake: (() => void) | null = null;
  const note = (x: unknown) => {
    seen.push(x);
    wake?.();
  };
  const socket = runWebSocket(
    server.stream,
    { host: "localhost:8000", path: "/ws?x=1", protocols: over.protocols ?? [], origin: "http://localhost:8000", timeoutMs: over.timeoutMs, maxMessage: over.maxMessage },
    { onOpen: (protocol) => note({ open: protocol }), onMessage: (data) => note({ message: data }), onClose: (code, reason, clean, wasFailure) => (failed.push(wasFailure), note({ close: code, reason, clean })) },
  );
  const until = async (count: number) => {
    while (seen.length < count) await new Promise<void>((r) => (wake = r));
    return seen;
  };
  return { socket, seen, failed, until };
}

describe("the WebSocket client", () => {
  it("asks as a browser would, and opens on the right answer", async () => {
    const server = fakeServer({ protocol: "v2" });
    const c = client(server, { protocols: ["chat", "v2"] });
    const head = await server.handshake();
    expect(head.split("\r\n")[0]).toBe("GET /ws?x=1 HTTP/1.1");
    expect(head).toMatch(/^Host: localhost:8000$/m);
    expect(head).toMatch(/^Upgrade: websocket$/m);
    expect(head).toMatch(/^Connection: Upgrade$/m);
    expect(head).toMatch(/^Sec-WebSocket-Version: 13$/m);
    expect(head).toMatch(/^Origin: http:\/\/localhost:8000$/m);
    expect(head).toMatch(/^Sec-WebSocket-Protocol: chat, v2$/m);
    expect(head).not.toMatch(/Extensions/i);
    expect(await c.until(1)).toEqual([{ open: "v2" }]);
  });

  it("knows the RFC's own example of an accept value", async () => {
    expect(await acceptFor("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  it("passes text and bytes both ways, of every length form", async () => {
    const server = fakeServer();
    const c = client(server);
    await server.handshake();
    await c.until(1);
    c.socket.send("héllo");
    expect(dec.decode((await server.frame())!.payload)).toBe("héllo");
    c.socket.send(new Uint8Array([1, 2, 3]).buffer);
    const bin = (await server.frame())!;
    expect([bin.opcode, ...bin.payload]).toEqual([2, 1, 2, 3]);
    const big = new Uint8Array(70000).map((_, i) => i & 0xff);
    c.socket.send(big);
    expect((await server.frame())!.payload).toEqual(big);

    server.send(serverFrame(0x81, "hi"));
    server.send(serverFrame(0x82, new Uint8Array(300).fill(7)));
    server.send(serverFrame(0x82, big));
    const seen = await c.until(4);
    expect(seen[1]).toEqual({ message: "hi" });
    expect(new Uint8Array((seen[2] as { message: ArrayBuffer }).message)).toEqual(new Uint8Array(300).fill(7));
    expect(new Uint8Array((seen[3] as { message: ArrayBuffer }).message)).toEqual(big);
  });

  it("joins a message sent in pieces, with a ping between them, and answers the ping", async () => {
    const server = fakeServer();
    const c = client(server);
    await server.handshake();
    await c.until(1);
    // The bytes arrive split in odd places, too.
    const all = [...serverFrame(0x01, "one "), ...serverFrame(0x89, "p"), ...serverFrame(0x00, "two "), ...serverFrame(0x80, "three")];
    for (let i = 0; i < all.length; i += 3) server.send(new Uint8Array(all.slice(i, i + 3)));
    expect((await c.until(2))[1]).toEqual({ message: "one two three" });
    const pong = (await server.frame())!;
    expect([pong.opcode, dec.decode(pong.payload)]).toEqual([10, "p"]);
  });

  it("frames that follow the answer in the same bytes are not lost", async () => {
    const server = fakeServer({
      answer: async (head) => {
        const key = /^Sec-WebSocket-Key: (.+)$/m.exec(head)![1];
        return new Uint8Array([...enc.encode(`HTTP/1.1 101 Switching Protocols\r\nupgrade: WebSocket\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\nSec-WebSocket-Protocol: v2\r\n\r\n`), ...serverFrame(0x81, "early")]);
      },
    });
    const c = client(server, { protocols: ["chat", "v2"] });
    await server.handshake();
    expect(await c.until(2)).toEqual([{ open: "v2" }, { message: "early" }]);
  });

  it("says goodbye when asked, and reports the server's answer", async () => {
    const server = fakeServer();
    const c = client(server);
    await server.handshake();
    await c.until(1);
    c.socket.close(3001, "done");
    const bye = (await server.frame())!;
    expect([bye.opcode, (bye.payload[0] << 8) | bye.payload[1], dec.decode(bye.payload.slice(2))]).toEqual([8, 3001, "done"]);
    c.socket.send("too late");
    server.send(serverFrame(0x81, "ignored"));
    server.send(closeFrame(3001, "done"));
    expect((await c.until(2))[1]).toEqual({ close: 3001, reason: "done", clean: true });
    expect(await server.frame()).toBeNull(); // nothing after the goodbye, and the client's side is closed
    await new Promise((r) => setTimeout(r, 5));
    expect(server.stream.closed).toBe(true);
  });

  it("says goodbye with exactly these bytes: nothing with no code, the code alone, or the code and the reason", async () => {
    const cases: [[number?, string?], number[]][] = [
      [[], []],
      [[undefined, undefined], []],
      [[1000], [0x03, 0xe8]],
      [[1000, ""], [0x03, 0xe8]],
      [[3001, "why"], [0x0b, 0xb9, 0x77, 0x68, 0x79]],
      [[4999, "\u2603"], [0x13, 0x87, 0xe2, 0x98, 0x83]],
    ];
    for (const [args, bytes] of cases) {
      const server = fakeServer();
      const c = client(server);
      await server.handshake();
      await c.until(1);
      c.socket.close(...args);
      const bye = (await server.frame())!;
      expect([bye.opcode, ...bye.payload], JSON.stringify(args)).toEqual([8, ...bytes]);
    }
  });

  it("reports the server's answer to a goodbye with no code: 1005 for none, or the server's own code", async () => {
    for (const [answer, told] of [
      [serverFrame(0x88), { close: 1005, reason: "", clean: true }],
      [closeFrame(1000), { close: 1000, reason: "", clean: true }],
      [closeFrame(4001, "its own"), { close: 4001, reason: "its own", clean: true }],
    ] as const) {
      const server = fakeServer();
      const c = client(server);
      await server.handshake();
      await c.until(1);
      c.socket.close();
      expect((await server.frame())!.payload.length).toBe(0);
      server.send(answer);
      expect((await c.until(2))[1]).toEqual(told);
      expect(await server.frame()).toBeNull(); // one goodbye, and no second
    }
  });

  it("answers the server's goodbye", async () => {
    const server = fakeServer();
    const c = client(server);
    await server.handshake();
    await c.until(1);
    server.send(closeFrame(1001, "going away"));
    expect((await c.until(2))[1]).toEqual({ close: 1001, reason: "going away", clean: true });
    const bye = (await server.frame())!;
    expect([bye.opcode, (bye.payload[0] << 8) | bye.payload[1]]).toEqual([8, 1001]);
    // A goodbye with no code is reported as 1005.
    const s2 = fakeServer();
    const c2 = client(s2);
    await s2.handshake();
    await c2.until(1);
    s2.send(serverFrame(0x88));
    expect((await c2.until(2))[1]).toEqual({ close: 1005, reason: "", clean: true });
  });

  it("reports a dropped connection as 1006, once", async () => {
    const server = fakeServer();
    const c = client(server);
    await server.handshake();
    await c.until(1);
    server.hangUp();
    expect((await c.until(2))[1]).toEqual({ close: 1006, reason: "", clean: false });
    c.socket.close();
    c.socket.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(c.seen.length).toBe(2);
  });

  // What a browser tells a page an error for, and what not (Chrome's own, in npm run check:ws and by hand).
  describe("says of an ending that is not clean whether the connection failed", () => {
    afterEach(() => vi.useRealTimers());
    const open = async (over?: Parameters<typeof client>[1]) => {
      const server = fakeServer();
      const c = client(server, over);
      await server.handshake();
      await c.until(1);
      return { server, c };
    };
    const last = async (c: ReturnType<typeof client>, n: number) => [(await c.until(n))[n - 1], c.failed];
    const ended = [{ close: 1006, reason: "", clean: false }, [false]];
    const failure = [{ close: 1006, reason: "", clean: false }, [true]];

    it("not failed: a connection that was open and ends with no goodbye", async () => {
      const { server, c } = await open();
      server.hangUp();
      expect(await last(c, 2)).toEqual(ended);
    });
    it("not failed: one that ends after messages, in the middle of a frame, or of a message in pieces", async () => {
      for (const before of [serverFrame(0x81, "whole"), new Uint8Array([0x81, 5, 65, 66]), new Uint8Array([0x81]), new Uint8Array([0x82, 126, 1]), new Uint8Array([0x82, 127, 0, 0]), serverFrame(0x01, "a piece")]) {
        const { server, c } = await open();
        server.send(before);
        server.hangUp();
        while (!c.failed.length) await c.until(c.seen.length + 1);
        expect([c.seen.at(-1), c.failed], String(before.slice(0, 4))).toEqual(ended);
      }
    });
    it("not failed: one that breaks (the server reset it), at once or in the middle of a frame", async () => {
      for (const before of [null, new Uint8Array([0x81, 5, 65])]) {
        const { server, c } = await open();
        if (before) server.send(before);
        // The bytes are taken first: a stream that breaks gives up what it still held.
        await new Promise((r) => setTimeout(r, 5));
        server.reset();
        expect(await last(c, 2)).toEqual(ended);
      }
    });
    it("not failed: one the server ends at our goodbye, with none of its own", async () => {
      const { server, c } = await open();
      c.socket.close(1000);
      expect((await server.frame())!.opcode).toBe(8);
      server.hangUp();
      expect(await last(c, 2)).toEqual(ended);
    });
    it("not failed: a goodbye of ours that the server never answers", async () => {
      const { c } = await open();
      vi.useFakeTimers();
      c.socket.close(1000);
      await vi.advanceTimersByTimeAsync(3100);
      expect([c.seen[1], c.failed]).toEqual(ended);
    });
    it("not failed, and clean: a goodbye from both", async () => {
      const { server, c } = await open();
      server.send(closeFrame(1000));
      expect(await last(c, 2)).toEqual([{ close: 1000, reason: "", clean: true }, [false]]);
    });
    it("failed: a connection that ends, or breaks, before the server has answered", async () => {
      for (const how of ["hangUp", "reset"] as const) {
        const server = fakeServer({ answer: () => "HTTP/1.1 101 Switching" });
        const c = client(server);
        await server.handshake();
        server[how]();
        expect(await last(c, 1), how).toEqual(failure);
      }
    });
    it("failed: an answer that is not a WebSocket's, and none in time", async () => {
      const refused = fakeServer({ answer: () => "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n" });
      const c = client(refused);
      await refused.handshake();
      expect(await last(c, 1)).toEqual(failure);
      const late = client(fakeServer({ answer: () => "" }), { timeoutMs: 20 });
      expect(await last(late, 1)).toEqual(failure);
    });
    it("failed: a server that breaks the protocol or sends too much, also after our goodbye", async () => {
      for (const [bytes, code, closing] of [
        [serverFrame(0xc1, "x"), 1002, false],
        [serverFrame(0x81, new Uint8Array([0xff])), 1007, false],
        [serverFrame(0x82, new Uint8Array(65)), 1009, false],
        [serverFrame(0x88, new Uint8Array([3])), 1002, false],
        [serverFrame(0xc1, "x"), 1002, true],
      ] as const) {
        const { server, c } = await open({ maxMessage: 64 });
        if (closing) c.socket.close(1000);
        server.send(bytes);
        await c.until(2);
        expect([(c.seen[1] as { close: number; clean: boolean }).close, (c.seen[1] as { clean: boolean }).clean, c.failed], `${code} ${closing}`).toEqual([code, false, [true]]);
      }
    });
    it("failed: close() before it is open, and abort() at any time", async () => {
      const early = client(fakeServer());
      early.socket.close();
      expect([early.seen, early.failed]).toEqual([[{ close: 1006, reason: "", clean: false }], [true]]);
      const { c } = await open();
      c.socket.abort();
      expect([c.seen[1], c.failed]).toEqual(failure);
      const closing = await open();
      closing.c.socket.close(1000);
      closing.c.socket.abort();
      expect([closing.c.seen[1], closing.c.failed]).toEqual(failure);
    });
  });

  it("refuses an answer that is not a WebSocket's, without opening", async () => {
    const answers: ((key: string) => Promise<string> | string)[] = [
      () => "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi",
      () => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: wrong\r\n\r\n",
      async (key) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: h2c\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\n\r\n`,
      async (key) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\nSec-WebSocket-Extensions: permessage-deflate\r\n\r\n`,
      async (key) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\nSec-WebSocket-Protocol: other\r\n\r\n`,
      () => "x".repeat(20000),
    ];
    for (const answer of answers) {
      const server = fakeServer({ answer: (head) => answer(/^Sec-WebSocket-Key: (.+)$/m.exec(head)![1]) });
      const c = client(server, { protocols: ["chat"] });
      await server.handshake();
      expect(await c.until(1)).toEqual([{ close: 1006, reason: "", clean: false }]);
    }
  });

  // The subprotocol: with none offered the answer names none, and with some offered it names one of them, once, as
  // it was offered. Chrome does the same with each of these answers (npm run check:ws).
  describe("the subprotocol of the server's answer", () => {
    /** A client that offered `protocols` to a server whose answer has `lines`, each a line that names a subprotocol. */
    const answered = async (protocols: string[], lines: string[]) => {
      const server = fakeServer({
        answer: async (head) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${await acceptFor(/^Sec-WebSocket-Key: (.+)$/m.exec(head)![1])}\r\n${lines.map((l) => `${l}\r\n`).join("")}\r\n`,
      });
      const c = client(server, { protocols });
      await server.handshake();
      await c.until(1);
      return { server, c };
    };
    const P = "Sec-WebSocket-Protocol";

    it("opens with none when none was offered, and with the one chosen of those offered", async () => {
      for (const [protocols, lines, protocol] of [
        [[], [], ""],
        [["chat"], [`${P}: chat`], "chat"],
        [["chat", "v2"], [`${P}: v2`], "v2"],
        [["chat"], [`sec-websocket-protocol:chat`], "chat"],
        [["chat"], [`${P}:  \tchat \t `], "chat"],
        [["Chat", "chat"], [`${P}: chat`], "chat"],
      ] as [string[], string[], string][]) {
        expect((await answered(protocols, lines)).c.seen, lines.join()).toEqual([{ open: protocol }]);
      }
    });

    it("fails a server that chooses none of those offered, or names nothing", async () => {
      for (const lines of [[], [`${P}:`], [`${P}:   `]]) {
        const { c } = await answered(["chat", "v2"], lines);
        expect([c.seen, c.failed], lines.join()).toEqual([[{ close: 1006, reason: "", clean: false }], [true]]);
      }
    });

    it("fails a server that names a subprotocol when none was offered, also one that names nothing", async () => {
      for (const lines of [[`${P}: chat`], [`${P}:`]]) {
        const { c } = await answered([], lines);
        expect([c.seen, c.failed], lines.join()).toEqual([[{ close: 1006, reason: "", clean: false }], [true]]);
      }
    });

    it("fails a server that names one that was not offered: another, one in other case, a list, one in quotes", async () => {
      for (const line of [`${P}: other`, `${P}: Chat`, `${P}: CHAT`, `${P}: chat, v2`, `${P}: chat,v2`, `${P}: chat,`, `${P}: ,chat`, `${P}: chat, chat`, `${P}: "chat"`, `${P}: cha`, `${P}: chat v2`]) {
        const { c } = await answered(["chat", "v2"], [line]);
        expect([c.seen, c.failed], line).toEqual([[{ close: 1006, reason: "", clean: false }], [true]]);
      }
    });

    it("fails a server that names a subprotocol more than once: the same, two that were offered, one and nothing", async () => {
      for (const lines of [
        [`${P}: chat`, `${P}: chat`],
        [`${P}: chat`, `${P}: v2`],
        [`${P}: v2`, `sec-websocket-protocol: chat`],
        [`${P}: chat`, `${P}:`],
        [`${P}:`, `${P}: chat`],
        [`${P}: other`, `${P}: chat`],
      ]) {
        const { c } = await answered(["chat", "v2"], lines);
        expect([c.seen, c.failed], lines.join()).toEqual([[{ close: 1006, reason: "", clean: false }], [true]]);
      }
    });

    it("ends the connection at once when it fails, with no goodbye: there is no WebSocket to say it on", async () => {
      const { server } = await answered(["chat"], []);
      expect(await server.frame()).toBe(null);
      await vi.waitFor(() => expect(server.stream.closed).toBe(true));
    });
  });

  it("gives up on a server that never answers", async () => {
    const server = fakeServer({ answer: () => "" });
    const c = client(server, { timeoutMs: 20 });
    expect(await c.until(1)).toEqual([{ close: 1006, reason: "", clean: false }]);
  });

  it("closes on frames that break the protocol, saying why", async () => {
    const cases: [Uint8Array, number][] = [
      [new Uint8Array([0x81, 0x80 | 1, 0, 0, 0, 0, 65]), 1002], // masked
      [serverFrame(0xc1, "x"), 1002], // a reserved bit
      [serverFrame(0x80, "x"), 1002], // a continuation of nothing
      [new Uint8Array([...serverFrame(0x01, "a"), ...serverFrame(0x81, "b")]), 1002], // a new message inside one
      [serverFrame(0x83, "x"), 1002], // unknown type
      [serverFrame(0x09, "x"), 1002], // a ping in pieces
      [serverFrame(0x89, "x".repeat(126)), 1002], // a ping too long
      [serverFrame(0x88, new Uint8Array([3])), 1002], // half a close code
      [closeFrame(1006), 1002], // a code that is never sent
      [serverFrame(0x81, new Uint8Array([0xff, 0xfe])), 1007], // not UTF-8
      [new Uint8Array([0x82, 127, 0, 0, 0, 1, 0, 0, 0, 0]), 1009], // 4 GB announced
      [serverFrame(0x82, new Uint8Array(2000)), 1009], // over this client's limit
    ];
    for (const [bytes, code] of cases) {
      const server = fakeServer();
      const c = client(server, { maxMessage: 1000 });
      await server.handshake();
      await c.until(1);
      server.send(bytes);
      const end = (await c.until(2))[1] as { close: number; clean: boolean };
      expect([end.close, end.clean], String(bytes.slice(0, 4))).toEqual([code, false]);
      const bye = (await server.frame())!;
      expect([bye.opcode, (bye.payload[0] << 8) | bye.payload[1]]).toEqual([8, code]);
    }
  });

  it("masks with the mask it is given", () => {
    expect([...clientFrame(1, enc.encode("Hello"), new Uint8Array([0x37, 0xfa, 0x21, 0x3d]))]).toEqual([0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58]); // the RFC's example
    expect(validCloseCode(1000) && validCloseCode(3000) && validCloseCode(4999)).toBe(true);
    expect(validCloseCode(1001) || validCloseCode(999) || validCloseCode(5000) || validCloseCode(3000.5)).toBe(false);
  });

  // A page's send() followed at once by close(): what was sent is written, whole and in order, and the goodbye
  // after it, however long the stream takes over it.
  describe("what is sent before close()", () => {
    const open = async () => {
      const server = fakeServer();
      const c = client(server);
      await server.handshake();
      await c.until(1);
      return { server, c };
    };
    const big = new Uint8Array(1024 * 1024).map((_, i) => (i * 31) & 0xff);
    afterEach(() => vi.useRealTimers());

    it("is written before the goodbye, in the order sent, and what is sent after close() is not", async () => {
      const { server, c } = await open();
      c.socket.send("one");
      c.socket.send(big);
      c.socket.send("");
      c.socket.send(new Uint8Array([7]).buffer);
      c.socket.close(3000, "bye");
      c.socket.send("too late");
      const frames = [];
      for (let i = 0; i < 5; i++) frames.push((await server.frame())!);
      expect(frames.map((f) => [f.opcode, f.payload.length])).toEqual([[1, 3], [2, big.length], [1, 0], [2, 1], [8, 5]]);
      expect([dec.decode(frames[0]!.payload), frames[1]!.payload, dec.decode(frames[4]!.payload.subarray(2))]).toEqual(["one", big, "bye"]);
      server.send(closeFrame(3000, "bye"));
      expect(await c.until(2)).toEqual([{ open: "" }, { close: 3000, reason: "bye", clean: true }]);
      // Nothing more was written: the stream was ended after the goodbye.
      expect(await server.frame()).toBeNull();
    });
    it("is written whole to a stream that is slow to take bytes, and the server's answer to the goodbye is waited for from when the goodbye is written", async () => {
      const { server, c } = await open();
      vi.useFakeTimers();
      // Each write takes 2 s: the message is taken after 2 s, and the goodbye after 4 s.
      server.slow(2000);
      c.socket.send(big);
      c.socket.close(1000);
      // More than 3 s after close(), and less than 3 s after the goodbye was written.
      await vi.advanceTimersByTimeAsync(6500);
      expect(c.seen.length).toBe(1);
      server.send(closeFrame(1000));
      await vi.advanceTimersByTimeAsync(10);
      expect([c.seen[1], c.failed]).toEqual([{ close: 1000, reason: "", clean: true }, [false]]);
      vi.useRealTimers();
      expect([(await server.frame())!.payload, (await server.frame())!.opcode]).toEqual([big, 8]);
    });
    it("is written whole also when the server never answers the goodbye: the wait of 3 s begins when the goodbye is written, and cuts nothing off", async () => {
      const { server, c } = await open();
      vi.useFakeTimers();
      server.slow(2000);
      c.socket.send("first");
      c.socket.send(big);
      c.socket.close(1000);
      // The goodbye is written 6 s after close(), and not answered.
      await vi.advanceTimersByTimeAsync(8900);
      expect(c.seen.length).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect([c.seen[1], c.failed]).toEqual([{ close: 1006, reason: "", clean: false }, [false]]);
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      expect([dec.decode((await server.frame())!.payload), (await server.frame())!.payload, (await server.frame())!.opcode, await server.frame()]).toEqual(["first", big, 8, null]);
    });
    it("is written whole when the server says goodbye while it is being written, and when the connection is given up then", async () => {
      for (const how of ["the server's goodbye", "abort()"] as const) {
        const { server, c } = await open();
        vi.useFakeTimers();
        server.slow(2000);
        c.socket.send("first");
        c.socket.send(big);
        if (how === "abort()") c.socket.abort();
        else server.send(closeFrame(1001, "going"));
        await vi.advanceTimersByTimeAsync(10);
        expect(c.seen[1], how).toEqual(how === "abort()" ? { close: 1006, reason: "", clean: false } : { close: 1001, reason: "going", clean: true });
        await vi.advanceTimersByTimeAsync(10000);
        vi.useRealTimers();
        expect([dec.decode((await server.frame())!.payload), (await server.frame())!.payload], how).toEqual(["first", big]);
      }
    });
  });
});

describe("a socket request from a page is hostile until checked", () => {
  const sock = (over: Record<string, unknown> = {}) => ({ port: 3000, path: "/ws", protocols: [], ...over });
  it("takes a plain one", () => {
    expect(checkSocket(sock({ path: "/a/b?token=x%20y", protocols: ["vite-hmr", "v1.chat"] }))).toEqual({ port: 3000, path: "/a/b?token=x%20y", protocols: ["vite-hmr", "v1.chat"] });
  });
  it("refuses what is not one, or would not stay on the box's localhost", () => {
    for (const bad of [
      null,
      "ws://localhost:3000/",
      sock({ port: 0 }),
      sock({ port: 65536 }),
      sock({ port: "3000" }),
      sock({ path: "ws" }),
      sock({ path: "//evil.example/ws" }),
      sock({ path: "/a b" }),
      sock({ path: "/a\r\nHost: evil" }),
      sock({ path: "/a/../b" }), // not as the box's address would keep it
      sock({ path: "/a#frag" }),
      sock({ path: `/${"x".repeat(9000)}` }),
      sock({ protocols: "chat" }),
      sock({ protocols: ["a, b"] }),
      sock({ protocols: ["a\r\nX: y"] }),
      sock({ protocols: ["a", "a"] }),
      sock({ protocols: [""] }),
      sock({ protocols: Array.from({ length: 17 }, (_, i) => `p${i}`) }),
    ]) {
      expect(checkSocket(bad), JSON.stringify(bad)?.slice(0, 60)).toBeNull();
    }
  });
  it("takes only messages and goodbyes a WebSocket could send", () => {
    expect(checkSocketUp({ type: "send", data: "x" })).toEqual({ type: "send", data: "x" });
    expect(checkSocketUp({ type: "send", data: new ArrayBuffer(2) })?.type).toBe("send");
    expect(checkSocketUp({ type: "close", code: 1000, reason: "" })).toEqual({ type: "close", code: 1000, reason: "" });
    for (const bad of [null, {}, { type: "send" }, { type: "send", data: 5 }, { type: "send", data: new Uint8Array(2) }, { type: "close", code: 1001, reason: "" }, { type: "close", code: 1000 }, { type: "close", code: 1000, reason: "x".repeat(124) }, { type: "open" }]) {
      expect(checkSocketUp(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(MAX_SOCKET_MESSAGE).toBeGreaterThan(0);
  });
  it("takes a goodbye with neither code nor reason, and no other goodbye that lacks one of them", () => {
    expect(checkSocketUp({ type: "close" })).toEqual({ type: "close" });
    expect(checkSocketUp({ type: "close", code: undefined, reason: undefined })).toEqual({ type: "close" });
    // What else there is of it is not passed on.
    expect(checkSocketUp({ type: "close", clean: true, data: "x" })).toEqual({ type: "close" });
    for (const bad of [
      { type: "close", reason: "" },
      { type: "close", reason: "why" },
      { type: "close", code: null },
      { type: "close", code: null, reason: null },
      { type: "close", code: undefined, reason: "" },
      { type: "close", code: 1000 },
      { type: "close", code: 1005 },
      { type: "close", code: 1005, reason: "" },
      { type: "close", code: 0, reason: "" },
      { type: "close", code: "", reason: "" },
      { type: "close", code: NaN },
    ]) {
      expect(checkSocketUp(bad), JSON.stringify(bad)).toBeNull();
    }
  });
  it("takes every goodbye with a code that it took before there was one without", () => {
    for (const [code, reason] of [[1000, ""], [1000, "bye"], [3000, ""], [4999, "x".repeat(123)]] as const) {
      expect(checkSocketUp({ type: "close", code, reason })).toEqual({ type: "close", code, reason });
    }
  });
});

describe("serving a page's socket", () => {
  const collect = () => {
    const down: SocketDown[] = [];
    let wake: (() => void) | null = null;
    return {
      down,
      push: (m: SocketDown) => {
        down.push(m);
        wake?.();
      },
      until: async (n: number) => {
        while (down.length < n) await new Promise<void>((r) => (wake = r));
        return down;
      },
    };
  };

  it("connects to the port asked for, relays both ways, and ends once", async () => {
    const server = fakeServer({ protocol: "vite-hmr" });
    const out = collect();
    let asked = 0;
    let done = 0;
    const served = serveSocket({ port: 3000, path: "/hmr", protocols: ["vite-hmr"] }, async (port) => ((asked = port), server.stream), out.push, () => done++);
    served.up({ type: "send", data: "before open: dropped" });
    const head = await server.handshake();
    expect(asked).toBe(3000);
    expect(head).toMatch(/^GET \/hmr HTTP\/1\.1\r\nHost: localhost:3000\r\n/);
    expect(head).toMatch(/^Origin: http:\/\/localhost:3000$/m);
    expect(await out.until(1)).toEqual([{ type: "open", protocol: "vite-hmr", features: [...SOCKET_FEATURES] }]);
    served.up({ type: "send", data: "ping" });
    expect(dec.decode((await server.frame())!.payload)).toBe("ping");
    server.send(serverFrame(0x81, "pong"));
    expect((await out.until(2))[1]).toEqual({ type: "message", data: "pong" });
    served.up({ type: "close", code: 1000, reason: "" });
    expect((await server.frame())!.opcode).toBe(8);
    server.send(closeFrame(1000));
    expect((await out.until(3))[2]).toEqual({ type: "close", code: 1000, reason: "", clean: true });
    served.drop();
    expect(done).toBe(1);
  });

  it("reports 1006 without connecting for a bad request, no box, or a closed port", async () => {
    for (const [request, connect] of [
      [{ port: 3000, path: "//evil.example/", protocols: [] }, async () => fakeServer().stream],
      [{ port: 3000, path: "/", protocols: [] }, null],
      [{ port: 3000, path: "/", protocols: [] }, async () => Promise.reject(new Error("ECONNREFUSED"))],
    ] as const) {
      const out = collect();
      let done = 0;
      serveSocket(request, connect, out.push, () => done++);
      expect(await out.until(1)).toEqual([{ type: "close", code: 1006, reason: "", clean: false }]);
      expect(done).toBe(1);
    }
  });

  it("tells a page an error and 1006, and never that it is open, when the server chose none of the subprotocols offered", async () => {
    const server = fakeServer();
    const out = collect();
    let done = 0;
    serveSocket({ port: 3000, path: "/", protocols: ["chat"] }, async () => server.stream, out.push, () => done++);
    await server.handshake();
    expect(await out.until(1)).toEqual([{ type: "close", code: 1006, reason: "", clean: false }]);
    expect("error" in out.down[0]!).toBe(false);
    expect(await server.frame()).toBe(null);
    expect(done).toBe(1);
  });

  // A goodbye that comes before the page was told the socket is open means the page gave the attempt up, as a
  // browser's close() while connecting fails the connection. There is no WebSocket yet to say a goodbye on.
  describe("a page that says goodbye before its socket is open", () => {
    const failed = { type: "close", code: 1006, reason: "", clean: false };
    const goodbyes = [{ type: "close", code: 1000, reason: "" }, { type: "close", code: 3001, reason: "why" }, { type: "close" }];
    /** A connection that notes what is written on it, and whether it was closed. */
    const noting = () => {
      const written: Uint8Array[] = [];
      const stream = { closed: false, readable: new ReadableStream<Uint8Array>(), writable: new WritableStream<Uint8Array>({ write: (chunk) => void written.push(chunk) }), close: () => void (stream.closed = true) };
      return { stream, written };
    };

    it("is told at once that the socket failed, and its place is given back, when the connection is not there yet", () => {
      for (const goodbye of goodbyes) {
        const out = collect();
        let done = 0;
        const served = serveSocket({ port: 3000, path: "/", protocols: [] }, () => new Promise<ByteDuplex>(() => {}), out.push, () => done++);
        served.up(goodbye);
        expect([out.down, done], JSON.stringify(goodbye)).toEqual([[failed], 1]);
        // What an older script takes for a failure: a close that is not clean, and nothing said of an error.
        expect("error" in out.down[0]!).toBe(false);
        // Nothing more is told, whatever comes after.
        served.up(goodbye);
        served.up({ type: "send", data: "late" });
        served.drop();
        expect([out.down.length, done]).toEqual([1, 1]);
      }
    });
    it("closes the connection when it arrives, with nothing spoken on it", async () => {
      const out = collect();
      const { stream, written } = noting();
      let give!: (s: ByteDuplex) => void;
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, () => new Promise<ByteDuplex>((r) => (give = r)), out.push, () => {});
      served.up({ type: "close" });
      give(stream);
      await new Promise((r) => setTimeout(r, 5));
      expect([stream.closed, written, out.down]).toEqual([true, [], [failed]]);
    });
    it("cuts the handshake off when the server was asked and has not answered, with no goodbye", async () => {
      for (const goodbye of goodbyes) {
        let asked!: () => void;
        const head = new Promise<void>((r) => (asked = r));
        const server = fakeServer({ answer: () => (asked(), new Promise<string>(() => {})) });
        const out = collect();
        let done = 0;
        const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => done++);
        void server.handshake();
        await head;
        served.up(goodbye);
        expect([out.down, done], JSON.stringify(goodbye)).toEqual([[failed], 1]);
        expect("error" in out.down[0]!).toBe(false);
        // The connection is ended, and no frame was written on it.
        expect(await server.frame()).toBeNull();
        await vi.waitFor(() => expect(server.stream.closed).toBe(true));
      }
    });
    it("says a proper goodbye, with the page's code or with none, once the page was told that the socket is open", async () => {
      for (const [goodbye, bytes] of [[{ type: "close", code: 3001, reason: "why" }, [0x0b, 0xb9, 0x77, 0x68, 0x79]], [{ type: "close" }, []]] as const) {
        const server = fakeServer();
        const out = collect();
        const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
        await server.handshake();
        await out.until(1);
        // The page's script may have closed the socket before it heard of that: to this side it is open.
        served.up(goodbye);
        const bye = (await server.frame())!;
        expect([bye.opcode, ...bye.payload]).toEqual([8, ...bytes]);
        server.send(serverFrame(0x88, bye.payload));
        expect((await out.until(2))[1]).toMatchObject({ type: "close", clean: true });
      }
    });
  });

  it("drops a page that sends what a WebSocket could not", async () => {
    const server = fakeServer();
    const out = collect();
    const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
    await server.handshake();
    await out.until(1);
    served.up({ type: "send", data: { not: "a message" } });
    expect((await out.until(2))[1]).toEqual({ type: "close", code: 1006, reason: "", clean: false });
    expect(server.stream.closed || (await server.frame()) === null).toBe(true);
  });

  it("tells a page only 1006 when the server broke the protocol, and the server why", async () => {
    const cases: [Uint8Array, number][] = [
      [new Uint8Array([0x81, 0x80 | 1, 0, 0, 0, 0, 65]), 1002], // masked
      [serverFrame(0xc1, "x"), 1002], // a reserved bit
      [serverFrame(0x80, "x"), 1002], // a continuation of nothing
      [new Uint8Array([...serverFrame(0x01, "a"), ...serverFrame(0x81, "b")]), 1002], // a new message inside one
      [serverFrame(0x83, "x"), 1002], // unknown type
      [serverFrame(0x09, "x"), 1002], // a ping in pieces
      [serverFrame(0x89, "x".repeat(126)), 1002], // a ping too long
      [serverFrame(0x88, new Uint8Array([3])), 1002], // half a close code
      [closeFrame(1006), 1002], // a code that is never sent
      [serverFrame(0x88, new Uint8Array([0x03, 0xe8, 0xff, 0xfe])), 1007], // a goodbye whose reason is not UTF-8
      [serverFrame(0x81, new Uint8Array([0xff, 0xfe])), 1007], // not UTF-8
    ];
    for (const [bytes, code] of cases) {
      const server = fakeServer();
      const out = collect();
      let done = 0;
      serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => done++);
      await server.handshake();
      await out.until(1);
      server.send(bytes);
      expect((await out.until(2))[1], String(bytes.slice(0, 4))).toEqual({ type: "close", code: 1006, reason: "", clean: false });
      expect(done).toBe(1);
      const bye = (await server.frame())!;
      expect([bye.opcode, (bye.payload[0] << 8) | bye.payload[1]]).toEqual([8, code]);
      expect(dec.decode(bye.payload.subarray(2))).not.toBe("");
      expect(await server.frame()).toBeNull();
    }
  });

  it("tells a page of a message over the bound as it is: 1009 and why", async () => {
    const server = fakeServer();
    const out = collect();
    serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
    await server.handshake();
    await out.until(1);
    server.send(new Uint8Array([0x82, 127, 0, 0, 0, 1, 0, 0, 0, 0])); // 4 GB announced
    expect((await out.until(2))[1]).toEqual({ type: "close", code: 1009, reason: "message too big", clean: false });
  });

  it("tells a page that the socket opened, and then 1006, when a broken frame comes with the handshake's answer", async () => {
    const answer = async (head: string) => {
      const ok = enc.encode(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${await acceptFor(/^Sec-WebSocket-Key: (.+)$/m.exec(head)![1])}\r\n\r\n`);
      return new Uint8Array([...ok, ...serverFrame(0xc1, "x")]);
    };
    const server = fakeServer({ answer });
    const out = collect();
    serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
    await server.handshake();
    expect(await out.until(2)).toEqual([
      { type: "open", protocol: "", features: [...SOCKET_FEATURES] },
      { type: "close", code: 1006, reason: "", clean: false },
    ]);
  });

  it("tells a page that said goodbye 1006 for a broken frame, and drops a broken message unread", async () => {
    // Frames that are wrong in themselves fail the connection, also while it is closing.
    for (const bytes of [serverFrame(0xc1, "x"), serverFrame(0x83, "x"), serverFrame(0x09, "x"), serverFrame(0x88, new Uint8Array([3])), closeFrame(1015)]) {
      const server = fakeServer();
      const out = collect();
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
      await server.handshake();
      await out.until(1);
      served.up({ type: "close", code: 1000, reason: "" });
      expect((await server.frame())!.opcode).toBe(8);
      server.send(bytes);
      expect((await out.until(2))[1], String(bytes.slice(0, 4))).toEqual({ type: "close", code: 1006, reason: "", clean: false });
      expect(await server.frame()).toBeNull(); // one goodbye, and no second
    }
    // What is wrong only as a message is not read any more: a browser does not look at it either.
    for (const bytes of [serverFrame(0x80, "x"), new Uint8Array([...serverFrame(0x01, "a"), ...serverFrame(0x81, "b")]), serverFrame(0x81, new Uint8Array([0xff, 0xfe]))]) {
      const server = fakeServer();
      const out = collect();
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
      await server.handshake();
      await out.until(1);
      served.up({ type: "close", code: 1000, reason: "" });
      expect((await server.frame())!.opcode).toBe(8);
      server.send(bytes);
      server.send(closeFrame(1000));
      expect((await out.until(2))[1], String(bytes.slice(0, 4))).toEqual({ type: "close", code: 1000, reason: "", clean: true });
    }
  });

  describe("a goodbye with no code, and a script that may be older than the editor", () => {
    afterEach(() => vi.useRealTimers());
    /** A socket that is open, with the server's end and what the page is told. */
    const opened = async () => {
      const server = fakeServer();
      const out = collect();
      let done = 0;
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => done++);
      await server.handshake();
      await out.until(1);
      return { server, out, served, done: () => done };
    };

    it("tells the page's script, when the socket opens, that a goodbye with no code is taken", async () => {
      const { out } = await opened();
      expect(out.down[0]).toEqual({ type: "open", protocol: "", features: ["close-no-code", "close-no-error"] });
      expect(SOCKET_FEATURES).toContain("close-no-code");
    });

    it("tells the server no code for a goodbye with none, and the page 1005 when the server answers in kind", async () => {
      const { server, out, served, done } = await opened();
      served.up({ type: "close" });
      const bye = (await server.frame())!;
      expect([bye.opcode, ...bye.payload]).toEqual([8]);
      server.send(serverFrame(0x88));
      expect((await out.until(2))[1]).toEqual({ type: "close", code: 1005, reason: "", clean: true });
      expect(done()).toBe(1);
    });

    it("tells the page the server's own code when it answers a goodbye with none with one", async () => {
      const { server, out, served } = await opened();
      served.up({ type: "close" });
      expect((await server.frame())!.payload.length).toBe(0);
      server.send(closeFrame(4001, "its own"));
      expect((await out.until(2))[1]).toEqual({ type: "close", code: 4001, reason: "its own", clean: true });
    });

    it("gives up a server that never answers a goodbye with no code after 3 s, as one with a code", async () => {
      const { server, out, served } = await opened();
      vi.useFakeTimers();
      served.up({ type: "close" });
      await vi.advanceTimersByTimeAsync(2900);
      expect(out.down.length).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      // No answer is no failure: the page is told no error, as by a browser after its longer wait.
      expect(out.down[1]).toEqual({ type: "close", code: 1006, reason: "", clean: false, error: false });
      vi.useRealTimers();
      expect((await server.frame())!.payload.length).toBe(0);
    });

    // An older script, which a browser may still hold, knows nothing of a goodbye with no code: it says 1000 for
    // close(), and its own code and reason otherwise. All of that is taken and means what it meant.
    it("takes an older script's goodbye, which always has a code, and does with it as before", async () => {
      for (const [code, reason, bytes] of [
        [1000, "", [0x03, 0xe8]],
        [3001, "why", [0x0b, 0xb9, 0x77, 0x68, 0x79]],
      ] as const) {
        const { server, out, served } = await opened();
        served.up({ type: "close", code, reason });
        const bye = (await server.frame())!;
        expect([bye.opcode, ...bye.payload]).toEqual([8, ...bytes]);
        server.send(closeFrame(code, reason));
        expect((await out.until(2))[1]).toEqual({ type: "close", code, reason, clean: true });
      }
    });

    it("gives up a socket whose goodbye with no code came while connecting, as one with a code", async () => {
      const out = collect();
      let done = 0;
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, () => new Promise<ByteDuplex>(() => {}), out.push, () => done++);
      served.up({ type: "close" });
      expect([out.down, done]).toEqual([[{ type: "close", code: 1006, reason: "", clean: false }], 1]);
    });

    it("still drops a page that sends a goodbye a WebSocket could not", async () => {
      for (const bad of [{ type: "close", reason: "why" }, { type: "close", code: 1005, reason: "" }, { type: "close", code: null }]) {
        const { out, served } = await opened();
        served.up(bad);
        expect((await out.until(2))[1], JSON.stringify(bad)).toEqual({ type: "close", code: 1006, reason: "", clean: false });
      }
    });
  });

  // A browser tells a page an error before a close only when the connection failed. The close message says when
  // there is none to tell (`error: false`), and says nothing otherwise, which is what it always said: a script
  // from before this tells an error before every close that is not clean.
  describe("a close that is not clean, and whether the page is to be told an error", () => {
    afterEach(() => vi.useRealTimers());
    const opened = async () => {
      const server = fakeServer();
      const out = collect();
      let done = 0;
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => done++);
      await server.handshake();
      await out.until(1);
      return { server, out, served, done: () => done };
    };
    const noError = { type: "close", code: 1006, reason: "", clean: false, error: false };
    const anError = { type: "close", code: 1006, reason: "", clean: false };

    it("names it when the socket opens, among what this side says beyond the first form of the messages", async () => {
      const { out } = await opened();
      expect((out.down[0] as { features?: string[] }).features).toContain("close-no-error");
    });
    it("says there is no error to tell when a connection that was open ends with no goodbye: at once, in a frame, or reset", async () => {
      for (const how of ["hangUp", "half a frame", "reset"] as const) {
        const { server, out, done } = await opened();
        if (how === "half a frame") server.send(new Uint8Array([0x81, 5, 65]));
        await new Promise((r) => setTimeout(r, 5));
        if (how === "reset") server.reset();
        else server.hangUp();
        expect((await out.until(2))[1], how).toEqual(noError);
        expect(Object.keys(out.down[1]!)).toEqual(["type", "code", "reason", "clean", "error"]);
        expect(done()).toBe(1);
      }
    });
    it("says so too when the server ends the connection at the page's goodbye, or never answers it", async () => {
      const gone = await opened();
      gone.served.up({ type: "close", code: 1000, reason: "" });
      await gone.server.frame();
      gone.server.hangUp();
      expect((await gone.out.until(2))[1]).toEqual(noError);
      const deaf = await opened();
      vi.useFakeTimers();
      deaf.served.up({ type: "close", code: 3000, reason: "why" });
      await vi.advanceTimersByTimeAsync(3100);
      expect(deaf.out.down[1]).toEqual(noError);
    });
    it("says nothing of an error on a clean close, nor on any close of a connection that failed", async () => {
      const said: [string, SocketDown][] = [];
      const clean = await opened();
      clean.server.send(closeFrame(1000));
      said.push(["a goodbye", (await clean.out.until(2))[1]!]);
      const broke = await opened();
      broke.server.send(serverFrame(0xc1, "x"));
      said.push(["a frame that breaks the protocol", (await broke.out.until(2))[1]!]);
      const hostile = await opened();
      hostile.served.up({ type: "send", data: 5 });
      said.push(["a page that sends what a WebSocket could not", (await hostile.out.until(2))[1]!]);
      const dropped = await opened();
      dropped.served.drop();
      said.push(["a page that went away", (await dropped.out.until(2))[1]!]);
      const unanswered = fakeServer({ answer: () => "HTTP/1.1 404 Not Found\r\n\r\n" });
      const out404 = collect();
      serveSocket({ port: 3000, path: "/", protocols: [] }, async () => unanswered.stream, out404.push, () => {});
      await unanswered.handshake();
      said.push(["an answer that is not a WebSocket's", (await out404.until(1))[0]!]);
      const cut = fakeServer({ answer: () => "HTTP/1.1 101" });
      const outCut = collect();
      serveSocket({ port: 3000, path: "/", protocols: [] }, async () => cut.stream, outCut.push, () => {});
      await cut.handshake();
      cut.hangUp();
      said.push(["a connection that ends before the server has answered", (await outCut.until(1))[0]!]);
      const none = collect();
      serveSocket({ port: 3000, path: "/", protocols: [] }, () => Promise.reject(new Error("ECONNREFUSED")), none.push, () => {});
      said.push(["a port on which nothing listens", (await none.until(1))[0]!]);
      const nobox = collect();
      serveSocket({ port: 3000, path: "/", protocols: [] }, null, nobox.push, () => {});
      said.push(["no box", (await nobox.until(1))[0]!]);
      const bad = collect();
      serveSocket({ port: 0, path: "/", protocols: [] }, async () => fakeServer().stream, bad.push, () => {});
      said.push(["a request that is refused", (await bad.until(1))[0]!]);
      for (const [what, close] of said) expect("error" in close, what).toBe(false);
      expect(said.slice(1).map(([, close]) => close)).toEqual(said.slice(1).map(() => anError));
    });
    it("says nothing of an error for a message over the bound: the page is told an error and 1009", async () => {
      const server = fakeServer();
      const out = collect();
      serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => {});
      await server.handshake();
      await out.until(1);
      server.send(new Uint8Array([0x82, 127, 0, 0, 0, 1, 0, 0, 0, 0]));
      const close = (await out.until(2))[1]!;
      expect(close).toEqual({ type: "close", code: 1009, reason: "message too big", clean: false });
      expect("error" in close).toBe(false);
    });
    it("says nothing of an error when a page that closed while connecting is given up, before the connection is there or in the handshake", async () => {
      vi.useFakeTimers();
      for (const when of ["before the connection", "in the handshake"]) {
        const down: SocketDown[] = [];
        const silent: ByteDuplex = { readable: new ReadableStream<Uint8Array>(), writable: new WritableStream<Uint8Array>() };
        const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => silent, (m) => void down.push(m), () => {});
        if (when === "in the handshake") await vi.advanceTimersByTimeAsync(100);
        served.up({ type: "close", code: 1000, reason: "" });
        expect(down, when).toEqual([anError]);
        expect("error" in down[0]!).toBe(false);
        await vi.advanceTimersByTimeAsync(10100);
        expect(down.length).toBe(1);
      }
    });
  });

  // The script hands over what a page sent and then the page's goodbye, one after the other (send("x"); close()).
  describe("a message and then a goodbye, one after the other", () => {
    const opened = async () => {
      const server = fakeServer();
      const out = collect();
      let done = 0;
      const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => server.stream, out.push, () => done++);
      await server.handshake();
      await out.until(1);
      return { server, out, served, done: () => done };
    };
    afterEach(() => vi.useRealTimers());

    it("tells the server every message, in order, and then the goodbye as the page gave it", async () => {
      for (const goodbye of [{ type: "close", code: 3000, reason: "done" }, { type: "close" }]) {
        const { server, out, served, done } = await opened();
        served.up({ type: "send", data: "one" });
        served.up({ type: "send", data: new Uint8Array([1, 2, 3]).buffer });
        for (let i = 0; i < 1000; i++) served.up({ type: "send", data: `m${i}` });
        served.up(goodbye);
        served.up({ type: "send", data: "too late" });
        const frames = [];
        for (let i = 0; i < 1003; i++) frames.push((await server.frame())!);
        expect(frames.slice(0, 1002).map((f) => (f.opcode === 1 ? dec.decode(f.payload) : [...f.payload]))).toEqual(["one", [1, 2, 3], ...Array.from({ length: 1000 }, (_, i) => `m${i}`)]);
        expect([frames[1002]!.opcode, dec.decode(frames[1002]!.payload.subarray(2))]).toEqual([8, goodbye.reason ?? ""]);
        server.send(goodbye.code ? closeFrame(goodbye.code, "done") : serverFrame(0x88));
        expect((await out.until(2))[1]).toEqual({ type: "close", code: goodbye.code ?? 1005, reason: goodbye.reason ?? "", clean: true });
        expect([out.down.length, done(), await server.frame()]).toEqual([2, 1, null]);
      }
    });
    it("tells the server a message of the largest size taken, whole, before the goodbye, over a stream that is slow to take bytes", async () => {
      const { server, out, served } = await opened();
      const whole = new Uint8Array(MAX_SOCKET_MESSAGE).map((_, i) => (i * 31 + (i >>> 8)) & 0xff);
      vi.useFakeTimers();
      server.slow(5000);
      served.up({ type: "send", data: whole.buffer.slice(0) });
      served.up({ type: "close", code: 1000, reason: "" });
      await vi.advanceTimersByTimeAsync(9000);
      // The message took 5 s, the goodbye is not yet written: the page is told nothing, not after 3 s either.
      expect(out.down.length).toBe(1);
      await vi.advanceTimersByTimeAsync(1100);
      server.send(closeFrame(1000));
      await vi.advanceTimersByTimeAsync(10);
      expect(out.down[1]).toEqual({ type: "close", code: 1000, reason: "", clean: true });
      vi.useRealTimers();
      const sent = (await server.frame())!;
      expect([sent.opcode, sent.payload.length, sent.payload.every((b, i) => b === whole[i]), (await server.frame())!.opcode]).toEqual([2, MAX_SOCKET_MESSAGE, true, 8]);
    }, 30_000);
    it("ends the socket at a message over the bound, and the goodbye that follows it is not said: the page is told an error and 1006, once", async () => {
      const { server, out, served, done } = await opened();
      served.up({ type: "send", data: "in time" });
      served.up({ type: "send", data: new ArrayBuffer(MAX_SOCKET_MESSAGE + 1) });
      served.up({ type: "close", code: 1000, reason: "" });
      expect((await out.until(2))[1]).toEqual({ type: "close", code: 1006, reason: "", clean: false });
      // What was sent before it was written; then the connection is ended, with no goodbye.
      expect([dec.decode((await server.frame())!.payload), await server.frame()]).toEqual(["in time", null]);
      expect([out.down.length, done()]).toEqual([2, 1]);
    });
  });

  it("a page that left while connecting leaves no connection behind", async () => {
    const server = fakeServer();
    const out = collect();
    let give!: (s: ByteDuplex) => void;
    const served = serveSocket({ port: 3000, path: "/", protocols: [] }, () => new Promise<ByteDuplex>((r) => (give = r)), out.push, () => {});
    served.drop();
    expect((await out.until(1))[0]).toEqual({ type: "close", code: 1006, reason: "", clean: false });
    give(server.stream);
    await new Promise((r) => setTimeout(r, 5));
    expect(server.stream.closed).toBe(true);
  });
});
