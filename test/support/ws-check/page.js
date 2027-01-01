// A page of the box for the check of the page's WebSocket in a browser
// (scripts/ws-shim-check.mjs). The same page is loaded twice: by itself,
// where WebSocket is the browser's own, and in the preview, where the
// preview's service worker has put its script into it. The check asks both
// the same things and compares.
import { delivering, scenarios, session, tried, watch } from "./ws-scenarios.mjs";

/** What only a browser can show: asked like the scenarios of ws-scenarios.mjs. `env.elsewhere` is an address that is not the box's. */
const browserScenarios = [
  {
    name: "an address is taken from the page's own: from its root, beside the page, with http for ws",
    expect: "same",
    run: async (env) => {
      const out = [];
      for (const address of ["/echo", "echo", `//${location.host}/echo`, env.at("/echo").replace(/^ws/, "http"), "?beside"]) {
        out.push(
          await session({ ...env, at: () => address }, "", async (socket, w) => {
            socket.send("x");
            await w.messages(1);
            socket.close(1000);
          }),
        );
      }
      return out;
    },
  },
  {
    name: "a handler that throws stops nothing: the other listeners are called, the events go on, and the page's error event tells of it",
    expect: "same",
    run: async (env) => {
      const errors = [];
      const onError = (e) => {
        errors.push(`${e.message} (${e.error instanceof Error ? "an Error" : typeof e.error})`);
        e.preventDefault();
      };
      window.addEventListener("error", onError);
      const socket = new env.WebSocket(env.at("/echo"));
      const w = watch(socket);
      const boom = (where) => () => {
        throw new Error(`thrown in ${where}`);
      };
      socket.onopen = boom("onopen");
      socket.addEventListener("open", () => w.note("a listener after the one that threw"));
      socket.onmessage = boom("onmessage");
      socket.onclose = boom("onclose");
      await w.opened();
      socket.send("x");
      await w.messages(1);
      socket.close(1000);
      const trace = await w.done();
      await new Promise((r) => setTimeout(r, 0));
      window.removeEventListener("error", onError);
      return [...trace, ...errors];
    },
  },
  {
    name: "what a handler set by name throws is told to the page as it is, the listeners after it are called, and a handler set in its stead is called in its place",
    expect: "same",
    run: async (env) => {
      const errors = [];
      const thrown = new Error("thrown by the handler");
      const onError = (e) => {
        errors.push(`${e.message} (${e.error === thrown ? "the error itself" : e.error instanceof Error ? e.error.constructor.name : typeof e.error})`);
        e.preventDefault();
      };
      const told = () => errors.splice(0).join(", ") || "nothing";
      window.addEventListener("error", onError);
      try {
        const out = await delivering(env, async (socket, deliver, order) => {
          const out = [];
          socket.addEventListener("message", () => order.push("listener before"));
          socket.onmessage = () => {
            order.push("handler");
            throw thrown;
          };
          socket.addEventListener("message", () => order.push("listener after"));
          out.push(`an error: ${await deliver()}; the page is told: ${told()}; the handler is still set: ${typeof socket.onmessage}`);
          socket.onmessage = () => {
            throw "text";
          };
          out.push(`text: ${await deliver()}; the page is told: ${told()}`);
          socket.onmessage = class Handler {};
          out.push(`a class, which cannot be called: ${await deliver()}; the page is told: ${told()}`);
          socket.onmessage = () => order.push("a handler that throws nothing");
          out.push(`then: ${await deliver()}; the page is told: ${told()}`);
          return out;
        });
        const refused = new env.WebSocket(env.at("/404"));
        const w = watch(refused);
        refused.onerror = () => {
          throw thrown;
        };
        refused.onclose = () => {
          throw thrown;
        };
        const trace = await w.done();
        await new Promise((r) => setTimeout(r, 0));
        return [...out, ...trace, `a socket that fails, whose handlers of error and close throw: the page is told: ${told()}`];
      } finally {
        window.removeEventListener("error", onError);
      }
    },
  },
  {
    name: "an address that is not the box's is connected to by the browser itself, and the page has a WebSocket like any other",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.elsewhere("/echo"));
      const w = watch(socket);
      w.note(`a WebSocket ${socket instanceof env.WebSocket}, an EventTarget ${socket instanceof EventTarget}, ${Object.prototype.toString.call(socket)}, bufferedAmount ${socket.bufferedAmount}`);
      await w.opened();
      socket.send("x");
      await w.messages(1);
      socket.close();
      return w.done();
    },
  },
  {
    name: "an address that is not the box's is refused as the browser's own refuses it, and is made text once",
    expect: "same",
    run: async (env) => {
      const fails = (error) => () => {
        throw error;
      };
      const out = [
        `a fragment: ${tried(() => new env.WebSocket(env.elsewhere("/echo#part")))}`,
        `an empty fragment: ${tried(() => new env.WebSocket(env.elsewhere("/echo#")))}`,
        `a fragment, and subprotocols that cannot be made text: ${tried(() => new env.WebSocket(env.elsewhere("/echo#part"), { toString: fails(new RangeError("the subprotocols")) }))}`,
        `a fragment, and a scheme that is none of a WebSocket's: ${tried(() => new env.WebSocket("ftp://localhost/#part"))}`,
        `no address that can be read: ${tried(() => new env.WebSocket("ws://"))}`,
      ];
      let asked = 0;
      const socket = new env.WebSocket({ toString: () => (asked++, env.elsewhere("/echo")) });
      const w = watch(socket);
      if (await w.opened()) socket.close(1000);
      out.push(await w.done(), `the address was made text ${asked} time(s)`);
      return out;
    },
  },
  {
    name: "undefined is an address like any other value: the one of that name beside the page",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(undefined);
      const w = watch(socket);
      w.note(`made: ${new URL(socket.url).pathname.split("/").pop()}`);
      if (await w.opened()) socket.close(1000);
      return w.done();
    },
  },
  {
    name: "a class that extends WebSocket has its own methods at an address that is not the box's, too",
    expect: "same",
    run: async (env) => {
      class Chat extends env.WebSocket {
        greet() {
          return "hello";
        }
      }
      const socket = new Chat(env.elsewhere("/echo"));
      const out = [`a Chat ${socket instanceof Chat}, greet is a ${typeof socket.greet}, its class is ${Object.getPrototypeOf(socket) === Chat.prototype ? "Chat" : "another"}`];
      const w = watch(socket);
      if (await w.opened()) socket.close(1000);
      await w.closed();
      return out;
    },
  },
  {
    name: "a change a page makes to WebSocket.prototype holds for every socket, also at an address that is not the box's",
    expect: "same",
    run: async (env) => {
      const proto = env.WebSocket.prototype;
      const real = proto.send;
      const wrapped = [];
      proto.send = function (data) {
        wrapped.push(data);
        return real.call(this, data);
      };
      try {
        const out = [];
        for (const [where, address] of [["the box's", env.at("/echo")], ["another", env.elsewhere("/echo")]]) {
          const socket = new env.WebSocket(address);
          const w = watch(socket);
          await w.opened();
          socket.send(`to ${where}`);
          await w.messages(1);
          socket.close(1000);
          await w.closed();
          out.push(`${where}: the page's send() saw ${JSON.stringify(wrapped.splice(0))}`);
        }
        return out;
      } finally {
        proto.send = real;
      }
    },
  },
  {
    name: "a class that extends WebSocket with a constructor, fields and methods of its own, and a class that extends that one, at an address that is not the box's",
    expect: "same",
    run: async (env) => {
      const out = [];
      class Chat extends env.WebSocket {
        room = "lobby";
        sent = [];
        constructor(room, protocols) {
          out.push("Chat's constructor, before super");
          super(env.elsewhere(`/protocol?pick=${room}`), protocols);
          out.push(`after super: room ${this.room}, state ${this.readyState}, a Chat ${this instanceof Chat}, url ${this.url}`);
          this.room = room;
        }
        greet() {
          this.send(`hello ${this.room}`);
        }
        send(data) {
          this.sent.push(data);
          super.send(data);
        }
        // The browser does not tell a socket's events by a dispatchEvent of the page's class.
        dispatchEvent(event) {
          out.push(`Chat's dispatchEvent was called for ${event.type}`);
          return super.dispatchEvent(event);
        }
      }
      class Loud extends Chat {
        volume = 2;
        greet() {
          this.send(`HELLO ${this.room}${"!".repeat(this.volume)}`);
        }
        get readyState() {
          return `${super.readyState}, says Loud`;
        }
      }
      for (const Class of [Chat, Loud]) {
        const socket = new Class("chat", ["other", "chat"]);
        const w = watch(socket);
        const proto = Object.getPrototypeOf(socket);
        out.push(
          `a ${Class.name}: ${socket instanceof Class}, a Chat ${socket instanceof Chat}, a Loud ${socket instanceof Loud}, a WebSocket ${socket instanceof env.WebSocket}, an EventTarget ${socket instanceof EventTarget}`,
          `its class is ${proto === Class.prototype ? Class.name : "another"}, its constructor ${socket.constructor === Class ? Class.name : "another"}, it is ${Object.prototype.toString.call(socket)}, its own properties are ${Object.keys(socket).join(" ")}`,
        );
        socket.onopen = function (e) {
          out.push(`onopen: this is ${this === socket ? "the socket" : "something else"}, the event's target is ${e.target === socket && e.currentTarget === socket ? "the socket" : "something else"}, protocol "${socket.protocol}"`);
        };
        if (await w.opened()) {
          await w.messages(1);
          socket.greet();
          await w.messages(2);
          socket.close(3001, "done");
        }
        out.push(...(await w.done()), `sent by ${Class.name}'s send: ${JSON.stringify(socket.sent)}`);
      }
      // What a class made is of that class, and of no other.
      const plain = new env.WebSocket(env.elsewhere("/close?code=1000"));
      const boxes = new env.WebSocket(env.at("/close?code=1000"));
      out.push(`one made by WebSocket at such an address: a Chat ${plain instanceof Chat}; one of the box's: a Chat ${boxes instanceof Chat}; Chat.prototype: a Chat ${Chat.prototype instanceof Chat}, a WebSocket ${Chat.prototype instanceof env.WebSocket}`);
      await Promise.all([watch(plain).done(), watch(boxes).done()]);
      // The class has no instanceof of its own.
      out.push(`the class has its own Symbol.hasInstance: ${Object.hasOwn(env.WebSocket, Symbol.hasInstance)}`);
      // Made for something that has no prototype to give, a socket has the prototype the browser gives it.
      const given = Reflect.construct(env.WebSocket, [env.elsewhere("/close?code=1000")], function () {}.bind(null));
      const its = Object.getPrototypeOf(given);
      out.push(`made for a function with no prototype: its prototype is ${its === env.WebSocket.prototype ? "WebSocket.prototype" : its === Object.prototype ? "Object.prototype" : "another"}, a WebSocket ${given instanceof env.WebSocket}`);
      // A class whose address the browser refuses: what it throws comes from the class's own `new`, and nothing of the class after super is done.
      class Refused extends env.WebSocket {
        field = out.push("a field of Refused was set");
        constructor(address, protocols) {
          super(address, protocols);
          out.push("Refused's constructor went on after super");
        }
      }
      out.push(
        `a fragment: ${tried(() => new Refused(env.elsewhere("/echo#part")))}`,
        `subprotocols that are not valid: ${tried(() => new Refused(env.elsewhere("/echo"), ["a", "a"]))}`,
        `a scheme that is none of a WebSocket's: ${tried(() => new Refused("ftp://elsewhere.localhost/"))}`,
      );
      return out;
    },
  },
  {
    name: "a socket of another realm's WebSocket is none of the page's, and one of the page's none of that realm's, at any address",
    expect: "same",
    run: async (env) => {
      const frame = document.body.appendChild(document.createElement("iframe"));
      try {
        const Theirs = frame.contentWindow.WebSocket;
        const out = [];
        for (const [where, address] of [["the box's", env.at("/close?code=1000")], ["another", env.elsewhere("/close?code=1000")]]) {
          const theirs = new Theirs(address);
          const mine = new env.WebSocket(address);
          out.push(`${where}: the frame's is a WebSocket of the page ${theirs instanceof env.WebSocket}, of the frame ${theirs instanceof Theirs}; the page's is a WebSocket of the page ${mine instanceof env.WebSocket}, of the frame ${mine instanceof Theirs}`);
          await Promise.all([watch(theirs).done(), watch(mine).done()]);
        }
        return out;
      } finally {
        frame.remove();
      }
    },
  },
  {
    name: "close() wrapped on WebSocket.prototype, and an attribute replaced there, hold for every socket, also at an address that is not the box's",
    expect: "same",
    run: async (env) => {
      const proto = env.WebSocket.prototype;
      const before = ["close", "send", "protocol", "binaryType"].map((name) => [name, Object.getOwnPropertyDescriptor(proto, name)]);
      const real = Object.fromEntries(before);
      const calls = [];
      proto.close = function (...args) {
        calls.push(`close ${JSON.stringify(args)}`);
        return real.close.value.apply(this, args);
      };
      proto.send = function (...args) {
        calls.push(`send of ${args.length}`);
        return real.send.value.apply(this, args);
      };
      Object.defineProperty(proto, "protocol", {
        ...real.protocol,
        get() {
          return `"${real.protocol.get.call(this)}", says the page`;
        },
      });
      Object.defineProperty(proto, "binaryType", {
        ...real.binaryType,
        set(value) {
          calls.push(`binaryType = ${value}`);
          real.binaryType.set.call(this, value);
        },
      });
      try {
        const out = [];
        for (const [where, address] of [["the box's", env.at("/protocol?pick=chat")], ["another", env.elsewhere("/protocol?pick=chat")]]) {
          const socket = new env.WebSocket(address, "chat");
          const w = watch(socket);
          out.push(`${where}: send() with nothing while connecting: ${tried(() => socket.send())}, with something: ${tried(() => socket.send("x"))}`);
          socket.binaryType = "arraybuffer";
          socket.binaryType = "neither";
          await w.opened();
          await w.messages(1);
          out.push(`protocol ${socket.protocol}, binaryType ${socket.binaryType}`, `close(5): ${tried(() => socket.close(5))}`);
          socket.close();
          socket.close(3000, "again");
          await w.closed();
          out.push(`the page's own were called: ${calls.splice(0).join(", ")}`, ...w.trace);
        }
        return out;
      } finally {
        for (const [name, descriptor] of before) Object.defineProperty(proto, name, descriptor);
      }
    },
  },
  {
    name: "the events of a socket at an address that is not the box's are of the browser's classes, with every field a page can read, on the socket",
    expect: "same",
    run: async (env) => {
      const socket = new env.WebSocket(env.elsewhere("/echo"));
      const out = [];
      const common = (e, socket) =>
        `${e.type}: a ${e.constructor.name}, ${Object.prototype.toString.call(e)}, target ${e.target === socket ? "the socket" : "something else"}, currentTarget ${e.currentTarget === socket ? "the socket" : "something else"}, srcElement ${e.srcElement === socket ? "the socket" : "something else"}, ` +
        `phase ${e.eventPhase}, bubbles ${e.bubbles}, cancelable ${e.cancelable}, composed ${e.composed}, defaultPrevented ${e.defaultPrevented}, path ${e.composedPath().length}, a time ${typeof e.timeStamp}, own properties ${Object.keys(e).filter((name) => name !== "isTrusted").join(" ") || "none"}`;
      socket.addEventListener("open", (e) => out.push(common(e, socket)));
      socket.addEventListener("message", (e) =>
        out.push(`${common(e, socket)}, data ${typeof e.data === "string" ? e.data : `${e.data.constructor.name} of ${e.data.size ?? e.data.byteLength}`}, origin ${e.origin}, lastEventId "${e.lastEventId}", source ${e.source}, ports ${Array.isArray(e.ports)} ${e.ports.length} ${Object.isFrozen(e.ports)}, the same data when asked again ${e.data === e.data}`),
      );
      socket.addEventListener("close", (e) => out.push(`${common(e, socket)}, code ${e.code}, reason "${e.reason}", wasClean ${e.wasClean}`));
      const w = watch(socket);
      await w.opened();
      socket.send("text");
      socket.send(new Uint8Array(3));
      await w.messages(2);
      socket.binaryType = "arraybuffer";
      socket.send(new Uint8Array(4));
      await w.messages(3);
      socket.close(3002, "bye");
      await w.closed();
      // One that fails: the error, and the close after it.
      const failing = new env.WebSocket(env.elsewhere("/404"));
      failing.addEventListener("error", (e) => out.push(common(e, failing)));
      await watch(failing).done();
      return out;
    },
  },
  {
    name: "thirty-three sockets can be open at once",
    expect: "differs",
    why: "the editor serves at most MAX_SOCKETS (32) at once, over all pages of the preview: one more is told an error and a close with 1006",
    preview: ["32 opened", "1 failed", '["error","close 1006 false"]'],
    run: async (env) => {
      const sockets = Array.from({ length: 33 }, () => new env.WebSocket(env.at("/echo")));
      const ws = sockets.map((s) => watch(s));
      const open = (await Promise.all(ws.map((w) => w.opened()))).filter(Boolean).length;
      for (const s of sockets) s.close(1000);
      const traces = await Promise.all(ws.map((w) => w.done()));
      const failed = traces.filter((t) => t.some((e) => e.event === "error"));
      return [`${open} opened`, `${failed.length} failed`, ...failed.map((t) => JSON.stringify(t.filter((e) => e.event).map((e) => (e.event === "close" ? `close ${e.code} ${e.wasClean}` : e.event))))];
    },
  },
];

