import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PreviewHost, serveSocket, type BoxConnect } from "../src/preview/host";
import { MAX_SOCKETS, MAX_SOCKET_MESSAGE, type SocketDown } from "../src/preview/protocol";
import type { ByteDuplex } from "../src/preview/websocket";
import { connectLocal, editorFor, page, PAGE_FORMS, RELEASED_FILE, RELEASED_FORM, type PageForm } from "./support/page-forms";
// @ts-expect-error a plain script, with no types
import { scenarios as untyped, watch as untypedWatch } from "./support/ws-scenarios.mjs";
// @ts-expect-error a plain script, with no types
import { deadPort, wsServer } from "./support/ws-server.mjs";

// The page's WebSocket from end to end, against a real WebSocket server, and
// held against a WebSocket that is not ours (docs/ws-shim-proof.md):
//
//   the page's script (in a stand-in window, in both its forms)
//     -> its MessagePort -> the editor's serveSocket -> runWebSocket
//     -> a connection of this machine -> a WebSocket server on localhost
//
// Every scenario of support/ws-scenarios.mjs is run twice against the same
// server: on the preview's WebSocket, and on Node's own. What the page saw
// (the events in order with their fields, the socket's state at each, what
// was thrown) must be the same.
//
// What is made equal before the two are compared, and why:
//
//  1. Node's own WebSocket tells a failure with an ErrorEvent, a browser
//     with a plain Event (the standard's "fire an event named error"): the
//     class is told as Event. Nothing else of the trace is touched.
//  2. Where Node's own WebSocket does not do as a browser's, the scenario
//     says what a browser's gives (`inNode.own`), and that is compared with
//     in place of Node's. The check in a browser (npm run check:ws) holds
//     each of those against Chrome's own WebSocket at every run.
//  3. The addresses are the server's own (ws://localhost:<port>/…) for
//     both, so `url` and a message's `origin` need nothing done to them.
//     (A page's address relative to itself is the preview's: that is held
//     in preview-ws-shim.test.ts, and in the check in a browser.)
//  4. `extensions` is "" on both: the server offers none. (A browser asks
//     for compression and the editor's client does not; a server that
//     gives it would show there. No page-visible difference follows.)
//
// Not made equal, but named: `bufferedAmount`, `isTrusted`, the bounds of
// the editor, and when a promise's continuation runs. Those scenarios are
// marked "differs", and each side is held as it is.
//
// A scenario marked "fault" is a known fault: its test is expected to fail,
// and fails the run when the fault is put right, so that it is taken off
// the list. SHOW_FAULTS=1 runs them as ordinary tests, to see each one.

interface Scenario {
  name: string;
  expect: "same" | "fault" | "differs";
  why?: string;
  racy?: boolean;
  inNode?: { why: string; own: unknown };
  preview?: unknown;
  run(env: { WebSocket: unknown; at(path: string): string; nowhere: string }): Promise<unknown>;
}
const scenarios = untyped as Scenario[];
/** One line of a trace: an event the page was told, or a note of the scenario's own. */
interface Told {
  event?: string;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}
const watch = untypedWatch as (socket: WebSocket) => { socket: WebSocket; trace: Told[]; opened(): Promise<boolean>; done(): Promise<Told[]> };
const scenario = (name: string) => scenarios.find((s) => s.name.startsWith(name))!;

/** A known fault: expected to fail. */
const fault = process.env.SHOW_FAULTS ? it : it.fails;
// Node has a WebSocket of its own from 22, and CloseEvent as a global from 23: below that there is nothing to compare with.
const canCompare = typeof WebSocket === "function" && typeof CloseEvent === "function";

let server: { port: number; asked: { path: string }[]; live(origin?: string): string[]; ended: { path: string; goodbye: unknown }[]; close(): Promise<void> };
let dead = 0;
beforeAll(async () => {
  server = await wsServer();
  dead = await deadPort();
});
afterAll(() => server.close());

/** The sockets open at the server that the editor made for a page (Node's own WebSocket leaves some of its own open, and those are not ours to count). */
const left = () => server.live(`http://localhost:${server.port}`);
const at = (path: string) => `ws://localhost:${server.port}${path}`;
const filled = (trace: unknown) => JSON.parse(JSON.stringify(trace).replaceAll("PORT", String(server.port))) as unknown;
/** What a scenario gives on this WebSocket. */
const run = (s: Scenario, WS: unknown) => s.run({ WebSocket: WS, at, nowhere: `ws://localhost:${dead}/` });

