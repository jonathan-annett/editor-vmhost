// The script of a page of the box in its two forms, and a page to put it in:
// for the proof of the page's WebSocket (docs/ws-shim-proof.md).
//
// static/vm/__ws.js is made from src/preview/page.ts (scripts/preview-files.mjs).
// Everything is asked of both: of the module, and of the file as it is
// served, run with the same stand-ins for its globals, which is the check
// that what was made is the module.
import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { serveSocket, type BoxConnect } from "../../src/preview/host";
import { installPage, type PageLogEntry, type PageWindow } from "../../src/preview/page";
import type { ByteDuplex } from "../../src/preview/websocket";

const SERVED = readFileSync(join(import.meta.dirname, "../../static/vm/__ws.js"), "utf8");

/** Makes a window a page of the box. */
export type PageForm = (win: PageWindow) => void;
export const PAGE_FORMS: [string, PageForm][] = [
  ["the module", installPage],
  ["the file that is served", (win) => void new Function("window", "console", "location", "navigator", SERVED)(win, win.console, win.location, win.navigator)],
];

/**
 * The script as the first release that could be used served it (v0.1.1), kept as it was: a browser may still hold
 * it (the preview's service worker keeps the script for when there is no network), so the editor's side of now
 * must serve it as it was served then. It has the faults that have since been put right, and is run only for that.
 */
export const RELEASED_FILE = join(import.meta.dirname, "ws-script-v0.1.1.js");
export const RELEASED_FORM: PageForm = (win) => void new Function("window", "console", "location", "navigator", readFileSync(RELEASED_FILE, "utf8"))(win, win.console, win.location, win.navigator);

/** What the page's script hands its service worker. */
export interface Posted {
  message: { type: string; socket: { port: number; path: string; protocols: string[] } };
  port: MessagePort;
}
export type ShimSocket = WebSocket;
export interface ShimClass {
  new (url?: unknown, protocols?: unknown): ShimSocket;
  readonly CONNECTING: number;
  readonly OPEN: number;
  readonly CLOSING: number;
  readonly CLOSED: number;
  prototype: ShimSocket;
}

/** What a stand-in for the browser's own socket was made with, what it says, and what was asked of it. */
export interface StandInState {
  /** The socket: the page's own object, for the browser makes it for the page's class. */
  socket: WebSocket;
  url: unknown;
  protocols: unknown;
  readyState: number;
  bufferedAmount: number;
  extensions: string;
  protocol: string;
  /** Every binaryType it was given, in order: the last is what it says. */
  kinds: unknown[];
  /** The handlers set by name, as they were given. */
  on: Record<string, unknown>;
  /** Every send() and close(), with exactly the arguments given. */
  calls: { method: "send" | "close"; args: unknown[] }[];
  /** What send() and close() throw, if anything. */
  refuses: unknown;
}
const standIns = new WeakMap<object, StandInState>();

/**
 * The browser's own WebSocket, as far as the page's script uses it. Like a browser's, it is made for whatever
 * class it is asked to be made for, keeps what it knows of a socket where no script reaches (`StandInNative.of`
 * is a test's way there), and knows its own whatever their prototype: its attributes and methods are on its own
 * prototype, and asked of anything else they throw. It connects to nothing: a test says what it says, and tells
 * its events itself.
 */
