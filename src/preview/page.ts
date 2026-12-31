// The script of a page of the box (see protocol.ts for the picture). The
// preview's service worker puts it at the top of every such page. A
// WebSocket never reaches a service worker, so this replaces the page's
// WebSocket with one that hands the connection to the editor, which speaks
// it to localhost:<port> inside the box.
//
// It also keeps the page's last console messages and errors, for the
// editor's "look" (the bridge page reads them): what a program in the box is
// told when it asks what the preview shows.
//
// Only addresses of the box are taken over: this preview's own host (the
// page's port, or /vm/<port>/…) and localhost:<port>. Any other address gets
// the browser's own WebSocket, as on any page.

import { VM_PATH } from "./ask.js";

/** What the page's log keeps of one message. */
export interface PageLogEntry {
  level: "error" | "warn" | "log";
  text: string;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** A value as the console would show it, more or less. */
export function shown(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack || String(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

/** Where in the box `url` leads, for a page at `at`: { port, path, href }, or null if it is not the box's. */
export function boxSocket(url: unknown, at: { href: string; host: string; pathname: string }): { port: number; path: string; href: string } | null {
  let u: URL;
  try {
    u = new URL(String(url), at.href);
  } catch {
    return null; // the browser's own WebSocket says what is wrong with it
  }
  if (u.protocol === "http:") u.protocol = "ws:";
  if (u.protocol === "https:") u.protocol = "wss:";
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
  u.hash = "";
  const path = u.pathname + u.search;
  if (u.host === at.host) {
    const m = VM_PATH.exec(u.pathname);
    if (m) return { port: Number(m[1]), path: (m[2] || "/") + u.search, href: u.href };
    const own = VM_PATH.exec(at.pathname);
    return own ? { port: Number(own[1]), path, href: u.href } : null;
  }
  if (LOCAL.has(u.hostname)) return { port: Number(u.port) || (u.protocol === "wss:" ? 443 : 80), path, href: u.href };
  return null;
}

/** What is used of the page's window. */
export type PageWindow = Pick<Window, "addEventListener" | "location" | "navigator"> & { console: Console; WebSocket?: typeof WebSocket; __previewLog?: PageLogEntry[] };

/** Makes `win` a page of the box: keeps its console's last messages, and replaces its WebSocket. Once only. */
export function installPage(win: PageWindow): void {
  if (win.__previewLog) return;
  const log: PageLogEntry[] = [];
  Object.defineProperty(win, "__previewLog", { value: log });
  const note = (level: PageLogEntry["level"], parts: unknown[]) => {
    let text: string;
    try {
      text = parts.map(shown).join(" ");
    } catch {
      text = "(a message that could not be shown)";
    }
    log.push({ level, text: text.slice(0, 500) });
    if (log.length > 100) log.shift();
  };
  for (const [name, level] of [["error", "error"], ["warn", "warn"], ["log", "log"], ["info", "log"]] as const) {
    const real = win.console[name];
    win.console[name] = function (this: unknown, ...parts: unknown[]) {
      note(level, parts);
      return real.apply(this, parts);
    };
  }
  win.addEventListener(
    "error",
    (e) => {
      const target = e.target as { src?: string; href?: string; tagName?: string } | null;
      // A script, image or style sheet that did not load, or an error nothing caught.
      if (target && target !== (win as unknown)) note("error", ["Failed to load " + (target.src || target.href || target.tagName)]);
      else note("error", [(e.message || "Error") + (e.filename ? " (" + e.filename + ":" + e.lineno + ")" : "")]);
    },
    true,
  );
  win.addEventListener("unhandledrejection", (e) => note("error", ["Unhandled rejection: " + shown(e.reason)]));

  const Native = win.WebSocket;
  if (!Native) return;
  const open = new Set<PreviewWebSocket>();
  type Handler = ((event: Event) => void) | null;

  class PreviewWebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static [Symbol.hasInstance](x: unknown): boolean {
      return x instanceof Native! || Function.prototype[Symbol.hasInstance].call(this, x);
    }

    #port: MessagePort | null = null;
    #state = 0;
    #url = "";
    #protocol = "";
    #sends: Promise<unknown> = Promise.resolve();
    #on: Record<string, Handler> = { open: null, message: null, error: null, close: null };
    binaryType = "blob";

    constructor(url: string | URL, protocols: string | string[] = []) {
      const to = boxSocket(url, win.location);
      // Not the box's: the browser's own, which also reports a bad address as it always does.
      if (!to) return new Native!(url, protocols) as unknown as PreviewWebSocket;
      const list = typeof protocols === "string" ? [protocols] : [...protocols].map(String);
      if (list.some((p, i) => !TOKEN.test(p) || list.indexOf(p) !== i)) throw new DOMException("The subprotocols are not valid.", "SyntaxError");
      super();
      this.#url = to.href;
      const worker = win.navigator.serviceWorker?.controller;
      if (!worker) {
        // Told from a task, as a browser does: what the page does in this turn of its loop is in place first.
        const turn = new MessageChannel();
        turn.port1.onmessage = () => {
          turn.port1.close();
          this.#closed({ code: 1006, reason: "", clean: false });
        };
        turn.port2.postMessage(null);
        return;
      }
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      open.add(this);
      port1.onmessage = ({ data }) => {
        if (data?.type === "open") {
          if (this.#state !== 0) return; // closed while it was connecting
          this.#state = 1;
          this.#protocol = String(data.protocol || "");
          this.dispatchEvent(new Event("open"));
        } else if (data?.type === "message") {
          if (this.#state !== 1) return;
          const value = typeof data.data === "string" ? data.data : this.binaryType === "arraybuffer" ? data.data : new Blob([data.data]);
          this.dispatchEvent(new MessageEvent("message", { data: value, origin: new URL(this.#url).origin }));
        } else if (data?.type === "close") {
          this.#closed(data);
        }
      };
      worker.postMessage({ type: "preview:socket", socket: { port: to.port, path: to.path, protocols: list } }, [port2]);
    }

    #closed({ code, reason, clean }: { code?: unknown; reason?: unknown; clean?: unknown }): void {
      if (this.#state === 3) return;
      this.#state = 3;
      this.#port?.close();
      open.delete(this);
      if (!clean) this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new CloseEvent("close", { code: Number(code) || 1006, reason: String(reason || ""), wasClean: !!clean }));
    }

    get url(): string {
      return this.#url;
    }
    get readyState(): number {
      return this.#state;
    }
    get protocol(): string {
      return this.#protocol;
    }
    get extensions(): string {
      return "";
    }
    get bufferedAmount(): number {
      return 0;
    }
    get CONNECTING(): number {
      return 0;
    }
    get OPEN(): number {
      return 1;
    }
    get CLOSING(): number {
      return 2;
    }
    get CLOSED(): number {
      return 3;
    }

    send(data: unknown): void {
      if (this.#state === 0) throw new DOMException("The WebSocket is still connecting.", "InvalidStateError");
      if (this.#state !== 1) return;
      let bytes: string | ArrayBuffer | Promise<ArrayBuffer>;
      if (typeof data === "string") bytes = data;
      else if (data instanceof Blob) bytes = data.arrayBuffer();
      else if (data instanceof ArrayBuffer) bytes = data.slice(0);
      else if (ArrayBuffer.isView(data)) bytes = (data.buffer as ArrayBuffer).slice(data.byteOffset, data.byteOffset + data.byteLength);
      else bytes = String(data);
      // In order, also when a Blob has to be read first.
      this.#sends = this.#sends
        .then(() => bytes)
        .then((value) => {
          if (this.#state === 1) this.#port!.postMessage({ type: "send", data: value }, typeof value === "string" ? [] : [value]);
        })
        .catch(() => {});
    }

    close(code?: number, reason?: string): void {
      if (code !== undefined && !(code === 1000 || (Number.isInteger(code) && code >= 3000 && code <= 4999))) {
        throw new DOMException("The close code must be 1000, or between 3000 and 4999.", "InvalidAccessError");
      }
      const why = reason === undefined ? "" : String(reason);
      if (new TextEncoder().encode(why).length > 123) throw new DOMException("The close reason is too long.", "SyntaxError");
      if (this.#state >= 2) return;
      this.#state = 2;
      // After what was sent before it.
      this.#sends = this.#sends.then(() => this.#port?.postMessage({ type: "close", code: code ?? 1000, reason: why }));
    }

    /** The page is going away: say goodbye for it, as a browser would. */
    _leave(): void {
      if (this.#state < 2) this.#port?.postMessage({ type: "close", code: 1000, reason: "" });
      this.#port?.close();
    }

    #handler(type: string, fn: unknown): void {
      if (this.#on[type]) this.removeEventListener(type, this.#on[type]);
      this.#on[type] = typeof fn === "function" ? (fn as Handler) : null;
      if (this.#on[type]) this.addEventListener(type, this.#on[type]);
    }
    get onopen(): Handler {
      return this.#on.open!;
    }
    set onopen(fn: Handler) {
      this.#handler("open", fn);
    }
    get onmessage(): Handler {
      return this.#on.message!;
    }
    set onmessage(fn: Handler) {
      this.#handler("message", fn);
    }
    get onerror(): Handler {
      return this.#on.error!;
    }
    set onerror(fn: Handler) {
      this.#handler("error", fn);
    }
    get onclose(): Handler {
      return this.#on.close!;
    }
    set onclose(fn: Handler) {
      this.#handler("close", fn);
    }
  }

  win.addEventListener("pagehide", () => {
    for (const socket of open) socket._leave();
    open.clear();
  });
  win.WebSocket = PreviewWebSocket as unknown as typeof WebSocket;
}