/** What Node's own WebSocket gives for a scenario. */
const own = new Map<string, Promise<unknown>>();
function nodes(s: Scenario): Promise<unknown> {
  // (1) above: the class of the error event.
  if (!own.has(s.name)) own.set(s.name, run(s, WebSocket).then((trace) => JSON.parse(JSON.stringify(trace).replaceAll('"class":"ErrorEvent"', '"class":"Event"').replaceAll("[object ErrorEvent]", "[object Event]")) as unknown));
  return own.get(s.name)!;
}
/** What a browser's own WebSocket gives for a scenario: Node's own, or what the scenario says where Node's is not the measure. */
const browsers = (s: Scenario): Promise<unknown> => (s.inNode ? Promise.resolve(filled(s.inNode.own)) : nodes(s));

describe.skipIf(!canCompare).each(PAGE_FORMS)("a page's WebSocket against a real server, beside the browser's own (%s)", (_form, form) => {
  let editor: ReturnType<typeof editorFor>;
  afterEach(() => editor?.close());
  /** The WebSocket of a page of the box, served by the editor's own code. */
  const previews = (order?: Parameters<typeof editorFor>[1], age?: Parameters<typeof editorFor>[2]) => {
    editor = editorFor(connectLocal, order, age);
    return page(form, { at: `https://preview.example/vm/${server.port}/`, controller: editor.controller, native: WebSocket }).WebSocket;
  };

  for (const s of scenarios) {
    if (s.racy) continue;
    if (s.expect === "same") it(s.name, async () => expect(await run(s, previews())).toEqual(await browsers(s)), 30_000);
    // A fault: what the page sees, what a browser does, and what it breaks are in the scenario's `why`, and in docs/ws-shim-proof.md.
    else if (s.expect === "fault") fault(`${s.name} (${s.why})`, async () => expect(await run(s, previews())).toEqual(await browsers(s)), 30_000);
    else {
      it(`${s.name}: not so (${s.why})`, async () => {
        const got = await run(s, previews());
        expect(got).toEqual(filled(s.preview));
        expect(got).not.toEqual(await browsers(s));
      }, 30_000);
    }
  }

  // close() while the socket is still connecting races with the connection itself: the editor's side may hear of
  // the goodbye before it has the connection, with the connection made and the server not yet asked or not yet
  // heard from, or when it has already said that the socket is open. Each order is made to happen, and the page
  // is told the same in each, by the script itself: an error and a close with 1006, as by a browser.
  describe("close() while connecting", () => {
    const hanging = scenario("send() while connecting throws");
    const answering = scenario("close() while connecting to a server that would have answered");
    const orders = ["goodbye first", "connection first", "open first"] as const;
    /** A socket to `path` that the page closes at once, and what the page was told of it by the time it is closed. */
    const givenUp = async (WS: unknown, path: string) => {
      const w = watch(new (WS as typeof WebSocket)(at(path)));
      w.socket.close();
      return (await w.done()).filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event));
    };
    const failed = ["error", 'close 1006 "" false'];

    it.each(orders)("is an error and 1006, as in a browser, to a server that would have answered and to one that never does (%s)", async (order) => {
      expect(await run(answering, previews(order))).toEqual(filled(answering.inNode!.own));
      // A server that never answers is never heard to open the socket: that order cannot be made.
      if (order !== "open first") expect(await run(hanging, previews(order))).toEqual(filled(hanging.inNode!.own));
    });
    // An older editor's side puts the goodbye aside, connects, says a proper goodbye and tells a clean close with
    // 1000, or tells nothing until the handshake's 10 s are over. The script of now has told the page by then, and
    // gives it nothing of that.
    it.each(orders)("is the same with an older editor's side, whatever that says then, and when (%s)", async (order) => {
      const WS = previews(order, "an older editor");
      for (const path of order === "open first" ? ["/echo"] : ["/echo", "/hang"]) {
        const w = watch(new WS(at(path)));
        const began = Date.now();
        w.socket.close();
        await w.done();
        expect(Date.now() - began).toBeLessThan(1000);
        await new Promise((r) => setTimeout(r, 100));
        expect(w.trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event)), path).toEqual(failed);
      }
      expect(await run(answering, WS)).toEqual(filled(answering.inNode!.own));
    });
    it("tells the page at once, also of a server that is slow to answer or never does", async () => {
      for (const order of ["goodbye first", "connection first"] as const) {
        for (const path of ["/hang", "/slow?ms=2000"]) {
          const began = Date.now();
          expect(await givenUp(previews(order), path), `${order}: ${path}`).toEqual(failed);
          expect(Date.now() - began, `${order}: ${path}`).toBeLessThan(1000);
        }
      }
    });
    it("lets the attempt go at once: the editor's side keeps nothing of it, and nothing stays open at the server", async () => {
      for (const order of ["goodbye first", "connection first"] as const) {
        for (const path of ["/hang", "/slow?ms=2000", "/echo"]) {
          const WS = previews(order);
          await givenUp(WS, path);
          await vi.waitFor(() => expect(editor.live.size, `${order}: ${path}`).toBe(0), 1000);
        }
      }
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    });
    it("asks nothing of the server when the editor hears of the goodbye before it has the connection", async () => {
      expect(await givenUp(previews("goodbye first"), "/echo?never=asked")).toEqual(failed);
      await new Promise((r) => setTimeout(r, 50));
      expect(server.asked.some((a) => a.path === "/echo?never=asked")).toBe(false);
    });
    // By then the connection is a WebSocket, and to the editor's side this is a goodbye like any other. The page
    // was told by the script that its socket failed, and is told nothing more.
    it("says goodbye to the server when the editor's side had already said that the socket is open, and tells the page nothing of it", async () => {
      const WS = previews("open first");
      const w = watch(new WS(at("/echo?given=up")));
      w.socket.close(3001, "changed my mind");
      await w.done();
      await vi.waitFor(() => expect(server.ended.find((e) => e.path === "/echo?given=up")).toEqual({ path: "/echo?given=up", goodbye: 3001 }));
      await new Promise((r) => setTimeout(r, 50));
      expect(w.trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event))).toEqual(failed);
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
      expect(editor.live.size).toBe(0);
    });
    it("leaves nothing open at the server in any order", async () => {
      for (const order of orders) await run(answering, previews(order));
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    });
  });

  // The script and the editor's code are not always of one version (src/preview/protocol.ts). A goodbye with no
  // code came later, and neither mix of old and new may fail a socket that closed cleanly before.
  describe("close() with no code, when the script and the editor's side are not of one version", () => {
    const bare = scenario("close() with no code is answered by the server in kind");
    const withCode = scenario("close(1000) is answered and told as clean");
    const told = scenario("the server is told no code by close() and by close(undefined)");
    /** What the server was told by each close() of the scenario `told`: it answers with that as its reason. */
    const asTold = (trace: unknown) => (trace as string[]).map((line) => line.replace(/^.*?: open, close 4000 "(.*)" true$/, "$1"));
    const said1000 = 'code 1000, reason ""';
    const alwaysACode = [said1000, said1000, said1000, said1000, said1000, 'code 3001, reason "why"'];
    /** What a page saw of close() when the server was told 1000: as of close(1000), but for the scenario's own note. */
    const asWith1000 = async (WS: unknown) => JSON.parse(JSON.stringify(await run(withCode, WS)).replace("after close(1000)", "after close()")) as unknown;
    const outline = (trace: Told[]) => trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} ${t.wasClean}` : t.event));

    it("tells the server no code when both are of now", async () => {
      expect(asTold(await run(told, previews()))).toEqual(["no code", "no code", "no code", said1000, said1000, 'code 3001, reason "why"']);
    });
    it("the script of now says 1000 to an older editor, and the page is told a clean close with 1000, as before", async () => {
      const WS = previews(undefined, "an older editor");
      expect(asTold(await run(told, WS))).toEqual(alwaysACode);
      expect(await run(bare, WS)).toEqual(await asWith1000(WS));
    });
    it("an older script says 1000 to the editor of now, and the page is told a clean close with 1000, as before", async () => {
      const WS = previews(undefined, "an older script");
      expect(asTold(await run(told, WS))).toEqual(alwaysACode);
      expect(await run(bare, WS)).toEqual(await asWith1000(WS));
    });
    it("either mix does everything else as when both are of now", async () => {
      const names = [withCode.name, "close() with a code and a reason of the page's own", "close() with a reason and no code", "close() with no code, answered by the server with a code of its own", "text of every length form", "the server's goodbye with no code"];
      const now = previews();
      for (const age of ["an older editor", "an older script"] as const) {
        const WS = previews(undefined, age);
        for (const name of names) {
          const s = scenario(name);
          expect(await run(s, WS), `${age}: ${s.name}`).toEqual(await run(s, now));
        }
      }
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    });
    // Why the script asks first. The older editor is stood in for (support/page-forms.ts): this holds that it
    // refuses what the one before refused.
    it("an older editor drops a socket that says goodbye with no code: the page would be told an error and 1006", async () => {
      editor = editorFor(connectLocal, undefined, "an older editor");
      const p = page(form, { at: `https://preview.example/vm/${server.port}/` });
      const w = watch(new p.WebSocket(at("/echo")));
      const { message, port } = p.posted.at(-1)!;
      // Between the page and the editor: every goodbye of the page is made one with no code.
      const between = new MessageChannel();
      port.onmessage = (e) => between.port1.postMessage((e.data as { type: string }).type === "close" ? { type: "close" } : e.data);
      between.port1.onmessage = (e) => port.postMessage(e.data);
      editor.controller.postMessage(message, [between.port2]);
      await w.opened();
      w.socket.close();
      expect(outline(await w.done())).toEqual(["open", "error", "close 1006 false"]);
      port.close();
      between.port1.close();
    });
  });

  // That a close has no error to tell came later too: the editor's side says it on the close itself, and a close
  // that says nothing of it means what it always meant. So either mix tells an error before every close that is not
  // clean, as both did before, and nothing else of a socket changes.
  describe("a connection that just ends, when the script and the editor's side are not of one version", () => {
    const outline = (trace: unknown) => (trace as Told[]).filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event));
    const ending = ["a connection the server ends with no goodbye", "a connection the server ends at a message", "a connection the server resets", "a connection the server ends in the middle of a frame", "a connection the server ends at the page's goodbye"];

    it("is told as a close with 1006 and no error when both are of now", async () => {
      for (const name of ending) expect(outline(await run(scenario(name), previews())), name).toEqual(["open", 'close 1006 "" false']);
    });
    it("is told as an error and a close with 1006 by the script of now with an older editor, as before", async () => {
      for (const name of ending) expect(outline(await run(scenario(name), previews(undefined, "an older editor"))), name).toEqual(["open", "error", 'close 1006 "" false']);
    });
    it("is told as an error and a close with 1006 by an older script with the editor of now, as before", async () => {
      for (const name of ending) expect(outline(await run(scenario(name), previews(undefined, "an older script"))), name).toEqual(["open", "error", 'close 1006 "" false']);
    });
    it("either mix tells a connection that failed, and a clean close, as when both are of now", async () => {
      const names = ["a server that answers 404", "a port on which nothing listens", "a frame from the server that breaks the protocol", "the server's goodbye is told with its code and reason", "close(1000) is answered and told as clean"];
      const now = previews();
      for (const age of ["an older editor", "an older script"] as const) {
        const WS = previews(undefined, age);
        for (const name of names) {
          const s = scenario(name);
          expect(await run(s, WS), `${age}: ${s.name}`).toEqual(await run(s, now));
        }
      }
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    });
  });

  // That a message sent just before close() is sent is the script's doing alone: it hands the message to the
  // editor's side and then the goodbye, and every editor's side has told the server both in the order it got them.
  describe("a message sent just before close(), when the editor's side is older than the script", () => {
    it("reaches the server, as when both are of now", async () => {
      for (const name of ["text sent just before close()", "several messages sent just before close()", "a thousand messages sent just before close()", "messages sent in the open handler, and close() after them there", "an answer sent in a message handler, and close() after it there"]) {
        const s = scenario(name);
        expect(await run(s, previews(undefined, "an older editor")), s.name).toEqual(await browsers(s));
      }
      await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    });
    it("is followed by a goodbye with 1000 where the page gave no code, and by the page's own where it gave one", async () => {
      const s = scenario("the goodbye that follows a message is told to the server after it");
      const now = (await run(s, previews())) as string[];
      expect(now.filter((line) => line.includes("no code")).length).toBe(2);
      expect(await run(s, previews(undefined, "an older editor"))).toEqual(now.map((line) => line.replace("no code", 'code 1000 ""')));
    });
  });

  it("ends every connection it made when its sockets are over", async () => {
    const WS = previews();
    for (const name of ["text of every length form", "a server that answers 404", "a frame from the server that breaks the protocol", "the server's goodbye with no code"]) await run(scenario(name), WS);
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    expect(editor.live.size).toBe(0);
  });
});

