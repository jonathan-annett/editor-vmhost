// The editor's side of the preview (see protocol.ts): the answering of
// what the preview asks for, over a port (PreviewLink), and an iframe on the
// preview origin that makes that port (PreviewHost). It knows nothing of
// Linux: it is given a function that fetches from the box.

import { BRIDGE_PATH, MAX_SOCKETS, MAX_SOCKET_MESSAGE, SOCKET_FEATURES, boxUrl, checkLook, checkRequest, checkSocket, checkSocketUp, previewLocation, type PreviewLook, type PreviewReply, type SocketDown } from "./protocol.js";
import { runWebSocket, type ByteDuplex, type Socket } from "./websocket.js";

/** Fetches from the box: `url` is http://localhost:<port>/… as seen from inside it. */
export type BoxFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Connects to the box: a stream of bytes to `port` on its own localhost. Rejects if nothing listens there. */
export type BoxConnect = (port: number) => Promise<ByteDuplex>;

/** Headers of the browser's request that are not the box's business, or that the box's client sets itself. */
const DROP_REQUEST = new Set(["host", "connection", "content-length", "accept-encoding", "origin", "referer", "cookie", "upgrade", "keep-alive", "transfer-encoding", "te", "trailer", "proxy-authorization"]);
/** Headers of the box's answer that describe the connection, not the content, or that a page may not be given this way. */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie", "set-cookie2", "upgrade", "trailer", "proxy-authenticate"]);

/**
 * Answers one relayed request with the box's fetch: a head, the body in
 * chunks, then the end; or an error. `request` is unchecked. `fetch` is null
 * when there is no box to ask (Linux is not running).
 */
export async function answer(request: unknown, fetch: BoxFetch | null, reply: (message: PreviewReply, transfer?: Transferable[]) => void, signal?: AbortSignal): Promise<void> {
  const req = checkRequest(request);
  if (!req) return reply({ type: "error", status: 400, message: "Not a request the preview answers." });
  const url = boxUrl(req.port, req.path);
  if (!url) return reply({ type: "error", status: 400, message: "Not an address in the box." });
  if (!fetch) return reply({ type: "error", status: 503, message: "Linux is not running. Start it, and the server in it, then reload." });
  const headers = new Headers();
  for (const [name, value] of req.headers) if (!DROP_REQUEST.has(name)) headers.append(name, value);
  // The answer is passed on byte for byte, and the browser will not undo a compression it did not ask the network for.
  headers.set("accept-encoding", "identity");
  let res: Response;
  try {
    res = await fetch(url, { method: req.method, headers, body: req.body, signal, redirect: "manual" });
  } catch (err) {
    if (signal?.aborted) return;
    const refused = (err as { code?: string }).code === "ECONNREFUSED" || /ECONNREFUSED/.test(String(err));
    return reply({
      type: "error",
      status: 502,
      message: refused ? `Nothing is listening on port ${req.port} in Linux. Start your server there, on localhost or all addresses, then reload.` : `The server on port ${req.port} did not answer: ${(err as Error).message}`,
    });
  }
  const out: [string, string][] = [];
  res.headers.forEach((value, name) => {
    if (DROP_RESPONSE.has(name)) return;
    out.push([name, name === "location" ? previewLocation(value, req.port) : value]);
  });
  reply({ type: "head", status: res.status, statusText: res.statusText, headers: out });
  try {
    const reader = res.body?.getReader();
    for (;;) {
      const part = await reader?.read();
      if (!part || part.done) break;
      if (signal?.aborted) return void reader?.cancel().catch(() => {});
      // A copy with a buffer of its own, so that it can be handed over.
      const bytes = part.value.slice().buffer;
      reply({ type: "chunk", bytes }, [bytes]);
    }
    reply({ type: "end" });
  } catch (err) {
    if (!signal?.aborted) reply({ type: "error", status: 502, message: (err as Error).message });
  }
}

/**
 * Speaks one WebSocket for a page of the box: `request` is unchecked, `down`
 * goes to the page, and what the page sends is given to the returned
 * function. `connect` is null when there is no box. `done` is called once,
 * when the socket is over.
 */
