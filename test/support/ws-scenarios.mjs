// What a page does with a WebSocket, and what it sees: the scenarios of the
// proof of the page's WebSocket (docs/ws-shim-proof.md). Each is run twice
// against the same server (ws-server.mjs), once on the browser's own
// WebSocket and once on the preview's, and gives a trace: the events in
// order with their fields, the socket's state at each, what was thrown. The
// two traces are then compared.
//
// This file is run in Node (test/preview-ws-end-to-end.test.ts) and, as it
// is, in a page in Chrome (scripts/ws-shim-check.mjs): it imports nothing
// and uses only what both have.

/** A short mark of some bytes: their number and a sum that changes with any of them and with their order. */
function mark(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return `${bytes.length} bytes #${h.toString(16)}`;
}
/** Bytes that tell their place (as the server's `pattern`). */
export function pattern(n) {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >>> 8)) & 0xff;
  return out;
}
/** Text of exactly `n` bytes that tells its place. */
const text = (n) => {
  let s = "";
  while (s.length < n) s += `${s.length}.`;
  return s.slice(0, n);
};
const short = (s) => (s.length <= 40 ? s : `text of ${s.length} #${mark(new TextEncoder().encode(s)).split("#")[1]}`);

/** What a call did: "ok", or what it threw, by class and name (the words differ from browser to browser). */
export function tried(fn) {
  try {
    fn();
    return "ok";
  } catch (e) {
    return `${e?.constructor?.name}: ${e?.name}`;
  }
}

/** Follows a socket: everything the page is told, in order. */
export function watch(socket) {
  const trace = [];
  const reading = [];
  let waiters = [];
  const add = (entry) => {
    trace.push(entry);
    for (const w of waiters.splice(0)) w();
  };
  const told = (e) => ({ event: e.type, class: e.constructor.name, state: socket.readyState, on: e.target === socket && e.currentTarget === socket ? "the socket" : "something else" });
  socket.addEventListener("open", (e) => add({ ...told(e), protocol: socket.protocol, extensions: socket.extensions }));
  socket.addEventListener("error", (e) => add(told(e)));
  socket.addEventListener("close", (e) => add({ ...told(e), code: e.code, reason: e.reason, wasClean: e.wasClean }));
  socket.addEventListener("message", (e) => {
    const entry = { ...told(e), origin: e.origin, data: null };
    if (typeof e.data === "string") entry.data = short(e.data);
    else if (e.data instanceof ArrayBuffer) entry.data = `ArrayBuffer of ${mark(new Uint8Array(e.data))}`;
    else if (e.data instanceof Blob) reading.push(e.data.arrayBuffer().then((b) => void (entry.data = `Blob of ${mark(new Uint8Array(b))}`)));
    else entry.data = `a ${typeof e.data}`;
    add(entry);
  });
  const count = (type) => trace.filter((t) => t.event === type).length;
  const w = {
    socket,
    trace,
    /** Something the scenario itself saw, put in its place among the events. */
    note: (what) => add({ note: what }),
    /** Waits until `enough()` holds, looking again at every event; gives up when the socket has closed. */
    async until(enough) {
      while (!enough() && !count("close")) await new Promise((r) => waiters.push(r));
      return enough();
    },
    opened: () => w.until(() => count("open") > 0),
    messages: (n) => w.until(() => count("message") >= n),
    closed: async () => {
      while (!count("close")) await new Promise((r) => waiters.push(r));
    },
    /** The trace, once the socket has closed and every Blob was read. */
    async done() {
      await w.closed();
      await Promise.all(reading);
      waiters = [];
      return trace;
    },
  };
  return w;
}

/** Opens a socket, lets `use` work with it once it is open, and gives the trace when it has closed. */
export async function session(env, path, use, protocols) {
  const socket = protocols === undefined ? new env.WebSocket(env.at(path)) : new env.WebSocket(env.at(path), protocols);
  const w = watch(socket);
  w.note(`made: state ${socket.readyState}, binaryType ${socket.binaryType}, protocol "${socket.protocol}", extensions "${socket.extensions}", url ${socket.url}`);
  if (await w.opened()) await use?.(socket, w);
  return w.done();
}

/** A line of the server's answer that names a subprotocol with exactly `text` after its colon (the server's `say`). */
const say = (text) => `say=${encodeURIComponent(text)}`;

/**
 * What a page is told for each of several answers to the subprotocols it offered. A case is its name, the query
 * that makes the server answer so, and what the page offers. Each gives a line: the events, with the socket's
 * subprotocol at `open`.
 */
async function choices(env, cases) {
  const out = [];
  for (const [name, query, protocols] of cases) {
    let had = "";
    const trace = await session(env, `/protocol${query}`, (socket) => ((had = ` "${socket.protocol}"`), socket.close(1000)), protocols);
    out.push(`${name}: ${trace.filter((t) => t.event && t.event !== "message").map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event === "open" ? `open${had}` : t.event)).join(", ")}`);
  }
  return out;
}

const SIZES = [0, 1, 125, 126, 65535, 65536, 1024 * 1024];

/**
 * What the server's /sum answers a goodbye with, for `messages` (text, or bytes as a Uint8Array) and the goodbye
 * `told`: their number, and a sum that changes with any byte of any of them, with their kinds and with their order.
 */
function summed(messages, told) {
  let h = 0x811c9dc5;
  const add = (byte) => void (h = Math.imul(h ^ byte, 0x01000193) >>> 0);
  for (const m of messages) {
    const bytes = typeof m === "string" ? new TextEncoder().encode(m) : m;
    add(typeof m === "string" ? 116 : 98);
    for (const byte of [bytes.length & 0xff, (bytes.length >>> 8) & 0xff, (bytes.length >>> 16) & 0xff, bytes.length >>> 24]) add(byte);
    for (let i = 0; i < bytes.length; i++) add(bytes[i]);
  }
  return `${messages.length} #${h.toString(16)}, ${told}`;
}

/** The thousand messages of the scenario that sends a thousand with Blobs among them: every seventh a Blob, every fifth of the others bytes. */
const thousand = (i) => (i % 7 === 6 ? { blob: `b${i}` } : i % 5 === 4 ? new Uint8Array([i & 0xff, i >>> 8]) : `m${i}`);


/** A turn of the page's loop: every listener of an event that has come has been called by then. */
const turn = () => new Promise((r) => setTimeout(r, 0));

/**
 * An open socket, for what a page does with its handlers and listeners. `use` is given the socket, a way to have
 * one message delivered that gives who was called for it, in order, and the list they are to put themselves in.
 * What `use` gives back is the scenario's.
 */
export async function delivering(env, use) {
  const socket = new env.WebSocket(env.at("/echo"));
  const w = watch(socket);
  const order = [];
  let out = null;
  if (await w.opened()) {
    let n = 0;
    const deliver = async () => {
      order.length = 0;
      socket.send("x");
      await w.messages(++n);
      await turn();
      return order.join(", ") || "nobody";
    };
    out = await use(socket, deliver, order);
    socket.close(1000);
  }
  await w.done();
  return out;
}

// The parts of a trace, for the scenarios below that say what a browser's own WebSocket gives (`inNode`).
const made = (path) => ({ note: `made: state 0, binaryType blob, protocol "", extensions "", url ws://localhost:PORT${path}` });
const opened = { event: "open", class: "Event", state: 1, on: "the socket", protocol: "", extensions: "" };
const failed = { event: "error", class: "Event", state: 3, on: "the socket" };
const closed = (code, reason, wasClean) => ({ event: "close", class: "CloseEvent", state: 3, on: "the socket", code, reason, wasClean });
const message = (data) => ({ event: "message", class: "MessageEvent", state: 1, on: "the socket", origin: "ws://localhost:PORT", data });

/**
 * A socket the page closes while it is connecting, by `how`: its state before and after, what the page is told
 * of it, and what it is at last, `wait` ms after its close, when whatever the server did has come.
 */
async function givenUp(env, address, how, wait = 30) {
  const socket = new env.WebSocket(address);
  const w = watch(socket);
  const before = socket.readyState;
  const did = tried(() => how(socket));
  const after = socket.readyState;
  await w.done();
  await new Promise((r) => setTimeout(r, wait));
  return `state ${before}, close(): ${did}, state ${after}; then ${outline(w.trace)}; at last state ${socket.readyState}, protocol "${socket.protocol}"`;
}

/** What `givenUp` gives of a browser's own WebSocket, and why Node's own is not the measure of it. */
const GIVEN_UP = 'state 0, close(): ok, state 2; then error, close 1006 "" false; at last state 3, protocol ""';
const STAYS_CLOSING = "a socket of Node's own that was closed while connecting stays closing (state 2) after it was told the close";

/** The events of a trace in a line: what was told, and of a close its code, reason and whether it was clean. */
const outline = (trace) => trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}" ${t.wasClean}` : t.event === "message" ? `message ${t.data}` : t.event)).join(", ");

/**
 * The scenarios. `run(env)` gives a trace; `env` is { WebSocket, at(path),
 * nowhere } where `at` makes an address of the server and `nowhere` is an
 * address on which nothing listens. `expect` says how the preview's
 * WebSocket stands to the browser's own:
 *   "same"     the traces must be equal;
 *   "fault"    they are known to differ, and it is a fault (`why`): the test is marked as failing;
 *   "differs"  they differ on purpose or cannot be made equal (`why`): each trace is held as it is.
 *              `preview` is what the preview's WebSocket gives.
 * All of this is of a socket of the box. Run with addresses that are not the box's, where the
 * socket is the browser's own, every scenario must come out as the browser's own (the check in
 * a browser runs them all so).
 * `racy` scenarios depend on which of two things happens first: the tests make each order
 * happen, and the check in a browser takes what comes, which must be the browser's own
 * trace or the one other that is known (`orElse`).
 *
 * Node's own WebSocket is the measure in the tests, and Chrome's in the
 * check in a browser. Where Node's does not do as a browser's, the scenario
 * says so (`inNode.why`) and gives what a browser's own gives
 * (`inNode.own`, with PORT for the server's port): the tests compare with
 * that, and the check in a browser holds it against Chrome at every run.
 */
