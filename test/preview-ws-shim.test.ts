import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkSocket, checkSocketUp } from "../src/preview/protocol";
import { heard, page, PAGE_FORMS, settle, StandInNative, type Posted } from "./support/page-forms";

// The page's WebSocket by itself (docs/ws-shim-proof.md): the script that is
// put into every page of the box, with the editor's end of each socket's
// port played by hand. What is asked here is what a page can see of it, held
// against what a browser's own WebSocket does (the WebSockets standard, and
// RFC 6455 as far as a page sees it). Both forms of the script are asked the
// same: the module, and the file as it is served.
//
// What a real server and a real connection can show is in
// preview-ws-end-to-end.test.ts, beside a WebSocket that is not ours; what
// only a browser can show is in the check in a browser (npm run check:ws).
// Here is the rest: how addresses are taken, what goes over the port, what
// the script does with anything the other end of the port may say, what is
// kept of a socket when it is over, and the console.

/** The page's end of every port, by the editor's end: the script keeps it to itself, so it is noted as it is made. */
const pageEnds = new WeakMap<MessagePort, MessagePort>();
const RealChannel = globalThis.MessageChannel;
beforeAll(() => {
  globalThis.MessageChannel = class extends RealChannel {
    constructor() {
      super();
      pageEnds.set(this.port2, this.port1);
    }
  };
});
afterAll(() => {
  globalThis.MessageChannel = RealChannel;
});

const enc = (text: string) => new TextEncoder().encode(text);
const once = (socket: EventTarget, type: string) => new Promise<Event>((resolve) => socket.addEventListener(type, resolve, { once: true }));
/** What a page is told of a socket, in short. */
function told(socket: WebSocket) {
  const seen: string[] = [];
  socket.addEventListener("open", () => seen.push(`open (state ${socket.readyState})`));
  socket.addEventListener("message", (e) => seen.push(`message ${typeof e.data === "string" ? e.data : (e.data as object).constructor.name}`));
  socket.addEventListener("error", () => seen.push(`error (state ${socket.readyState})`));
  socket.addEventListener("close", (e) => seen.push(`close ${e.code} "${e.reason}" ${e.wasClean} (state ${socket.readyState})`));
  return seen;
}
const thrown = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e as DOMException;
  }
};