/** How a property is defined, in a few words. */
function defined(object, key) {
  const d = Object.getOwnPropertyDescriptor(object, key);
  const flags = `${d.enumerable ? "enumerable" : "not enumerable"}, ${d.configurable ? "configurable" : "not configurable"}`;
  if (!("value" in d)) return `accessor (${d.get ? "get" : ""}${d.get && d.set ? ", " : ""}${d.set ? "set" : ""}), ${flags}`;
  const value = typeof d.value === "function" ? `function of ${d.value.length}` : typeof d.value === "object" ? "object" : `${typeof d.value} ${String(d.value)}`;
  return `${value}, ${d.writable ? "writable" : "not writable"}, ${flags}`;
}
const all = (object) => Object.fromEntries(Reflect.ownKeys(object).map((key) => [String(key), defined(object, key)]));

/** The WebSocket interface as a script finds it: every own property of the class, its prototype and a socket. */
async function reflect(address) {
  const WS = window.WebSocket;
  const socket = new WS(address);
  const chain = [];
  for (let p = Object.getPrototypeOf(socket); p; p = Object.getPrototypeOf(p)) chain.push(p.constructor.name);
  const inAll = [];
  for (const key in socket) inAll.push(key);
  const brand = (name) => tried(() => Object.getOwnPropertyDescriptor(WS.prototype, name).get.call({}));
  const out = {
    "the class": all(WS),
    "the prototype": all(WS.prototype),
    "a socket": all(socket),
    "in general": {
      "the class is a": typeof WS,
      "the class as text is the browser's own": /\[native code\]/.test(Function.prototype.toString.call(WS)),
      "the class's parent": Object.getPrototypeOf(WS) === EventTarget ? "EventTarget" : String(Object.getPrototypeOf(WS)),
      "a socket's chain": chain.join(" > "),
      "a socket as text": Object.prototype.toString.call(socket),
      "the prototype as text": Object.prototype.toString.call(WS.prototype),
      "a socket's constructor is the class": socket.constructor === WS,
      "for … in a socket": inAll.join(" "),
      "readyState of something that is no socket": brand("readyState"),
      "send by something that is no socket": tried(() => WS.prototype.send.call({}, "x")),
    },
  };
  await watch(socket).done();
  return out;
}