export const scenarios = [
  {
    name: "text of every length form comes back as it was sent",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        for (const n of SIZES) socket.send(text(n));
        socket.send("h\u00e9llo \u2603 \ud83d\ude00");
        await w.messages(SIZES.length + 1);
        socket.close(1000);
      }),
  },
  {
    name: "bytes of every length form come back as they were sent, as ArrayBuffers",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        socket.binaryType = "arraybuffer";
        for (const n of SIZES) socket.send(pattern(n));
        await w.messages(SIZES.length);
        socket.close(1000);
      }),
  },
  {
    name: "bytes come as Blobs unless the page says otherwise, and the page may change its mind between messages",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        for (const n of [0, 5, 70000]) socket.send(pattern(n));
        await w.messages(3);
        socket.binaryType = "arraybuffer";
        socket.send(pattern(7));
        await w.messages(4);
        socket.binaryType = "blob";
        socket.send(pattern(9));
        await w.messages(5);
        w.note(`binaryType ${socket.binaryType}`);
        socket.close(1000);
      }),
  },
  {
    name: "every kind of data a page can send arrives, in the order sent, and the page keeps its own",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        socket.binaryType = "arraybuffer";
        const bytes = pattern(64);
        const floats = new Float64Array([1.5, -2, Math.PI]);
        const sent = [
          new Blob(["a blob, ", bytes.subarray(0, 4)]),
          "text",
          bytes.buffer,
          bytes.subarray(10, 20),
          new DataView(bytes.buffer, 3, 5),
          floats,
          new Uint16Array(bytes.buffer, 2, 4),
          new Blob([]),
          "",
          new Blob(["last blob"]),
          "last",
        ];
        for (const data of sent) socket.send(data);
        await w.messages(sent.length);
        w.note(`the page still has: ${bytes.byteLength} bytes #${mark(bytes).split("#")[1]}, ${floats.length} floats, first ${floats[0]}`);
        socket.close(1000);
      }),
  },
  {
    name: "values that are neither text nor bytes are sent as their text",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const values = [42, null, true, { toString: () => "an object" }, [1, 2], 1.5];
        for (const v of values) socket.send(v);
        await w.messages(values.length);
        socket.close(1000);
      }),
  },
  {
    name: "a message the server sends in pieces is one message, and a ping between the pieces is not seen",
    expect: "same",
    run: (env) =>
      session(env, "/fragments", async (socket, w) => {
        socket.binaryType = "arraybuffer";
        await w.messages(2);
        socket.close(1000);
      }),
  },
  {
    name: "the server's ping is answered, and the page sees nothing of it",
    expect: "same",
    run: (env) =>
      session(env, "/ping", async (socket, w) => {
        await w.messages(1);
        socket.close(1000);
      }),
  },
  {
    name: "the subprotocol the server chose is the socket's",
    expect: "same",
    run: (env) =>
      session(
        env,
        "/protocol?pick=v2.chat",
        async (socket, w) => {
          await w.messages(1);
          w.note(`protocol "${socket.protocol}"`);
          socket.close(1000);
        },
        ["chat", "v2.chat"],
      ),
  },
  {
    name: "a subprotocol given as one string is offered",
    expect: "same",
    run: (env) =>
      session(
        env,
        "/protocol?pick=chat",
        async (socket, w) => {
          await w.messages(1);
          socket.close(1000);
        },
        "chat",
      ),
  },
  {
    name: "a server that chooses none of the subprotocols offered is not connected to",
    expect: "same",
    run: (env) => session(env, "/protocol", null, ["chat", "v2.chat"]),
  },
  {
    name: "a server that names no subprotocol, or nothing for one, is not connected to when some were offered, nor one that names nothing when none was",
    expect: "same",
    run: (env) =>
      choices(env, [
        ["one offered, none chosen", "", ["chat"]],
        ["one offered as one string, none chosen", "", "chat"],
        ["offered, and a line with nothing in it", `?${say("")}`, ["chat"]],
        ["offered, and a line with only spaces in it", `?${say("   ")}`, ["chat"]],
        ["none offered, and a line with nothing in it", `?${say("")}`, undefined],
      ]),
  },
  {
    name: "a server that names a subprotocol more than once is not connected to",
    expect: "same",
    run: (env) =>
      choices(env, [
        ["the same one in two lines", `?${say(" chat")}&${say(" chat")}`, ["chat", "v2"]],
        ["two that were offered, in two lines", `?${say(" chat")}&${say(" v2")}`, ["chat", "v2"]],
        ["two that were offered, in two lines, the last offered first", `?${say(" v2")}&${say(" chat")}`, ["chat", "v2"]],
        ["one, and a line with nothing in it", `?${say(" chat")}&${say("")}`, ["chat", "v2"]],
        ["a line with nothing in it, and one", `?${say("")}&${say(" chat")}`, ["chat", "v2"]],
        ["two that were offered, in one line", `?${say(" chat, v2")}`, ["chat", "v2"]],
        ["two that were offered, in one line with no space", `?${say(" chat,v2")}`, ["chat", "v2"]],
        ["the same one twice in one line", `?${say(" chat, chat")}`, ["chat", "v2"]],
        ["one and a comma", `?${say(" chat,")}`, ["chat", "v2"]],
        ["a comma and one", `?${say(" ,chat")}`, ["chat", "v2"]],
      ]),
  },
  {
    name: "a subprotocol is the one offered only as it was offered, case and all",
    expect: "same",
    run: (env) =>
      choices(env, [
        ["offered in small letters, chosen with a capital", `?${say(" Chat")}`, ["chat"]],
        ["offered in capitals, chosen in small letters", `?${say(" chat")}`, ["CHAT"]],
        ["chosen in quotes", `?${say(' "chat"')}`, ["chat"]],
        ["none offered, none chosen", "", undefined],
        ["several offered, the last chosen", `?${say(" v2")}`, ["chat", "v2"]],
      ]),
  },
  {
    name: "a subprotocol the server chose is taken with spaces or tabs around it, and with none after the colon",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket fails a connection whose subprotocol has spaces or tabs around it in the server's answer",
      own: ['with spaces around it: open "chat", close 1000 "" true', 'with tabs around it: open "chat", close 1000 "" true', 'with nothing between the colon and it: open "chat", close 1000 "" true'],
    },
    run: (env) =>
      choices(env, [
        ["with spaces around it", `?${say("   chat   ")}`, ["chat"]],
        ["with tabs around it", `?${say("\tchat\t")}`, ["chat"]],
        ["with nothing between the colon and it", `?${say("chat")}`, ["chat"]],
      ]),
  },
  {
    name: "a server that chooses a subprotocol that was not offered is not connected to",
    expect: "same",
    run: (env) => session(env, "/protocol?pick=other", null, ["chat"]),
  },
  {
    name: "a server that chooses a subprotocol when none was offered is not connected to",
    expect: "same",
    run: (env) => session(env, "/protocol?pick=other"),
  },
  {
    name: "the server's goodbye is told with its code and reason",
    expect: "same",
    run: (env) => session(env, "/close?code=4001&reason=bye%20%E2%98%83"),
  },
  {
    name: "the server's goodbye with the usual code is told",
    expect: "same",
    run: (env) => session(env, "/close?code=1000"),
  },
  {
    name: "the server's goodbye with no code is told as 1005",
    expect: "same",
    run: (env) => session(env, "/close"),
  },
  {
    name: "a connection the server ends with no goodbye is told as a close with 1006, and no error",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells an error here too", own: [made("/drop"), opened, closed(1006, "", false)] },
    run: (env) => session(env, "/drop"),
  },
  {
    name: "a connection the server ends at a message, with no goodbye, is told as a close with 1006, and no error",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells an error here too", own: [made("/drop?after=message"), opened, closed(1006, "", false)] },
    run: (env) => session(env, "/drop?after=message", (socket) => socket.send("now")),
  },
  {
    name: "a connection the server resets is told as a close with 1006, and no error",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells an error here too", own: [made("/drop?how=reset"), opened, closed(1006, "", false)] },
    run: (env) => session(env, "/drop?how=reset"),
  },
  {
    name: "a connection the server ends in the middle of a frame is told as a close with 1006, and no error",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells an error here too", own: [made("/drop?at=frame"), opened, closed(1006, "", false)] },
    run: (env) => session(env, "/drop?at=frame"),
  },
  {
    name: "a connection the server ends at the page's goodbye, with none of its own, is told as a close with 1006, and no error",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells an error here too", own: [made("/drop?after=close"), opened, closed(1006, "", false)] },
    run: (env) => session(env, "/drop?after=close", (socket) => socket.close(1000)),
  },
  {
    name: "the server's goodbye is told with whatever code it gives, if a server may send it",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const code of [1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4999]) {
        const trace = await session(env, `/close?code=${code}`);
        out.push(trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} ${t.wasClean}` : t.event)).join(", "));
      }
      return out;
    },
  },
  {
    name: "a goodbye from the server with a code that is never sent is told as an error and 1006",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const code of [1005, 1006, 1015]) out.push(`${code}: ${outline(await session(env, `/close?code=${code}`))}`);
      return out;
    },
  },
  {
    name: "a goodbye from the server with a code that no server should send is told with that code",
    expect: "fault",
    why: "the editor's WebSocket client takes only the codes RFC 6455 lets a server send, and fails the connection at any other: the page is told an error and 1006; Chrome takes every code but 1005, 1006 and 1015, and tells it as a clean close",
    inNode: {
      why: "Node's own WebSocket fails the connection at these too",
      own: [0, 999, 1004, 1016, 2000, 2999, 5000, 65535].map((code) => `${code}: open, close ${code} "" true`),
    },
    run: async (env) => {
      const out = [];
      for (const code of [0, 999, 1004, 1016, 2000, 2999, 5000, 65535]) out.push(`${code}: ${outline(await session(env, `/close?code=${code}`))}`);
      return out;
    },
  },
  {
    name: "a server that answers 404 is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/404"),
  },
  {
    name: "a server that answers the handshake wrongly is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/bad-accept"),
  },
  {
    name: "a port on which nothing listens is told as an error and 1006",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.nowhere);
      const w = watch(socket);
      w.note(`made: state ${socket.readyState}`);
      return w.done();
    },
  },
  {
    name: "send() while connecting throws, and close() then gives up the connection",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket tells the error and the close inside close(), before it returns",
      own: [{ note: "send: DOMException: InvalidStateError, state 0" }, { note: "close: ok, state 2" }, { note: "send after close: ok, close again: ok" }, failed, closed(1006, "", false)],
    },
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/hang"));
      const w = watch(socket);
      w.note(`send: ${tried(() => socket.send("early"))}, state ${socket.readyState}`);
      w.note(`close: ${tried(() => socket.close())}, state ${socket.readyState}`);
      w.note(`send after close: ${tried(() => socket.send("late"))}, close again: ${tried(() => socket.close())}`);
      return w.done();
    },
  },
  {
    name: "close() while connecting to a server that would have answered is an error and 1006",
    expect: "same",
    inNode: { why: "Node's own WebSocket tells the error and the close inside close(), before it returns", own: [{ note: "after close(): state 2" }, failed, closed(1006, "", false)] },
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      socket.close();
      w.note(`after close(): state ${socket.readyState}`);
      return w.done();
    },
  },
  {
    name: "close() while connecting fails the connection with a code, with a code and a reason, and with none, and one it refuses leaves the socket connecting",
    expect: "same",
    inNode: {
      why: STAYS_CLOSING,
      own: [
        ...["no code", "no code, given as undefined", "1000", "a code of the page's own", "a code and a reason", "a code as text"].map((name) => `${name}: ${GIVEN_UP}`),
        'a code that is not valid: DOMException: InvalidAccessError, a reason that is too long: DOMException: SyntaxError, state 0; then open, close 1000 "" true',
      ],
    },
    run: async (env) => {
      const out = [];
      for (const [name, args] of [["no code", []], ["no code, given as undefined", [undefined]], ["1000", [1000]], ["a code of the page's own", [3001]], ["a code and a reason", [4999, "changed my mind"]], ["a code as text", ["3000"]]]) {
        out.push(`${name}: ${await givenUp(env, env.at("/echo"), (socket) => socket.close(...args))}`);
      }
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      const refused = `a code that is not valid: ${tried(() => socket.close(1001))}, a reason that is too long: ${tried(() => socket.close(1000, "x".repeat(124)))}, state ${socket.readyState}`;
      if (await w.opened()) socket.close(1000);
      out.push(`${refused}; then ${outline(await w.done())}`);
      return out;
    },
  },
  {
    name: "a socket closed while connecting is told an error and 1006, and never that it is open, whatever the server does then",
    expect: "same",
    inNode: {
      why: STAYS_CLOSING,
      own: ["a server that answers after a while", "a server that never answers", "a server that answers 404", "a server that answers wrongly", "a server that sends messages at once", "a server that says goodbye at once", "a server that ends the connection at once", "a port on which nothing listens"].map((name) => `${name}: ${GIVEN_UP}`),
    },
    run: async (env) => {
      const out = [];
      for (const [name, address, wait] of [
        ["a server that answers after a while", env.at("/slow?ms=150"), 400],
        ["a server that never answers", env.at("/hang"), 30],
        ["a server that answers 404", env.at("/404"), 30],
        ["a server that answers wrongly", env.at("/bad-accept"), 30],
        ["a server that sends messages at once", env.at("/burst?n=5&then=stay"), 30],
        ["a server that says goodbye at once", env.at("/close?code=4001&reason=bye"), 30],
        ["a server that ends the connection at once", env.at("/drop"), 30],
        ["a port on which nothing listens", env.nowhere, 30],
      ]) {
        out.push(`${name}: ${await givenUp(env, address, (socket) => socket.close(), wait)}`);
      }
      return out;
    },
  },
  {
    name: "a socket closed while connecting is told from a task: not in close(), not before the listeners added after it, and once",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket tells the error and the close inside close(), before it returns",
      own: [
        "told inside close(): nothing; a second close(): ok, send(): ok, state 2; told after ten microtasks: nothing, state 2",
        'listeners added after close() returned: error, close 1006 "" false',
        "handlers set before it: error, close 1006 false; at last state 3",
        'closed from a microtask after it was made: state 0, then 2; then error, close 1006 "" false',
      ],
    },
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/echo"));
      const early = [];
      socket.onerror = () => early.push("error");
      socket.onclose = (e) => early.push(`close ${e.code} ${e.wasClean}`);
      socket.onopen = () => early.push("open");
      socket.close();
      const inside = early.join(", ") || "nothing";
      const again = `a second close(): ${tried(() => socket.close(3000, "again"))}, send(): ${tried(() => socket.send("late"))}, state ${socket.readyState}`;
      for (let i = 0; i < 10; i++) await Promise.resolve();
      const out = [`told inside close(): ${inside}; ${again}; told after ten microtasks: ${early.join(", ") || "nothing"}, state ${socket.readyState}`];
      const w = watch(socket);
      await w.done();
      await turn();
      await turn();
      out.push(`listeners added after close() returned: ${outline(w.trace)}`, `handlers set before it: ${early.join(", ")}; at last state ${socket.readyState}`);
      const later = new env.WebSocket(env.at("/echo"));
      const w2 = watch(later);
      await Promise.resolve();
      const before = later.readyState;
      later.close();
      out.push(`closed from a microtask after it was made: state ${before}, then ${later.readyState}; then ${outline(await w2.done())}`);
      return out;
    },
  },
  {
    name: "a hundred sockets closed while connecting are each told an error and 1006, and none is in the way of those made after",
    expect: "same",
    inNode: {
      why: STAYS_CLOSING,
      own: ['100 closed while connecting: error, close 1006 "" false; states 3', '32 of 32 made after them opened: open, close 1000 "" true'],
    },
    run: async (env) => {
      const given = [];
      for (let i = 0; i < 100; i++) {
        const socket = new env.WebSocket(env.at(`/hang?attempt=${i}`));
        given.push(watch(socket));
        socket.close();
      }
      const told = await Promise.all(given.map((w) => w.done()));
      // The editor hears of each a moment after its page was told.
      await new Promise((r) => setTimeout(r, 500));
      // As many as the editor serves at once (MAX_SOCKETS), all at once: an attempt still held would leave one of them out.
      const after = Array.from({ length: 32 }, (_, i) => watch(new env.WebSocket(env.at(`/echo?after=${i}`))));
      const opened = await Promise.all(after.map((w) => w.opened()));
      for (const w of after) w.socket.close(1000);
      const ends = await Promise.all(after.map((w) => w.done()));
      const kinds = (traces) => [...new Set(traces.map(outline))].join(" | ");
      return [`${told.length} closed while connecting: ${kinds(told)}; states ${[...new Set(given.map((w) => w.socket.readyState))]}`, `${opened.filter(Boolean).length} of ${after.length} made after them opened: ${kinds(ends)}`];
    },
  },
  {
    name: "close() with no code is answered by the server in kind, and told as 1005",
    expect: "same",
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        socket.close();
        w.note(`after close(): state ${socket.readyState}`);
      }),
  },
  {
    name: "close() with no code, answered by the server with a code of its own, is told with that code",
    expect: "same",
    run: (env) => session(env, "/tally", (socket) => socket.close()),
  },
  {
    name: "the server is told no code by close() and by close(undefined), 1000 by close(1000), and a code with its reason",
    expect: "same",
    run: async (env) => {
      // The server answers with what it was told, as its reason.
      const out = [];
      for (const [name, args] of [["close()", []], ["close(undefined)", [undefined]], ["close(undefined, undefined)", [undefined, undefined]], ["close(1000)", [1000]], ['close(1000, "")', [1000, ""]], ['close(3001, "why")', [3001, "why"]]]) {
        out.push(`${name}: ${outline(await session(env, "/told", (socket) => socket.close(...args)))}`);
      }
      return out;
    },
  },
  {
    name: "close() with a reason and no code",
    expect: "differs",
    why: "the standard does not say what is sent; Chrome refuses it (InvalidAccessError, as for the code 0); the preview's WebSocket sends 1000 and the reason, as Node's own does",
    inNode: { why: "Node's own WebSocket sends 1000 and the reason", own: [made("/echo"), opened, { note: 'close(undefined, "why"): DOMException: InvalidAccessError' }, closed(1000, "", true)] },
    preview: [made("/echo"), opened, { note: 'close(undefined, "why"): ok' }, closed(1000, "why", true)],
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        w.note(`close(undefined, "why"): ${tried(() => socket.close(undefined, "why"))}`);
        socket.close(1000);
      }),
  },
  {
    name: "close(1000) is answered and told as clean",
    expect: "same",
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        socket.close(1000);
        w.note(`after close(1000): state ${socket.readyState}`);
      }),
  },
  {
    name: "close() with a code and a reason of the page's own reaches the server and comes back",
    expect: "same",
    run: (env) => session(env, "/echo", (socket) => socket.close(3001, "done \u2603")),
  },
  {
    name: "the longest reason a page may give (123 bytes) reaches the server whole",
    expect: "same",
    run: (env) => session(env, "/echo", (socket) => socket.close(4999, "\u00e9".repeat(61) + "x")),
  },
  {
    name: "a reason with half a surrogate pair is sent as the replacement character",
    expect: "same",
    run: (env) => session(env, "/echo", (socket) => socket.close(3000, "a\ud83db")),
  },
  {
    name: "close() takes only 1000 and 3000 to 4999, and a reason of at most 123 bytes",
    expect: "same",
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        for (const code of [0, 999, 1001, 1005, 1006, 1015, 2999, 5000, 65536, -1, NaN, null]) w.note(`close(${code}): ${tried(() => socket.close(code))}`);
        w.note(`a reason of 124 bytes: ${tried(() => socket.close(1000, "x".repeat(124)))}`);
        w.note(`a reason of 62 letters of two bytes: ${tried(() => socket.close(1000, "\u00e9".repeat(62)))}`);
        w.note(`a bad code and a long reason: ${tried(() => socket.close(1001, "x".repeat(124)))}`);
        w.note(`still open: state ${socket.readyState}`);
        w.note(`close(1000, undefined): ${tried(() => socket.close(1000, undefined))}`);
      }),
  },
  {
    name: "close() takes a code as any number is taken: text and fractions are made whole numbers first",
    expect: "same",
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        w.note(`close(3000.4): ${tried(() => socket.close(3000.4))}`);
        w.note(`close("3001"): ${tried(() => socket.close("3001"))}`);
        // Whatever was refused, the scenario ends.
        socket.close(1000);
      }),
  },
  {
    name: "close() makes a whole number from 0 to 65535 of any code before it judges it, and text of any reason",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket makes a code that is not whole the next whole number up, and takes a BigInt",
      own: [
        made("/echo"),
        opened,
        { note: "close(NaN): DOMException: InvalidAccessError" },
        { note: "close(Infinity): DOMException: InvalidAccessError" },
        { note: "close(-Infinity): DOMException: InvalidAccessError" },
        { note: "close(-1): DOMException: InvalidAccessError" },
        { note: "close(-0.4): DOMException: InvalidAccessError" },
        { note: "close(true): DOMException: InvalidAccessError" },
        { note: "close(false): DOMException: InvalidAccessError" },
        { note: "close(null): DOMException: InvalidAccessError" },
        { note: "close(\"\"): DOMException: InvalidAccessError" },
        { note: "close(\"abc\"): DOMException: InvalidAccessError" },
        { note: "close(\" 3000 \"): ok" },
        { note: "close(\"0x3e8\"): ok" },
        { note: "close(\"1e3\"): ok" },
        { note: "close(\"3000.6\"): ok" },
        { note: "close([]): DOMException: InvalidAccessError" },
        { note: "close([3000]): ok" },
        { note: "close([3000, 1]): DOMException: InvalidAccessError" },
        { note: "close({}): DOMException: InvalidAccessError" },
        { note: "close(an object with valueOf 4000): ok" },
        { note: "close(an object with toString 4001): ok" },
        { note: "close(a Number object): ok" },
        { note: "close(an object whose valueOf throws): RangeError: RangeError" },
        { note: "close(999.4): DOMException: InvalidAccessError" },
        { note: "close(999.5): DOMException: InvalidAccessError" },
        { note: "close(1000.5): ok" },
        { note: "close(1000.6): ok" },
        { note: "close(2999.4): DOMException: InvalidAccessError" },
        { note: "close(2999.5): DOMException: InvalidAccessError" },
        { note: "close(3000.5): ok" },
        { note: "close(3001.5): ok" },
        { note: "close(4999.4): ok" },
        { note: "close(4999.5): ok" },
        { note: "close(4998.5): ok" },
        { note: "close(66536): DOMException: InvalidAccessError" },
        { note: "close(68536): DOMException: InvalidAccessError" },
        { note: "close(-62536): DOMException: InvalidAccessError" },
        { note: "close(4294968296): DOMException: InvalidAccessError" },
        { note: "close(a symbol): TypeError: TypeError" },
        { note: "close(a big number): TypeError: TypeError" },
        { note: "close(1000, null): ok" },
        { note: "close(1000, 5): ok" },
        { note: "close(1000, an object): ok" },
        { note: "close(1000, a list): ok" },
        { note: "close(1000, a symbol): TypeError: TypeError" },
        { note: "close(1000, an object whose toString throws): EvalError: EvalError" },
        { note: "a bad code, and a reason that cannot be made text: EvalError: EvalError" },
        { note: "a bad code, and a symbol for a reason: TypeError: TypeError" },
        { note: "a code that cannot be made a number, and such a reason: RangeError: RangeError" },
        { note: "a code that cannot be made a number, and a long reason: TypeError: TypeError" },
        { note: "made a number and text in this order: the code, the reason" },
        closed(3000, "", true),
      ],
    },
    run: (env) =>
      session(env, "/echo", (socket, w) => {
        const fails = (error) => () => {
          throw error;
        };
        // Once a code was taken the socket is closing, and a code is judged all the same.
        const codes = [
          ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity], ["-1", -1], ["-0.4", -0.4], ["true", true], ["false", false], ["null", null],
          ['""', ""], ['"abc"', "abc"], ['" 3000 "', " 3000 "], ['"0x3e8"', "0x3e8"], ['"1e3"', "1e3"], ['"3000.6"', "3000.6"], ["[]", []], ["[3000]", [3000]], ["[3000, 1]", [3000, 1]],
          ["{}", {}], ["an object with valueOf 4000", { valueOf: () => 4000 }], ["an object with toString 4001", { toString: () => "4001" }], ["a Number object", new Number(3002)],
          ["an object whose valueOf throws", { valueOf: fails(new RangeError("the code")) }],
          // Halfway between two whole numbers, and near it.
          ["999.4", 999.4], ["999.5", 999.5], ["1000.5", 1000.5], ["1000.6", 1000.6], ["2999.4", 2999.4], ["2999.5", 2999.5], ["3000.5", 3000.5], ["3001.5", 3001.5], ["4999.4", 4999.4], ["4999.5", 4999.5], ["4998.5", 4998.5],
          // Past what sixteen bits hold: 1000 and 3000 more than 65536, and less than nothing.
          ["66536", 66536], ["68536", 68536], ["-62536", -62536], ["4294968296", 4294968296], ["a symbol", Symbol("code")], ["a big number", BigInt(3000)],
        ];
        for (const [name, code] of codes) w.note(`close(${name}): ${tried(() => socket.close(code))}`);
        const reasons = [["null", null], ["5", 5], ["an object", {}], ["a list", ["a", "b"]], ["a symbol", Symbol("reason")], ["an object whose toString throws", { toString: fails(new EvalError("the reason")) }]];
        for (const [name, reason] of reasons) w.note(`close(1000, ${name}): ${tried(() => socket.close(1000, reason))}`);
        // Both are converted, the code first, before either is judged.
        w.note(`a bad code, and a reason that cannot be made text: ${tried(() => socket.close(5, { toString: fails(new EvalError("the reason")) }))}`);
        w.note(`a bad code, and a symbol for a reason: ${tried(() => socket.close(5, Symbol("reason")))}`);
        w.note(`a code that cannot be made a number, and such a reason: ${tried(() => socket.close({ valueOf: fails(new RangeError("the code")) }, { toString: fails(new EvalError("the reason")) }))}`);
        w.note(`a code that cannot be made a number, and a long reason: ${tried(() => socket.close(Symbol("code"), "x".repeat(124)))}`);
        const order = [];
        socket.close({ valueOf: () => (order.push("the code"), 1000) }, { toString: () => (order.push("the reason"), "") });
        w.note(`made a number and text in this order: ${order.join(", ")}`);
        socket.close(1000);
      }),
  },
  {
    name: "the reason of a close() that was converted reaches the server and comes back",
    expect: "same",
    inNode: { why: "Node's own WebSocket makes a code that is not whole the next whole number up", own: [made("/echo"), opened, closed(3001, "named", true)] },
    run: (env) => session(env, "/echo", (socket) => socket.close("3001.4", { toString: () => "named" })),
  },
  {
    name: "close() twice, and after the socket has closed, does nothing more",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      await w.opened();
      socket.close(3000, "first");
      w.note(`again: ${tried(() => socket.close(3001, "second"))}, state ${socket.readyState}`);
      await w.closed();
      w.note(`after it closed: ${tried(() => socket.close(3002))}, bad code: ${tried(() => socket.close(5))}, send: ${tried(() => socket.send("x"))}, state ${socket.readyState}`);
      return w.done();
    },
  },
  {
    name: "what is sent after close() is not sent, and does not throw",
    expect: "same",
    run: (env) =>
      session(env, "/tally", (socket, w) => {
        socket.close(1000);
        w.note(`send: ${tried(() => socket.send("too late"))}, state ${socket.readyState}`);
      }),
  },
  {
    name: "text sent just before close() reaches the server",
    expect: "same",
    run: (env) =>
      session(env, "/tally", (socket) => {
        socket.send("last words");
        socket.close(1000);
      }),
  },
  {
    name: "bytes sent just before close() reach the server",
    expect: "same",
    run: (env) =>
      session(env, "/tally", (socket) => {
        socket.send(pattern(10));
        socket.close(1000);
      }),
  },
  {
    name: "a Blob sent just before close() reaches the server",
    expect: "same",
    inNode: { why: "Node's own WebSocket drops a Blob that is followed at once by close()", own: [made("/tally"), opened, closed(4001, "binary:4", true)] },
    run: (env) =>
      session(env, "/tally", (socket) => {
        socket.send(new Blob(["blob"]));
        socket.close(1000);
      }),
  },
  {
    name: "several messages sent just before close() all reach the server, in order",
    expect: "same",
    run: (env) =>
      session(env, "/tally", (socket) => {
        socket.send("one");
        socket.send(pattern(3));
        socket.send("three");
        socket.close(1000);
      }),
  },
  {
    name: "an ArrayBuffer, a view of one and a view that begins within one, each sent just before close(), reach the server as they are",
    expect: "same",
    run: async (env) => {
      const out = [];
      const bytes = pattern(64);
      const kinds = [
        ["an ArrayBuffer", () => pattern(10).buffer],
        ["a view", () => pattern(10)],
        ["a view that begins within", () => bytes.subarray(10, 20)],
        ["a DataView that begins within", () => new DataView(bytes.buffer, 3, 5)],
        ["wider numbers that begin within", () => new Uint16Array(bytes.buffer, 2, 4)],
        ["no bytes", () => new ArrayBuffer(0)],
        ["no text", () => ""],
      ];
      for (const [name, data] of kinds) {
        const trace = await session(env, "/sum", (socket) => {
          socket.send(data());
          socket.close(1000);
        });
        out.push(`${name}: ${outline(trace)}`);
      }
      return out;
    },
  },
  {
    name: "messages of every kind sent just before close() all reach the server, in the order sent, and the page keeps its own",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket drops the Blobs among them",
      own: [made("/tally"), opened, { note: "the page still has 64 bytes, as they were: true" }, closed(4009, "text:one,binary:64,binary:4,binary:10,text:,binary:0,binary:5,text:after the blobs,binary:9", true)],
    },
    run: (env) =>
      session(env, "/tally", (socket, w) => {
        const bytes = pattern(64);
        for (const data of ["one", bytes.buffer, new Blob(["blob"]), bytes.subarray(10, 20), "", new Blob([]), new DataView(bytes.buffer, 3, 5), "after the blobs", new Blob(["last blob"])]) socket.send(data);
        socket.close(1000);
        w.note(`the page still has ${bytes.byteLength} bytes, as they were: ${mark(bytes) === mark(pattern(64))}`);
      }),
  },
  {
    name: "a message of 1 MiB sent just before close() reaches the server whole, as text and as bytes",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const data of [text(1024 * 1024), pattern(1024 * 1024)]) {
        const trace = await session(env, "/sum", (socket) => {
          socket.send(data);
          socket.close(1000);
        });
        out.push(outline(trace));
      }
      return out;
    },
  },
  {
    name: "a message of exactly 16 MiB sent just before close() reaches the server whole",
    expect: "same",
    run: (env) =>
      session(env, "/sum", (socket) => {
        socket.send(pattern(16 * 1024 * 1024));
        socket.close(1000);
      }),
  },
  {
    name: "a message from the page of more than 16 MiB, sent just before close(), reaches the server",
    expect: "differs",
    why: "the editor takes no message over MAX_SOCKET_MESSAGE (16 MiB) from a page and ends the socket: the page is told an error and a close with 1006",
    preview: [made("/tally"), opened, failed, closed(1006, "", false)],
    run: (env) =>
      session(env, "/tally", (socket) => {
        socket.send(new Uint8Array(16 * 1024 * 1024 + 1));
        socket.close(1000);
      }),
  },
  {
    name: "a thousand messages sent just before close() all reach the server, in order",
    expect: "same",
    run: (env) =>
      session(env, "/sum", (socket) => {
        for (let i = 0; i < 1000; i++) socket.send(i % 5 === 4 ? new Uint8Array([i & 0xff, i >>> 8]) : `m${i}`);
        socket.close(1000);
      }),
  },
  {
    name: "a thousand messages with Blobs among them, sent just before close(), all reach the server, in order",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket drops the Blobs among them",
      own: [
        made("/sum"),
        opened,
        closed(
          4000,
          summed(
            Array.from({ length: 1000 }, (_, i) => thousand(i)).map((m) => (m.blob ? new TextEncoder().encode(m.blob) : m)),
            'code 3000 "all said"',
          ),
          true,
        ),
      ],
    },
    run: (env) =>
      session(env, "/sum", (socket) => {
        for (let i = 0; i < 1000; i++) {
          const m = thousand(i);
          socket.send(m.blob ? new Blob([m.blob]) : m);
        }
        socket.close(3000, "all said");
      }),
  },
  {
    name: "messages sent in the open handler, and close() after them there, reach the server before the goodbye",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/sum"));
      const w = watch(socket);
      socket.onopen = () => {
        socket.send("hello");
        socket.send(pattern(5));
        socket.close(3000, "and goodbye");
        w.note(`in the open handler, after close(): state ${socket.readyState}`);
      };
      return w.done();
    },
  },
  {
    name: "an answer sent in a message handler, and close() after it there, reaches the server before the goodbye",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/sum?greet"));
      const w = watch(socket);
      socket.onmessage = (e) => {
        socket.send(`you said ${e.data}`);
        socket.close(1000);
      };
      return w.done();
    },
  },
  {
    name: "the goodbye that follows a message is told to the server after it, as the page gave it: with a code, with a code and a reason, and with none",
    expect: "same",
    run: async (env) => {
      const out = [];
      const ways = [
        ["close(1000)", (socket) => socket.close(1000)],
        ['close(3001, "done")', (socket) => socket.close(3001, "done")],
        ["close()", (socket) => socket.close()],
        ["close(undefined)", (socket) => socket.close(undefined)],
        ['close(4999, "")', (socket) => socket.close(4999, "")],
      ];
      for (const [name, close] of ways) {
        const trace = await session(env, "/sum", (socket) => {
          socket.send("the last");
          socket.send(pattern(3));
          close(socket);
        });
        out.push(`${name}: ${outline(trace)}`);
      }
      return out;
    },
  },
  {
    name: "of what is sent around close(), what was sent before it reaches the server and what is sent after it does not, and nothing is thrown",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/tally"));
      const w = watch(socket);
      if (await w.opened()) {
        socket.send("before");
        socket.send(pattern(2));
        socket.close(1000);
        const after = ["after", pattern(7), pattern(7).buffer, new Blob(["after"])];
        w.note(`while closing (state ${socket.readyState}): ${after.map((data) => tried(() => socket.send(data))).join(", ")}`);
        await w.closed();
        w.note(`when closed (state ${socket.readyState}): ${after.map((data) => tried(() => socket.send(data))).join(", ")}`);
      }
      return w.done();
    },
  },
  {
    // Whether such a close is clean is not held: Chrome's own says so or not from one run to the next.
    name: "a server that says goodbye while the page is sending: the page is told the server's goodbye, and nothing of what could not be sent",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/close?code=3000&reason=first"));
      const w = watch(socket);
      const sends = [];
      socket.onopen = () => {
        for (let i = 0; i < 50; i++) sends.push(tried(() => socket.send(i % 3 === 2 ? new Blob([`b${i}`]) : `m${i}`)));
      };
      await w.closed();
      // What is sent now finds the socket closed: it is dropped, and nothing is thrown.
      for (const data of ["late", pattern(3), new Blob(["late"])]) sends.push(tried(() => socket.send(data)));
      await turn();
      const trace = await w.done();
      return `${trace.filter((t) => t.event).map((t) => (t.event === "close" ? `close ${t.code} "${t.reason}"` : t.event)).join(", ")}; every send(): ${[...new Set(sends)].join(", ")}; state ${socket.readyState}`;
    },
  },
  {
    name: "what was sent a moment before close() has reached the server",
    expect: "same",
    run: (env) =>
      session(env, "/tally", async (socket) => {
        socket.send("one");
        socket.send(pattern(3));
        // A turn of the page's loop between the last send and the goodbye.
        await turn();
        socket.close(1000);
      }),
  },
  {
    name: "a message sent in the open handler reaches the server",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      socket.onopen = () => socket.send("hello at once");
      await w.messages(1);
      socket.close(1000);
      return w.done();
    },
  },
  {
    name: "many messages from the server at once arrive in order, and its goodbye after them",
    expect: "same",
    run: (env) => {
      const socket = new env.WebSocket(env.at("/burst?n=300"));
      socket.binaryType = "arraybuffer";
      return watch(socket).done();
    },
  },
  {
    name: "many messages from the page at once arrive in order",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        socket.binaryType = "arraybuffer";
        for (let i = 0; i < 300; i++) socket.send(i % 5 === 4 ? new Uint8Array([i & 0xff, i >>> 8]) : i % 7 === 6 ? new Blob([`b${i}`]) : `m${i}`);
        await w.messages(300);
        socket.close(1000);
      }),
  },
  {
    name: "messages that arrive after close() are not given to the page",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/burst?n=50&then=stay"));
      const w = watch(socket);
      socket.addEventListener("message", () => socket.close(1000), { once: true });
      return w.done();
    },
  },
  {
    name: "a frame from the server that breaks the protocol is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/bad?frame=reserved"),
  },
  {
    name: "a frame of an unknown kind from the server is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/bad?frame=opcode"),
  },
  {
    name: "a masked frame from the server is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/bad?frame=masked"),
  },
  {
    name: "text from the server that is not UTF-8 is told as an error and 1006",
    expect: "same",
    run: (env) => session(env, "/bad?frame=utf8"),
  },
  {
    name: "a message in pieces that is broken in the middle, or a control frame that is, is told as an error and 1006",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const frame of ["continuation", "interleaved", "utf8-pieces", "ping-pieces", "ping-long"]) out.push(`${frame}: ${outline(await session(env, `/bad?frame=${frame}`))}`);
      return out;
    },
  },
  {
    name: "a goodbye from the server with half a code, or with a reason that is not UTF-8, is told as an error and 1006",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const frame of ["close-short", "close-utf8"]) out.push(`${frame}: ${outline(await session(env, `/bad?frame=${frame}`))}`);
      return out;
    },
  },
  {
    name: "a frame that breaks the protocol in answer to a message of the page's is told as an error and 1006",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const frame of ["reserved", "opcode", "masked", "utf8", "continuation", "close-short"]) {
        const trace = await session(env, `/bad?frame=${frame}&when=message`, (socket) => socket.send("now"));
        out.push(`${frame}: ${outline(trace)}`);
      }
      return out;
    },
  },
  {
    name: "after the page's close() a frame that is wrong in itself is told as an error and 1006, and a message that is wrong is not looked at",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket still looks at the order of a message's pieces",
      own: [
        ...["reserved", "opcode", "masked"].map((frame) => `${frame}: open, error, close 1006 "" false`),
        ...["utf8", "continuation", "interleaved", "utf8-pieces"].map((frame) => `${frame}: open, close 1000 "" true`),
        ...["ping-pieces", "ping-long", "close-short", "close-utf8"].map((frame) => `${frame}: open, error, close 1006 "" false`),
      ],
    },
    run: async (env) => {
      const out = [];
      for (const frame of ["reserved", "opcode", "masked", "utf8", "continuation", "interleaved", "utf8-pieces", "ping-pieces", "ping-long", "close-short", "close-utf8"]) {
        const trace = await session(env, `/bad?frame=${frame}&when=close`, (socket) => socket.close(1000));
        out.push(`${frame}: ${outline(trace)}`);
      }
      return out;
    },
  },
  {
    name: "a message from the server of more than 16 MiB arrives",
    expect: "differs",
    why: "the editor takes no message over MAX_SOCKET_MESSAGE (16 MiB): the page is told an error and a close with 1009",
    preview: [made("/big?bytes=16777217"), opened, failed, closed(1009, "message too big", false)],
    run: (env) =>
      session(env, `/big?bytes=${16 * 1024 * 1024 + 1}`, async (socket, w) => {
        socket.binaryType = "arraybuffer";
        await w.messages(1);
        socket.close(1000);
      }),
  },
  {
    name: "a message from the server of exactly 16 MiB arrives",
    expect: "same",
    run: (env) =>
      session(env, `/big?bytes=${16 * 1024 * 1024}`, async (socket, w) => {
        socket.binaryType = "arraybuffer";
        await w.messages(1);
        socket.close(1000);
      }),
  },
  {
    name: "a message from the page of more than 16 MiB reaches the server",
    expect: "differs",
    why: "the editor takes no message over MAX_SOCKET_MESSAGE (16 MiB) from a page and ends the socket: the page is told an error and a close with 1006",
    preview: [made("/tally"), opened, failed, closed(1006, "", false)],
    run: (env) =>
      session(env, "/tally", async (socket) => {
        socket.send(new Uint8Array(16 * 1024 * 1024 + 1));
        await turn();
        socket.close(1000);
      }),
  },
  {
    name: "bufferedAmount counts what send() was given and is not yet on its way",
    expect: "differs",
    why: "the preview's WebSocket always says 0: it hands every message to the editor and cannot tell how much of it is still waiting",
    preview: [made("/echo"), opened, { note: "before: 0" }, { note: "at once after sending 1 MiB: 0" }, message("text of 1048576 #31289fd"), closed(1000, "", true)],
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        w.note(`before: ${socket.bufferedAmount}`);
        socket.send(text(1024 * 1024));
        w.note(`at once after sending 1 MiB: ${socket.bufferedAmount > 0 ? "more than 0" : socket.bufferedAmount}`);
        await w.messages(1);
        socket.close(1000);
      }),
  },
  {
    name: "a handler set by name and listeners are called in the order they were added",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const order = [];
        socket.addEventListener("message", () => order.push("first listener"));
        socket.onmessage = function (e) {
          order.push(`onmessage with this ${this === socket ? "the socket" : "something else"} and ${e.constructor.name}`);
        };
        socket.addEventListener("message", () => order.push("second listener"));
        socket.send("x");
        await w.messages(1);
        await turn();
        w.note(order.join(", "));
        const fn = socket.onmessage;
        socket.onmessage = null;
        w.note(`set to null: ${socket.onmessage}; it was a ${typeof fn}`);
        socket.onmessage = "not a function";
        w.note(`set to text: ${socket.onmessage}`);
        order.length = 0;
        socket.send("y");
        await w.messages(2);
        await turn();
        w.note(order.join(", "));
        socket.close(1000);
      }),
  },
  {
    name: "a handler set by name keeps its place among the listeners when it is replaced",
    expect: "same",
    inNode: { why: "Node's own WebSocket moves the handler to the end too", own: [made("/echo"), opened, message("x"), { note: "second handler, listener" }, closed(1000, "", true)] },
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const order = [];
        socket.onmessage = () => order.push("first handler");
        socket.addEventListener("message", () => order.push("listener"));
        socket.onmessage = () => order.push("second handler");
        socket.send("x");
        await w.messages(1);
        await turn();
        w.note(order.join(", "));
        socket.close(1000);
      }),
  },
  {
    name: "one function may be both the handler set by name and a listener, and is then called twice",
    expect: "same",
    inNode: { why: "Node's own WebSocket adds the handler as a listener too", own: [made("/echo"), opened, message("x"), { note: "called 2 times" }, message("y"), { note: "then, with the handler taken off, 1 times" }, closed(1000, "", true)] },
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        let calls = 0;
        const both = () => calls++;
        socket.addEventListener("message", both);
        socket.onmessage = both;
        socket.send("x");
        await w.messages(1);
        await turn();
        w.note(`called ${calls} times`);
        socket.onmessage = null;
        calls = 0;
        socket.send("y");
        await w.messages(2);
        await turn();
        w.note(`then, with the handler taken off, ${calls} times`);
        socket.close(1000);
      }),
  },
  {
    name: "a handler taken off and set again is called last, and one set in another's stead has its place",
    expect: "same",
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        const handler = (name) => () => order.push(name);
        const first = handler("first handler");
        socket.onmessage = first;
        socket.addEventListener("message", () => order.push("listener"));
        out.push(`set, then a listener added: ${await deliver()}; the handler is the one set ${socket.onmessage === first}`);
        socket.onmessage = null;
        out.push(`taken off: ${await deliver()}; the handler is ${socket.onmessage}`);
        socket.onmessage = handler("second handler");
        out.push(`set again: ${await deliver()}`);
        socket.onmessage = handler("third handler");
        out.push(`another in its stead: ${await deliver()}`);
        socket.addEventListener("message", () => order.push("later listener"));
        out.push(`a listener added: ${await deliver()}`);
        socket.onmessage = undefined;
        socket.onmessage = undefined;
        out.push(`taken off twice: ${await deliver()}; the handler is ${socket.onmessage}`);
        const last = handler("fourth handler");
        socket.onmessage = last;
        socket.onmessage = last;
        out.push(`set again, twice: ${await deliver()}`);
        return out;
      }),
  },
  {
    name: "a handler set by name may be any object, which has its place and is not called; anything else is none",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket puts a function set in the object's stead after the listeners added since",
      own: [
        "an object with handleEvent: listener; the handler is the object true",
        "a function in its stead: handler, listener",
        "the object in its stead: listener; the handler is the object true",
        "a list: kept, a pattern: kept, a date: kept, a class: kept, text: none, a number: none, true: none, a symbol: none, a big number: none, undefined: none, null: none",
        "after those: listener",
      ],
    },
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        const object = { handleEvent: () => order.push("the object's handleEvent") };
        socket.onmessage = object;
        socket.addEventListener("message", () => order.push("listener"));
        out.push(`an object with handleEvent: ${await deliver()}; the handler is the object ${socket.onmessage === object}`);
        socket.onmessage = () => order.push("handler");
        out.push(`a function in its stead: ${await deliver()}`);
        socket.onmessage = object;
        out.push(`the object in its stead: ${await deliver()}; the handler is the object ${socket.onmessage === object}`);
        const kept = [];
        for (const [name, value] of [["a list", []], ["a pattern", /x/], ["a date", new Date(0)], ["a class", class {}], ["text", "text"], ["a number", 5], ["true", true], ["a symbol", Symbol("handler")], ["a big number", 5n], ["undefined", undefined], ["null", null]]) {
          socket.onmessage = () => order.push("handler");
          const did = tried(() => (socket.onmessage = value));
          kept.push(`${name}: ${did === "ok" ? (socket.onmessage === value ? (value === null ? "none" : "kept") : socket.onmessage === null ? "none" : "something else") : did}`);
        }
        out.push(kept.join(", "));
        out.push(`after those: ${await deliver()}`);
        return out;
      }),
  },
  {
    name: "each of the four events has a handler set by name, called with the socket as this and the event, in its place among the listeners",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket moves a handler set in another's stead to the end",
      own: [
        "open: listener before",
        "open: handler with this the socket, 1 argument, an event true named open at the socket",
        "open: listener after",
        "open: prevented false",
        "message: listener before",
        "message: handler with this the socket, 1 argument, an event true named message at the socket",
        "message: listener after",
        "message: prevented false",
        "close: listener before",
        "close: handler with this the socket, 1 argument, an event true named close at the socket",
        "close: listener after",
        "close: prevented false",
        "the handlers are the ones set: true true true true",
        "error: listener before",
        "error: handler with this the socket, 1 argument, an event true named error at the socket",
        "error: listener after",
        "error: prevented false",
        "close: listener before",
        "close: handler with this the socket, 1 argument, an event true named close at the socket",
        "close: listener after",
        "close: prevented false",
        "the handlers are the ones set: true true",
      ],
    },
    run: async (env) => {
      const out = [];
      const follow = (socket, types) => {
        const order = [];
        const handlers = {};
        for (const type of types) {
          socket.addEventListener(type, () => order.push(`${type}: listener before`));
          socket[`on${type}`] = () => order.push(`${type}: first handler`);
          socket.addEventListener(type, () => order.push(`${type}: listener after`));
          handlers[type] = function (...given) {
            const event = given[0];
            order.push(`${type}: handler with this ${this === socket ? "the socket" : "something else"}, ${given.length} argument, an event ${event instanceof Event} named ${event.type} at ${event.target === socket ? "the socket" : "something else"}`);
            return false;
          };
          socket[`on${type}`] = handlers[type];
          socket.addEventListener(type, (e) => order.push(`${type}: prevented ${e.defaultPrevented}`));
        }
        return { order, same: () => types.map((type) => socket[`on${type}`] === handlers[type]).join(" ") };
      };
      const socket = new env.WebSocket(env.at("/echo"));
      const all = follow(socket, ["open", "message", "error", "close"]);
      const w = watch(socket);
      if (await w.opened()) {
        socket.send("x");
        await w.messages(1);
        socket.close(1000);
      }
      await w.done();
      await turn();
      out.push(...all.order, `the handlers are the ones set: ${all.same()}`);
      const refused = new env.WebSocket(env.at("/404"));
      const some = follow(refused, ["error", "close"]);
      await watch(refused).done();
      await turn();
      out.push(...some.order, `the handlers are the ones set: ${some.same()}`);
      return out;
    },
  },
  // Which listeners an event that is being delivered still reaches is the EventTarget's own affair, and Node's is
  // not a browser's there (one added meanwhile, before the last was called, is called too). Each WebSocket is held
  // beside the one that stands on the same EventTarget, so the two agree, in Node and in Chrome.
  {
    name: "a handler set, changed or taken off by a listener while the event is delivered",
    expect: "same",
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        const handler = (name) => () => order.push(name);
        let now = null;
        socket.addEventListener("message", () => {
          order.push("first listener");
          now?.();
          now = null;
        });
        socket.addEventListener("message", () => order.push("second listener"));
        now = () => (socket.onmessage = handler("handler"));
        out.push(`set for the first time: ${await deliver()}; the next message: ${await deliver()}`);
        now = () => (socket.onmessage = handler("another handler"));
        out.push(`another in its stead: ${await deliver()}`);
        now = () => (socket.onmessage = null);
        out.push(`taken off: ${await deliver()}; the next message: ${await deliver()}`);
        socket.onmessage = handler("handler");
        socket.addEventListener("message", () => order.push("third listener"));
        now = () => {
          socket.onmessage = null;
          socket.onmessage = handler("handler set again");
        };
        out.push(`taken off and set again: ${await deliver()}; the next message: ${await deliver()}`);
        return out;
      }),
  },
  {
    name: "a handler that sets another, or takes itself off, while it runs",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket adds the handler that the first one sets as a new listener, and calls it for the same message",
      own: [
        "the first message: listener before, first handler, listener after",
        "the second message: listener before, second handler, taken off: null, listener after",
        "the third message: listener before, listener after",
        "set again each time it runs: listener before, listener after, last listener, handler; the next message: listener before, listener after, last listener, handler",
      ],
    },
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        socket.addEventListener("message", () => order.push("listener before"));
        socket.onmessage = () => {
          order.push("first handler");
          socket.onmessage = () => {
            order.push("second handler");
            socket.onmessage = null;
            order.push(`taken off: ${socket.onmessage}`);
          };
        };
        socket.addEventListener("message", () => order.push("listener after"));
        for (const which of ["first", "second", "third"]) out.push(`the ${which} message: ${await deliver()}`);
        // A handler that takes itself off and sets itself again is still called once, and is then the last.
        const again = () => {
          order.push("handler");
          socket.onmessage = null;
          socket.onmessage = again;
        };
        socket.onmessage = again;
        socket.addEventListener("message", () => order.push("last listener"));
        socket.onmessage = null;
        socket.onmessage = again;
        socket.onmessage = null;
        socket.onmessage = again;
        out.push(`set again each time it runs: ${await deliver()}; the next message: ${await deliver()}`);
        return out;
      }),
  },
  {
    name: "a handler set by name beside listeners for the way down, for once, and of the same function",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket adds the handler as a listener, and a listener is added only once",
      own: [
        "all: listener, the function (given message), once, on the way down, the function (given message), the function (given message)",
        "again: listener, the function (given message), on the way down, the function (given message), the function (given message)",
        "the listener taken off: listener, the function (given message), on the way down, the function (given message); the handler is the function true",
        "and the one for the way down: listener, the function (given message), on the way down",
        "a listener for once, then the handler again: listener, on the way down, the function (given message), the function (given message); then: listener, on the way down, the function (given message)",
      ],
    },
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        const both = function (e) {
          order.push(`the function (given ${e.type})`);
        };
        socket.addEventListener("message", () => order.push("listener"));
        socket.onmessage = both;
        socket.addEventListener("message", () => order.push("once"), { once: true });
        socket.addEventListener("message", () => order.push("on the way down"), true);
        socket.addEventListener("message", both, { capture: true });
        socket.addEventListener("message", both);
        socket.addEventListener("message", both);
        out.push(`all: ${await deliver()}`);
        out.push(`again: ${await deliver()}`);
        socket.removeEventListener("message", both);
        out.push(`the listener taken off: ${await deliver()}; the handler is the function ${socket.onmessage === both}`);
        socket.removeEventListener("message", both, { capture: true });
        out.push(`and the one for the way down: ${await deliver()}`);
        socket.onmessage = null;
        socket.addEventListener("message", both, { once: true });
        socket.onmessage = both;
        out.push(`a listener for once, then the handler again: ${await deliver()}; then: ${await deliver()}`);
        return out;
      }),
  },
  {
    name: "a handler that gives false stops what an event of the page's own would do, and nothing of the socket's events",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket does nothing with what a handler gives",
      own: [
        "a message of the socket's, after a handler that gave false: cancelable false, prevented false",
        "a handler of message that gives false: dispatchEvent false, prevented true",
        "a handler of message that gives true: dispatchEvent true, prevented false",
        "a handler of message that gives nothing: dispatchEvent true, prevented false",
        "a handler of message that gives 0: dispatchEvent true, prevented false",
        "a handler of message that gives null: dispatchEvent true, prevented false",
        "a handler of message that gives \"\": dispatchEvent true, prevented false",
        "a handler of message that gives a false of its own class: dispatchEvent true, prevented false",
        "a handler of error that gives true: dispatchEvent true, prevented false",
        "a handler of error that gives false: dispatchEvent false, prevented true",
        "a handler of close that gives false: dispatchEvent false, prevented true",
        "a handler of open that gives false, of an event that cannot be stopped: dispatchEvent true, prevented false",
        "an object for a handler: dispatchEvent true, prevented false",
      ],
    },
    run: (env) =>
      delivering(env, async (socket, deliver, order) => {
        const out = [];
        socket.onmessage = () => false;
        socket.addEventListener("message", (e) => order.push(`cancelable ${e.cancelable}, prevented ${e.defaultPrevented}`));
        out.push(`a message of the socket's, after a handler that gave false: ${await deliver()}`);
        const sent = (type, handler, init = { cancelable: true }) => {
          socket[`on${type}`] = handler;
          const event = new Event(type, init);
          const went = socket.dispatchEvent(event);
          socket[`on${type}`] = null;
          return `dispatchEvent ${went}, prevented ${event.defaultPrevented}`;
        };
        for (const [name, value] of [["false", false], ["true", true], ["nothing", undefined], ["0", 0], ["null", null], ['""', ""], ["a false of its own class", new Boolean(false)]]) out.push(`a handler of message that gives ${name}: ${sent("message", () => value)}`);
        out.push(`a handler of error that gives true: ${sent("error", () => true)}`);
        out.push(`a handler of error that gives false: ${sent("error", () => false)}`);
        out.push(`a handler of close that gives false: ${sent("close", () => false)}`);
        out.push(`a handler of open that gives false, of an event that cannot be stopped: ${sent("open", () => false, {})}`);
        out.push(`an object for a handler: ${sent("message", { handleEvent: () => false })}`);
        return out;
      }),
  },
  {
    name: "a handler set by name is not added by the page's addEventListener, and a handler of one socket is not another's",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket adds and takes off a handler by the page's addEventListener and removeEventListener",
      own: [
        "the page's addEventListener and removeEventListener were called: never",
        "the handlers: two, of a function and a function; onopen null, null",
        "the first socket's handler: 4000, this the first true",
        "the second socket's handler: 4001, this the second true",
      ],
    },
    run: async (env) => {
      const out = [];
      const calls = [];
      const real = { add: EventTarget.prototype.addEventListener, remove: EventTarget.prototype.removeEventListener };
      const one = new env.WebSocket(env.at("/close?code=4000"));
      const other = new env.WebSocket(env.at("/close?code=4001"));
      const ws = [watch(one), watch(other)];
      const seen = [];
      EventTarget.prototype.addEventListener = function (...given) {
        calls.push(`add ${given[0]}`);
        return real.add.apply(this, given);
      };
      EventTarget.prototype.removeEventListener = function (...given) {
        calls.push(`remove ${given[0]}`);
        return real.remove.apply(this, given);
      };
      try {
        one.onclose = (e) => seen.push(`the first socket's handler: ${e.code}, this the first ${e.target === one}`);
        one.onopen = () => {};
        one.onopen = null;
        other.onclose = function (e) {
          seen.push(`the second socket's handler: ${e.code}, this the second ${this === other}`);
        };
      } finally {
        EventTarget.prototype.addEventListener = real.add;
        EventTarget.prototype.removeEventListener = real.remove;
      }
      out.push(`the page's addEventListener and removeEventListener were called: ${calls.join(", ") || "never"}`);
      out.push(`the handlers: ${one.onclose === other.onclose ? "one" : "two"}, of a ${typeof one.onclose} and a ${typeof other.onclose}; onopen ${one.onopen}, ${other.onopen}`);
      await Promise.all(ws.map((w) => w.done()));
      await turn();
      out.push(...seen.sort());
      return out;
    },
  },
  {
    name: "listeners can be taken off, added for once, and the page may send events of its own",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const order = [];
        const off = () => order.push("taken off");
        socket.addEventListener("message", off);
        socket.removeEventListener("message", off);
        socket.addEventListener("message", () => order.push("once"), { once: true });
        socket.addEventListener("message", { handleEvent: () => order.push("an object") });
        socket.send("x");
        socket.send("y");
        await w.messages(2);
        await turn();
        w.note(order.join(", "));
        socket.addEventListener("mine", (e) => w.note(`the page's own event: ${e.type}, state ${socket.readyState}`));
        w.note(`dispatchEvent: ${socket.dispatchEvent(new Event("mine"))}`);
        socket.close(1000);
      }),
  },
  {
    name: "the events are of the classes and with the fields a page expects",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/close?code=4000&reason=fields"));
      const w = watch(socket);
      const fields = (e) => `${e.type}: ${Object.prototype.toString.call(e)}, bubbles ${e.bubbles}, cancelable ${e.cancelable}, phase ${e.eventPhase}, prevented ${e.defaultPrevented}`;
      socket.addEventListener("open", (e) => w.note(fields(e)));
      socket.addEventListener("close", (e) => w.note(`${fields(e)}, a CloseEvent ${e instanceof CloseEvent}, an Event ${e instanceof Event}`));
      await w.closed();
      const echo = new env.WebSocket(env.at("/echo"));
      const w2 = watch(echo);
      echo.addEventListener("message", (e) => w2.note(`${fields(e)}, a MessageEvent ${e instanceof MessageEvent}, lastEventId "${e.lastEventId}", source ${e.source}, ports ${e.ports.length}`));
      await w2.opened();
      echo.send("x");
      await w2.messages(1);
      echo.close(1000);
      const failed = new env.WebSocket(env.at("/404"));
      const w3 = watch(failed);
      failed.addEventListener("error", (e) => w3.note(`${fields(e)}, an Event ${e instanceof Event}`));
      return [...(await w.done()), ...(await w2.done()), ...(await w3.done())];
    },
  },
  {
    name: "what waits on a promise goes on between one listener and the next",
    expect: "differs",
    why: "a browser calls each listener of its own events from outside any script, so what a listener left waiting on a promise runs before the next listener; the preview's WebSocket sends its events from a script, so it runs after the last listener. Nothing a script does can change that",
    inNode: { why: "Node's own WebSocket sends its events from a script too", own: ["first listener", "what the first listener left waiting", "second listener"] },
    preview: ["first listener", "second listener", "what the first listener left waiting"],
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/close?code=1000"));
      const order = [];
      socket.addEventListener("open", () => {
        order.push("first listener");
        void Promise.resolve().then(() => order.push("what the first listener left waiting"));
      });
      socket.addEventListener("open", () => order.push("second listener"));
      await watch(socket).done();
      return order;
    },
  },
  {
    name: "the events are the browser's own (isTrusted)",
    expect: "differs",
    why: "an event a script makes is never trusted: isTrusted is false on every event of the preview's WebSocket, and nothing a script does can make it true",
    inNode: { why: "Node's own WebSocket makes its events in a script too", own: ["open: isTrusted true", "close: isTrusted true"] },
    preview: ["open: isTrusted false", "close: isTrusted false"],
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/close?code=1000"));
      const seen = [];
      for (const type of ["open", "close"]) socket.addEventListener(type, (e) => seen.push(`${type}: isTrusted ${e.isTrusted}`));
      await watch(socket).done();
      return seen;
    },
  },
  {
    name: "ten sockets at once each have their own messages",
    expect: "same",
    run: async (env) => {
      const all = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          session(env, "/echo", async (socket, w) => {
            for (let k = 0; k < 5; k++) socket.send(`socket ${i} message ${k}`);
            await w.messages(5);
            socket.close(3000 + i);
          }),
        ),
      );
      return all;
    },
  },
  {
    name: "a class that extends WebSocket is a WebSocket with its own methods",
    expect: "same",
    run: async (env) => {
      class Chat extends env.WebSocket {
        constructor(url) {
          super(url, ["chat"]);
          this.greeting = "hello";
        }
        greet() {
          this.send(this.greeting);
        }
      }
      const socket = new Chat(env.at("/protocol?pick=chat"));
      const w = watch(socket);
      w.note(`a Chat ${socket instanceof Chat}, a WebSocket ${socket instanceof env.WebSocket}, an EventTarget ${socket instanceof EventTarget}, constructor ${socket.constructor === Chat ? "Chat" : "something else"}`);
      await w.opened();
      socket.greet();
      await w.messages(2);
      socket.close(1000);
      return w.done();
    },
  },
  {
    name: "the constants are on the class and on every socket, and cannot be changed",
    expect: "same",
    run: async (env) => {
      const WS = env.WebSocket;
      const socket = new WS(env.at("/close?code=1000"));
      const out = [`class: ${WS.CONNECTING} ${WS.OPEN} ${WS.CLOSING} ${WS.CLOSED}`, `socket: ${socket.CONNECTING} ${socket.OPEN} ${socket.CLOSING} ${socket.CLOSED}`, `prototype: ${WS.prototype.CONNECTING} ${WS.prototype.OPEN} ${WS.prototype.CLOSING} ${WS.prototype.CLOSED}`];
      try {
        socket.OPEN = 7;
      } catch {
        // strict code throws, and the value stays
      }
      out.push(`after socket.OPEN = 7: ${socket.OPEN}`);
      out.push(`after socket.readyState = 9: ${tried(() => (socket.readyState = 9))}, ${socket.readyState}`);
      out.push(`after socket.url = "x": ${tried(() => (socket.url = "x"))}, ${socket.url === env.at("/close?code=1000") ? "as it was" : socket.url}`);
      await watch(socket).done();
      return out;
    },
  },
  {
    name: "the constants on the class cannot be changed",
    expect: "same",
    run: async (env) => {
      const WS = env.WebSocket;
      const before = WS.OPEN;
      const did = tried(() => {
        "use strict";
        WS.OPEN = 7;
      });
      const after = WS.OPEN;
      // Put back whatever happened, so that the scenarios after this one are not disturbed.
      try {
        WS.OPEN = before;
      } catch {
        // it could not be changed: nothing to put back
      }
      return [`WebSocket.OPEN = 7: ${did}, then ${after}`];
    },
  },
  {
    name: "binaryType takes only blob and arraybuffer",
    expect: "same",
    inNode: { why: "Node's own WebSocket goes back to blob", own: [made("/echo"), opened, { note: "after arraybuffer, then nodebuffer: arraybuffer" }, message("ArrayBuffer of 3 bytes #ee64869a"), closed(1000, "", true)] },
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        socket.binaryType = "arraybuffer";
        socket.binaryType = "nodebuffer";
        w.note(`after arraybuffer, then nodebuffer: ${socket.binaryType}`);
        socket.send(pattern(3));
        await w.messages(1);
        socket.close(1000);
      }),
  },
  {
    name: "binaryType makes what it is given text, and a value that is then neither blob nor arraybuffer changes nothing",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket goes back to blob for anything but the two texts themselves, and makes nothing text",
      own: [
        "a number: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "null: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "undefined: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "true: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "no text: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "ArrayBuffer: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "BLOB: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "blob and a space: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "nodebuffer: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "an object: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "the class Blob: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "arraybuffer: from blob ok, arraybuffer; from arraybuffer ok, arraybuffer",
        "blob: from blob ok, blob; from arraybuffer ok, blob",
        "an object whose toString gives arraybuffer: from blob ok, arraybuffer; from arraybuffer ok, arraybuffer",
        "an object whose toString gives blob: from blob ok, blob; from arraybuffer ok, blob",
        "an object whose toString gives arraybuffer and whose valueOf gives blob: from blob ok, arraybuffer; from arraybuffer ok, arraybuffer",
        "an object that says by Symbol.toPrimitive that it is arraybuffer: from blob ok, arraybuffer; from arraybuffer ok, arraybuffer",
        "a String of arraybuffer: from blob ok, arraybuffer; from arraybuffer ok, arraybuffer",
        "a list of the one text blob: from blob ok, blob; from arraybuffer ok, blob",
        "a list of both: from blob ok, blob; from arraybuffer ok, arraybuffer",
        "a symbol: from blob TypeError: TypeError, blob; from arraybuffer TypeError: TypeError, arraybuffer",
        "a toString that throws: from blob RangeError: RangeError, blob; from arraybuffer RangeError: RangeError, arraybuffer",
        "an object with nothing to make text of: from blob TypeError: TypeError, blob; from arraybuffer TypeError: TypeError, arraybuffer",
        "asked for its text: once each time it is set",
      ],
    },
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/close?code=1000"));
      const out = [];
      let asked = 0;
      const values = [
        ["a number", 5],
        ["null", null],
        ["undefined", undefined],
        ["true", true],
        ["no text", ""],
        ["ArrayBuffer", "ArrayBuffer"],
        ["BLOB", "BLOB"],
        ["blob and a space", "blob "],
        ["nodebuffer", "nodebuffer"],
        ["an object", {}],
        ["the class Blob", Blob],
        ["arraybuffer", "arraybuffer"],
        ["blob", "blob"],
        ["an object whose toString gives arraybuffer", { toString: () => (asked++, "arraybuffer") }],
        ["an object whose toString gives blob", { toString: () => "blob" }],
        ["an object whose toString gives arraybuffer and whose valueOf gives blob", { toString: () => "arraybuffer", valueOf: () => "blob" }],
        ["an object that says by Symbol.toPrimitive that it is arraybuffer", { [Symbol.toPrimitive]: () => "arraybuffer", toString: () => "blob" }],
        ["a String of arraybuffer", new String("arraybuffer")],
        ["a list of the one text blob", ["blob"]],
        ["a list of both", ["blob", "arraybuffer"]],
        ["a symbol", Symbol("blob")],
        [
          "a toString that throws",
          {
            toString() {
              throw new RangeError("thrown by the page");
            },
          },
        ],
        ["an object with nothing to make text of", Object.create(null)],
      ];
      for (const [name, value] of values) {
        const from = (before) => {
          socket.binaryType = before;
          return `from ${before} ${tried(() => (socket.binaryType = value))}, ${socket.binaryType}`;
        };
        out.push(`${name}: ${from("blob")}; ${from("arraybuffer")}`);
      }
      out.push(`asked for its text: ${asked === 2 ? "once each time it is set" : `${asked} times for 2`}`);
      await watch(socket).done();
      return out;
    },
  },
  {
    name: "binaryType can be set in every state of the socket, and a value it does not know is ignored in each",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket goes back to blob",
      own: [
        made("/echo"),
        { note: "connecting (state 0): blob, then arraybuffer: arraybuffer, then text: arraybuffer" },
        opened,
        { note: "open (state 1): still arraybuffer, then blob: blob, then 5: blob, then arraybuffer: arraybuffer, then ArrayBuffer: arraybuffer" },
        message("ArrayBuffer of 4 bytes #f402b45"),
        { note: "closing (state 2): still arraybuffer, then blob: blob, then nodebuffer: blob, then arraybuffer: arraybuffer, then null: arraybuffer" },
        closed(1000, "", true),
        { note: "closed (state 3): still arraybuffer, then blob: blob, then nodebuffer: blob, then arraybuffer: arraybuffer, then undefined: arraybuffer" },
      ],
    },
    run: async (env) => {
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      w.note(`made: state ${socket.readyState}, binaryType ${socket.binaryType}, protocol "${socket.protocol}", extensions "${socket.extensions}", url ${socket.url}`);
      const set = (value) => `then ${typeof value === "string" ? value : String(value)}: ${((socket.binaryType = value), socket.binaryType)}`;
      w.note(`connecting (state ${socket.readyState}): ${socket.binaryType}, ${set("arraybuffer")}, ${set("text")}`);
      await w.opened();
      w.note(`open (state ${socket.readyState}): still ${socket.binaryType}, ${set("blob")}, ${set(5)}, ${set("arraybuffer")}, ${set("ArrayBuffer")}`);
      socket.send(pattern(4));
      await w.messages(1);
      socket.close(1000);
      w.note(`closing (state ${socket.readyState}): still ${socket.binaryType}, ${set("blob")}, ${set("nodebuffer")}, ${set("arraybuffer")}, ${set(null)}`);
      const trace = await w.done();
      w.note(`closed (state ${socket.readyState}): still ${socket.binaryType}, ${set("blob")}, ${set("nodebuffer")}, ${set("arraybuffer")}, ${set(undefined)}`);
      return trace;
    },
  },
  {
    name: "bytes come as the kind binaryType names when the message is given to the page: set between two messages, and set in a listener of one, for the next",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket goes back to blob for a value it does not know",
      own: [
        made("/echo"),
        opened,
        message("Blob of 1 bytes #50c5d1f"),
        { note: "in a listener of the first: set to arraybuffer" },
        message("ArrayBuffer of 2 bytes #f2766700"),
        { note: "in a listener of the second: set to nodebuffer, and it is arraybuffer" },
        message("ArrayBuffer of 3 bytes #ee64869a"),
        { note: "in a listener of the third: set to blob" },
        message("Blob of 4 bytes #f402b45"),
        { note: "in a listener of the fourth: set to ARRAYBUFFER, and it is blob" },
        message("Blob of 5 bytes #3b040abb"),
        message("text between"),
        { note: "between two messages: set to arraybuffer, then to a number, and it is arraybuffer" },
        message("ArrayBuffer of 6 bytes #75bf060"),
        { note: "what each listener was given, the one that set it and the one after it: a Blob and the same, an ArrayBuffer and the same, an ArrayBuffer and the same, a Blob and the same, a Blob and the same" },
        closed(1000, "", true),
      ],
    },
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const given = [];
        let n = 0;
        const kind = (data) => (data instanceof Blob ? "a Blob" : data instanceof ArrayBuffer ? "an ArrayBuffer" : `a ${typeof data}`);
        const setter = (e) => {
          n++;
          given.push(e.data);
          if (n === 1) w.note(`in a listener of the first: set to ${(socket.binaryType = "arraybuffer")}`);
          if (n === 2) w.note(`in a listener of the second: set to ${(socket.binaryType = "nodebuffer")}, and it is ${socket.binaryType}`);
          if (n === 3) w.note(`in a listener of the third: set to ${(socket.binaryType = "blob")}`);
          if (n === 4) w.note(`in a listener of the fourth: set to ${(socket.binaryType = "ARRAYBUFFER")}, and it is ${socket.binaryType}`);
        };
        const after = (e) => given.push(e.data);
        socket.addEventListener("message", setter);
        socket.addEventListener("message", after);
        // All on their way before the page hears of the first.
        for (const size of [1, 2, 3, 4, 5]) socket.send(pattern(size));
        await w.messages(5);
        // Every listener of the fifth has been called by then.
        await turn();
        socket.removeEventListener("message", setter);
        socket.removeEventListener("message", after);
        socket.send("text between");
        await w.messages(6);
        socket.binaryType = "arraybuffer";
        socket.binaryType = 7;
        w.note(`between two messages: set to arraybuffer, then to a number, and it is ${socket.binaryType}`);
        socket.send(pattern(6));
        await w.messages(7);
        const pairs = [];
        for (let i = 0; i < given.length; i += 2) pairs.push(`${kind(given[i])} and ${given[i] === given[i + 1] ? "the same" : kind(given[i + 1])}`);
        w.note(`what each listener was given, the one that set it and the one after it: ${pairs.join(", ")}`);
        socket.close(1000);
      }),
  },
  {
    name: "a Blob of a message is a Blob of no type and of the message's size, and bytes of none are a Blob or an ArrayBuffer of none",
    expect: "same",
    run: (env) =>
      session(env, "/echo", async (socket, w) => {
        const seen = [];
        socket.addEventListener("message", (e) => seen.push(e.data));
        socket.send(pattern(300));
        socket.send(new Uint8Array(0));
        await w.messages(2);
        socket.binaryType = "arraybuffer";
        socket.send(new Uint8Array(0));
        await w.messages(3);
        // Every listener of the third has been called by then.
        await turn();
        const [blob, none, buffer] = seen;
        w.note(`a Blob: ${Object.prototype.toString.call(blob)}, ${blob.constructor === Blob ? "of the class Blob itself" : "of another class"}, type "${blob.type}", size ${blob.size}, as text ${(await blob.slice(0, 3).text()).length} characters for 3 bytes`);
        w.note(`of no bytes: ${Object.prototype.toString.call(none)}, type "${none.type}", size ${none.size}`);
        w.note(`of no bytes, as an ArrayBuffer: ${Object.prototype.toString.call(buffer)}, ${buffer.byteLength} bytes${buffer.resizable ? ", and it can change its size" : ""}`);
        socket.close(1000);
      }),
  },
  {
    name: "a page's class with a field named binaryType hides the socket's own, which stays as it was and still decides what bytes come as",
    expect: "same",
    run: async (env) => {
      class Mine extends env.WebSocket {
        binaryType = "arraybuffer";
      }
      const socket = new Mine(env.at("/echo"));
      const w = watch(socket);
      const { get, set } = Object.getOwnPropertyDescriptor(env.WebSocket.prototype, "binaryType");
      const field = () => JSON.stringify(Object.getOwnPropertyDescriptor(socket, "binaryType"));
      w.note(`the field: ${field()}; the socket says ${socket.binaryType}, and its own, asked past the field, ${get.call(socket)}`);
      await w.opened();
      socket.send(pattern(3));
      await w.messages(1);
      socket.binaryType = "nodebuffer";
      w.note(`set to nodebuffer: the field: ${field()}; its own ${get.call(socket)}`);
      set.call(socket, "arraybuffer");
      socket.binaryType = "blob";
      w.note(`its own set to arraybuffer past the field, and the field to blob: the socket says ${socket.binaryType}, its own ${get.call(socket)}`);
      socket.send(pattern(4));
      await w.messages(2);
      delete socket.binaryType;
      w.note(`the field taken away: the socket says ${socket.binaryType}`);
      socket.close(1000);
      return w.done();
    },
  },
  {
    name: "an address with a fragment is refused",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket judges the address before it makes the subprotocols text",
      own: [
        "a fragment: DOMException: SyntaxError",
        "an empty fragment: DOMException: SyntaxError",
        "a fragment after a query: DOMException: SyntaxError",
        "a fragment, with http for ws: DOMException: SyntaxError",
        "a fragment, as a URL: DOMException: SyntaxError",
        "a fragment, and a subprotocol that is not valid: DOMException: SyntaxError",
        "a fragment, and subprotocols that cannot be made text: RangeError: RangeError",
        [made("/echo?x=%23part"), opened, message("x"), closed(1000, "", true)],
      ],
    },
    run: async (env) => {
      const fails = (error) => () => {
        throw error;
      };
      const out = [];
      const cases = [
        ["a fragment", env.at("/echo#part")],
        ["an empty fragment", env.at("/echo#")],
        ["a fragment after a query", env.at("/echo?x=1#part")],
        ["a fragment, with http for ws", env.at("/echo#part").replace(/^ws/, "http")],
        ["a fragment, as a URL", new URL(env.at("/echo#part"))],
        ["a fragment, and a subprotocol that is not valid", env.at("/echo#part"), "not valid"],
        // The subprotocols are made text before the address is judged.
        ["a fragment, and subprotocols that cannot be made text", env.at("/echo#part"), { toString: fails(new RangeError("the subprotocols")) }],
      ];
      for (const [name, address, protocols] of cases) {
        let socket;
        out.push(`${name}: ${tried(() => (socket = protocols === undefined ? new env.WebSocket(address) : new env.WebSocket(address, protocols)))}`);
        if (socket) {
          const w = watch(socket);
          if (await w.opened()) socket.close(1000);
          await w.closed();
        }
      }
      // A "#" that is written as %23 is no fragment: it is part of the path.
      out.push(
        await session(env, "/echo?x=%23part", async (socket, w) => {
          socket.send("x");
          await w.messages(1);
          socket.close(1000);
        }),
      );
      return out;
    },
  },
  {
    name: "subprotocols that are not valid are refused when the socket is made",
    expect: "same",
    run: async (env) => {
      const make = (protocols) => tried(() => new env.WebSocket(env.at("/echo"), protocols).close());
      return [
        `twice the same: ${make(["a", "a"])}`,
        `a space: ${make(["a b"])}`,
        `a comma: ${make("a,b")}`,
        `empty: ${make([""])}`,
        `empty text: ${make("")}`,
        `not ASCII: ${make(["caf\u00e9"])}`,
        `a control character: ${make(["a\u0001"])}`,
        `a separator: ${make(["a/b"])}`,
      ];
    },
  },
  {
    name: "subprotocols are taken as text is taken: a number, null, and anything that can be gone through",
    expect: "same",
    inNode: { why: "Node's own WebSocket takes an object for options of its own", own: ["a number: offered:5", "null: offered:null", "an object: DOMException: SyntaxError", "a set: offered:a, b", "numbers in a list: offered:1, 2"] },
    run: async (env) => {
      const out = [];
      for (const [name, protocols, first] of [["a number", 5, "5"], ["null", null, "null"], ["an object", {}, ""], ["a set", new Set(["a", "b"]), "a"], ["numbers in a list", [1, 2], "1"]]) {
        let socket;
        const did = tried(() => (socket = new env.WebSocket(env.at(`/protocol?pick=${first}`), protocols)));
        if (!socket) {
          out.push(`${name}: ${did}`);
          continue;
        }
        const w = watch(socket);
        await w.messages(1);
        socket.close(1000);
        out.push(`${name}: ${(await w.done()).find((t) => t.event === "message")?.data}`);
      }
      return out;
    },
  },
  {
    name: "subprotocols are converted before they are judged: what can be gone through entry by entry, anything else as one text",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket takes an object that cannot be gone through for options of its own",
      own: [
        "undefined: offered:",
        "true: offered:true",
        "a fraction: offered:5.5",
        "a generator: offered:x, y",
        "a String object: offered:a, b",
        "a String object of one letter twice: DOMException: SyntaxError",
        "a list of what is not text: offered:1, true, null, undefined, named",
        "a list of lists: offered:a, b",
        "a list with a list of two: DOMException: SyntaxError",
        "an object with a toString: offered:named",
        "a function: DOMException: SyntaxError",
        "a list with a hole in place of a length: DOMException: SyntaxError",
        "an object whose way through is null: DOMException: SyntaxError",
        "an object whose way through is no function: TypeError: TypeError",
        "an object whose way through gives no object: TypeError: TypeError",
        "an object whose way through gives a step that is no object: TypeError: TypeError",
        "a symbol: TypeError: TypeError",
        "a symbol in a list: TypeError: TypeError",
        "a big number: offered:7",
        "an object whose toString throws: RangeError: RangeError",
        "an entry whose toString throws: RangeError: RangeError",
        "a way through that throws: RangeError: RangeError",
        "an entry that cannot be made text, before one that is there twice: RangeError: RangeError",
        "an address and subprotocols that both cannot be made text: EvalError: EvalError",
        "an address that is none, and a symbol: TypeError: TypeError",
        "gone through: the address, the way through, next, a, next, b, next",
        "what is gone through and left early, at an entry that cannot be made text, is not told",
      ],
    },
    run: async (env) => {
      const fails = (error) => () => {
        throw error;
      };
      const out = [];
      // What is given, and the first of what is to be offered (which the server then chooses), if any.
      const cases = [
        ["undefined", undefined, null],
        ["true", true, "true"],
        ["a fraction", 5.5, "5.5"],
        ["a generator", (function* () {
          yield "x";
          yield "y";
        })(), "x"],
        ["a String object", new String("ab"), "a"],
        ["a String object of one letter twice", new String("aa")],
        ["a list of what is not text", [1, true, null, undefined, { toString: () => "named" }], "1"],
        ["a list of lists", [["a"], ["b"]], "a"],
        ["a list with a list of two", [["a", "b"]]],
        ["an object with a toString", { toString: () => "named" }, "named"],
        ["a function", () => "a"],
        ["a list with a hole in place of a length", { length: 1, 0: "a" }],
        ["an object whose way through is null", { [Symbol.iterator]: null }],
        ["an object whose way through is no function", { [Symbol.iterator]: 5 }],
        ["an object whose way through gives no object", { [Symbol.iterator]: () => 5 }],
        ["an object whose way through gives a step that is no object", { [Symbol.iterator]: () => ({ next: () => 5 }) }],
        ["a symbol", Symbol("a")],
        ["a symbol in a list", [Symbol("a")]],
        ["a big number", BigInt(7), "7"],
        ["an object whose toString throws", { toString: fails(new RangeError("the subprotocols")) }],
        ["an entry whose toString throws", ["a", { toString: fails(new RangeError("an entry")) }]],
        ["a way through that throws", { [Symbol.iterator]: fails(new RangeError("the way through")) }],
        ["an entry that cannot be made text, before one that is there twice", [{ toString: fails(new RangeError("an entry")) }, "a", "a"]],
      ];
      for (const [name, protocols, first] of cases) {
        let socket;
        const did = tried(() => (socket = new env.WebSocket(env.at(first == null ? "/protocol" : `/protocol?pick=${first}`), protocols)));
        if (!socket) {
          out.push(`${name}: ${did}`);
          continue;
        }
        const w = watch(socket);
        await w.messages(1);
        socket.close(1000);
        out.push(`${name}: ${(await w.done()).find((t) => t.event === "message")?.data}`);
      }
      // The address is made text first, then the subprotocols, and only then is either judged.
      out.push(`an address and subprotocols that both cannot be made text: ${tried(() => new env.WebSocket({ toString: fails(new EvalError("the address")) }, { toString: fails(new RangeError("the subprotocols")) }))}`);
      out.push(`an address that is none, and a symbol: ${tried(() => new env.WebSocket("ws://", Symbol("a")))}`);
      const order = [];
      const address = env.at("/protocol?pick=a");
      const entry = (value) => ({ toString: () => (order.push(value), value) });
      const steps = [entry("a"), entry("b")];
      const socket = new env.WebSocket({ toString: () => (order.includes("the address") || order.push("the address"), address) }, {
        [Symbol.iterator]: () => (order.push("the way through"), { next: () => (order.push("next"), steps.length ? { value: steps.shift(), done: false } : { done: true }) }),
      });
      const w = watch(socket);
      await w.messages(1);
      socket.close(1000);
      await w.done();
      out.push(`gone through: ${order.join(", ")}`);
      const told = [];
      tried(() => new env.WebSocket(address, { [Symbol.iterator]: () => ({ next: () => ({ value: { toString: fails(new RangeError("an entry")) }, done: false }), return: () => (told.push("told"), {}) }) }));
      out.push(`what is gone through and left early, at an entry that cannot be made text, is ${told.length ? "told" : "not told"}`);
      return out;
    },
  },
  {
    name: "a WebSocket cannot be made without an address, or without new",
    expect: "same",
    run: async (env) => {
      const sockets = [];
      const make = (fn) => tried(() => sockets.push(fn()));
      const out = [
        `without new: ${make(() => env.WebSocket(env.at("/echo")))}`,
        `without an address: ${make(() => new env.WebSocket())}`,
        `without new and without an address: ${make(() => env.WebSocket())}`,
        `with a symbol for an address: ${make(() => new env.WebSocket(Symbol("an address")))}`,
        `with a symbol for an address, and subprotocols: ${make(() => new env.WebSocket(Symbol("an address"), ["a"]))}`,
      ];
      for (const socket of sockets) {
        const w = watch(socket);
        if (await w.opened()) socket.close(1000);
        await w.closed();
      }
      return out;
    },
  },
  {
    name: "memory that is shared between threads is refused, itself and under a view, and so is memory that can change its size",
    expect: "same",
    inNode: {
      why: "Node's own WebSocket sends them, the memory itself as text",
      own: [
        made("/tally"),
        opened,
        { note: "a view of shared memory: TypeError: TypeError" },
        { note: "a DataView of shared memory: TypeError: TypeError" },
        { note: "a view of no bytes of shared memory: TypeError: TypeError" },
        { note: "shared memory itself: TypeError: TypeError" },
        { note: "memory that can change its size: TypeError: TypeError" },
        { note: "a view of memory that can change its size: TypeError: TypeError" },
        { note: "after close(), a view of shared memory: TypeError: TypeError" },
        closed(4000, "", true),
      ],
    },
    run: (env) =>
      session(env, "/tally", async (socket, w) => {
        // A page that is not isolated has no SharedArrayBuffer to make one with; the memory of a WebAssembly module is one all the same.
        const shared = typeof SharedArrayBuffer === "function" ? new SharedArrayBuffer(8) : new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer;
        const growing = new ArrayBuffer(8, { maxByteLength: 16 });
        w.note(`a view of shared memory: ${tried(() => socket.send(new Uint8Array(shared, 0, 4)))}`);
        w.note(`a DataView of shared memory: ${tried(() => socket.send(new DataView(shared, 0, 4)))}`);
        w.note(`a view of no bytes of shared memory: ${tried(() => socket.send(new Uint8Array(shared, 0, 0)))}`);
        w.note(`shared memory itself: ${tried(() => socket.send(shared))}`);
        w.note(`memory that can change its size: ${tried(() => socket.send(growing))}`);
        w.note(`a view of memory that can change its size: ${tried(() => socket.send(new Uint8Array(growing)))}`);
        await turn();
        socket.close(1000);
        w.note(`after close(), a view of shared memory: ${tried(() => socket.send(new Uint8Array(shared, 0, 4)))}`);
      }),
  },
  {
    name: "send() cannot be called with nothing, and undefined is not nothing",
    expect: "same",
    run: (env) =>
      session(env, "/tally", async (socket, w) => {
        w.note(`send(): ${tried(() => socket.send())}`);
        w.note(`send(undefined): ${tried(() => socket.send(undefined))}`);
        w.note(`send(undefined, "more"): ${tried(() => socket.send(undefined, "more"))}`);
        await turn();
        socket.close(1000);
      }),
  },
  {
    name: "what send() is given is judged before the socket's state: while connecting, while closing and when closed",
    expect: "same",
    run: async (env) => {
      const fails = (error) => () => {
        throw error;
      };
      const socket = new env.WebSocket(env.at("/tally"));
      const w = watch(socket);
      const sends = (when) =>
        w.note(
          `${when}: send() ${tried(() => socket.send())}; a symbol ${tried(() => socket.send(Symbol("a")))}; what cannot be made text ${tried(() => socket.send({ toString: fails(new RangeError("the data")) }))}; text ${tried(() => socket.send("text"))}; on what is no socket ${tried(() => socket.send.call({}))}`,
        );
      sends("connecting");
      if (await w.opened()) {
        socket.close(1000);
        sends("closing");
        await w.closed();
        sends("closed");
      }
      return w.done();
    },
  },
];