export class StandInNative extends EventTarget {
  static of(socket: object): StandInState {
    const state = standIns.get(socket);
    if (!state) throw new TypeError("Illegal invocation");
    return state;
  }
  constructor(url: unknown, protocols: unknown) {
    super();
    standIns.set(this, { socket: this as unknown as WebSocket, url, protocols, readyState: 0, bufferedAmount: 0, extensions: "", protocol: "", kinds: ["blob"], on: { open: null, message: null, error: null, close: null }, calls: [], refuses: null });
  }
  get url(): unknown {
    return StandInNative.of(this).url;
  }
  get readyState(): number {
    return StandInNative.of(this).readyState;
  }
  get bufferedAmount(): number {
    return StandInNative.of(this).bufferedAmount;
  }
  get extensions(): string {
    return StandInNative.of(this).extensions;
  }
  get protocol(): string {
    return StandInNative.of(this).protocol;
  }
  get binaryType(): unknown {
    return StandInNative.of(this).kinds.at(-1);
  }
  set binaryType(value: unknown) {
    StandInNative.of(this).kinds.push(value);
  }
  send(...args: unknown[]): void {
    const state = StandInNative.of(this);
    state.calls.push({ method: "send", args });
    if (state.refuses) throw state.refuses;
  }
  close(...args: unknown[]): void {
    const state = StandInNative.of(this);
    state.calls.push({ method: "close", args });
    if (state.refuses) throw state.refuses;
  }
}
for (const type of ["open", "message", "error", "close"]) {
  Object.defineProperty(StandInNative.prototype, `on${type}`, {
    get(this: object) {
      return StandInNative.of(this).on[type];
    },
    set(this: object, value: unknown) {
      StandInNative.of(this).on[type] = value;
    },
    configurable: true,
    enumerable: true,
  });
}

/**
 * A page of the box with the script in it: its window as far as the script
 * uses it. `controller` is the page's service worker (null: none is in
 * charge of the page); without one named, what is posted to it is kept in
 * `posted`. `native` is the browser's own WebSocket; without one named it is
 * a stand-in, and what each one the script had made knows is in `natives`.
 */
export function page(install: PageForm, over: { at?: string; controller?: { postMessage(message: unknown, transfer: MessagePort[]): void } | null; native?: unknown } = {}) {
  const listeners = new Map<string, (event: never) => void>();
  const printed: { level: string; self: unknown; parts: unknown[] }[] = [];
  const posted: Posted[] = [];
  const natives: StandInState[] = [];
  class Own extends StandInNative {
    constructor(url: unknown, protocols: unknown) {
      super(url, protocols);
      natives.push(StandInNative.of(this));
    }
  }
  const print = (level: string) =>
    function (this: unknown, ...parts: unknown[]) {
      printed.push({ level, self: this, parts });
      return `printed by ${level}`;
    };
  const controller = over.controller === undefined ? { postMessage: (message: never, transfer: MessagePort[]) => void posted.push({ message, port: transfer[0]! }) } : over.controller;
  const win = {
    console: { error: print("error"), warn: print("warn"), log: print("log"), info: print("info"), debug: print("debug") },
    addEventListener: (type: string, listener: (event: never) => void) => void listeners.set(type, listener),
    location: new URL(over.at ?? "https://preview.example/vm/8000/app/"),
    navigator: { serviceWorker: controller ? { controller } : {} },
    WebSocket: over.native ?? Own,
  } as unknown as Omit<PageWindow, "WebSocket" | "console"> & { WebSocket: ShimClass; __previewLog: PageLogEntry[]; console: Record<string, (...parts: unknown[]) => unknown> };
  install(win as unknown as PageWindow);
  return { win, listeners, printed, posted, natives, WebSocket: win.WebSocket };
}

/** Everything that arrives on a port, and a way to wait for it. */
export function heard(port: MessagePort) {
  const got: unknown[] = [];
  let wake: (() => void) | null = null;
  port.onmessage = (e) => {
    got.push(e.data);
    wake?.();
  };
  return {
    got,
    /** Waits until `n` messages have arrived. */
    async until(n: number) {
      while (got.length < n) await new Promise<void>((r) => (wake = r));
      return got;
    },
  };
}

/**
 * A turn of the loop in which every message already posted on a port has
 * arrived: for showing that something did *not* happen. (Where something is
 * expected to happen, it is waited for instead.)
 */
export const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));

