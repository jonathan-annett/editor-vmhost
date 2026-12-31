import { describe, expect, it } from "vitest";
import { serveSocket } from "../src/preview/host";
import { checkSocket, checkSocketUp, MAX_SOCKET_MESSAGE, type SocketDown } from "../src/preview/protocol";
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
function fakeServer(opts: { answer?: (head: string) => Promise<string | Uint8Array> | string | Uint8Array } = {}) {
  let toClient!: ReadableStreamDefaultController<Uint8Array>;
  let got = new Uint8Array(0);
  let head: string | null = null;
  let wake: (() => void) | null = null;
  let ended = false;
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

  /** The client's request head; answers it (101 with the right key unless `answer` says otherwise). */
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
    send(opts.answer ? await opts.answer(head) : `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${await acceptFor(key)}\r\n\r\n`);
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
  return { stream, send, handshake, frame, hangUp: () => toClient.close() };
}

/** A client on `server`, with what it reported, and a way to wait for a report. */
function client(server: ReturnType<typeof fakeServer>, over: { protocols?: string[]; timeoutMs?: number; maxMessage?: number } = {}) {
  const seen: unknown[] = [];
  let wake: (() => void) | null = null;
  const note = (x: unknown) => {
    seen.push(x);
    wake?.();
  };
  const socket = runWebSocket(
    server.stream,
    { host: "localhost:8000", path: "/ws?x=1", protocols: over.protocols ?? [], origin: "http://localhost:8000", timeoutMs: over.timeoutMs, maxMessage: over.maxMessage },
    { onOpen: (protocol) => note({ open: protocol }), onMessage: (data) => note({ message: data }), onClose: (code, reason, clean) => note({ close: code, reason, clean }) },
  );
  const until = async (count: number) => {
    while (seen.length < count) await new Promise<void>((r) => (wake = r));
    return seen;
  };
  return { socket, seen, until };
}

describe("the WebSocket client", () => {
  it("asks as a browser would, and opens on the right answer", async () => {
    const server = fakeServer();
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
    expect(await c.until(1)).toEqual([{ open: "" }]);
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
    const server = fakeServer();
    const out = collect();
    let asked = 0;
    let done = 0;
    const served = serveSocket({ port: 3000, path: "/hmr", protocols: ["vite-hmr"] }, async (port) => ((asked = port), server.stream), out.push, () => done++);
    served.up({ type: "send", data: "before open: dropped" });
    const head = await server.handshake();
    expect(asked).toBe(3000);
    expect(head).toMatch(/^GET \/hmr HTTP\/1\.1\r\nHost: localhost:3000\r\n/);
    expect(head).toMatch(/^Origin: http:\/\/localhost:3000$/m);
    expect(await out.until(1)).toEqual([{ type: "open", protocol: "" }]);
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
      { type: "open", protocol: "" },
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