export function serveSocket(request: unknown, connect: BoxConnect | null, down: (message: SocketDown, transfer?: Transferable[]) => void, done: () => void): { up(message: unknown): void; drop(): void } {
  let socket: Socket | null = null;
  let over = false;
  /** Whether the page was told that the socket is open: from then on there is a WebSocket to say a goodbye on. */
  let opened = false;
  // `error` is whether a browser would tell the page an error before this close: for every close that is not
  // clean but that of a connection that was open and just ended. Only then is anything said of it, and a script
  // that knows nothing of it tells an error before every close that is not clean, as the first ones did.
  const end = (code: number, reason: string, clean: boolean, error = !clean) => {
    if (over) return;
    over = true;
    down(clean || error ? { type: "close", code, reason, clean } : { type: "close", code, reason, clean, error: false });
    done();
  };
  /** Lets the socket go at once, with no goodbye: the connection is ended if there is one, and closed on arrival if not. */
  const giveUp = () => {
    if (socket) socket.abort();
    else end(1006, "", false);
  };
  const req = checkSocket(request);
  if (!req || !connect) {
    // As a browser reports any WebSocket that could not be opened.
    queueMicrotask(() => end(1006, "", false));
  } else {
    connect(req.port).then(
      (stream) => {
        if (over) return void Promise.resolve(stream.close?.()).catch(() => {});
        socket = runWebSocket(
          stream,
          // The page is the box's own, so the box's server is told so: servers that check the origin expect their own.
          { host: `localhost:${req.port}`, path: req.path, protocols: req.protocols, origin: `http://localhost:${req.port}`, maxMessage: MAX_SOCKET_MESSAGE },
          {
            onOpen: (protocol) => {
              opened = true;
              // The page's script is told what this side takes, so that it sends nothing an older one would refuse.
              down({ type: "open", protocol, features: [...SOCKET_FEATURES] });
            },
            onMessage: (data) => (typeof data === "string" ? down({ type: "message", data }) : down({ type: "message", data }, [data])),
            // The client says why it failed a server that broke the protocol, and with which code it told the
            // server so. A page is told of a failed connection only that it failed, as by a browser: 1006 and
            // no reason. A message over the bound is the editor's own refusal, and the page is told that. A
            // connection that was open and ended with no goodbye has not failed: the page is told 1006 and no error.
            onClose: (code, reason, clean, failed) => (clean || code === 1009 ? end(code, reason, clean) : end(1006, "", false, failed)),
          },
        );
      },
      () => end(1006, "", false),
    );
  }
  return {
    up(message) {
      const m = checkSocketUp(message);
      if (over) return;
      // A page that sends what a WebSocket could not is not served further.
      if (!m) return void (socket ? socket.abort() : end(1006, "", false));
      if (m.type === "send") socket?.send(m.data);
      else if (opened) socket!.close(m.code, m.reason);
      // A goodbye before the page was told the socket is open: the page gave the attempt up, as a browser's
      // close() while connecting fails the connection. It is let go at once and its place given back: a
      // handshake under way is cut off with no goodbye (there is no WebSocket yet to say one on), and a
      // connection still to come is closed when it arrives, with nothing spoken on it. A script that waits to
      // be told is told what a browser tells: a close that is not clean, and an error before it.
      else giveUp();
    },
    drop: giveUp,
  };
}

export interface PreviewLinkOptions {
  /** The box's fetch now, or null if there is no box. Asked at every request. */
  fetch: () => BoxFetch | null;
  /** The box's connect now, for WebSockets, or null if there is no box. Asked at every socket. */
  connect?: () => BoxConnect | null;
  /** The page in the frame changed (the user followed a link). */
  onLocation?: (port: number, path: string) => void;
}

/**
 * The editor's end of the port to its preview: what arrives on it is
 * answered with the box's fetch and connect, and the other end is told
 * where to go. It makes no frame and knows no origin.
 *
 * An editor whose preview has a service worker and pages of its own gives
 * the port it has to them with `take()`. Where that port leads is then the
 * editor's to answer for: nothing here can tell, and **pages of the box
 * must never be shown on the editor's own origin**. What arrives is
 * checked all the same, whoever sends it. An editor that gives the preview
 * an origin to itself uses `PreviewHost`, which makes the port.
 */
export class PreviewLink {
  private port: MessagePort | null = null;
  private wanted: { port: number; path: string } | null = null;
  private readonly inFlight = new Set<AbortController>();
  private readonly sockets = new Set<{ drop(): void }>();

  constructor(private readonly link: PreviewLinkOptions) {}

  /**
   * Takes `port` as the way to the preview, in place of the one before.
   * The other end began anew, so the pages that had sockets are gone, and
   * it is told where to go if that was said before.
   */
  take(port: MessagePort): void {
    this.port?.close();
    this.dropSockets();
    this.port = port;
    port.onmessage = (m) => this.fromBridge(m);
    if (this.wanted) port.postMessage({ type: "navigate", ...this.wanted });
  }

  /** Shows http://localhost:<port><path> of the box. */
  navigate(port: number, path = "/"): void {
    this.wanted = { port, path: path.startsWith("/") ? path : `/${path}` };
    this.port?.postMessage({ type: "navigate", ...this.wanted });
  }

  reload(): void {
    this.port?.postMessage({ type: "reload" });
  }

  /** Shows nothing: the page in the frame is let go (its sockets end), and the connection stays for other tabs. */
  blank(): void {
    this.wanted = null;
    this.port?.postMessage({ type: "blank" });
  }