const everything = [...scenarios, ...browserScenarios];
/** What a scenario is given: the box's server for its addresses, or the same server by a name that is not the box's (`there`). */
const envFor = (port, dead, there) => ({
  WebSocket: window.WebSocket,
  at: (path) => `ws://${there ? "elsewhere.localhost" : "localhost"}:${port}${path}`,
  elsewhere: (path) => `ws://elsewhere.localhost:${port}${path}`,
  nowhere: `ws://${there ? "elsewhere.localhost" : "localhost"}:${dead}/`,
});
window.__ws = {
  /** Whether this page's WebSocket is the preview's. */
  shim: Array.isArray(window.__previewLog),
  list: everything.map(({ name, expect, why, racy, inNode, preview, orElse }) => ({ name, expect, why: why ?? null, racy: !!racy, inNode: inNode ?? null, preview: preview ?? null, orElse: orElse ?? null, shared: scenarios.some((s) => s.name === name) })),
  run: (name, port, dead) => everything.find((s) => s.name === name).run(envFor(port, dead, false)),
  /** A scenario of ws-scenarios.mjs with every address it uses one that is not the box's. */
  runElsewhere: (name, port, dead) => scenarios.find((s) => s.name === name).run(envFor(port, dead, true)),
  reflect,
  /**
   * Whose the WebSocket class is where the script is not put: in a worker of the page, and in a frame the page made
   * with no address. Both have the same name: the browser's own is told by its text, which no script can have.
   */
  async elsewhere() {
    const whose = (text) => (/\[native code\]/.test(text) ? "the browser's own" : "the preview's");
    const worker = new Worker(URL.createObjectURL(new Blob(["postMessage(Function.prototype.toString.call(WebSocket))"], { type: "text/javascript" })));
    const inWorker = await new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data)));
    worker.terminate();
    const frame = document.body.appendChild(document.createElement("iframe"));
    const inFrame = frame.contentWindow.Function.prototype.toString.call(frame.contentWindow.WebSocket);
    frame.remove();
    return { "in the page": whose(Function.prototype.toString.call(WebSocket)), "in a worker": whose(inWorker), "in a frame with no address": whose(inFrame) };
  },
  /** Opens a socket and leaves it open: for what the server is told when the page goes away. */
  leaveOpen: async (address) => (await watch(new WebSocket(address)).opened()) && true,
};