describe.each(PAGE_FORMS)("the page's WebSocket (%s)", (_form, form) => {
  const ports: MessagePort[] = [];
  /** Every socket made here, with the editor's end of its port. */
  const made: { socket: WebSocket; port: MessagePort }[] = [];
  afterEach(() => {
    for (const port of ports.splice(0)) port.close();
    made.length = 0;
  });
  const pageAt = (at?: string, controlled = true) => page(form, { at, controller: controlled ? undefined : null });
  /** A socket of the page, with the editor's end of its port. */
  function socketOf(p: ReturnType<typeof pageAt>, url: unknown = "/ws", protocols?: unknown) {
    const socket = new p.WebSocket(url, protocols);
    const { message, port } = p.posted.at(-1) as Posted;
    ports.push(port);
    made.push({ socket, port });
    return { socket, message, port };
  }
  /** A socket the editor has opened. */
  async function openOf(p: ReturnType<typeof pageAt>, url: unknown = "/ws", protocol = "") {
    const s = socketOf(p, url);
    const open = once(s.socket, "open");
    s.port.postMessage({ type: "open", protocol });
    await open;
    return s;
  }
  /**
   * The sockets the script still keeps for the page's leaving: those whose port it lets go of then, in that order.
   * A page has no way to ask, so it is seen at the ports. (A port made by other means than `socketOf` stands for
   * its socket.)
   */
  function kept(p: ReturnType<typeof pageAt>): unknown[] {
    const left: MessagePort[] = [];
    const real = MessagePort.prototype.close;
    MessagePort.prototype.close = function (this: MessagePort) {
      left.push(this);
      return real.call(this);
    };
    try {
      p.listeners.get("pagehide")!({} as never);
    } finally {
      MessagePort.prototype.close = real;
    }
    return left.map((port) => made.find((m) => pageEnds.get(m.port) === port)?.socket ?? port);
  }

  describe("which addresses it takes, and what it asks the editor for", () => {
    it("takes an address as a browser does: against the page's own, with ws for http", () => {
      const at = "https://preview.example/vm/8000/app/index.html?tab=1#top";
      const p = pageAt(at);
      // What is given, and the port and path in the box it leads to.
      const cases: [unknown, number, string][] = [
        ["/ws", 8000, "/ws"],
        ["ws", 8000, "/app/ws"],
        ["./live?x=1&y=%20", 8000, "/app/live?x=1&y=%20"],
        ["../up", 8000, "/up"],
        ["?only=query", 8000, "/app/index.html?only=query"],
        ["", 8000, "/app/index.html?tab=1"],
        ["//preview.example/root", 8000, "/root"],
        ["https://preview.example/secure", 8000, "/secure"],
        ["wss://preview.example/vm/3000/hmr?token=a", 3000, "/hmr?token=a"],
        ["/vm/3000", 3000, "/"],
        ["/vm/3000?x", 3000, "/?x"],
        ["ws://localhost:5173/", 5173, "/"],
        ["ws://localhost:5173", 5173, "/"],
        ["http://localhost:5173/a b", 5173, "/a%20b"],
        ["ws://127.0.0.1/x", 80, "/x"],
        ["wss://localhost/x", 443, "/x"],
        ["https://[::1]:8443/x", 8443, "/x"],
        ["WS://LOCALHOST:81/Path", 81, "/Path"],
        [new URL("ws://localhost:9000/from-a-url"), 9000, "/from-a-url"],
        [{ toString: () => "/from-text" }, 8000, "/from-text"],
      ];
      for (const [given, port, path] of cases) {
        const { socket, message } = socketOf(p, given);
        expect(message, String(given)).toEqual({ type: "preview:socket", socket: { port, path, protocols: [] } });
        // What it asks for is something the editor takes.
        expect(checkSocket(message.socket), String(given)).toEqual(message.socket);
        // And `url` is what a browser's own would say for that page and address.
        const browsers = new URL(String(given), at);
        browsers.protocol = browsers.protocol.replace("http", "ws");
        expect(socket.url, String(given)).toBe(browsers.href);
        expect(socket.readyState).toBe(0);
      }
    });
    it("has the browser's own WebSocket connect to every other address, given as the page gave it, and asks the editor for nothing", () => {
      const p = pageAt();
      const given = ["wss://example.com/x", "ws://preview.example:81/x", "wss://localhost.example/", "ws://192.168.1.2:3000/", "ws://0.0.0.0:3000/", "ftp://localhost/", "blob:x", "ws://", "ws://localhost:99999/", "http://[bad"];
      for (const url of given) {
        const protocols = ["a", "b"];
        const socket = new p.WebSocket(url, protocols);
        const inner = p.natives.at(-1)!;
        // The page has the socket the browser made, and it is of the page's class.
        expect([inner.socket === socket, socket instanceof p.WebSocket, Object.getPrototypeOf(socket) === p.WebSocket.prototype], url).toEqual([true, true, true]);
        expect(inner.url, url).toBe(url);
        expect(inner.protocols, url).toBe(protocols);
        // The stand-in says the address as it was given; a browser's own says it in full, and that is what the page reads.
        expect(socket.url, url).toBe(url);
      }
      // One of the browser's own for each.
      expect(p.natives.length).toBe(given.length);
      // Without subprotocols the browser's own is given an empty list, which is the same to it.
      new p.WebSocket("wss://example.com/");
      expect(p.natives.at(-1)!.protocols).toEqual([]);
      expect(p.posted).toEqual([]);
      // A page of the preview's host that is no page of the box has no port of its own.
      const elsewhere = pageAt("https://preview.example/other/page");
      new elsewhere.WebSocket("/ws");
      expect(elsewhere.natives.map((n) => n.url)).toEqual(["/ws"]);
      expect(elsewhere.posted).toEqual([]);
      expect(socketOf(elsewhere, "/vm/8000/ws").message.socket).toMatchObject({ port: 8000, path: "/ws" });
    });
    it("lets what the browser's own WebSocket throws come to the page as it is, before anything of the page's class is made", () => {
      const refusal = new DOMException("The URL 'ftp://localhost/' is invalid.", "SyntaxError");
      class Refusing {
        constructor() {
          throw refusal;
        }
      }
      const p = page(form, { native: Refusing });
      expect(thrown(() => new p.WebSocket("ftp://localhost/"))).toBe(refusal);
      // A page's class that extends it is not begun: a field of its own is never set.
      const begun: string[] = [];
      class Chat extends p.WebSocket {
        room = begun.push("a field of the page's class");
      }
      expect(thrown(() => new Chat("ftp://localhost/"))).toBe(refusal);
      expect(begun).toEqual([]);
      expect(p.posted).toEqual([]);
    });
    it("cannot be called without new", () => {
      const p = pageAt();
      expect(thrown(() => (p.WebSocket as unknown as (url: string) => void)("/ws"))).toBeInstanceOf(TypeError);
      expect(p.posted).toEqual([]);
    });
    it("cannot be made without an address, and takes undefined for an address like any other value", () => {
      const p = pageAt();
      const none = thrown(() => new p.WebSocket());
      expect(none).toBeInstanceOf(TypeError);
      // A symbol is no text, as anywhere.
      expect(thrown(() => new p.WebSocket(Symbol("an address")))).toBeInstanceOf(TypeError);
      expect(thrown(() => new p.WebSocket(Symbol("an address"), ["a"]))).toBeInstanceOf(TypeError);
      expect(p.posted).toEqual([]);
      // What counts is whether an address was given, not what it is.
      for (const [given, path] of [[undefined, "/app/undefined"], [null, "/app/null"]] as const) {
        const socket = new p.WebSocket(given);
        const { message, port } = p.posted.at(-1) as Posted;
        ports.push(port);
        expect(message.socket).toMatchObject({ port: 8000, path });
        expect(socket.url).toBe(`wss://preview.example/vm/8000${path}`);
      }
      expect(p.posted.length).toBe(2);
      expect(p.WebSocket.length).toBe(1);
    });
    it("refuses an address of the box that has a fragment, and asks the editor for nothing", () => {
      const p = pageAt("https://preview.example/vm/8000/app/index.html?tab=1#top");
      for (const url of ["/ws#part", "/ws#", "#", "#part", "?x=1#part", "ws#a#b", "/vm/3000/hmr#part", "ws://localhost:5173/#part", "http://localhost:5173#", "wss://preview.example/secure#part", new URL("ws://localhost:9000/x#part"), { toString: () => "/from-text#part" }]) {
        const refused = thrown(() => new p.WebSocket(url));
        expect(refused, String(url)).toBeInstanceOf(DOMException);
        expect([refused!.name, refused!.code], String(url)).toEqual(["SyntaxError", 12]);
      }
      expect(p.posted).toEqual([]);
      // The page's own address may have one, and a "#" written as %23 is none.
      expect(socketOf(p, "").message.socket.path).toBe("/app/index.html?tab=1");
      expect(socketOf(p, "/ws?x=%23part").message.socket.path).toBe("/ws?x=%23part");
    });
    it("makes the subprotocols text before it refuses a fragment, and refuses the fragment before the subprotocols", () => {
      const p = pageAt();
      const mine = new RangeError("the subprotocols");
      expect(thrown(() => new p.WebSocket("/ws#part", { toString: () => { throw mine; } }))).toBe(mine);
      expect(thrown(() => new p.WebSocket("/ws#part", "not valid"))?.name).toBe("SyntaxError");
      expect(thrown(() => new p.WebSocket("/ws#part", Symbol("a")))).toBeInstanceOf(TypeError);
      expect(p.posted).toEqual([]);
    });
    it("leaves an address with a fragment that is not the box's to the browser's own, which refuses it", () => {
      const p = pageAt();
      const given = ["wss://example.com/x#part", "ftp://localhost/#part", "ws://preview.example:81/x#"];
      for (const url of given) new p.WebSocket(url);
      // The script refuses none of them itself: each is given to the browser's own as it is.
      expect(p.natives.map((n) => n.url)).toEqual(given);
      expect(p.posted).toEqual([]);
    });
    it("makes the address text once, and gives the browser's own the text", () => {
      const p = pageAt();
      let asked = 0;
      const elsewhere = { toString: () => (asked++, "wss://example.com/x") };
      new p.WebSocket(elsewhere, ["a"]);
      expect([asked, p.natives.at(-1)!.url]).toEqual([1, "wss://example.com/x"]);
      new p.WebSocket(new URL("wss://example.com/y"));
      expect(p.natives.at(-1)!.url).toBe("wss://example.com/y");
      asked = 0;
      const { socket } = socketOf(p, { toString: () => (asked++, "/ws") });
      expect([asked, socket.url]).toEqual([1, "wss://preview.example/ws"]);
    });
    it("offers the subprotocols a page names, from one string or anything that can be gone through", () => {
      const p = pageAt();
      const offered = (protocols: unknown) => socketOf(p, "/ws", protocols).message.socket.protocols;
      expect(offered("chat")).toEqual(["chat"]);
      expect(offered(["chat", "v2.chat"])).toEqual(["chat", "v2.chat"]);
      expect(offered([])).toEqual([]);
      expect(offered(undefined)).toEqual([]);
      expect(offered(new Set(["a", "b"]))).toEqual(["a", "b"]);
      expect(offered((function* () {
        yield "x";
        yield "y";
      })())).toEqual(["x", "y"]);
      expect(offered([1, true, { toString: () => "named" }])).toEqual(["1", "true", "named"]);
      // Every character a token may have, and case kept: "chat" and "Chat" are two.
      expect(offered(["!#$%&'*+-.^_`|~09AZaz", "chat", "Chat"])).toEqual(["!#$%&'*+-.^_`|~09AZaz", "chat", "Chat"]);
      // A String object is gone through letter by letter, as a browser does with it.
      expect(offered(new String("ab"))).toEqual(["a", "b"]);
    });
    it("makes text of subprotocols that are neither text nor to be gone through, and judges that", () => {
      const p = pageAt();
      const offered = (protocols: unknown) => socketOf(p, "/ws", protocols).message.socket.protocols;
      expect(offered(5)).toEqual(["5"]);
      expect(offered(null)).toEqual(["null"]);
      expect(offered(true)).toEqual(["true"]);
      expect(offered(5.5)).toEqual(["5.5"]);
      expect(offered(BigInt(7))).toEqual(["7"]);
      expect(offered({ toString: () => "named" })).toEqual(["named"]);
      // An object whose way through is null or not there is not gone through, whatever else it has.
      expect(offered({ [Symbol.iterator]: null, toString: () => "plain" })).toEqual(["plain"]);
      expect(offered({ length: 1, 0: "a", toString: () => "no-list" })).toEqual(["no-list"]);
      const before = p.posted.length;
      // The text of an object, of a function and of a list of two is no subprotocol.
      for (const bad of [{}, () => "a", { length: 1, 0: "a" }, new Date(0), [["a", "b"]]]) {
        const e = thrown(() => new p.WebSocket("/ws", bad as never));
        expect([e instanceof DOMException, e?.name], String(bad)).toEqual([true, "SyntaxError"]);
      }
      expect(p.posted.length).toBe(before);
    });
    it("goes through subprotocols as a browser does: the way through once, each entry made text as it comes", () => {
      const p = pageAt();
      const order: string[] = [];
      const entry = (value: string) => ({ toString: () => (order.push(value), value) });
      const steps = [entry("a"), entry("b")];
      const list = {
        get [Symbol.iterator]() {
          order.push("asked for the way through");
          return () => (order.push("the way through"), { next: () => (order.push("next"), steps.length ? { value: steps.shift(), done: false } : { done: true }) });
        },
      };
      expect(socketOf(p, "/ws", list).message.socket.protocols).toEqual(["a", "b"]);
      expect(order).toEqual(["asked for the way through", "the way through", "next", "a", "next", "b", "next"]);
      // The entries of a list, a set and a list of lists, as text.
      const offered = (protocols: unknown) => socketOf(p, "/ws", protocols).message.socket.protocols;
      expect(offered([1, true, null, undefined, { toString: () => "named" }])).toEqual(["1", "true", "null", "undefined", "named"]);
      expect(offered(new Set([1, 2]))).toEqual(["1", "2"]);
      expect(offered([["a"], ["b"]])).toEqual(["a", "b"]);
      expect(offered(new Map([["a", 1]]).keys())).toEqual(["a"]);
    });
    it("lets through what a page's own code throws while its subprotocols are made text, and throws a TypeError for what cannot be", () => {
      const p = pageAt();
      const fails = (error: Error) => () => {
        throw error;
      };
      const mine = new RangeError("the page's own");
      const left: string[] = [];
      const cases: unknown[] = [
        { toString: fails(mine) },
        ["a", { toString: fails(mine) }],
        { [Symbol.iterator]: fails(mine) },
        { [Symbol.iterator]: () => ({ next: fails(mine) }) },
        // Thrown before the entries are judged: "a" twice is not what is wrong here.
        [{ toString: fails(mine) }, "a", "a"],
        // What is gone through is not told that it was left early.
        { [Symbol.iterator]: () => ({ next: () => ({ value: { toString: fails(mine) }, done: false }), return: () => (left.push("told"), {}) }) },
      ];
      for (const [i, bad] of cases.entries()) expect(thrown(() => new p.WebSocket("/ws", bad as never)), String(i)).toBe(mine);
      expect(left).toEqual([]);
      for (const bad of [Symbol("a"), [Symbol("a")], { [Symbol.iterator]: 5 }, { [Symbol.iterator]: () => 5 }, { [Symbol.iterator]: () => ({ next: () => 5 }) }, { [Symbol.iterator]: () => ({}) }]) {
        const e = thrown(() => new p.WebSocket("/ws", bad as never));
        expect([e instanceof TypeError, e instanceof DOMException], String(bad === Object(bad) ? Object.keys(bad) : "a symbol")).toEqual([true, false]);
      }
      expect(p.posted).toEqual([]);
      expect(kept(p)).toEqual([]);
      // For an address that is not the box's the browser's own converts them: they are given to it as they are.
      const generator = (function* () {
        yield "a";
      })();
      new p.WebSocket("wss://example.com/", generator as never);
      expect(p.natives.at(-1)!.protocols).toBe(generator);
    });
    it("refuses subprotocols that are not valid with a SyntaxError, before anything is asked of the editor", () => {
      const p = pageAt();
      for (const bad of [["a b"], ["a", "a"], [""], "", "a,b", ["a/b"], ["caf\u00e9"], ["a\u0000"], ['"a"'], ["a", "b", "a"], [null, null], [{}]]) {
        const e = thrown(() => new p.WebSocket("/ws", bad));
        expect(e, JSON.stringify(bad)).toBeInstanceOf(DOMException);
        expect([e!.name, e!.code], JSON.stringify(bad)).toEqual(["SyntaxError", 12]);
      }
      expect(p.posted).toEqual([]);
      expect(kept(p)).toEqual([]);
      // The address is looked at first: for one that is not the box's, the browser's own says what is wrong.
      new p.WebSocket("wss://example.com/", ["a", "a"]);
      expect(p.natives.at(-1)!.protocols).toEqual(["a", "a"]);
    });
    it("asks for more than the editor takes where a browser has no bound, and such a socket is then refused by the editor", () => {
      const p = pageAt();
      // A browser offers any number of subprotocols of any length, and takes an address of any length.
      const many = socketOf(p, "/ws", Array.from({ length: 17 }, (_, i) => `p${i}`)).message.socket;
      const long = socketOf(p, "/ws", ["x".repeat(101)]).message.socket;
      const far = socketOf(p, `/${"x".repeat(8192)}`).message.socket;
      for (const asked of [many, long, far]) expect(checkSocket(asked)).toBeNull();
      // Up to the bounds they are taken.
      expect(checkSocket(socketOf(p, `/${"x".repeat(8191)}`, [...Array.from({ length: 15 }, (_, i) => `p${i}`), "x".repeat(100)]).message.socket)).not.toBeNull();
    });
    it("takes the usual port for port 0, and keeps a name and password out of what it asks for", () => {
      const p = pageAt();
      // Odd corners, as they are: a browser refuses to connect to port 0, and never sends a name or password either.
      expect(socketOf(p, "ws://localhost:0/x").message.socket).toMatchObject({ port: 80, path: "/x" });
      const named = socketOf(p, "ws://user:secret@localhost:3000/x");
      expect(named.message.socket).toEqual({ port: 3000, path: "/x", protocols: [] });
      expect(named.socket.url).toBe("ws://user:secret@localhost:3000/x");
    });
  });

  describe("the socket as a script finds it", () => {
    it("says what a new socket says, and none of it can be set", () => {
      const p = pageAt();
      const { socket } = socketOf(p, "/ws?x=1", ["chat"]);
      expect([socket.url, socket.readyState, socket.protocol, socket.extensions, socket.bufferedAmount, socket.binaryType]).toEqual(["wss://preview.example/ws?x=1", 0, "", "", 0, "blob"]);
      const s = socket as unknown as Record<string, unknown>;
      for (const name of ["url", "readyState", "protocol", "extensions", "bufferedAmount", "CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
        const before = s[name];
        expect(thrown(() => (s[name] = "changed")), name).toBeInstanceOf(TypeError);
        expect(s[name], name).toBe(before);
      }
      // Asked of something that is no socket, they throw as a browser's do.
      for (const name of ["url", "readyState", "protocol", "onopen"]) expect(thrown(() => (p.WebSocket.prototype as unknown as Record<string, unknown>)[name]), name).toBeInstanceOf(TypeError);
      expect(thrown(() => p.WebSocket.prototype.send.call({} as WebSocket, "x"))).toBeInstanceOf(TypeError);
      expect(thrown(() => p.WebSocket.prototype.close.call({} as WebSocket))).toBeInstanceOf(TypeError);
    });
    it("has the four states by name on the class, on its prototype and on every socket", () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      for (const where of [p.WebSocket, p.WebSocket.prototype, socket]) expect([where.CONNECTING, where.OPEN, where.CLOSING, where.CLOSED]).toEqual([0, 1, 2, 3]);
    });
    it("is a WebSocket and an EventTarget to instanceof, whatever its address, and nothing else is", () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      const WS = p.WebSocket;
      expect([socket instanceof WS, socket instanceof EventTarget, socket.constructor === WS, Object.getPrototypeOf(socket) === WS.prototype]).toEqual([true, true, true, true]);
      const other = new WS("wss://example.com/");
      expect([other instanceof WS, other instanceof EventTarget, other.constructor === WS, Object.getPrototypeOf(other) === WS.prototype]).toEqual([true, true, true, true]);
      // The class has the instanceof of any class: it has none of its own.
      expect(Object.hasOwn(WS, Symbol.hasInstance)).toBe(false);
      // A socket of the browser's own that was not made for the page's class is none of the page's, as an object of
      // another realm is none in a browser: a page can only have one from elsewhere (a frame).
      expect(new StandInNative("", []) instanceof WS).toBe(false);
      for (const other of [{}, null, undefined, 5, "ws", new EventTarget(), WS, WS.prototype, Object.create(null)]) expect((other as unknown) instanceof WS).toBe(false);
      // Something made from its prototype counts, as with any class.
      expect(Object.create(WS.prototype) instanceof WS).toBe(true);
      // One of the page's is not of the browser's own class, whatever its address: a page has no name for that class any more.
      expect([socket instanceof StandInNative, (other as unknown) instanceof StandInNative]).toEqual([false, false]);
    });
    it("can be extended, and what a page changes on its prototype holds for every socket of the box", async () => {
      const p = pageAt();
      class Chat extends p.WebSocket {
        constructor(room: string) {
          super(`/chat/${room}`, ["chat"]);
        }
        greet(): void {
          this.send("hello");
        }
      }
      const socket = new Chat("lobby");
      const { message, port } = p.posted.at(-1)!;
      ports.push(port);
      expect(message.socket).toEqual({ port: 8000, path: "/chat/lobby", protocols: ["chat"] });
      expect([socket instanceof Chat, socket instanceof p.WebSocket, socket.constructor === Chat, socketOf(p).socket instanceof Chat]).toEqual([true, true, true, false]);
      const got = heard(port);
      const open = once(socket, "open");
      port.postMessage({ type: "open", protocol: "chat" });
      await open;
      // A page that wraps send() for every socket (as tools that watch a page's sockets do) sees it called.
      const sent: unknown[] = [];
      const real = p.WebSocket.prototype.send;
      p.WebSocket.prototype.send = function (this: WebSocket, data: never) {
        sent.push(data);
        return real.call(this, data);
      };
      socket.greet();
      expect(await got.until(1)).toEqual([{ type: "send", data: "hello" }]);
      expect(sent).toEqual(["hello"]);
    });
    // A library that extends WebSocket (wrappers that add reconnecting or a protocol of their own) is used for
    // other sites too: what it makes is of its class for any address.
    it("gives a class that extends it an object of that class for an address that is not the box's, too", () => {
      const p = pageAt();
      class Chat extends p.WebSocket {
        greet(): string {
          return "hello";
        }
      }
      const socket = new Chat("wss://example.com/chat");
      expect([typeof socket.greet, Object.getPrototypeOf(socket) === Chat.prototype]).toEqual(["function", true]);
    });
    // Only what the class made is of the class.
    it("does not count a socket of the browser's own as one of a page's class that extends it", () => {
      const p = pageAt();
      class Chat extends p.WebSocket {}
      expect(new StandInNative("", []) instanceof Chat).toBe(false);
    });
    // Code that tells a WebSocket by that text or name (some libraries that pass sockets about, and logs) finds one.
    it('says "[object WebSocket]" when asked what it is, and its class is named WebSocket', () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      expect([Object.prototype.toString.call(socket), Object.prototype.toString.call(p.WebSocket.prototype), p.WebSocket.name, socket.constructor.name]).toEqual(["[object WebSocket]", "[object WebSocket]", "WebSocket", "WebSocket"]);
      expect(Object.getOwnPropertyDescriptor(p.WebSocket, "name")).toEqual({ value: "WebSocket", writable: false, enumerable: false, configurable: true });
      expect(Object.getOwnPropertyDescriptor(p.WebSocket.prototype, Symbol.toStringTag)).toEqual({ value: "WebSocket", writable: false, enumerable: false, configurable: true });
      // A page's class that extends it has its own name, and its sockets say the same.
      class Chat extends p.WebSocket {}
      const chat = new Chat("/chat");
      ports.push(p.posted.at(-1)!.port);
      expect([Chat.name, Object.prototype.toString.call(chat)]).toEqual(["Chat", "[object WebSocket]"]);
    });
    // Code that copies or wraps a socket by going through its properties (some mocks and proxies do) finds them all,
    // in the order a browser has them.
    it("shows its properties to a script that goes through them, as a browser's own does", () => {
      const p = pageAt();
      const names = ["url", "readyState", "bufferedAmount", "onopen", "onerror", "onclose", "extensions", "protocol", "onmessage", "binaryType", "CONNECTING", "OPEN", "CLOSING", "CLOSED", "close", "send"];
      const { socket } = socketOf(p);
      const shown: string[] = [];
      for (const key in socket) shown.push(key);
      expect(shown.slice(0, names.length)).toEqual(names);
      expect(Object.keys(p.WebSocket.prototype)).toEqual(names);
      // All of it is the prototype's: a socket has nothing of its own.
      expect(Object.getOwnPropertyNames(socket)).toEqual([]);
    });
    it("has its attributes as accessors and its methods as functions on the prototype, as Web IDL makes them", () => {
      const p = pageAt();
      const of = (name: string) => Object.getOwnPropertyDescriptor(p.WebSocket.prototype, name)!;
      for (const name of ["url", "readyState", "bufferedAmount", "extensions", "protocol"]) expect([name, typeof of(name).get, of(name).set, of(name).enumerable, of(name).configurable]).toEqual([name, "function", undefined, true, true]);
      for (const name of ["onopen", "onerror", "onclose", "onmessage", "binaryType"]) expect([name, typeof of(name).get, typeof of(name).set, of(name).enumerable, of(name).configurable]).toEqual([name, "function", "function", true, true]);
      for (const [name, length] of [["send", 1], ["close", 0]] as const) expect([name, typeof of(name).value, (of(name).value as () => void).length, of(name).writable, of(name).enumerable, of(name).configurable]).toEqual([name, "function", length, true, true, true]);
      expect([p.WebSocket.length, Object.getOwnPropertyDescriptor(p.WebSocket, "prototype")]).toEqual([1, { value: p.WebSocket.prototype, writable: false, enumerable: false, configurable: false }]);
      expect(Object.getOwnPropertyDescriptor(p.WebSocket.prototype, "constructor")).toEqual({ value: p.WebSocket, writable: true, enumerable: false, configurable: true });
    });
    it("has the four states fixed on the class and on its prototype: they can be neither changed nor taken away", () => {
      const p = pageAt();
      for (const where of [p.WebSocket, p.WebSocket.prototype] as unknown as Record<string, unknown>[]) {
        for (const [name, value] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]] as const) {
          expect(Object.getOwnPropertyDescriptor(where, name), name).toEqual({ value, writable: false, enumerable: true, configurable: false });
          expect(thrown(() => (where[name] = 7)), name).toBeInstanceOf(TypeError);
          expect(thrown(() => delete where[name]), name).toBeInstanceOf(TypeError);
          expect(thrown(() => Object.defineProperty(where, name, { value: 7 })), name).toBeInstanceOf(TypeError);
          expect(where[name], name).toBe(value);
        }
      }
      expect(Object.keys(p.WebSocket)).toEqual(["CONNECTING", "OPEN", "CLOSING", "CLOSED"]);
    });
    it("keeps binaryType for each socket by itself, and asked of something that is no socket it throws", () => {
      const p = pageAt();
      const [a, b] = [socketOf(p).socket, socketOf(p).socket];
      a.binaryType = "arraybuffer";
      expect([a.binaryType, b.binaryType]).toEqual(["arraybuffer", "blob"]);
      const { get, set } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, "binaryType")!;
      expect([get!.call(a), thrown(() => get!.call({})), thrown(() => set!.call({}, "blob")), thrown(() => p.WebSocket.prototype.binaryType)].map((x) => (x instanceof TypeError ? "TypeError" : x))).toEqual(["arraybuffer", "TypeError", "TypeError", "TypeError"]);
    });
    // An attribute of an enumeration (Web IDL): what is given is made text, and a text that is not of the
    // enumeration is ignored, with no error.
    it("makes what binaryType is given text, and keeps the value it had when that is neither blob nor arraybuffer", () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      const ignored = [5, null, undefined, true, "", "ArrayBuffer", "BLOB", "blob ", " arraybuffer", "nodebuffer", "text", {}, [], ["blob", "arraybuffer"], new String("Blob"), { toString: () => "nodebuffer" }, Blob];
      for (const before of ["blob", "arraybuffer"]) {
        for (const value of ignored) {
          socket.binaryType = before as BinaryType;
          expect(thrown(() => ((socket as { binaryType: unknown }).binaryType = value)), String(value)).toBeNull();
          expect(socket.binaryType, `${before}, then ${String(value)}`).toBe(before);
        }
      }
      const taken: [unknown, string][] = [
        ["arraybuffer", "arraybuffer"],
        ["blob", "blob"],
        [{ toString: () => "arraybuffer" }, "arraybuffer"],
        [{ toString: () => "arraybuffer", valueOf: () => "blob" }, "arraybuffer"],
        [{ [Symbol.toPrimitive]: () => "arraybuffer", toString: () => "blob" }, "arraybuffer"],
        [new String("arraybuffer"), "arraybuffer"],
        [["blob"], "blob"],
      ];
      for (const [value, kind] of taken) {
        socket.binaryType = kind === "blob" ? "arraybuffer" : "blob";
        (socket as { binaryType: unknown }).binaryType = value;
        expect(socket.binaryType).toBe(kind);
        // What is kept is the text, not what was given.
        expect(typeof socket.binaryType).toBe("string");
      }
    });
    it("lets through what making binaryType's value text throws, and the value stays as it was", () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      const set = (value: unknown) => thrown(() => ((socket as { binaryType: unknown }).binaryType = value));
      const error = new RangeError("thrown by the page");
      for (const before of ["blob", "arraybuffer"] as const) {
        socket.binaryType = before;
        expect(set(Symbol("arraybuffer"))).toBeInstanceOf(TypeError);
        expect(set(Object.create(null))).toBeInstanceOf(TypeError);
        expect(
          set({
            toString() {
              throw error;
            },
          }),
        ).toBe(error);
        expect(socket.binaryType).toBe(before);
      }
      // Asked for its text once, and not at all by something that is no socket.
      let asked = 0;
      const counted = { toString: () => (asked++, "arraybuffer") };
      (socket as { binaryType: unknown }).binaryType = counted;
      expect(asked).toBe(1);
      const { set: setter } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, "binaryType")!;
      expect(thrown(() => setter!.call({}, counted))).toBeInstanceOf(TypeError);
      expect(thrown(() => setter!.call(p.WebSocket.prototype, counted))).toBeInstanceOf(TypeError);
      expect(asked).toBe(1);
    });
    it("takes binaryType in every state of the socket, and ignores what it does not know in each", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const sets = () => {
        const seen: unknown[] = [socket.readyState];
        for (const value of ["arraybuffer", "nodebuffer", "blob", 5, "arraybuffer", null]) {
          (socket as { binaryType: unknown }).binaryType = value;
          seen.push(socket.binaryType);
        }
        socket.binaryType = "blob";
        return seen;
      };
      const each = (state: number) => [state, "arraybuffer", "arraybuffer", "blob", "blob", "arraybuffer", "arraybuffer"];
      expect(sets()).toEqual(each(0));
      const open = once(socket, "open");
      port.postMessage({ type: "open", protocol: "" });
      await open;
      expect(sets()).toEqual(each(1));
      socket.close();
      expect(sets()).toEqual(each(2));
      const close = once(socket, "close");
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await close;
      expect(sets()).toEqual(each(3));
      // A socket that never had a port (no service worker in charge) is no other.
      const alone = new (pageAt(undefined, false).WebSocket)("/ws");
      (alone as { binaryType: unknown }).binaryType = "nodebuffer";
      expect(alone.binaryType).toBe("blob");
      alone.binaryType = "arraybuffer";
      (alone as { binaryType: unknown }).binaryType = "text";
      expect(alone.binaryType).toBe("arraybuffer");
      await once(alone, "close");
    });
    it("gives bytes as the kind binaryType names when the message is given to the page, and a value that was ignored changes none", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got: unknown[] = [];
      // Set in a listener of a message: the message itself is as it was made, for this listener and the next; the one after it is of the new kind.
      const plan: unknown[] = ["arraybuffer", "nodebuffer", "blob", "ARRAYBUFFER", 7, "arraybuffer", undefined];
      socket.addEventListener("message", (e) => {
        got.push(e.data);
        if (plan.length) (socket as { binaryType: unknown }).binaryType = plan.shift();
      });
      socket.addEventListener("message", (e) => got.push(e.data));
      // All on their way before the page hears of the first.
      for (let n = 1; n <= 8; n++) port.postMessage({ type: "message", data: new Uint8Array(n).buffer });
      while (got.length < 16) await once(socket, "message");
      const kinds = [];
      for (let i = 0; i < got.length; i += 2) kinds.push(`${(got[i] as object).constructor.name} of ${(got[i] as Blob).size ?? (got[i] as ArrayBuffer).byteLength}${got[i] === got[i + 1] ? "" : ", and another for the next listener"}`);
      expect(kinds).toEqual(["Blob of 1", "ArrayBuffer of 2", "ArrayBuffer of 3", "Blob of 4", "Blob of 5", "Blob of 6", "ArrayBuffer of 7", "ArrayBuffer of 8"]);
      // Text is text whatever is set.
      port.postMessage({ type: "message", data: "text" });
      await once(socket, "message");
      expect(got.at(-1)).toBe("text");
    });
    // A field of a page's class is a property of the object itself, so it hides the accessor and never reaches it:
    // the socket's own value is not the field's. A browser's own does the same (npm run check:ws).
    it("is not told by a field named binaryType of a page's class that extends it: the socket's own value decides what bytes come as", async () => {
      const p = pageAt();
      class Mine extends p.WebSocket {
        binaryType: BinaryType = "arraybuffer";
      }
      const socket = new Mine("/ws");
      const { port } = p.posted.at(-1) as Posted;
      ports.push(port);
      const { get, set } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, "binaryType")!;
      expect([Object.getOwnPropertyDescriptor(socket, "binaryType"), socket.binaryType, get!.call(socket)]).toEqual([{ value: "arraybuffer", writable: true, enumerable: true, configurable: true }, "arraybuffer", "blob"]);
      const open = once(socket, "open");
      port.postMessage({ type: "open", protocol: "" });
      await open;
      const got: unknown[] = [];
      socket.addEventListener("message", (e) => got.push((e.data as object).constructor.name));
      port.postMessage({ type: "message", data: new ArrayBuffer(3) });
      await once(socket, "message");
      // The field takes anything, as any property does, and the socket's own is past it.
      (socket as { binaryType: unknown }).binaryType = "nodebuffer";
      expect([socket.binaryType, get!.call(socket)]).toEqual(["nodebuffer", "blob"]);
      set!.call(socket, "arraybuffer");
      socket.binaryType = "blob";
      port.postMessage({ type: "message", data: new ArrayBuffer(3) });
      await once(socket, "message");
      expect(got).toEqual(["Blob", "ArrayBuffer"]);
      // With the field taken away the socket's own shows again.
      delete (socket as { binaryType?: unknown }).binaryType;
      expect(socket.binaryType).toBe("arraybuffer");
    });
    // The goodbye for a page that leaves is the script's alone: a page that could call it would end a socket for the
    // editor without being told.
    it("has nothing of its own that a page can call", () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      expect(Reflect.ownKeys(p.WebSocket.prototype).filter((name) => !["constructor", "url", "readyState", "bufferedAmount", "extensions", "protocol", "binaryType", "onopen", "onmessage", "onerror", "onclose", "send", "close", "CONNECTING", "OPEN", "CLOSING", "CLOSED", Symbol.toStringTag].includes(name))).toEqual([]);
      expect(Reflect.ownKeys(p.WebSocket).filter((name) => !(["length", "name", "prototype", "CONNECTING", "OPEN", "CLOSING", "CLOSED"] as (string | symbol)[]).includes(name))).toEqual([]);
      expect("_leave" in socket).toBe(false);
    });
  });

  // For an address that is not the box's the browser itself connects, as on any page: the socket is one of the
  // browser's own, made for the page's class, and whatever is asked of it is asked of the browser's own attribute
  // or method. The stand-in here says what was asked of it; a real one is in preview-ws-end-to-end.test.ts (Node's
  // own) and in the check in a browser (Chrome's).
  describe("a socket at an address that is not the box's", () => {
    const ELSEWHERE = "wss://other.example/chat";
    /** Such a socket, with what the browser's own knows of it. */
    function otherOf(p: ReturnType<typeof pageAt>, WS: new (url: string, protocols?: string[]) => WebSocket = p.WebSocket, protocols?: string[]) {
      const socket = protocols ? new WS(ELSEWHERE, protocols) : new WS(ELSEWHERE);
      return { socket, own: p.natives.at(-1)! };
    }
    it("is the socket the browser made, of the page's class, with nothing of its own that a page can see", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      expect([own.socket === socket, socket instanceof p.WebSocket, socket.constructor === p.WebSocket, Object.getPrototypeOf(socket) === p.WebSocket.prototype, Object.prototype.toString.call(socket)]).toEqual([true, true, true, true, "[object WebSocket]"]);
      expect(Object.getOwnPropertyNames(socket)).toEqual([]);
      expect(p.posted).toEqual([]);
    });
    it("says what the browser's own says, whenever it is asked, and none of it can be set but binaryType", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      const said = () => [socket.url, socket.readyState, socket.protocol, socket.extensions, socket.bufferedAmount, socket.binaryType];
      expect(said()).toEqual([ELSEWHERE, 0, "", "", 0, "blob"]);
      Object.assign(own, { readyState: 1, protocol: "chat", extensions: "permessage-deflate", bufferedAmount: 42 });
      expect(said()).toEqual([ELSEWHERE, 1, "chat", "permessage-deflate", 42, "blob"]);
      const s = socket as unknown as Record<string, unknown>;
      for (const name of ["url", "readyState", "protocol", "extensions", "bufferedAmount"]) {
        const before = s[name];
        expect(thrown(() => (s[name] = "changed")), name).toBeInstanceOf(TypeError);
        expect(s[name], name).toBe(before);
      }
      // The browser's own was only asked: nothing was set on it.
      expect([own.kinds, own.on]).toEqual([["blob"], { open: null, message: null, error: null, close: null }]);
    });
    it("gives binaryType to the browser's own as the page set it, which takes or ignores it, and says what that one says", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      const odd = { toString: () => "arraybuffer" };
      socket.binaryType = "arraybuffer";
      (socket as { binaryType: unknown }).binaryType = odd;
      (socket as { binaryType: unknown }).binaryType = "nodebuffer";
      // The stand-in takes anything; a browser's own would have ignored the last.
      expect(own.kinds).toEqual(["blob", "arraybuffer", odd, "nodebuffer"]);
      expect(socket.binaryType).toBe("nodebuffer");
      // The accessor asked of something that is no socket throws, as a browser's.
      const { get, set } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, "binaryType")!;
      for (const none of [{}, Object.create(p.WebSocket.prototype), new EventTarget()]) {
        expect(thrown(() => get!.call(none))).toBeInstanceOf(TypeError);
        expect(thrown(() => set!.call(none, "blob"))).toBeInstanceOf(TypeError);
      }
      expect(own.kinds.length).toBe(4);
    });
    it("calls the browser's own send() and close() with exactly what the page gave, and as much", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      const bytes = new Uint8Array([1, 2, 3]);
      const blob = new Blob(["x"]);
      const odd = { toString: () => "text" };
      const call = (name: "send" | "close", ...args: unknown[]) => (socket[name] as (...args: unknown[]) => unknown)(...args);
      expect(call("send", "text")).toBeUndefined();
      call("send", bytes);
      call("send", blob);
      call("send", odd, "more than it takes");
      call("send", undefined);
      // Nothing at all is not undefined: the browser's own refuses the one and sends the other.
      call("send");
      expect(call("close")).toBeUndefined();
      call("close", undefined);
      call("close", undefined, "why");
      call("close", 3000);
      call("close", "3000", odd, "more");
      expect(own.calls).toEqual([
        { method: "send", args: ["text"] },
        { method: "send", args: [bytes] },
        { method: "send", args: [blob] },
        { method: "send", args: [odd, "more than it takes"] },
        { method: "send", args: [undefined] },
        { method: "send", args: [] },
        { method: "close", args: [] },
        { method: "close", args: [undefined] },
        { method: "close", args: [undefined, "why"] },
        { method: "close", args: [3000] },
        { method: "close", args: ["3000", odd, "more"] },
      ]);
      // Given as they are: the same objects, not copies, and nothing made text by the script.
      expect([own.calls[1]!.args[0] === bytes, own.calls[2]!.args[0] === blob, own.calls[3]!.args[0] === odd]).toEqual([true, true, true]);
      expect(p.posted).toEqual([]);
    });
    it("throws what the browser's own send() and close() throw, the error itself, and judges nothing by itself", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      // The script would refuse each of these for a socket of the box; here the browser's own is asked.
      const shared = new SharedArrayBuffer(4);
      socket.send(shared as never);
      socket.close(5);
      socket.close(1000, "x".repeat(200));
      expect(own.calls.map((c) => c.args[0])).toEqual([shared, 5, 1000]);
      own.refuses = new DOMException("Still in CONNECTING state.", "InvalidStateError");
      expect(thrown(() => socket.send("x"))).toBe(own.refuses);
      expect(thrown(() => socket.close(999))).toBe(own.refuses);
      // Called on something that is no socket they throw, and the browser's own is not asked.
      own.refuses = null;
      const asked = own.calls.length;
      for (const none of [{}, Object.create(p.WebSocket.prototype), new EventTarget()]) {
        expect(thrown(() => p.WebSocket.prototype.send.call(none as WebSocket, "x"))).toBeInstanceOf(TypeError);
        expect(thrown(() => p.WebSocket.prototype.close.call(none as WebSocket))).toBeInstanceOf(TypeError);
      }
      expect(own.calls.length).toBe(asked);
    });
    it("has the browser's own handlers set by name, given and said as they are", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      const handler = (): void => {};
      const odd = { handleEvent: handler };
      expect([socket.onopen, socket.onmessage, socket.onerror, socket.onclose]).toEqual([null, null, null, null]);
      socket.onopen = handler;
      socket.onmessage = handler;
      socket.onerror = odd as never;
      socket.onclose = 5 as never;
      // What a handler may be is the browser's to say: the stand-in keeps anything.
      expect(own.on).toEqual({ open: handler, message: handler, error: odd, close: 5 });
      expect([socket.onopen, socket.onmessage, socket.onerror, socket.onclose]).toEqual([handler, handler, odd, 5]);
      socket.onopen = null;
      expect([own.on.open, socket.onopen]).toEqual([null, null]);
      // Asked of something that is no socket they throw.
      for (const name of ["onopen", "onmessage", "onerror", "onclose"]) {
        const { get, set } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, name)!;
        expect(thrown(() => get!.call({})), name).toBeInstanceOf(TypeError);
        expect(thrown(() => set!.call({}, handler)), name).toBeInstanceOf(TypeError);
      }
    });
    it("is told its events by the browser, on itself: the script makes none, listens for none, and is in no listener's way", () => {
      const p = pageAt();
      const real = [EventTarget.prototype.addEventListener, EventTarget.prototype.dispatchEvent] as const;
      const calls: string[] = [];
      EventTarget.prototype.addEventListener = function (this: EventTarget, ...args: Parameters<EventTarget["addEventListener"]>) {
        calls.push(`addEventListener ${args[0]}`);
        return real[0].apply(this, args);
      };
      EventTarget.prototype.dispatchEvent = function (this: EventTarget, event: Event) {
        calls.push(`dispatchEvent ${event.type}`);
        return real[1].call(this, event);
      };
      try {
        const { socket } = otherOf(p);
        expect(calls).toEqual([]);
        const got: Event[] = [];
        real[0].call(socket, "message", (e) => got.push(e));
        // What the browser tells on the socket is what a listener hears: the event itself.
        const event = new MessageEvent("message", { data: "x" });
        real[1].call(socket, event);
        expect([got.length, got[0] === event, event.target === socket]).toEqual([1, true, true]);
        expect(calls).toEqual([]);
      } finally {
        [EventTarget.prototype.addEventListener, EventTarget.prototype.dispatchEvent] = real;
      }
    });
    it("is of a page's class that extends WebSocket, with the class's methods, fields and constructor, and so is one of a class that extends that class", () => {
      const p = pageAt();
      const made: string[] = [];
      class Chat extends p.WebSocket {
        room = "lobby";
        readonly sent: unknown[] = [];
        #secret = "kept";
        constructor(room: string, protocols?: string[]) {
          made.push("before super");
          super(`wss://other.example/chat/${room}`, protocols);
          made.push(`after super: room ${this.room}, state ${this.readyState}, url ${this.url}`);
          this.room = room;
        }
        greet(): void {
          this.send(`hello ${this.room}`);
        }
        override send(data: string): void {
          this.sent.push(data);
          super.send(data);
        }
        secret(): string {
          return this.#secret;
        }
      }
      class Loud extends Chat {
        volume = 11;
        override greet(): void {
          this.send(`HELLO ${this.room}`.padEnd(this.volume, "!"));
        }
      }
      const chat = new Chat("a", ["chat"]);
      const own = p.natives.at(-1)!;
      expect(made).toEqual(["before super", "after super: room lobby, state 0, url wss://other.example/chat/a"]);
      expect([own.socket === chat, own.url, own.protocols]).toEqual([true, "wss://other.example/chat/a", ["chat"]]);
      expect([chat instanceof Chat, chat instanceof p.WebSocket, chat instanceof EventTarget, chat instanceof Loud, chat.constructor === Chat, Object.getPrototypeOf(chat) === Chat.prototype]).toEqual([true, true, true, false, true, true]);
      expect([Object.keys(chat), chat.room, chat.secret()]).toEqual([["room", "sent"], "a", "kept"]);
      chat.greet();
      expect([chat.sent, own.calls]).toEqual([["hello a"], [{ method: "send", args: ["hello a"] }]]);
      const loud = new Loud("b");
      const louder = p.natives.at(-1)!;
      expect([loud instanceof Loud, loud instanceof Chat, loud instanceof p.WebSocket, Object.getPrototypeOf(loud) === Loud.prototype, Object.prototype.toString.call(loud)]).toEqual([true, true, true, true, "[object WebSocket]"]);
      loud.greet();
      expect([loud.sent, louder.calls, louder.protocols]).toEqual([["HELLO b!!!!"], [{ method: "send", args: ["HELLO b!!!!"] }], []]);
      // What a class made is of that class, and nothing else is: not one made by WebSocket itself, at any address.
      expect([new p.WebSocket(ELSEWHERE) instanceof Chat, socketOf(p).socket instanceof Chat, new StandInNative("", []) instanceof Chat, Chat.prototype instanceof Chat]).toEqual([false, false, false, false]);
    });
    it("is held by what a page changes on WebSocket.prototype: a method it wrapped, and an attribute it replaced", () => {
      const p = pageAt();
      const proto = p.WebSocket.prototype as unknown as Record<string, unknown>;
      const before = ["send", "close", "readyState"].map((name) => Object.getOwnPropertyDescriptor(proto, name)!);
      const real = { send: p.WebSocket.prototype.send, close: p.WebSocket.prototype.close };
      const wrapped: string[] = [];
      // One made before the change, and one made after.
      const first = otherOf(p);
      try {
        p.WebSocket.prototype.send = function (this: WebSocket, ...args: [never]) {
          wrapped.push(`send ${JSON.stringify(args)}`);
          return real.send.apply(this, args);
        };
        p.WebSocket.prototype.close = function (this: WebSocket, ...args: []) {
          wrapped.push(`close ${JSON.stringify(args)}`);
          return real.close.apply(this, args);
        };
        Object.defineProperty(proto, "readyState", { get: () => "what the page says", configurable: true, enumerable: true });
        for (const { socket, own } of [first, otherOf(p)]) {
          socket.send("x");
          socket.close();
          socket.close(3000, "why");
          expect(wrapped.splice(0)).toEqual(['send ["x"]', "close []", 'close [3000,"why"]']);
          expect(own.calls).toEqual([{ method: "send", args: ["x"] }, { method: "close", args: [] }, { method: "close", args: [3000, "why"] }]);
          // The page's attribute is what the page reads; the browser's own is not asked, and says what it said.
          expect([socket.readyState, own.readyState]).toEqual(["what the page says", 0]);
        }
      } finally {
        for (const [i, name] of ["send", "close", "readyState"].entries()) Object.defineProperty(proto, name, before[i]!);
      }
    });
    it("is made by the browser's WebSocket as the script found it, whatever the page's WebSocket is by then", () => {
      const p = pageAt();
      const WS = p.WebSocket;
      class Mock {
        constructor() {
          throw new Error("the page's replacement was used");
        }
      }
      (p.win as unknown as { WebSocket: unknown }).WebSocket = Mock;
      const socket = new WS(ELSEWHERE);
      expect([p.natives.length, socket instanceof WS, socket.url]).toEqual([1, true, ELSEWHERE]);
    });
    // A browser makes its own object with its own prototype when what it is made for has none to give. To a page
    // that prototype is WebSocket.prototype, and the page must not be given the browser's own in its place.
    it("is a WebSocket of the page when it is made for something that has no prototype to give", () => {
      const made: object[] = [];
      /** A browser's own WebSocket that does so. */
      function Falling(this: unknown): object {
        const given = (new.target as { prototype?: unknown }).prototype;
        const socket = Reflect.construct(EventTarget, [], Object(given) === given ? new.target : Falling) as object;
        made.push(socket);
        return socket;
      }
      Falling.prototype = Object.create(EventTarget.prototype, { url: { get: () => "the browser's own says" } }) as object;
      const p = page(form, { native: Falling });
      const bare = function () {}.bind(null);
      const socket = Reflect.construct(p.WebSocket, [ELSEWHERE], bare) as WebSocket;
      expect([made[0] === socket, Object.getPrototypeOf(socket) === p.WebSocket.prototype, socket instanceof p.WebSocket, socket.url]).toEqual([true, true, true, "the browser's own says"]);
      // Made for a class of the page's, it is of that class.
      class Chat extends p.WebSocket {}
      expect(Object.getPrototypeOf(new Chat(ELSEWHERE)) === Chat.prototype).toBe(true);
    });
    it("is not among the sockets the script says goodbye for when the page goes away: the browser closes its own", () => {
      const p = pageAt();
      const { socket, own } = otherOf(p);
      const seen = told(socket);
      expect(kept(p)).toEqual([]);
      p.listeners.get("pagehide")!({} as never);
      expect([seen, own.calls, p.posted]).toEqual([[], [], []]);
    });
  });

  describe("what the editor says on the port, and what the page is told", () => {
    it("goes through the states a page can see: connecting, open, closing, closed", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen = told(socket);
      expect(socket.readyState).toBe(0);
      port.postMessage({ type: "open", protocol: "chat" });
      await once(socket, "open");
      expect([socket.readyState, socket.protocol]).toEqual([1, "chat"]);
      socket.close(3000, "done");
      expect(socket.readyState).toBe(2);
      port.postMessage({ type: "close", code: 3000, reason: "done", clean: true });
      await once(socket, "close");
      expect(socket.readyState).toBe(3);
      expect(seen).toEqual(["open (state 1)", 'close 3000 "done" true (state 3)']);
      // Closed is for good: nothing more is told, and nothing more is said to the editor.
      socket.close();
      socket.send("x");
      expect(socket.readyState).toBe(3);
    });
    it("tells a socket that could not be opened as an error, then a close with 1006, both when it is closed already", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen = told(socket);
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
      await once(socket, "close");
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    // A browser tells an error only of a connection that failed. One that was open and just ended has not, and the
    // editor's side says so on its close (`error: false`): the page is told the close alone.
    it("tells a close that is not clean with no error before it, when the editor's side says there is none to tell", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error: false });
      await once(socket, "close");
      await settle();
      expect(seen).toEqual(['close 1006 "" false (state 3)']);
      expect(socket.readyState).toBe(3);
      expect(kept(p)).toEqual([]);
    });
    it("tells an error before a close that is not clean when the editor's side says nothing of it, as one from before does not", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
      await once(socket, "close");
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    it("takes nothing but false for it: anything else is as if nothing was said, and an error is told", async () => {
      const p = pageAt();
      for (const error of [undefined, null, true, 0, "", "false", NaN, [], {}, [false], new Boolean(false)]) {
        const { socket, port } = await openOf(p);
        const seen = told(socket);
        port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error });
        await once(socket, "close");
        expect(seen, String(JSON.stringify(error))).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
      }
    });
    it("tells no error with a clean close, whatever is said of one", async () => {
      const p = pageAt();
      for (const error of [false, true, undefined]) {
        const { socket, port } = await openOf(p);
        const seen = told(socket);
        port.postMessage({ type: "close", code: 1000, reason: "", clean: true, error });
        await once(socket, "close");
        await settle();
        expect(seen, String(error)).toEqual(['close 1000 "" true (state 3)']);
      }
    });
    it("tells the close alone with the code and the reason it was given, also after the page's own close()", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      socket.close(1000);
      expect(socket.readyState).toBe(2);
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error: false });
      await once(socket, "close");
      await settle();
      expect(seen).toEqual(['close 1006 "" false (state 3)']);
    });
    it("tells an error all the same for a socket the page was never told is open: one that is connecting, and one the page closed while it was", async () => {
      const p = pageAt();
      const connecting = socketOf(p);
      const seen = told(connecting.socket);
      connecting.port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error: false });
      await once(connecting.socket, "close");
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
      // The editor's side had the connection open before it heard of the page's close(): its open is not for the page.
      const given = socketOf(p);
      const then = told(given.socket);
      given.socket.close();
      given.port.postMessage({ type: "open", protocol: "", features: ["close-no-code", "close-no-error"] });
      given.port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error: false });
      await once(given.socket, "close");
      expect(then).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    it("calls no handler of error set by name for such a close, and the handler of close once", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen: string[] = [];
      socket.onerror = () => seen.push("onerror");
      socket.onclose = (e) => seen.push(`onclose ${e.code} ${e.wasClean}`);
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false, error: false });
      await once(socket, "close");
      await settle();
      expect(seen).toEqual(["onclose 1006 false"]);
    });
    it("gives the events with the classes and fields of a browser's own", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p, "ws://localhost:5173/hmr");
      const events: Event[] = [];
      for (const type of ["open", "message", "error", "close"]) socket.addEventListener(type, (e) => events.push(e));
      port.postMessage({ type: "open", protocol: "" });
      port.postMessage({ type: "message", data: "text" });
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
      await once(socket, "close");
      const [open, message, error, close] = events as [Event, MessageEvent, Event, CloseEvent];
      expect(events.map((e) => [e.type, e.constructor.name, e.target === socket, e.bubbles, e.cancelable])).toEqual([
        ["open", "Event", true, false, false],
        ["message", "MessageEvent", true, false, false],
        ["error", "Event", true, false, false],
        ["close", "CloseEvent", true, false, false],
      ]);
      expect(open instanceof Event && message instanceof MessageEvent && close instanceof CloseEvent).toBe(true);
      // A message says where it came from: the socket's address, as an origin.
      expect([message.data, message.origin, message.lastEventId, message.source, message.ports]).toEqual(["text", "ws://localhost:5173", "", null, []]);
      expect([close.code, close.reason, close.wasClean]).toEqual([1006, "", false]);
      // Cannot be matched: an event a script makes is never trusted.
      expect([open.isTrusted, message.isTrusted, error.isTrusted, close.isTrusted]).toEqual([false, false, false, false]);
    });
    it("gives bytes as a Blob or as an ArrayBuffer, as the page said when they came", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got: unknown[] = [];
      socket.addEventListener("message", (e) => got.push(e.data));
      const bytes = () => enc("bytes").buffer;
      port.postMessage({ type: "message", data: bytes() });
      socket.binaryType = "arraybuffer";
      port.postMessage({ type: "message", data: bytes() });
      port.postMessage({ type: "message", data: new ArrayBuffer(0) });
      port.postMessage({ type: "message", data: "" });
      // What the page says counts when a message arrives, not when it was sent: the first was on its way already.
      while (got.length < 4) await once(socket, "message");
      expect(got.map((d) => (typeof d === "string" ? `text "${d}"` : `${(d as object).constructor.name} of ${(d as Blob).size ?? (d as ArrayBuffer).byteLength}`))).toEqual(["ArrayBuffer of 5", "ArrayBuffer of 5", "ArrayBuffer of 0", 'text ""']);
      socket.binaryType = "blob";
      port.postMessage({ type: "message", data: bytes() });
      await once(socket, "message");
      const blob = got.at(-1) as Blob;
      expect([blob instanceof Blob, blob.size, blob.type, await blob.text()]).toEqual([true, 5, "", "bytes"]);
    });
    it("takes the subprotocol from the editor's word, and whatever that is, as text", async () => {
      const p = pageAt();
      for (const [said, protocol] of [["chat", "chat"], [undefined, ""], [null, ""], [0, ""], [5, "5"], [["a", "b"], "a,b"]] as const) {
        const { socket, port } = socketOf(p);
        port.postMessage({ type: "open", protocol: said });
        await once(socket, "open");
        expect(socket.protocol, String(said)).toBe(protocol);
      }
    });
    it("is opened once: a second open changes nothing, and a message before the first is not given", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen = told(socket);
      port.postMessage({ type: "message", data: "too early" });
      port.postMessage({ type: "open", protocol: "first" });
      port.postMessage({ type: "open", protocol: "second" });
      port.postMessage({ type: "message", data: "in time" });
      await once(socket, "message");
      expect(seen).toEqual(["open (state 1)", "message in time"]);
      expect(socket.protocol).toBe("first");
    });
    it("is closed once: what comes after the editor's close is not for the page", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      port.postMessage({ type: "close", code: 1000, reason: "bye", clean: true });
      port.postMessage({ type: "close", code: 1001, reason: "again", clean: true });
      port.postMessage({ type: "message", data: "late" });
      port.postMessage({ type: "open", protocol: "late" });
      await once(socket, "close");
      await settle();
      expect(seen).toEqual(['close 1000 "bye" true (state 3)']);
      expect([socket.readyState, socket.protocol]).toEqual([3, ""]);
    });
    it("makes a close of whatever the editor's close says, and never throws for it", async () => {
      const p = pageAt();
      // What the editor said, and the page's close event: an error is told first unless it was clean.
      const cases: [object, string[]][] = [
        [{ type: "close", code: 1005, reason: "", clean: true }, ['close 1005 "" true (state 3)']],
        [{ type: "close", code: 4999, reason: "\u2603", clean: true }, ['close 4999 "\u2603" true (state 3)']],
        [{ type: "close" }, ["error (state 3)", 'close 1006 "" false (state 3)']],
        [{ type: "close", clean: true }, ['close 1006 "" true (state 3)']],
        [{ type: "close", code: 0, reason: null, clean: 0 }, ["error (state 3)", 'close 1006 "" false (state 3)']],
        [{ type: "close", code: "4000", reason: 5, clean: "yes" }, ['close 4000 "5" true (state 3)']],
        [{ type: "close", code: "abc", reason: {}, clean: false }, ["error (state 3)", 'close 1006 "[object Object]" false (state 3)']],
        [{ type: "close", code: NaN, reason: undefined, clean: 1 }, ['close 1006 "" true (state 3)']],
        // A code that is no code is cut to sixteen bits, as any CloseEvent's is.
        [{ type: "close", code: 70000, reason: "", clean: true }, [`close ${70000 & 0xffff} "" true (state 3)`]],
      ];
      for (const [said, expected] of cases) {
        const { socket, port } = await openOf(p);
        const seen = told(socket);
        port.postMessage(said);
        await once(socket, "close");
        expect(seen, JSON.stringify(said)).toEqual(expected);
      }
      expect(kept(p)).toEqual([]);
    });
    it("lets pass what is nothing the editor says", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      for (const odd of [null, undefined, 5, "open", [], {}, { type: "send", data: "x" }, { type: "OPEN" }, { type: 5 }, { data: "x" }]) port.postMessage(odd);
      port.postMessage({ type: "message", data: "after" });
      await once(socket, "message");
      expect(seen).toEqual(["message after"]);
      expect(socket.readyState).toBe(1);
    });
    it("makes of a message that is neither text nor bytes what it can, as it is now", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got: unknown[] = [];
      socket.addEventListener("message", (e) => got.push(e.data));
      // The editor sends only text and ArrayBuffers (SocketDown). Anything else is not checked by the script.
      port.postMessage({ type: "message", data: 42 });
      port.postMessage({ type: "message" });
      while (got.length < 2) await once(socket, "message");
      socket.binaryType = "arraybuffer";
      port.postMessage({ type: "message", data: { odd: true } });
      await once(socket, "message");
      expect([await (got[0] as Blob).text(), await (got[1] as Blob).text(), got[2]]).toEqual(["42", "undefined", { odd: true }]);
    });
    it("is not told when the editor's end of the port goes with no goodbye: it stays as it was (the editor always says goodbye first)", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      port.close();
      await settle(30);
      expect(seen).toEqual([]);
      expect(socket.readyState).toBe(1);
      expect(thrown(() => socket.send("into nothing"))).toBeNull();
      // And it is still kept for the page's leaving.
      expect(kept(p)).toEqual([socket]);
    });
  });

  describe("handlers set by name", () => {
    it("keeps one of each, gives back what was set, and takes nothing that is no object", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen: string[] = [];
      expect([socket.onopen, socket.onmessage, socket.onerror, socket.onclose]).toEqual([null, null, null, null]);
      const first = () => seen.push("first");
      const second = function (this: unknown, e: Event) {
        seen.push(`second, with this the socket: ${this === socket}, and an ${e.constructor.name}`);
      };
      socket.onopen = first;
      expect(socket.onopen).toBe(first);
      socket.onopen = second;
      expect(socket.onopen).toBe(second);
      for (const no of ["text", 5, true, 5n, Symbol("handler"), undefined, null]) {
        socket.onmessage = () => seen.push("message");
        socket.onmessage = no as never;
        expect(socket.onmessage, String(no)).toBeNull();
      }
      socket.onerror = () => seen.push("error");
      socket.onclose = () => seen.push("close");
      port.postMessage({ type: "open", protocol: "" });
      port.postMessage({ type: "message", data: "x" });
      port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
      await once(socket, "close");
      expect(seen).toEqual(["second, with this the socket: true, and an Event", "error", "close"]);
    });
    it("is called among the listeners in the order of adding, when it was set once", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen: string[] = [];
      socket.addEventListener("open", () => seen.push("listener before"));
      socket.onopen = () => seen.push("handler");
      socket.addEventListener("open", () => seen.push("listener after"));
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      expect(seen).toEqual(["listener before", "handler", "listener after"]);
    });
    // A handler keeps the place it had when it was set where there was none. It matters to a page that sets
    // onmessage again at each reconnect or state and counts on it running before its listeners.
    it("keeps a handler's place among the listeners when it is replaced", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const seen: string[] = [];
      socket.onopen = () => seen.push("first handler");
      socket.addEventListener("open", () => seen.push("listener"));
      socket.onopen = () => seen.push("second handler");
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      expect(seen).toEqual(["second handler", "listener"]);
    });
    // The handler is no listener of the page's. A function that is both is called as each, and a page that clears
    // onmessage keeps a listener it never removed.
    it("keeps a listener when the same function was also the handler and the handler is taken off", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      let calls = 0;
      const both = () => void calls++;
      socket.addEventListener("message", both);
      socket.onmessage = both;
      port.postMessage({ type: "message", data: "x" });
      await once(socket, "message");
      expect(calls).toBe(2);
      calls = 0;
      socket.onmessage = null;
      port.postMessage({ type: "message", data: "x" });
      await once(socket, "message");
      expect(calls).toBe(1);
      // And the other way round: the listener taken off, the handler stays.
      calls = 0;
      socket.onmessage = both;
      socket.removeEventListener("message", both);
      expect(socket.onmessage).toBe(both);
      port.postMessage({ type: "message", data: "x" });
      await once(socket, "message");
      expect(calls).toBe(1);
    });
    /** Who is called for a message, in order, after each of the steps. */
    async function orders(steps: ((socket: WebSocket, seen: string[]) => void)[]) {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen: string[] = [];
      const out: string[] = [];
      for (const step of steps) {
        step(socket, seen);
        seen.length = 0;
        port.postMessage({ type: "message", data: "x" });
        await once(socket, "message");
        out.push(seen.join(", "));
      }
      return out;
    }
    const handler = (seen: string[], name: string) => () => void seen.push(name);
    // Chrome is the measure (npm run check:ws). The standard would give a handler that is set again its old place.
    it("gives a handler that was taken off and is set again the last place, in every order of set, replace and clear", async () => {
      expect(
        await orders([
          (socket, seen) => {
            socket.onmessage = handler(seen, "h1");
            socket.addEventListener("message", handler(seen, "a"));
          },
          (socket) => (socket.onmessage = null),
          (socket, seen) => (socket.onmessage = handler(seen, "h2")),
          (socket, seen) => (socket.onmessage = handler(seen, "h3")),
          (socket, seen) => socket.addEventListener("message", handler(seen, "b")),
          (socket) => {
            socket.onmessage = null;
            socket.onmessage = undefined as never;
          },
          (socket, seen) => {
            const h4 = handler(seen, "h4");
            socket.onmessage = h4;
            socket.onmessage = h4;
          },
          (socket, seen) => {
            socket.onmessage = "none" as never;
            socket.onmessage = handler(seen, "h5");
            socket.onmessage = handler(seen, "h6");
          },
        ]),
      ).toEqual(["h1, a", "a", "a, h2", "a, h3", "a, h3, b", "a, b", "a, b, h4", "a, b, h6"]);
    });
    it("keeps any object as the handler, in the handler's place, and calls only a function", async () => {
      const calls: string[] = [];
      const object = { handleEvent: () => void calls.push("handleEvent") };
      let got: unknown[] = [];
      expect(
        await orders([
          (socket, seen) => {
            socket.onmessage = object as never;
            got = [socket.onmessage];
            socket.addEventListener("message", handler(seen, "a"));
          },
          (socket, seen) => (socket.onmessage = handler(seen, "h")),
          (socket) => {
            for (const kept of [[], /x/, new Date(0), object]) {
              socket.onmessage = kept as never;
              got.push(socket.onmessage === kept);
            }
          },
          (socket) => (socket.onmessage = null),
          (socket, seen) => (socket.onmessage = handler(seen, "h")),
        ]),
      ).toEqual(["a", "h, a", "a", "a", "a, h"]);
      expect(got).toEqual([object, true, true, true, true]);
      expect(calls).toEqual([]);
    });
    it("has a handler for each of the four events, which is called for that event only and for that socket only", async () => {
      const p = pageAt();
      const seen: string[] = [];
      const sockets = [socketOf(p), socketOf(p)];
      for (const [i, { socket }] of sockets.entries()) {
        for (const type of ["open", "message", "error", "close"] as const) {
          socket.addEventListener(type, () => seen.push(`${i} ${type}: before`));
          socket[`on${type}`] = () => seen.push("replaced");
          socket.addEventListener(type, () => seen.push(`${i} ${type}: after`));
          socket[`on${type}`] = function (this: unknown, ...given: unknown[]) {
            seen.push(`${i} ${type}: handler, this the socket ${this === socket}, given ${given.length}, a ${(given[0] as Event).constructor.name} named ${(given[0] as Event).type}`);
          };
        }
      }
      sockets[1]!.socket.onmessage = null;
      for (const { socket, port } of sockets) {
        port.postMessage({ type: "open", protocol: "" });
        port.postMessage({ type: "message", data: "x" });
        port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
        await once(socket, "close");
      }
      const one = (i: number, type: string, kind: string, handled = true) => [`${i} ${type}: before`, ...(handled ? [`${i} ${type}: handler, this the socket true, given 1, a ${kind} named ${type}`] : []), `${i} ${type}: after`];
      expect(seen).toEqual([
        ...one(0, "open", "Event"),
        ...one(0, "message", "MessageEvent"),
        ...one(0, "error", "Event"),
        ...one(0, "close", "CloseEvent"),
        ...one(1, "open", "Event"),
        ...one(1, "message", "MessageEvent", false),
        ...one(1, "error", "Event"),
        ...one(1, "close", "CloseEvent"),
      ]);
    });
    it("calls the handler as it is when its turn comes: one set in another's stead or taken off by an earlier listener, or by the handler itself", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen: string[] = [];
      let now: (() => void) | null = null;
      const message = async () => {
        seen.length = 0;
        port.postMessage({ type: "message", data: "x" });
        await once(socket, "message");
        return seen.join(", ");
      };
      socket.addEventListener("message", () => {
        seen.push("a");
        now?.();
        now = null;
      });
      socket.onmessage = handler(seen, "h1");
      socket.addEventListener("message", handler(seen, "b"));
      now = () => (socket.onmessage = handler(seen, "h2"));
      expect(await message()).toBe("a, h2, b");
      now = () => (socket.onmessage = null);
      expect(await message()).toBe("a, b");
      // A handler set where there was none while the event is delivered is a listener added meanwhile. Whether such
      // a one is still called for that event is the EventTarget's own affair, and Node's is not a browser's there:
      // the scenarios hold it against Chrome (npm run check:ws).
      // A handler that sets another while it runs, which takes itself off while it runs.
      socket.onmessage = () => {
        seen.push("h5");
        socket.onmessage = () => {
          seen.push("h6");
          socket.onmessage = null;
        };
      };
      expect([await message(), await message(), await message()]).toEqual(["a, b, h5", "a, b, h6", "a, b"]);
      expect(socket.onmessage).toBeNull();
    });
    it("stands beside listeners for the way down and for once, each called as it was added", async () => {
      const both = function (this: unknown) {
        seen.push("f");
      };
      let seen: string[] = [];
      expect(
        await orders([
          (socket, list) => {
            seen = list;
            socket.addEventListener("message", handler(seen, "a"));
            socket.onmessage = both;
            socket.addEventListener("message", handler(seen, "once"), { once: true });
            socket.addEventListener("message", both, { capture: true });
            socket.addEventListener("message", both);
          },
          () => {},
          (socket) => socket.removeEventListener("message", both, { capture: true }),
          (socket) => socket.removeEventListener("message", both),
          (socket) => (socket.onmessage = null),
        ]),
      ).toEqual(["a, f, once, f, f", "a, f, f, f", "a, f, f", "a, f", "a"]);
    });
    it("stops what an event of the page's own would do when the handler gives false, and for nothing else it gives", async () => {
      const p = pageAt();
      const { socket } = socketOf(p);
      const sent = (type: "open" | "message" | "error" | "close", gives: unknown, init: EventInit = { cancelable: true }) => {
        socket[`on${type}`] = () => gives;
        const event = new Event(type, init);
        const went = socket.dispatchEvent(event);
        socket[`on${type}`] = null;
        return [went, event.defaultPrevented];
      };
      for (const type of ["open", "message", "error", "close"] as const) expect(sent(type, false), type).toEqual([false, true]);
      for (const gives of [true, undefined, 0, null, "", new Boolean(false)]) expect(sent("message", gives), String(gives)).toEqual([true, false]);
      expect(sent("error", true)).toEqual([true, false]);
      expect(sent("message", false, {})).toEqual([true, false]);
    });
    it("is not added or taken off by the page's addEventListener and removeEventListener, which a page may have changed", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const calls: string[] = [];
      const proto = p.WebSocket.prototype as unknown as Record<string, unknown>;
      const real = { add: EventTarget.prototype.addEventListener, remove: EventTarget.prototype.removeEventListener };
      try {
        for (const where of [EventTarget.prototype as unknown as Record<string, unknown>, proto, socket as unknown as Record<string, unknown>]) {
          where.addEventListener = () => void calls.push("add");
          where.removeEventListener = () => void calls.push("remove");
        }
        socket.onopen = () => calls.push("first handler");
        socket.onopen = null;
        socket.onopen = () => calls.push("handler");
      } finally {
        EventTarget.prototype.addEventListener = real.add;
        EventTarget.prototype.removeEventListener = real.remove;
        delete proto.addEventListener;
        delete proto.removeEventListener;
      }
      port.postMessage({ type: "open", protocol: "" });
      await new Promise((resolve) => real.add.call(socket, "open", resolve));
      expect(calls).toEqual(["handler"]);
    });
    it("throws for something that is no socket, asked for a handler or given one", () => {
      const p = pageAt();
      for (const name of ["onopen", "onmessage", "onerror", "onclose"]) {
        const { get, set } = Object.getOwnPropertyDescriptor(p.WebSocket.prototype, name)!;
        for (const no of [{}, new EventTarget(), p.WebSocket.prototype]) {
          expect(thrown(() => get!.call(no)), name).toBeInstanceOf(TypeError);
          expect(thrown(() => set!.call(no, () => {})), name).toBeInstanceOf(TypeError);
          expect(thrown(() => set!.call(no, null)), name).toBeInstanceOf(TypeError);
        }
      }
    });
  });

  describe("what the page sends", () => {
    it("hands each kind of data to the editor as text or as bytes of their own, in the order sent", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const bytes = enc("abcdefgh");
      const sent: [unknown, string][] = [
        ["text", "text"],
        ["", ""],
        [bytes.buffer, "bytes abcdefgh"],
        [bytes, "bytes abcdefgh"],
        [bytes.subarray(2, 5), "bytes cde"],
        [new DataView(bytes.buffer, 1, 3), "bytes bcd"],
        [new Uint16Array(bytes.buffer, 2, 2), "bytes cdef"],
        [new Uint8Array(0), "bytes "],
        [new Blob(["a ", "blob"]), "bytes a blob"],
        [new Blob([]), "bytes "],
        [42, "42"],
        [null, "null"],
        [{ toString: () => "an object" }, "an object"],
        ["h\u00e9llo \ud83d\ude00", "h\u00e9llo \ud83d\ude00"],
        ["last", "last"],
      ];
      for (const [data] of sent) socket.send(data as never);
      const all = (await got.until(sent.length)) as { type: string; data: string | ArrayBuffer }[];
      expect(all.map((m) => (typeof m.data === "string" ? m.data : `bytes ${new TextDecoder().decode(m.data)}`))).toEqual(sent.map(([, as]) => as));
      // Each is something the editor takes, and bytes arrive as an ArrayBuffer whatever they were.
      for (const m of all) {
        expect(m.type).toBe("send");
        expect(checkSocketUp(m)).not.toBeNull();
        expect(typeof m.data === "string" || m.data instanceof ArrayBuffer).toBe(true);
      }
      // The page keeps what it sent.
      expect(new TextDecoder().decode(bytes)).toBe("abcdefgh");
    });
    it("sends the bytes as they were when send() was called, whatever the page does with them afterwards", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const bytes = enc("before");
      socket.send(bytes);
      socket.send(bytes.buffer);
      bytes.set(enc("AFTER!"));
      const all = (await got.until(2)) as { data: ArrayBuffer }[];
      expect(all.map((m) => new TextDecoder().decode(m.data))).toEqual(["before", "before"]);
    });
    it("throws while connecting, and says nothing once the socket is closing or closed", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const got = heard(port);
      const early = thrown(() => socket.send("early"));
      expect(early).toBeInstanceOf(DOMException);
      expect([early!.name, early!.code]).toEqual(["InvalidStateError", 11]);
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      socket.close(1000);
      expect(thrown(() => socket.send("while closing"))).toBeNull();
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect(thrown(() => socket.send("when closed"))).toBeNull();
      await settle();
      expect(got.got).toEqual([{ type: "close", code: 1000, reason: "" }]);
    });
    it("cannot be called with nothing, in any state, and takes undefined like any other value", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const got = heard(port);
      const nothing = () => thrown(() => (socket.send as () => void)());
      // While connecting it is the missing argument that is told, not the state.
      expect(nothing()).toBeInstanceOf(TypeError);
      expect(thrown(() => socket.send(undefined as never))?.name).toBe("InvalidStateError");
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      expect(nothing()).toBeInstanceOf(TypeError);
      socket.send(undefined as never);
      (socket.send as unknown as (...all: unknown[]) => void)(undefined, "more");
      expect(await got.until(2)).toEqual([{ type: "send", data: "undefined" }, { type: "send", data: "undefined" }]);
      socket.close(1000);
      expect(nothing()).toBeInstanceOf(TypeError);
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect(nothing()).toBeInstanceOf(TypeError);
      expect(thrown(() => socket.send(undefined as never))).toBeNull();
      expect(p.WebSocket.prototype.send.length).toBe(1);
      // On what is no socket of the page, that is what is wrong, with or without something to send.
      expect(thrown(() => p.WebSocket.prototype.send.call({} as never, "x"))).toBeInstanceOf(TypeError);
      expect(thrown(() => (p.WebSocket.prototype.send as () => void).call({}))).toBeInstanceOf(TypeError);
    });
    it("refuses what cannot be made text before it looks at the socket's state", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const got = heard(port);
      const mine = new RangeError("the data");
      const refused = () => [thrown(() => socket.send(Symbol("a") as never))?.constructor, thrown(() => socket.send({ toString: () => { throw mine; } } as never))];
      expect(refused()).toEqual([TypeError, mine]);
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      expect(refused()).toEqual([TypeError, mine]);
      socket.close(1000);
      expect(refused()).toEqual([TypeError, mine]);
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect(refused()).toEqual([TypeError, mine]);
      await settle();
      expect(got.got).toEqual([{ type: "close", code: 1000, reason: "" }]);
    });
    it("refuses memory that is shared between threads, itself and under a view, and memory that can change its size", async () => {
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const got = heard(port);
      const shared = new SharedArrayBuffer(8);
      // Also memory a page has no name for the kind of: a page that is not isolated has no SharedArrayBuffer.
      const unnamed = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer;
      const growing = new (ArrayBuffer as unknown as new (length: number, options: { maxByteLength: number }) => ArrayBuffer)(8, { maxByteLength: 16 });
      const all: unknown[] = [new Uint8Array(shared, 0, 4), new Uint8Array(shared, 0, 0), new DataView(shared, 2, 2), new Float64Array(shared), shared, new Uint8Array(unnamed, 0, 4), unnamed, growing, new Uint8Array(growing), new DataView(growing)];
      const refused = () => all.map((data) => thrown(() => socket.send(data as never))?.constructor);
      const each = all.map(() => TypeError);
      // In every state, and before the state is told.
      expect(refused()).toEqual(each);
      port.postMessage({ type: "open", protocol: "" });
      await once(socket, "open");
      expect(refused()).toEqual(each);
      // What follows is sent, and memory that is neither is taken as ever.
      socket.send(new Uint8Array(new ArrayBuffer(2)));
      socket.send("after");
      expect(await got.until(2)).toEqual([{ type: "send", data: new ArrayBuffer(2) }, { type: "send", data: "after" }]);
      socket.close(1000);
      expect(refused()).toEqual(each);
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect(refused()).toEqual(each);
      expect(socket.readyState).toBe(3);
    });
    it("drops a Blob that cannot be read, and sends what follows", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const broken = Object.assign(new Blob(["x"]), { arrayBuffer: () => Promise.reject(new Error("gone")) });
      socket.send(broken);
      socket.send("after");
      expect(await got.until(1)).toEqual([{ type: "send", data: "after" }]);
      expect(socket.readyState).toBe(1);
    });
    it("says 0 for bufferedAmount, where the browser's own counts", async () => {
      const p = pageAt();
      const { socket } = await openOf(p);
      socket.send("x".repeat(100000));
      expect(socket.bufferedAmount).toBe(0);
      socket.close();
      socket.send("more");
      // A browser's own goes on counting what is sent after close(), too.
      expect(socket.bufferedAmount).toBe(0);
    });
    // What is given to send() while the socket is open is sent, and the goodbye of a close() that follows at once
    // is said after it, as by a browser: a final save, a "leave" or "unsubscribe", a request of code that closes
    // when it is done. Against a real server in preview-ws-end-to-end.test.ts, and beside Chrome's own in the
    // check in a browser (npm run check:ws).
    for (const [kind, data] of [["text", "last"], ["bytes", enc("last")], ["a Blob", new Blob(["last"])]] as const) {
      it(`hands ${kind} sent just before close() to the editor, before the goodbye`, async () => {
        const p = pageAt();
        const { socket, port } = await openOf(p);
        const got = heard(port);
        socket.send(data);
        socket.close();
        await got.until(2);
        await settle();
        expect(got.got).toEqual([{ type: "send", data: typeof data === "string" ? data : enc("last").buffer }, { type: "close", code: 1000, reason: "" }]);
      });
    }
    it("hands over what was sent before the editor's close arrived, when the page closes in the same turn", async () => {
      // Sent in the open handler, closed in the open handler.
      const p = pageAt();
      const { socket, port } = socketOf(p);
      const got = heard(port);
      socket.onopen = () => {
        socket.send("hello and goodbye");
        socket.close(1000);
      };
      port.postMessage({ type: "open", protocol: "" });
      await got.until(2);
      await settle();
      expect(got.got).toEqual([{ type: "send", data: "hello and goodbye" }, { type: "close", code: 1000, reason: "" }]);
    });
    it("hands over every kind sent just before close() in the order sent, a Blob in its place, and the goodbye last", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const bytes = enc("0123456789");
      const sent = ["first", bytes.buffer, new Blob(["a blob"]), "after the blob", bytes.subarray(2, 5), new DataView(bytes.buffer, 7, 2), new Blob([]), "", "last"];
      for (const data of sent) socket.send(data);
      socket.close(3000, "all said");
      socket.send("too late");
      await got.until(sent.length + 1);
      await settle();
      expect(got.got).toEqual([
        ...["first", enc("0123456789").buffer, enc("a blob").buffer, "after the blob", enc("234").buffer, enc("78").buffer, new ArrayBuffer(0), "", "last"].map((data) => ({ type: "send", data })),
        { type: "close", code: 3000, reason: "all said" },
      ]);
      for (const m of got.got) expect(checkSocketUp(m)).not.toBeNull();
      // The page's own bytes are as they were: the editor was given copies.
      expect([bytes.byteLength, new TextDecoder().decode(bytes)]).toEqual([10, "0123456789"]);
    });
    it("hands over a thousand messages sent just before close(), in order, and the goodbye after them", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      for (let i = 0; i < 1000; i++) socket.send(i % 7 === 6 ? new Blob([`b${i}`]) : i % 5 === 4 ? enc(`v${i}`) : `m${i}`);
      socket.close(1000);
      await got.until(1001);
      await settle();
      const shown = (got.got as { type: string; data?: string | ArrayBuffer }[]).map((m) => (m.type !== "send" ? m.type : typeof m.data === "string" ? m.data : new TextDecoder().decode(m.data)));
      expect(shown).toEqual([...Array.from({ length: 1000 }, (_, i) => (i % 7 === 6 ? `b${i}` : i % 5 === 4 ? `v${i}` : `m${i}`)), "close"]);
    });
    it("hands text and bytes over at once when nothing waits, and after a Blob that is still being read when one does", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      let read!: (bytes: ArrayBuffer) => void;
      const slow = Object.assign(new Blob(["slow"]), { arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => (read = resolve)) });
      socket.send("before the blob");
      socket.send(slow);
      socket.send("after the blob");
      socket.close(3000, "after all of it");
      await settle();
      // Only what was sent before the Blob has gone: the rest, and the goodbye, wait for it.
      expect(got.got).toEqual([{ type: "send", data: "before the blob" }]);
      expect(socket.readyState).toBe(2);
      read(enc("slow").buffer as ArrayBuffer);
      await got.until(4);
      await settle();
      expect(got.got.slice(1)).toEqual([{ type: "send", data: enc("slow").buffer }, { type: "send", data: "after the blob" }, { type: "close", code: 3000, reason: "after all of it" }]);
    });
    it("says the goodbye of a close() that follows a Blob that cannot be read, and sends what was sent around it", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const broken = Object.assign(new Blob(["x"]), { arrayBuffer: () => Promise.reject(new Error("gone")) });
      socket.send("before");
      socket.send(broken);
      socket.send("after");
      socket.close(1000);
      await got.until(3);
      await settle();
      expect(got.got).toEqual([{ type: "send", data: "before" }, { type: "send", data: "after" }, { type: "close", code: 1000, reason: "" }]);
    });
    it("sends nothing of what is given after close(), while closing and when closed, and throws nothing", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const late = () => ["late", enc("late"), enc("late").buffer, new Blob(["late"]), 5].map((data) => thrown(() => socket.send(data as never)));
      socket.send("in time");
      socket.close(1000);
      expect([socket.readyState, late()]).toEqual([2, [null, null, null, null, null]]);
      await got.until(2);
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect([socket.readyState, late()]).toEqual([3, [null, null, null, null, null]]);
      await settle();
      expect(got.got).toEqual([{ type: "send", data: "in time" }, { type: "close", code: 1000, reason: "" }]);
    });
    it("says the goodbye with no code only after what was sent, to an editor's side that takes it, and 1000 to one from before", async () => {
      for (const [features, goodbye] of [[["close-no-code"], { type: "close" }], [undefined, { type: "close", code: 1000, reason: "" }]] as const) {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        port.postMessage({ type: "open", protocol: "", features });
        await once(socket, "open");
        socket.send(new Blob(["a blob"]));
        socket.send("text");
        socket.close();
        await got.until(3);
        await settle();
        expect(got.got).toEqual([{ type: "send", data: enc("a blob").buffer }, { type: "send", data: "text" }, goodbye]);
      }
    });
    it("drops what still waits for a Blob when the editor's side ends the socket first, and tells the page only that close", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const seen = told(socket);
      let read!: (bytes: ArrayBuffer) => void;
      const slow = Object.assign(new Blob(["slow"]), { arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => (read = resolve)) });
      socket.send(slow);
      socket.send("behind the blob");
      // The server said goodbye first: the editor's side tells the page so while its messages wait.
      port.postMessage({ type: "close", code: 3000, reason: "the server's", clean: true });
      await once(socket, "close");
      expect(thrown(() => socket.send("when closed"))).toBeNull();
      expect(thrown(() => socket.close())).toBeNull();
      read(enc("slow").buffer as ArrayBuffer);
      await settle();
      expect([got.got, seen, socket.readyState]).toEqual([[], ['close 3000 "the server\'s" true (state 3)'], 3]);
    });
    it("gives the editor a copy of a page's bytes, also when close() follows at once: the page's own are not taken from it", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const buffer = enc("the page's").buffer as ArrayBuffer;
      const view = new Uint8Array(buffer, 4, 4);
      socket.send(buffer);
      socket.send(view);
      socket.close();
      // Still the page's, whole and unchanged, and it may go on writing to them.
      expect([buffer.byteLength, view.byteLength, new TextDecoder().decode(buffer)]).toEqual([10, 4, "the page's"]);
      view[0] = 33;
      await got.until(3);
      expect(got.got.slice(0, 2)).toEqual([{ type: "send", data: enc("the page's").buffer }, { type: "send", data: enc("page").buffer }]);
    });
  });

  describe("what the page closes", () => {
    it("says goodbye to the editor with the code and reason given, after what was sent a moment before", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      socket.send(new Blob(["read first"]));
      await got.until(1);
      socket.close(3000, "done \u2603");
      socket.close(4000, "again");
      expect(socket.readyState).toBe(2);
      const all = await got.until(2);
      await settle();
      expect(all.slice(1)).toEqual([{ type: "close", code: 3000, reason: "done \u2603" }]);
      expect(checkSocketUp(all[1])).not.toBeNull();
    });
    it("takes 1000 and 3000 to 4999 for a code, and a reason of at most 123 bytes, and says which is wrong", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      for (const code of [0, 1, 999, 1001, 1005, 1006, 1015, 2999, 5000, 65535, 65536, -1, NaN, Infinity, null]) {
        const e = thrown(() => socket.close(code as number));
        expect(e, String(code)).toBeInstanceOf(DOMException);
        expect([e!.name, e!.code], String(code)).toEqual(["InvalidAccessError", 15]);
      }
      for (const reason of ["x".repeat(124), "\u00e9".repeat(62), "\u2603".repeat(42), "\ud83d\ude00".repeat(31)]) {
        const e = thrown(() => socket.close(1000, reason));
        expect([e?.name, e?.code], reason.slice(0, 3)).toEqual(["SyntaxError", 12]);
      }
      // The code is looked at first, and nothing was said or changed by any of it.
      expect(thrown(() => socket.close(1001, "x".repeat(124)))?.name).toBe("InvalidAccessError");
      expect(socket.readyState).toBe(1);
      // The longest reason that may be given: 123 bytes, in letters of one, two, three and four bytes.
      for (const reason of ["x".repeat(123), "\u00e9".repeat(61) + "x", "\u2603".repeat(41), "\ud83d\ude00".repeat(30) + "xyz"]) {
        const s = await openOf(p);
        const said = heard(s.port);
        s.socket.close(4999, reason);
        expect(await said.until(1)).toEqual([{ type: "close", code: 4999, reason }]);
        expect(checkSocketUp(said.got[0])).not.toBeNull();
      }
      await settle();
      expect(got.got).toEqual([]);
    });
    it("takes a reason as text is taken, and none for none", async () => {
      const p = pageAt();
      for (const [reason, as] of [[undefined, ""], [null, "null"], [5, "5"], ["", ""], [{ toString: () => "named" }, "named"]] as const) {
        const { socket, port } = await openOf(p);
        const got = heard(port);
        socket.close(1000, reason as never);
        expect(await got.until(1), String(reason)).toEqual([{ type: "close", code: 1000, reason: as }]);
      }
      // Half a surrogate pair is counted as the three bytes it is sent as (the editor sends it as the replacement character).
      const { socket } = await openOf(p);
      expect(thrown(() => socket.close(1000, "\ud83d".repeat(41)))).toBeNull();
      expect(thrown(() => (socketOf(p).socket.close(1000, "\ud83d".repeat(42)), 0))?.name).toBe("SyntaxError");
    });
    it("makes a whole number from 0 to 65535 of a code before it judges it, and tells the editor that number", async () => {
      const p = pageAt();
      // What is given, and the code the editor is told.
      for (const [code, as] of [[3000.4, 3000], ["3001", 3001], [4999.9, 4999], [1000.9, 1000], ["1e3", 1000], ["0x3e8", 1000], [" 3000 ", 3000], [[3005], 3005], [{ valueOf: () => 4000 }, 4000], [{ toString: () => "4001" }, 4001], [new Number(3002), 3002]] as const) {
        const { socket, port } = await openOf(p);
        const got = heard(port);
        socket.close(code as never, "why");
        expect(await got.until(1), String(code)).toEqual([{ type: "close", code: as, reason: "why" }]);
        expect(checkSocketUp(got.got[0]), String(code)).not.toBeNull();
      }
      const { socket, port } = await openOf(p);
      const got = heard(port);
      // The fraction is dropped, as Chrome does: 999.9 is 999. More than 65535 is 65535, less than 0 is 0, and no number is 0.
      for (const code of [999.9, 2999.9, 5000.5, -0.4, "abc", "", "3000 1", true, false, {}, [], [3000, 1], 66536, 68536, -62536, 4294968296, -Infinity]) {
        const e = thrown(() => socket.close(code as never));
        expect([e instanceof DOMException, e?.name], String(code)).toEqual([true, "InvalidAccessError"]);
      }
      for (const code of [Symbol("code"), BigInt(3000)]) {
        const e = thrown(() => socket.close(code as never));
        expect([e instanceof TypeError, e instanceof DOMException], String(code)).toEqual([true, false]);
      }
      expect(socket.readyState).toBe(1);
      await settle();
      expect(got.got).toEqual([]);
    });
    it("converts the code, then the reason, and only then judges them: what a page's own code throws comes first", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const fails = (error: Error) => () => {
        throw error;
      };
      const ofCode = new RangeError("the code");
      const ofReason = new EvalError("the reason");
      expect(thrown(() => socket.close({ valueOf: fails(ofCode) } as never))).toBe(ofCode);
      expect(thrown(() => socket.close(1000, { toString: fails(ofReason) } as never))).toBe(ofReason);
      expect(thrown(() => socket.close({ valueOf: fails(ofCode) } as never, { toString: fails(ofReason) } as never))).toBe(ofCode);
      // A code that is refused, and a reason that cannot be made text: the reason's.
      expect(thrown(() => socket.close(5, { toString: fails(ofReason) } as never))).toBe(ofReason);
      expect(thrown(() => socket.close(5, Symbol("reason") as never))).toBeInstanceOf(TypeError);
      expect(thrown(() => socket.close(Symbol("code") as never, "x".repeat(124)))).toBeInstanceOf(TypeError);
      expect(thrown(() => socket.close(1000, Symbol("reason") as never))).toBeInstanceOf(TypeError);
      // Something that is no socket is refused before anything is converted.
      const order: string[] = [];
      const code = { valueOf: () => (order.push("the code"), 3000) };
      const reason = { toString: () => (order.push("the reason"), "done") };
      expect(thrown(() => p.WebSocket.prototype.close.call({} as WebSocket, code as never, reason as never))).toBeInstanceOf(TypeError);
      expect(order).toEqual([]);
      expect(socket.readyState).toBe(1);
      await settle();
      expect(got.got).toEqual([]);
      socket.close(code as never, reason as never);
      expect(order).toEqual(["the code", "the reason"]);
      expect(await got.until(1)).toEqual([{ type: "close", code: 3000, reason: "done" }]);
      // A socket that is closing or closed converts and judges a code all the same, and says nothing more.
      expect(thrown(() => socket.close("5" as never))?.name).toBe("InvalidAccessError");
      expect(thrown(() => socket.close("3000.5" as never))).toBeNull();
      await settle();
      expect(got.got.length).toBe(1);
    });
    it("takes undefined for a code or a reason as if it was not given", async () => {
      const p = pageAt();
      for (const [args, said] of [[[undefined, undefined], { code: 1000, reason: "" }], [[undefined, "why"], { code: 1000, reason: "why" }], [[3000, undefined], { code: 3000, reason: "" }]] as const) {
        const { socket, port } = await openOf(p);
        const got = heard(port);
        socket.close(...(args as unknown as [number, string]));
        expect(await got.until(1)).toEqual([{ type: "close", ...said }]);
      }
    });
    // A goodbye with no code is a form of the message that came later, and the script and the editor's code are not
    // always of one version. An editor's side that takes it says so when the socket opens (`features`); one from
    // before says nothing, takes a goodbye only with a code, and drops a socket that sends one without.
    describe("with no code, to an editor's side that may be older than the script", () => {
      /** A socket the editor has opened, saying what it takes. */
      async function openBy(p: ReturnType<typeof pageAt>, features: unknown) {
        const s = socketOf(p);
        const open = once(s.socket, "open");
        s.port.postMessage({ type: "open", protocol: "", features });
        await open;
        return s;
      }
      it("says goodbye with no code to an editor's side that said it takes that, and is told 1005 when the editor says so", async () => {
        const p = pageAt();
        for (const args of [[], [undefined], [undefined, undefined]]) {
          const { socket, port } = await openBy(p, ["close-no-code"]);
          const got = heard(port);
          const seen = told(socket);
          socket.close(...(args as []));
          expect(socket.readyState).toBe(2);
          expect(await got.until(1), String(args.length)).toEqual([{ type: "close" }]);
          expect(checkSocketUp(got.got[0])).toEqual({ type: "close" });
          port.postMessage({ type: "close", code: 1005, reason: "", clean: true });
          await once(socket, "close");
          expect(seen).toEqual(['close 1005 "" true (state 3)']);
        }
      });
      it("says a code that was given, and 1000 with a reason that was given alone, to such an editor's side too", async () => {
        const p = pageAt();
        for (const [args, said] of [[[1000], { code: 1000, reason: "" }], [[1000, undefined], { code: 1000, reason: "" }], [[1000, ""], { code: 1000, reason: "" }], [[3001, "why"], { code: 3001, reason: "why" }], [[undefined, "why"], { code: 1000, reason: "why" }], [[undefined, ""], { code: 1000, reason: "" }]] as const) {
          const { socket, port } = await openBy(p, ["close-no-code", "something later"]);
          const got = heard(port);
          socket.close(...(args as unknown as [number, string]));
          expect(await got.until(1), JSON.stringify(args)).toEqual([{ type: "close", ...said }]);
        }
      });
      it("says 1000, as it always did, to an editor's side from before: one that names nothing it takes", async () => {
        const p = pageAt();
        const { socket, port } = await openOf(p);
        const got = heard(port);
        const seen = told(socket);
        socket.close();
        expect(await got.until(1)).toEqual([{ type: "close", code: 1000, reason: "" }]);
        port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
        await once(socket, "close");
        expect(seen).toEqual(['close 1000 "" true (state 3)']);
      });
      it("says 1000 to an editor's side that names other things, or names them in no way that is known", async () => {
        const p = pageAt();
        for (const features of [[], ["something else"], ["CLOSE-NO-CODE"], "close-no-code", { "close-no-code": true }, true, 1, null, [["close-no-code"]]]) {
          const { socket, port } = await openBy(p, features);
          const got = heard(port);
          socket.close();
          expect(await got.until(1), JSON.stringify(features)).toEqual([{ type: "close", code: 1000, reason: "" }]);
        }
      });
      it("says 1000 while the socket is connecting: the editor's side has not said what it takes", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        socket.close();
        expect(await got.until(1)).toEqual([{ type: "close", code: 1000, reason: "" }]);
        // What the editor says after that changes nothing of what was said.
        port.postMessage({ type: "open", protocol: "", features: ["close-no-code"] });
        await settle();
        expect(got.got.length).toBe(1);
      });
      it("says goodbye with 1000 for a page that goes away, whatever the editor's side takes", async () => {
        const p = pageAt();
        const { port } = await openBy(p, ["close-no-code"]);
        const got = heard(port);
        const gone = new Promise((resolve) => port.addEventListener("close", resolve));
        p.listeners.get("pagehide")!({} as never);
        await gone;
        expect(got.got).toEqual([{ type: "close", code: 1000, reason: "" }]);
      });
    });
    // A browser fails a socket that is closed while it is connecting: an error and a close with 1006, from a task,
    // whatever the server does then. The script tells the page so itself, and says goodbye to the editor's side
    // only so that the attempt is let go there.
    describe("while the socket is connecting", () => {
      const failed = ["error (state 3)", 'close 1006 "" false (state 3)'];

      it("is closing at once, says goodbye to the editor's side, and tells the page an error and a close with 1006 by itself", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        const seen = told(socket);
        socket.close(3001, "changed my mind");
        expect([socket.readyState, seen]).toEqual([2, []]);
        expect(await got.until(1)).toEqual([{ type: "close", code: 3001, reason: "changed my mind" }]);
        expect(checkSocketUp(got.got[0])).not.toBeNull();
        // The editor's side has said nothing at all.
        await once(socket, "close");
        expect([seen, socket.readyState, socket.protocol]).toEqual([failed, 3, ""]);
      });
      it("says the goodbye in the first form of the message, with 1000 where no code was given", async () => {
        const p = pageAt();
        for (const [args, said] of [[[], { code: 1000, reason: "" }], [[undefined], { code: 1000, reason: "" }], [[1000], { code: 1000, reason: "" }], [[4999, "why"], { code: 4999, reason: "why" }], [["3000"], { code: 3000, reason: "" }], [[undefined, "why"], { code: 1000, reason: "why" }]] as const) {
          const { socket, port } = socketOf(p);
          const got = heard(port);
          const seen = told(socket);
          socket.close(...(args as unknown as [number, string]));
          await once(socket, "close");
          expect(got.got, JSON.stringify(args)).toEqual([{ type: "close", ...said }]);
          expect(seen, JSON.stringify(args)).toEqual(failed);
        }
      });
      it("gives the page nothing of what the editor's side says after it: not that the socket is open, not a message, not a close of its own", async () => {
        const p = pageAt();
        // What an editor's side from before says of such a socket (a clean close, once it has connected and said
        // goodbye), what the one of now says, and anything else.
        for (const close of [{ type: "close", code: 1000, reason: "", clean: true }, { type: "close", code: 1006, reason: "", clean: false }, { type: "close", code: 1006, reason: "", clean: false, error: false }, { type: "close", code: 4001, reason: "the server's", clean: true }]) {
          for (const when of ["before the page is told", "after the page is told"]) {
            const { socket, port } = socketOf(p);
            const seen = told(socket);
            socket.close();
            const said = () => {
              port.postMessage({ type: "open", protocol: "chat", features: ["close-no-code", "close-no-error"] });
              port.postMessage({ type: "message", data: "x" });
              port.postMessage(close);
            };
            if (when === "before the page is told") said();
            await once(socket, "close");
            if (when === "after the page is told") said();
            await settle();
            expect([seen, socket.readyState, socket.protocol], `${JSON.stringify(close)} ${when}`).toEqual([failed, 3, ""]);
          }
        }
      });
      it("tells the page from a task: not in close(), not on a promise, and a listener added after close() returned is told", async () => {
        const p = pageAt();
        const { socket } = socketOf(p);
        const early: string[] = [];
        socket.onerror = () => early.push("error");
        socket.onclose = () => early.push("close");
        socket.close();
        expect(early).toEqual([]);
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect([early, socket.readyState]).toEqual([[], 2]);
        const seen = told(socket);
        await settle();
        expect([seen, early]).toEqual([failed, ["error", "close"]]);
      });
      it("is told once, and says one goodbye, when close() is called again, and send() after it says nothing and throws nothing", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        const seen = told(socket);
        socket.close();
        socket.close(3000, "again");
        expect(thrown(() => socket.send("x"))).toBeNull();
        expect(thrown(() => socket.close(1001))?.name).toBe("InvalidAccessError");
        expect(socket.readyState).toBe(2);
        await once(socket, "close");
        socket.close(3000, "and again");
        expect(thrown(() => socket.send("x"))).toBeNull();
        await settle();
        expect([seen, got.got]).toEqual([failed, [{ type: "close", code: 1000, reason: "" }]]);
      });
      it("goes on connecting when close() is given what it refuses, and is opened as the editor says", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        const seen = told(socket);
        expect(thrown(() => socket.close(1001))?.name).toBe("InvalidAccessError");
        expect(thrown(() => socket.close(1000, "x".repeat(124)))?.name).toBe("SyntaxError");
        expect(thrown(() => socket.close(Symbol("code") as never))).toBeInstanceOf(TypeError);
        expect(socket.readyState).toBe(0);
        port.postMessage({ type: "open", protocol: "chat" });
        await once(socket, "open");
        await settle();
        expect([seen, got.got, socket.protocol]).toEqual([["open (state 1)"], [], "chat"]);
      });
      it("can be closed from a microtask after it was made, and from a listener of another socket", async () => {
        const p = pageAt();
        const first = socketOf(p);
        const seen = told(first.socket);
        await Promise.resolve();
        first.socket.close();
        const second = socketOf(p);
        const then = told(second.socket);
        first.socket.addEventListener("close", () => second.socket.close());
        await once(second.socket, "close");
        expect([seen, then]).toEqual([failed, failed]);
      });
      it("lets go of its port when the page is told, after the goodbye, and is not kept for the page's leaving", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        const gone = new Promise((resolve) => port.addEventListener("close", resolve));
        socket.close();
        await once(socket, "close");
        await gone;
        expect(got.got).toEqual([{ type: "close", code: 1000, reason: "" }]);
        expect(kept(p)).toEqual([]);
      });
      it("says no second goodbye for a page that goes away before it was told", async () => {
        const p = pageAt();
        const { socket, port } = socketOf(p);
        const got = heard(port);
        const seen = told(socket);
        const gone = new Promise((resolve) => port.addEventListener("close", resolve));
        socket.close(3000);
        await Promise.resolve();
        await Promise.resolve();
        expect(kept(p)).toEqual([socket]);
        await gone;
        await settle();
        expect(got.got).toEqual([{ type: "close", code: 3000, reason: "" }]);
        // The page that went away is told as it would have been.
        expect(seen).toEqual(failed);
      });
      it("keeps nothing of a hundred sockets made and closed in a loop: each is told once, each says one goodbye", async () => {
        const p = pageAt();
        const all = Array.from({ length: 100 }, (_, i) => {
          const s = socketOf(p, `/s${i}`);
          const mine = { got: heard(s.port), seen: told(s.socket) };
          s.socket.close();
          return mine;
        });
        await settle(50);
        expect(all.filter((s) => s.seen.join() === failed.join()).length).toBe(100);
        expect(all.filter((s) => s.got.got.length === 1).length).toBe(100);
        expect(kept(p)).toEqual([]);
      });
    });
    it("gives no messages to a page once it has called close()", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const seen = told(socket);
      socket.close(1000);
      port.postMessage({ type: "message", data: "on its way when the page closed" });
      port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(socket, "close");
      expect(seen).toEqual(['close 1000 "" true (state 3)']);
    });
  });

  describe("a page with no service worker in charge of it", () => {
    it("has sockets that fail as any that could not be opened: an error and a close with 1006, after the script that made them", async () => {
      const p = pageAt(undefined, false);
      const socket = new p.WebSocket("/ws", ["chat"]);
      const seen = told(socket);
      expect([socket.readyState, socket.url]).toEqual([0, "wss://preview.example/ws"]);
      expect(thrown(() => socket.send("x"))?.name).toBe("InvalidStateError");
      await once(socket, "close");
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
      expect(thrown(() => socket.close())).toBeNull();
      expect(kept(p)).toEqual([]);
    });
    it("can be closed before it has failed, and fails all the same", async () => {
      const p = pageAt(undefined, false);
      const socket = new p.WebSocket("/ws");
      const seen = told(socket);
      socket.close();
      expect(socket.readyState).toBe(2);
      await once(socket, "close");
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    it("is told once when it is closed before it has failed, however close() is called", async () => {
      const p = pageAt(undefined, false);
      for (const args of [[], [1000], [3001, "why"]]) {
        const socket = new p.WebSocket("/ws");
        const seen = told(socket);
        socket.close(...(args as []));
        socket.close();
        expect(thrown(() => socket.send("x"))).toBeNull();
        await settle();
        expect(seen, JSON.stringify(args)).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
      }
      expect(p.posted).toEqual([]);
    });
    it("still refuses what is not valid, and still leaves other addresses to the browser's own", () => {
      const p = pageAt(undefined, false);
      expect(thrown(() => new p.WebSocket("/ws", ["a", "a"]))?.name).toBe("SyntaxError");
      const other = new p.WebSocket("wss://example.com/");
      expect(p.natives.map((n) => n.url)).toEqual(["wss://example.com/"]);
      // Such a socket is the browser's to open or fail: the script tells nothing of it.
      const seen = told(other);
      return settle().then(() => expect([seen, other.readyState]).toEqual([[], 0]));
    });
    // A browser's own tells nothing before the page's loop has turned (a task). A page that makes a socket, waits on
    // promises that are already settled, and only then adds its listeners is told of the failure.
    it("tells of the failure only after the page's loop has turned, as a browser does", async () => {
      const p = pageAt(undefined, false);
      const socket = new p.WebSocket("/ws");
      await Promise.resolve();
      await Promise.resolve();
      expect(socket.readyState).toBe(0);
      const seen = told(socket);
      await settle();
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    it("is closing, and told nothing, until the page's loop has turned when it is closed first", async () => {
      const p = pageAt(undefined, false);
      const socket = new p.WebSocket("/ws");
      socket.close(3000, "no need");
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(socket.readyState).toBe(2);
      const seen = told(socket);
      await settle();
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
    it("fails its sockets in the order they were made, each told once", async () => {
      const p = pageAt(undefined, false);
      const seen: string[] = [];
      for (const name of ["a", "b", "c"]) {
        const socket = new p.WebSocket("/" + name);
        for (const type of ["error", "close"]) socket.addEventListener(type, () => seen.push(`${name} ${type}`));
      }
      await settle();
      expect(seen).toEqual(["a error", "a close", "b error", "b close", "c error", "c close"]);
    });
    it("fails a socket all the same when the page went away before its loop turned", async () => {
      const p = pageAt(undefined, false);
      const socket = new p.WebSocket("/ws");
      const seen = told(socket);
      expect(kept(p)).toEqual([]);
      expect(socket.readyState).toBe(0);
      await settle();
      expect(seen).toEqual(["error (state 3)", 'close 1006 "" false (state 3)']);
    });
  });

  describe("when the page goes away, and what is kept until then", () => {
    it("says goodbye with 1000 for every socket that is open or connecting, and lets go of its port", async () => {
      const p = pageAt();
      const connecting = socketOf(p, "/connecting");
      const open = await openOf(p, "/open");
      const closing = await openOf(p, "/closing");
      const heardOf = [connecting, open, closing].map((s) => heard(s.port));
      const gone = [connecting, open, closing].map((s) => new Promise((resolve) => s.port.addEventListener("close", resolve)));
      closing.socket.close(3000, "its own goodbye");
      await heardOf[2]!.until(1);
      p.listeners.get("pagehide")!({} as never);
      await Promise.all(gone);
      expect(heardOf.map((h) => h.got)).toEqual([[{ type: "close", code: 1000, reason: "" }], [{ type: "close", code: 1000, reason: "" }], [{ type: "close", code: 3000, reason: "its own goodbye" }]]);
      for (const h of heardOf) for (const m of h.got) expect(checkSocketUp(m)).not.toBeNull();
      // A second leaving finds nothing to do.
      expect(kept(p)).toEqual([]);
    });
    it("says goodbye with 1000 for a socket whose own goodbye still waits for a Blob to be read, and sends nothing of what waits", async () => {
      const p = pageAt();
      const { socket, port } = await openOf(p);
      const got = heard(port);
      const gone = new Promise((resolve) => port.addEventListener("close", resolve));
      let read!: (bytes: ArrayBuffer) => void;
      const slow = Object.assign(new Blob(["slow"]), { arrayBuffer: () => new Promise<ArrayBuffer>((resolve) => (read = resolve)) });
      socket.send(slow);
      socket.send("behind the blob");
      socket.close(3000, "its own goodbye");
      await settle();
      expect(got.got).toEqual([]);
      // What a browser sends of such a socket when its page goes away, a page cannot know. Here the editor's side is
      // told a goodbye, so that it lets the socket go, and the Blob that was not read in time is not sent.
      expect(thrown(() => p.listeners.get("pagehide")!({} as never))).toBeNull();
      await gone;
      expect(got.got).toEqual([{ type: "close", code: 1000, reason: "" }]);
      expect(checkSocketUp(got.got[0])).not.toBeNull();
      // The Blob read at last changes nothing, and nothing is thrown.
      read(enc("slow").buffer as ArrayBuffer);
      await settle();
      expect([got.got.length, socket.readyState]).toEqual([1, 2]);
      expect(kept(p)).toEqual([]);
    });
    it("does not tell the page: its sockets say what they said, and a page that is kept and shown again has sockets that go nowhere", async () => {
      const p = pageAt();
      const { socket } = await openOf(p);
      const seen = told(socket);
      // A page put aside for the back and forward buttons is told pagehide with `persisted`, and may be shown again.
      p.listeners.get("pagehide")!({ persisted: true } as never);
      await settle();
      expect([seen, socket.readyState]).toEqual([[], 1]);
      expect(thrown(() => socket.send("into nothing"))).toBeNull();
    });
    it("keeps a socket only while it is not closed, however it ends", async () => {
      const p = pageAt();
      // Ended by the editor: a goodbye, a failure to open, a drop.
      for (const said of [{ type: "close", code: 1000, reason: "", clean: true }, { type: "close", code: 1006, reason: "", clean: false }]) {
        for (const opened of [true, false]) {
          const { socket, port } = opened ? await openOf(p) : socketOf(p);
          expect(kept(pageAt())).toEqual([]);
          port.postMessage(said);
          await once(socket, "close");
        }
      }
      // Ended by the page, and answered.
      const closed = await openOf(p);
      closed.socket.close();
      closed.port.postMessage({ type: "close", code: 1000, reason: "", clean: true });
      await once(closed.socket, "close");
      expect(kept(p)).toEqual([]);
      // Those that are not over are kept, each once, in the order they were made.
      const connecting = socketOf(p).socket;
      const open = (await openOf(p)).socket;
      const closing = (await openOf(p)).socket;
      closing.close();
      expect(kept(p)).toEqual([connecting, open, closing]);
    });
    it("has no bound of its own on the sockets of a page: the editor has one", () => {
      const p = pageAt();
      const sockets = Array.from({ length: 100 }, (_, i) => socketOf(p, `/s${i}`));
      expect(p.posted.length).toBe(100);
      expect(new Set(sockets.map((s) => s.port)).size).toBe(100);
      expect(kept(p).length).toBe(100);
    });
  });

  describe("the console, as far as a page can tell", () => {
    it("prints as before: the same arguments to the same console, and what it gave back", () => {
      const p = pageAt();
      const object = { a: 1 };
      for (const level of ["log", "info", "warn", "error"]) {
        const self = { own: level };
        expect(p.win.console[level]!.call(self, "text", object, 5)).toBe(`printed by ${level}`);
        const last = p.printed.at(-1)!;
        expect([last.level, last.self, last.parts.length]).toEqual([level, self, 3]);
        expect(last.parts[1]).toBe(object);
        expect(p.win.console[level]!()).toBe(`printed by ${level}`);
        expect(p.printed.at(-1)!.parts).toEqual([]);
      }
      expect(p.win.__previewLog.map((e) => e.level)).toEqual(["log", "log", "log", "log", "warn", "warn", "error", "error"]);
    });
    it("leaves the rest of the console as it was", () => {
      const untouched = pageAt();
      const debug = untouched.win.console.debug;
      expect(untouched.win.console.debug!("x")).toBe("printed by debug");
      expect(untouched.win.console.debug).toBe(debug);
      expect(untouched.win.__previewLog).toEqual([]);
    });
    it("never throws into the page for what it cannot show, and still prints it", () => {
      const p = pageAt();
      const hostile: unknown[] = [
        { toJSON: () => { throw new Error("no"); }, toString: () => { throw new Error("no"); } },
        { get a(): never { throw new Error("no"); } },
        new Proxy({}, { get: () => { throw new Error("no"); }, ownKeys: () => { throw new Error("no"); }, getPrototypeOf: () => { throw new Error("no"); } }),
        Object.create(null),
        Symbol("sym"),
        10n,
        { big: 10n },
        (() => {
          const loop: Record<string, unknown> = {};
          loop.self = loop;
          return loop;
        })(),
        Object.defineProperty(new Error("with a stack that throws"), "stack", { get: () => { throw new Error("no"); } }),
        undefined,
        () => 1,
        new (class {
          toString(): number {
            return 5;
          }
        })(),
      ];
      for (const value of hostile) {
        expect(thrown(() => p.win.console.log("before", value, "after")), String(typeof value)).toBeNull();
        expect(p.printed.at(-1)!.parts[1]).toBe(value);
      }
      expect(p.printed.length).toBe(hostile.length);
      expect(p.win.__previewLog.length).toBe(hostile.length);
      for (const entry of p.win.__previewLog) expect(typeof entry.text).toBe("string");
    });
    it("keeps at most a hundred messages of at most five hundred letters each, whatever is printed", () => {
      const p = pageAt();
      for (let i = 0; i < 250; i++) p.win.console.warn("x".repeat(5000), i);
      p.win.console.error("y".repeat(499), "z".repeat(10));
      expect(p.win.__previewLog.length).toBe(100);
      expect(p.win.__previewLog.every((e) => e.text.length <= 500)).toBe(true);
      expect(p.win.__previewLog.at(-1)).toEqual({ level: "error", text: `${"y".repeat(499)} ` });
      expect(p.printed.length).toBe(251);
    });
  });
});
