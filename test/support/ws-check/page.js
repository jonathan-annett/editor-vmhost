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
    name: "an address that is not the box's gets the browser's own WebSocket",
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
    expect: "fault",
    why: "the preview's WebSocket gives back one of the browser's own for such an address, and that one is not of the page's class: its methods are missing (socket.greet is not a function)",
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
    expect: "fault",
    why: "a socket at such an address is the browser's own, with the browser's own prototype, which the page no longer has a name for: a send() the page wrapped is not called for it",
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
window.__ws = {
  /** Whether this page's WebSocket is the preview's. */
  shim: Array.isArray(window.__previewLog),
  list: everything.map(({ name, expect, why, racy, inNode, preview, orElse }) => ({ name, expect, why: why ?? null, racy: !!racy, inNode: inNode ?? null, preview: preview ?? null, orElse: orElse ?? null })),
  run: (name, port, dead) =>
    everything
      .find((s) => s.name === name)
      .run({ WebSocket: window.WebSocket, at: (path) => `ws://localhost:${port}${path}`, elsewhere: (path) => `ws://elsewhere.localhost:${port}${path}`, nowhere: `ws://localhost:${dead}/` }),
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