/** A connection of this machine as the stream of bytes the editor's WebSocket client speaks over. */
export function duplex(socket: net.Socket): ByteDuplex {
  return {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        socket.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
        socket.on("end", () => {
          try {
            controller.close();
          } catch {
            // closed already
          }
        });
        socket.on("error", () => {
          try {
            controller.close();
          } catch {
            // closed already
          }
        });
      },
      cancel: () => void socket.destroy(),
    }),
    writable: new WritableStream<Uint8Array>({
      write: (chunk) => new Promise<void>((resolve, reject) => socket.write(chunk, (err) => (err ? reject(err) : resolve()))),
      close: () => void socket.end(),
    }),
    close: () => void socket.destroy(),
  };
}

/** Connects to a port of this machine's localhost, as the box's connect does to a port of the box. */
export const connectLocal: BoxConnect = (port) =>
  new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => resolve(duplex(socket)));
    socket.once("error", reject);
  });

/**
 * The editor's side of a page's sockets, by the editor's own `serveSocket`
 * (as PreviewHost wires it), in place of the page's service worker: every
 * socket the page opens is spoken, as a real WebSocket, to this machine's
 * localhost. `connect` may be another way to get there.
 *
 * `order` is for a socket the page closes while it is still connecting,
 * where two things race: "connection first" holds back what the page says
 * until the connection is made, "goodbye first" holds back the connection
 * until the page has said something, and "open first" holds back what the
 * page says until the editor's side has said that the socket is open.
 *
 * `age` makes one side behave as it did in the first form of the socket's
 * messages (the script and the editor's code are not always of one version):
 * "an older editor" does not say what it takes when a socket opens, drops a
 * socket whose goodbye has no code, as its check of what a page sends did,
 * says of a close only whether it was clean, and puts a goodbye that comes
 * while the socket is connecting aside until it is open, where the one of
 * now gives the attempt up; "an older script" is not
 * told what the editor takes, so the script says what one from before said
 * (always a code), and is not told that a close has no error to tell, which
 * one from before does not look at. (The script of the first release itself
 * is RELEASED_FORM.)
 */
export function editorFor(connect: BoxConnect = connectLocal, order?: "connection first" | "goodbye first" | "open first", age?: "an older editor" | "an older script") {
  const ports = new Set<MessagePort>();
  const live = new Set<{ drop(): void }>();
  return {
    live,
    controller: {
      postMessage(message: unknown, transfer: MessagePort[]) {
        const back = transfer[0]!;
        ports.add(back);
        let said!: () => void;
        const first = new Promise<void>((r) => (said = r));
        let made!: () => void;
        // A turn after the connection is made: by then the editor has it.
        const connected = new Promise<void>((r) => (made = r)).then(() => new Promise<void>((r) => setTimeout(r, 0)));
        let open!: () => void;
        const opened = new Promise<void>((r) => (open = r));
        const served = serveSocket(
          (message as { socket?: unknown }).socket,
          async (port) => {
            if (order === "goodbye first") await first;
            try {
              return await connect(port);
            } finally {
              made();
            }
          },
          (down, list) => {
            if (down.type === "open") open();
            if (age && down.type === "open") return back.postMessage({ type: "open", protocol: down.protocol });
            if (age && down.type === "close") return back.postMessage({ type: "close", code: down.code, reason: down.reason, clean: down.clean });
            back.postMessage(down, list ?? []);
          },
          () => {
            live.delete(served);
            back.close();
          },
        );
        live.add(served);
        /** What was held back has been given: that the page let go of its port is heard after what it said before. */
        let given: Promise<void> = Promise.resolve();
        back.onmessage = (e) => {
          const up = e.data as { type?: unknown; code?: unknown } | null;
          // Before a goodbye could have no code, one without was no message a page could send: null to the check.
          const data: unknown = age === "an older editor" && up?.type === "close" && typeof up.code !== "number" ? null : e.data;
          if (order === "connection first") given = connected.then(() => served.up(data));
          else if (order === "open first" || (age === "an older editor" && up?.type === "close")) given = opened.then(() => served.up(data));
          else served.up(data);
          said();
        };
        back.addEventListener("close", () => void given.then(() => served.drop()));
      },
    },
    /** Ends what is still open. */
    close() {
      for (const s of [...live]) s.drop();
      for (const port of ports) port.close();
    },
  };
}