// A socket at an address that is not the box's: the browser itself connects, and the socket is the browser's own,
// made for the page's class. Here the browser's own is Node's. Every scenario is run on the page's WebSocket with
// such addresses and on Node's own against the same server, and the page must see exactly what Node's own gives,
// also where Node's is not a browser's: that is Node's, and the script is to add nothing to it and take nothing
// from it. The check in a browser does the same with Chrome's own.
describe.skipIf(!canCompare).each(PAGE_FORMS)("a page's WebSocket at an address that is not the box's, beside the browser's own (%s)", (_form, form) => {
  /**
   * Node's own WebSocket, to which the other site's name is this machine (a test has no names of its own to look
   * up), and which says the address it was asked for.
   */
  class Resolving extends WebSocket {
    readonly #asked: string;
    constructor(url: string, protocols?: string | string[]) {
      super(url.replace("//other.example:", "//localhost:"), protocols);
      this.#asked = url;
    }
    override get url(): string {
      return this.#asked;
    }
  }
  const asked: unknown[] = [];
  /**
   * The WebSocket of a page of the box, whose editor is never to be asked. A browser knows a socket of its own
   * whatever its prototype; Node's own knows one by its prototype (`instanceof`), and refuses one made for another
   * class. So Node's prototype is put behind the page's here, where nothing of it is reached: the page's has every
   * attribute and method by name.
   */
  const pages = () => {
    const WS = page(form, { at: `https://preview.example/vm/${server.port}/`, controller: { postMessage: (message) => void asked.push(message) }, native: Resolving }).WebSocket;
    Object.setPrototypeOf(WS.prototype, WebSocket.prototype);
    return WS;
  };
  /** What a scenario gives there, with the other site's name told as the server's own, so that the two can be compared. */
  const elsewhere = async (s: Scenario) => {
    const trace = await s.run({ WebSocket: pages(), at: (path) => `ws://other.example:${server.port}${path}`, nowhere: `ws://other.example:${dead}/` });
    return JSON.parse(JSON.stringify(trace).replaceAll("//other.example:", "//localhost:").replaceAll('"class":"ErrorEvent"', '"class":"Event"').replaceAll("[object ErrorEvent]", "[object Event]")) as unknown;
  };
  /** Two scenarios cannot be held against Node's own here. The check in a browser holds both against Chrome's. */
  const NOT_NODES = [
    // Node's own tells the error and the close inside close(), so the listeners this scenario adds after it wait for ever.
    "a socket closed while connecting is told from a task",
    // The script makes the address text before the browser's own sees the subprotocols, which is a browser's order;
    // Node's own goes through the subprotocols first. The scenario tells the order, and is the same in all else.
    "subprotocols are converted before they are judged",
  ];

  for (const s of scenarios) {
    if (NOT_NODES.some((name) => s.name.startsWith(name))) continue;
    it(s.name, async () => expect(await elsewhere(s)).toEqual(await nodes(s)), 30_000);
  }

  it("asks the editor for nothing", () => expect(asked).toEqual([]));
});