  /**
   * What the page in the frame shows now, as text (and its markup, with
   * `html`). Rejects with the reason if there is nothing to look at.
   */
  look(html = false, timeoutMs = 3000): Promise<PreviewLook> {
    const port = this.port;
    if (!port) return Promise.reject(new Error("the preview is not connected yet"));
    return new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      const done = (fn: () => void) => {
        clearTimeout(timer);
        port1.close();
        fn();
      };
      const timer = setTimeout(() => done(() => reject(new Error("the preview did not answer"))), timeoutMs);
      port1.onmessage = (e) => {
        const seen = checkLook(e.data);
        done(() => (!seen ? reject(new Error("the preview gave no answer that could be read")) : "error" in seen ? reject(new Error(seen.error)) : resolve(seen)));
      };
      port.postMessage({ type: "look", html }, [port2]);
    });
  }

  /** Ends what is being answered, and lets the port go. */
  dispose(): void {
    for (const c of this.inFlight) c.abort();
    this.inFlight.clear();
    this.dropSockets();
    this.port?.close();
    this.port = null;
  }

  private fromBridge(m: MessageEvent): void {
    const data = m.data as { type?: string; request?: unknown; port?: unknown; path?: unknown } | null;
    if (data?.type === "location") {
      if (typeof data.port === "number" && typeof data.path === "string") this.link.onLocation?.(data.port, data.path.slice(0, 2048));
      return;
    }
    if (data?.type === "socket") return this.socket((m.data as { socket?: unknown }).socket, m.ports[0]);
    if (data?.type !== "request") return;
    const back = m.ports[0];
    if (!back) return;
    const abort = new AbortController();
    this.inFlight.add(abort);
    back.onmessage = (c) => {
      if ((c.data as { type?: string } | null)?.type === "cancel") abort.abort();
    };
    void answer(data.request, this.link.fetch(), (message, transfer) => back.postMessage(message, transfer ?? []), abort.signal).finally(() => {
      this.inFlight.delete(abort);
      back.close();
    });
  }

  private dropSockets(): void {
    for (const s of [...this.sockets]) s.drop();
    this.sockets.clear();
  }

  /** A page of the box opened a WebSocket: `back` is that socket's own port. */
  private socket(request: unknown, back: MessagePort | undefined): void {
    if (!back) return;
    if (this.sockets.size >= MAX_SOCKETS) {
      back.postMessage({ type: "close", code: 1006, reason: "", clean: false } satisfies SocketDown);
      return back.close();
    }
    const served = serveSocket(
      request,
      this.link.connect?.() ?? null,
      (message, transfer) => back.postMessage(message, transfer ?? []),
      () => {
        this.sockets.delete(served);
        back.close();
      },
    );
    this.sockets.add(served);
    back.onmessage = (e) => served.up(e.data);
    // The page went away without a goodbye (Chrome tells; elsewhere the page's own pagehide does).
    back.addEventListener("close", () => served.drop());
  }
}

export interface PreviewHostOptions extends PreviewLinkOptions {
  /** The preview origin ("https://preview.example"). Never the editor's own. */
  origin: string;
  /**
   * A frame of the editor's own making, for an editor whose preview has
   * pages of its own in place of the bridge page: it shows a page on the
   * preview origin that does as the bridge page does (bridge.ts). Nothing
   * of it is set or changed here: its address, what it is allowed and its
   * place in the page are the editor's. It is heard only while its page is
   * on `origin`. Left out, the frame is made here, and shows the bridge page.
   */
  frame?: HTMLIFrameElement;
}

/**
 * The preview's frame and its connection. Put `frame` in the page, then
 * `navigate()`. The frame is the bridge page on the preview origin; the
 * box's pages are shown in a frame inside it.
 */
export class PreviewHost extends PreviewLink {
  readonly frame: HTMLIFrameElement;
  private readonly onMessage = (e: MessageEvent) => this.message(e);
  private connected!: () => void;
  /** Settles once the bridge page is connected: from then on the preview origin's pages can be answered. */
  readonly ready = new Promise<void>((resolve) => (this.connected = resolve));

  constructor(private readonly opts: PreviewHostOptions) {
    super(opts);
    if (new URL(opts.origin).origin === location.origin) throw new Error("The preview origin must not be the editor's own.");
    if (opts.frame) this.frame = opts.frame;
    else {
      this.frame = document.createElement("iframe");
      this.frame.className = "preview-frame";
      this.frame.title = "Preview of a server in Linux";
      // Another origin, so scripts and its own origin's storage are safe to allow. It may not navigate the editor away.
      this.frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads");
      this.frame.referrerPolicy = "no-referrer";
      this.frame.src = new URL(BRIDGE_PATH, opts.origin).href;
    }
    window.addEventListener("message", this.onMessage);
  }

  /** The address of http://localhost:<port><path> of the box on the preview origin. */
  address(port: number, path = "/"): string {
    return new URL(`/vm/${port}${path.startsWith("/") ? path : `/${path}`}`, this.opts.origin).href;
  }

  override dispose(): void {
    window.removeEventListener("message", this.onMessage);
    super.dispose();
    // A frame the editor made is the editor's to take away.
    if (!this.opts.frame) this.frame.remove();
  }

  /** The bridge page says it is ready (again, after a reload of the frame): give it a port of its own. */
  private message(e: MessageEvent): void {
    if (e.origin !== new URL(this.opts.origin).origin || e.source !== this.frame.contentWindow) return;
    if ((e.data as { type?: string } | null)?.type !== "preview:ready") return;
    const channel = new MessageChannel();
    this.frame.contentWindow!.postMessage({ type: "preview:connect" }, new URL(this.opts.origin).origin, [channel.port2]);
    this.take(channel.port1);
    this.connected();
  }
}