describe.skipIf(!canCompare)("the editor's side of a page's WebSocket", () => {
  let editor: ReturnType<typeof editorFor>;
  afterEach(() => {
    editor?.close();
    vi.useRealTimers();
  });

  // Seen in Chrome by hand, not by the check (it takes a minute): its own WebSocket waits 60 s, and then tells a close
  // with 1006 and no error.
  it("gives up a server that never answers the page's goodbye after 3 s, and tells a close with 1006 and no error (a browser tells the same, after a longer wait)", async () => {
    editor = editorFor();
    const socket = new (page(PAGE_FORMS[0]![1], { controller: editor.controller }).WebSocket)(at("/deaf"));
    const w = watch(socket);
    await w.opened();
    const began = Date.now();
    socket.close(1000);
    await w.done();
    expect(w.trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} ${t.wasClean}` : t.event))).toEqual(["open", "close 1006 false"]);
    expect(Date.now() - began).toBeGreaterThanOrEqual(2900);
    expect(Date.now() - began).toBeLessThan(8000);
  }, 10_000);

  /** A connection whose other end never says anything. */
  const silent = (): ByteDuplex => ({ readable: new ReadableStream<Uint8Array>(), writable: new WritableStream<Uint8Array>() });

  // A page that gives up on a server that is slow to answer is told at once, and its attempt is let go at once:
  // one that stayed until the handshake's own 10 s had passed would count against MAX_SOCKETS for as long, for a
  // page that tries again on a timer of its own.
  it("tells a page that closed while connecting at once, also when the goodbye came before the connection", async () => {
    vi.useFakeTimers();
    const down: SocketDown[] = [];
    let done = 0;
    let give!: (stream: ByteDuplex) => void;
    const served = serveSocket({ port: 3000, path: "/", protocols: [] }, () => new Promise<ByteDuplex>((r) => (give = r)), (m) => void down.push(m), () => done++);
    served.up({ type: "close", code: 1000, reason: "" });
    // Before the connection is there, and with no time gone by.
    expect([down, done]).toEqual([[{ type: "close", code: 1006, reason: "", clean: false }], 1]);
    give(silent());
    await vi.advanceTimersByTimeAsync(11000);
    expect([down.length, done]).toEqual([1, 1]);
  });
  it("tells such a page at once when the server has been asked and has not answered", async () => {
    vi.useFakeTimers();
    const down: SocketDown[] = [];
    let done = 0;
    const served = serveSocket({ port: 3000, path: "/", protocols: [] }, async () => silent(), (m) => void down.push(m), () => done++);
    await vi.advanceTimersByTimeAsync(1000);
    expect(down).toEqual([]);
    served.up({ type: "close", code: 1000, reason: "" });
    expect([down, done]).toEqual([[{ type: "close", code: 1006, reason: "", clean: false }], 1]);
    await vi.advanceTimersByTimeAsync(11000);
    expect([down.length, done]).toEqual([1, 1]);
  });

  it("takes a message of exactly the bound from a page, and none over it", async () => {
    editor = editorFor();
    const WS = page(PAGE_FORMS[0]![1], { controller: editor.controller }).WebSocket;
    const socket = new WS(at("/tally"));
    const w = watch(socket);
    await w.opened();
    socket.send(new Uint8Array(MAX_SOCKET_MESSAGE));
    await new Promise((r) => setTimeout(r, 0));
    socket.close(1000);
    await w.done();
    expect(w.trace.at(-1)).toMatchObject({ code: 4001, reason: `binary:${MAX_SOCKET_MESSAGE}`, wasClean: true });
  }, 30_000);
});

// A browser may hold the script of an earlier release (the preview's service worker keeps it for when there is no
// network) while the editor's side is of now. This is that script itself, not a stand-in: the file of release
// v0.1.1 as it was served, with the editor's serveSocket and runWebSocket of now and a real server. It has the
// faults that were put right since, so the suite is not run against it: only that what it did then, it still does, but for
// a socket its page closes while connecting, which it is now told as a browser tells it.
describe.skipIf(!canCompare)("a page that still has the script of the first release that could be used (v0.1.1) is served by the editor of now as it was then", () => {
  let editor: ReturnType<typeof editorFor>;
  afterEach(() => editor?.close());
  const released = (order?: Parameters<typeof editorFor>[1]) => {
    editor = editorFor(connectLocal, order);
    return page(RELEASED_FORM, { at: `https://preview.example/vm/${server.port}/`, controller: editor.controller, native: WebSocket });
  };
  const outline = (trace: Told[]) => trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event === "message" ? `message ${(t as { data?: unknown }).data}` : t.event));
  /** What the server was told as the goodbye of the socket that asked for `path`. */
  const goodbye = async (path: string) => (await vi.waitFor(() => server.ended.find((e) => e.path === path) ?? Promise.reject(new Error("not over yet")))).goodbye;

  it("is the file of that release, as it was: nothing below its first line has changed", () => {
    const file = readFileSync(RELEASED_FILE, "utf8");
    const body = file.slice(file.indexOf("\n") + 1);
    expect(file.split("\n")[0]).toMatch(/^\/\/ .*v0\.1\.1.*Never edited/);
    expect(createHash("sha256").update(body).digest("hex")).toBe("36b3daa0d877416571504ada8df0b53642ded2d670a7d7c86526505b5d93f878");
    // It is that script and not the one of now: it knows nothing of what came later.
    expect(body).not.toMatch(/features|close-no-code|error !== false/);
  });
  it("connects, and has the subprotocol the server chose", async () => {
    const socket = new (released().WebSocket)(at("/protocol?pick=chat"), ["chat", "other"]);
    const w = watch(socket) as ReturnType<typeof watch> & { messages(n: number): Promise<boolean> };
    expect(await w.opened()).toBe(true);
    expect([socket.readyState, socket.protocol, socket.url]).toEqual([1, "chat", at("/protocol?pick=chat")]);
    await w.messages(1);
    socket.close(1000);
    expect(outline(await w.done())).toEqual(["open", "message offered:chat, other", 'close 1000 "" true']);
  });
  it("sends and hears text and bytes", async () => {
    const socket = new (released().WebSocket)(at("/echo"));
    const w = watch(socket) as ReturnType<typeof watch> & { messages(n: number): Promise<boolean> };
    await w.opened();
    socket.send("text \u2603");
    socket.send(new Uint8Array([1, 2, 3]));
    await w.messages(2);
    socket.binaryType = "arraybuffer";
    socket.send(new Uint8Array([4, 5]).buffer);
    socket.send(new Blob(["blob"]));
    await w.messages(4);
    socket.close(1000);
    const trace = await w.done();
    expect(outline(trace)).toEqual(["open", "message text \u2603", expect.stringMatching(/^message Blob of 3 bytes #/), expect.stringMatching(/^message ArrayBuffer of 2 bytes #/), expect.stringMatching(/^message ArrayBuffer of 4 bytes #/), 'close 1000 "" true']);
  });
  it("closes with a code and a reason, which reach the server and come back", async () => {
    const socket = new (released().WebSocket)(at("/echo?released=code"));
    const w = watch(socket);
    await w.opened();
    socket.close(3001, "why");
    expect(outline(await w.done())).toEqual(["open", 'close 3001 "why" true']);
    expect(await goodbye("/echo?released=code")).toBe(3001);
  });
  it("closes with no code, and the server and the page are told 1000, as that release did", async () => {
    const socket = new (released().WebSocket)(at("/told?released=bare"));
    const w = watch(socket);
    await w.opened();
    socket.close();
    // The server answers with what it was told.
    expect(outline(await w.done())).toEqual(["open", 'close 4000 "code 1000, reason \"\"" true']);
    expect(await goodbye("/told?released=bare")).toBe(1000);
    const echoed = new (released().WebSocket)(at("/echo?released=bare"));
    const w2 = watch(echoed);
    await w2.opened();
    echoed.close();
    expect(outline(await w2.done())).toEqual(["open", 'close 1000 "" true']);
  });
  it("is told of a server's goodbye, with its code and reason, and with none", async () => {
    const WS = released().WebSocket;
    expect(outline(await watch(new WS(at("/close?code=4001&reason=bye"))).done())).toEqual(["open", 'close 4001 "bye" true']);
    expect(outline(await watch(new WS(at("/close"))).done())).toEqual(["open", 'close 1005 "" true']);
  });
  it("is told of a connection that just ends with an error and a close with 1006, as that release did", async () => {
    const WS = released().WebSocket;
    for (const path of ["/drop", "/drop?how=reset", "/drop?at=frame"]) expect(outline(await watch(new WS(at(path))).done()), path).toEqual(["open", "error", 'close 1006 "" false']);
    const closing = watch(new WS(at("/drop?after=close")));
    await closing.opened();
    closing.socket.close(1000);
    expect(outline(await closing.done())).toEqual(["open", "error", 'close 1006 "" false']);
  });
  it("is told of a connection that failed with an error and a close with 1006", async () => {
    const WS = released().WebSocket;
    expect(outline(await watch(new WS(at("/404"))).done())).toEqual(["error", 'close 1006 "" false']);
    expect(outline(await watch(new WS(`ws://localhost:${dead}/`)).done())).toEqual(["error", 'close 1006 "" false']);
    expect(outline(await watch(new WS(at("/bad?frame=reserved"))).done())).toEqual(["open", "error", 'close 1006 "" false']);
  });
  // That release waits to be told by the editor's side, which then said a proper goodbye and told a clean close
  // with 1000, or nothing for as long as the server did not answer. The editor's side of now lets the attempt go
  // and tells it at once that the socket failed: the page is told what a browser tells.
  it("is told an error and a close with 1006, at once, when the page closes a socket that is still connecting: not as that release did, and as a browser does", async () => {
    for (const order of ["goodbye first", "connection first"] as const) {
      // A server that answers at once has opened the socket by the time the editor's side has the connection: below.
      for (const path of order === "goodbye first" ? ["/echo", "/hang", "/slow?ms=2000"] : ["/hang", "/slow?ms=2000"]) {
        const socket = new (released(order).WebSocket)(at(path));
        const w = watch(socket);
        const began = Date.now();
        socket.close();
        expect(socket.readyState).toBe(2);
        expect(outline(await w.done()), `${order}: ${path}`).toEqual(["error", 'close 1006 "" false']);
        expect(Date.now() - began, `${order}: ${path}`).toBeLessThan(1000);
        expect(editor.live.size).toBe(0);
      }
    }
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  });
  it("is told a clean close with 1000, as that release was, when the editor's side had already said that the socket is open", async () => {
    const socket = new (released("open first").WebSocket)(at("/echo?released=opened"));
    const w = watch(socket);
    socket.close();
    expect(outline(await w.done())).toEqual(['close 1000 "" true']);
    expect(await goodbye("/echo?released=opened")).toBe(1000);
  });
  // The script of that release hands a message over a moment after send(), and only if the socket is still open
  // then. The editor's side cannot put that right for it: it is never given the message.
  it("drops a message its page sends just before close(), as that release did, and sends one that was sent a moment before", async () => {
    const WS = released().WebSocket;
    const lost = watch(new WS(at("/tally")));
    await lost.opened();
    lost.socket.send("last words");
    lost.socket.close(1000);
    expect(outline(await lost.done())).toEqual(["open", 'close 4000 "" true']);
    const kept = watch(new WS(at("/tally")));
    await kept.opened();
    kept.socket.send("last words");
    await new Promise((r) => setTimeout(r, 0));
    kept.socket.close(1000);
    expect(outline(await kept.done())).toEqual(["open", 'close 4001 "text:last words" true']);
  });
  it("leaves nothing open at the server", async () => {
    const WS = released().WebSocket;
    const w = watch(new WS(at("/echo")));
    await w.opened();
    w.socket.close(1000);
    await w.done();
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
    expect(editor.live.size).toBe(0);
  });
});

/**
 * The editor's PreviewHost outside a browser: it uses the page's `document`
 * and `window` only to make its frame and to hear the bridge page say it is
 * ready, so stand-ins for those are enough. `controller` does what the
 * preview's service worker and bridge page do with a page's socket: pass it
 * on to the editor, with its port.
 */
function previewHost(connect: BoxConnect) {
  const listeners: ((event: object) => void)[] = [];
  let bridge!: MessagePort;
  const contentWindow = { postMessage: (_message: unknown, _origin: string, ports: MessagePort[]) => void (bridge = ports[0]!) };
  vi.stubGlobal("document", { createElement: () => ({ setAttribute() {}, remove() {}, contentWindow }) });
  vi.stubGlobal("window", { addEventListener: (_type: string, listener: (event: object) => void) => void listeners.push(listener), removeEventListener() {} });
  vi.stubGlobal("location", { origin: "https://editor.example" });
  const host = new PreviewHost({ origin: "https://preview.example", fetch: () => null, connect: () => connect });
  listeners[0]!({ origin: "https://preview.example", source: contentWindow, data: { type: "preview:ready" } });
  return {
    host,
    controller: { postMessage: (message: unknown, transfer: MessagePort[]) => bridge.postMessage({ type: "socket", socket: (message as { socket: unknown }).socket }, transfer) },
    close() {
      host.dispose();
      bridge.close();
    },
  };
}

describe.skipIf(!canCompare).each(PAGE_FORMS)("a page's WebSocket by way of the editor's PreviewHost (%s)", (_form, form: PageForm) => {
  let preview: ReturnType<typeof previewHost>;
  afterEach(() => {
    preview?.close();
    vi.unstubAllGlobals();
  });
  const pageOf = () => {
    preview = previewHost(connectLocal);
    return page(form, { at: `https://preview.example/vm/${server.port}/`, controller: preview.controller, native: WebSocket });
  };
  const outline = (trace: Told[]) => trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} ${t.wasClean}` : t.event));

  it("does as the browser's own, as by serveSocket alone", async () => {
    const WS = pageOf().WebSocket;
    for (const name of ["every kind of data a page can send", "the server's goodbye is told with its code and reason", "a port on which nothing listens", "close() with a code and a reason of the page's own", "many messages from the page at once"]) {
      const s = scenario(name);
      expect(await run(s, WS), s.name).toEqual(await browsers(s));
    }
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  });

  it(`serves ${MAX_SOCKETS} sockets at once and no more: one more is told an error and a close with 1006, until another has closed (a browser has no such bound)`, async () => {
    const WS = pageOf().WebSocket;
    const sockets = Array.from({ length: MAX_SOCKETS + 1 }, () => watch(new WS(at("/echo"))));
    const opened = await Promise.all(sockets.map((w) => w.opened()));
    expect(opened.filter(Boolean).length).toBe(MAX_SOCKETS);
    // Which one is refused is not said: the sockets reach the editor in the order they were made, so it is the last.
    expect(opened.indexOf(false)).toBe(MAX_SOCKETS);
    expect(outline(await sockets[MAX_SOCKETS]!.done())).toEqual(["error", "close 1006 false"]);
    expect(left().length).toBe(MAX_SOCKETS);
    // With one closed there is room for one more.
    sockets[0]!.socket.close(1000);
    await sockets[0]!.done();
    const again = watch(new WS(at("/echo")));
    expect(await again.opened()).toBe(true);
    // And a page's own WebSocket to another site is the browser's, and does not count.
    for (const w of [...sockets.slice(1, MAX_SOCKETS), again]) w.socket.close(1000);
    await Promise.all([...sockets.slice(1, MAX_SOCKETS), again].map((w) => w.done()));
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  });

  it(`gives the place of a socket closed while connecting back at once: after a hundred of them, ${MAX_SOCKETS} more open at once`, async () => {
    const WS = pageOf().WebSocket;
    const hundred = scenario("a hundred sockets closed while connecting");
    expect(await run(hundred, WS)).toEqual(await browsers(hundred));
    // And with no time between: each is made, closed and told, and the next is made at once, as by a page that tries again.
    for (let i = 0; i < 100; i++) {
      const w = watch(new WS(at(i % 2 ? "/hang" : "/slow?ms=3000")));
      w.socket.close();
      expect(outline(await w.done())).toEqual(["error", "close 1006 false"]);
    }
    await new Promise((r) => setTimeout(r, 50));
    const sockets = Array.from({ length: MAX_SOCKETS }, () => watch(new WS(at("/echo"))));
    expect((await Promise.all(sockets.map((w) => w.opened()))).filter(Boolean).length).toBe(MAX_SOCKETS);
    for (const w of sockets) w.socket.close(1000);
    await Promise.all(sockets.map((w) => w.done()));
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  }, 30_000);

  it("says goodbye to the server for a page that goes away, with 1000 (a browser says 1001)", async () => {
    const p = pageOf();
    const w = watch(new p.WebSocket(at("/echo?gone")));
    await w.opened();
    p.listeners.get("pagehide")!({} as never);
    await vi.waitFor(() => expect(server.ended.find((e) => e.path === "/echo?gone")).toEqual({ path: "/echo?gone", goodbye: 1000 }));
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  });

  it("ends a page's sockets when the editor lets the preview go, and the page is told an error and 1006", async () => {
    const p = pageOf();
    const w = watch(new p.WebSocket(at("/echo")));
    await w.opened();
    preview.host.dispose();
    expect(outline(await w.done())).toEqual(["open", "error", "close 1006 false"]);
    await vi.waitFor(() => expect(left()).toEqual([]), 5000);
  });
});
