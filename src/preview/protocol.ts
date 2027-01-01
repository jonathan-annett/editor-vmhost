// The preview: pages served by a program inside a box (the Linux panel's
// machine, or anything else that can be fetched from) shown in the editor,
// without that program's pages ever running on the editor's origin.
//
//   editor page (origin E)                       preview origin P
//   ----------------------                       -----------------------------
//   PreviewHost (host.ts) --- MessagePort ---->  bridge page  /vm/__bridge.html
//     answers each request                         | relays
//     with the box's fetch                       service worker  /vm/__sw.js
//                                                  | answers the browser
//                                                inner frame  /vm/<port>/<path>
//
// The browser asks P for /vm/8000/app.js; P's service worker hands the
// request to the bridge page, which passes it over a MessagePort to the
// editor; the editor fetches http://localhost:8000/app.js *inside the box*
// and streams the answer back. Nothing goes over the network.
//
// P is another origin on purpose. Pages from the box are whatever the
// user's project and its dependencies serve; on the editor's origin they
// could read its storage (session keys, the folder, the Linux disk). On P
// they find nothing. So there is no same-origin mode: without a preview
// origin there is no preview.
//
// A WebSocket cannot go that way: the browser does not show them to a
// service worker. So the service worker puts a small script (/vm/__ws.js)
// into each page of the box, whose WebSocket hands the connection to the
// editor over a MessagePort of its own (by way of the service worker and
// the bridge page), and the editor speaks WebSocket (websocket.ts) to
// localhost:<port> inside the box:
//
//   page -> editor:  the opening PreviewSocket (with the port), then SocketUp
//   editor -> page:  SocketDown: open, messages, and one close at the end
//
// The page's script and the editor's code are not always of the same
// version: a browser may hold an older script, and an editor's tab that was
// open before an update shows pages that load a newer one. So these messages
// only ever gain: what is valid stays valid and means what it meant, a field
// that came later may be absent and then means what was done before it, and
// the script sends a form that came later only to an editor that said it
// takes it (`features`, on the open message).
//
// An editor whose preview origin has a service worker and pages of its own
// speaks the same messages by parts: ask.ts in its worker, page.ts in the
// pages of the box, and on the port it has to them, PreviewLink (host.ts).
//
// This file is the wire format, which the preview origin's own scripts
// (bridge.ts, service-worker.ts and page.ts, and the files made from them)
// speak too. It imports nothing.

/** The preview origin's own files live under this path; box pages are at /vm/<port>/…. */
export const PREVIEW_PREFIX = "/vm/";
export const BRIDGE_PATH = "/vm/__bridge.html";

/** A request the preview origin relays: what the browser asked of /vm/<port><path>. */
export interface PreviewRequest {
  /** The port in the box, on its own localhost. */
  port: number;
  /** Path and query, beginning with "/". */
  path: string;
  method: string;
  headers: [string, string][];
  body: ArrayBuffer | null;
}

/** What the host sends back on the request's own port, in this order: one head, chunks, then end or error. */
export type PreviewReply =
  | { type: "head"; status: number; statusText: string; headers: [string, string][] }
  | { type: "chunk"; bytes: ArrayBuffer }
  | { type: "end" }
  | { type: "error"; status: number; message: string };

/** The largest request body taken (an upload to the box's server). */
export const MAX_REQUEST_BODY = 64 * 1024 * 1024;
const MAX_HEADERS = 200;
const MAX_HEADER_BYTES = 64 * 1024;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/**
 * A request as it arrived over the port, checked. The other side is the
 * preview origin, where pages from the box run and can reach the bridge:
 * treat everything as hostile. Null if it is not a request we answer.
 */
export function checkRequest(x: unknown): PreviewRequest | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (typeof r.port !== "number" || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (typeof r.path !== "string" || !r.path.startsWith("/") || r.path.length > 8192 || /[\u0000-\u0020\u007f]/.test(r.path)) return null;
  if (typeof r.method !== "string" || !METHODS.has(r.method)) return null;
  if (!Array.isArray(r.headers) || r.headers.length > MAX_HEADERS) return null;
  let size = 0;
  const headers: [string, string][] = [];
  for (const h of r.headers) {
    if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== "string" || typeof h[1] !== "string") return null;
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(h[0]) || /[\r\n\u0000]/.test(h[1])) return null;
    size += h[0].length + h[1].length;
    headers.push([h[0].toLowerCase(), h[1]]);
  }
  if (size > MAX_HEADER_BYTES) return null;
  const body = r.body ?? null;
  if (body !== null && (!(body instanceof ArrayBuffer) || body.byteLength > MAX_REQUEST_BODY)) return null;
  if (body !== null && (r.method === "GET" || r.method === "HEAD")) return null;
  return { port: r.port, path: r.path, method: r.method, headers, body };
}

/**
 * The address in the box for a request: always its own localhost at that
 * port. Null if the path would lead anywhere else.
 */
export function boxUrl(port: number, path: string): string | null {
  const base = `http://localhost:${port}`;
  let url: URL;
  try {
    url = new URL(path, base);
  } catch {
    return null;
  }
  return url.origin === new URL(base).origin && !url.username && !url.password ? url.href : null;
}

/**
 * A Location header from the box's server, made to stay in the preview:
 * "/login" and "http://localhost:8000/login" both become "/vm/8000/login".
 * Other sites and relative paths are left as they are.
 */
export function previewLocation(value: string, port: number): string {
  if (value.startsWith("/") && !value.startsWith("//")) return `/vm/${port}${value}`;
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) {
      return `/vm/${url.port || (url.protocol === "https:" ? 443 : 80)}${url.pathname}${url.search}${url.hash}`;
    }
  } catch {
    // relative: the browser resolves it against the page, which is in the preview already
  }
  return value;
}

/** A WebSocket a page of the box wants: ws://localhost:<port><path> inside the box. */
export interface PreviewSocket {
  port: number;
  /** Path and query, beginning with "/". */
  path: string;
  /** Subprotocols offered. */
  protocols: string[];
}

/**
 * What the page sends on the socket's port: messages, and one goodbye.
 *
 * A goodbye has a code and a reason, or neither. The form with neither came later (the feature
 * "close-no-code"): it is the page's `close()` with no code, and the server is told a goodbye with no code. An
 * editor from before it takes a goodbye only with a code and drops a page that sends one without, so a script
 * sends that form only to an editor whose open message named the feature, and 1000 to any other.
 */
export type SocketUp = { type: "send"; data: string | ArrayBuffer } | { type: "close"; code: number; reason: string } | { type: "close"; code?: undefined; reason?: undefined };

/**
 * What the host sends on the socket's port: at most one open, messages, then one close.
 *
 * `features` on the open message came later and may be absent: an editor from before it sends none, and a script
 * from before it does not look at it. It names what this editor takes or says beyond the first form of these
 * messages (`SOCKET_FEATURES`). A script takes an absent list as an empty one, and a name it does not know as
 * nothing.
 *
 * `error` on the close message came later too (the feature "close-no-error"), and is only ever `false`, on a close
 * that is not clean: there is no error to tell the page before this close, because the connection did not fail. It
 * was open and ended with no goodbye from the server, or with none in answer to the page's in time, and a browser
 * tells a page of that with a close event alone. Absent, it means what a close that is not clean always meant: the
 * connection failed, and the page is told an error and then the close. So a script from before it tells an error
 * before every close that is not clean, as it always did, and the script of now does the same when an editor from
 * before it says only `clean`. A script takes nothing but `false` for it, and looks at it only when the close is
 * not clean and the page was told that the socket is open.
 */
export type SocketDown =
  | { type: "open"; protocol: string; features?: string[] }
  | { type: "message"; data: string | ArrayBuffer }
  | { type: "close"; code: number; reason: string; clean: boolean; error?: false };

/**
 * What the editor's side takes or says beyond the first form of the socket's messages, as it tells the page's
 * script when a socket opens. A name is added here with what it stands for, and none is ever taken away or given
 * another meaning.
 *   "close-no-code"   a goodbye from the page with neither code nor reason (`{ type: "close" }`) is taken.
 *   "close-no-error"  a close that is not clean says so when there is no error to tell the page (`error: false`).
 *                     A script need not look for this name: the close message says it itself, or does not.
 */
export const SOCKET_FEATURES: readonly string[] = ["close-no-code", "close-no-error"];

/** WebSockets open at once, over all pages of the preview. */
export const MAX_SOCKETS = 32;
/** The largest message passed either way. */
export const MAX_SOCKET_MESSAGE = 16 * 1024 * 1024;
const MAX_PROTOCOLS = 16;
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

function boxPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith("/") && path.length <= 8192 && !/[\u0000-\u0020\u007f]/.test(path);
}

/** A socket request as it arrived, checked like a request (the page is hostile). Null if it is not one. */
export function checkSocket(x: unknown): PreviewSocket | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (typeof r.port !== "number" || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (!boxPath(r.path) || r.path.includes("#")) return null;
  // The path goes into a request line as it is: it must be one the box's address would keep.
  const url = boxUrl(r.port, r.path);
  if (!url || new URL(url).pathname + new URL(url).search !== r.path) return null;
  if (!Array.isArray(r.protocols) || r.protocols.length > MAX_PROTOCOLS) return null;
  const protocols: string[] = [];
  for (const p of r.protocols) {
    if (typeof p !== "string" || !TOKEN.test(p) || protocols.includes(p)) return null;
    protocols.push(p);
  }
  return { port: r.port, path: r.path, protocols };
}

/** What a page sent on a socket's port, checked. Null if it is neither a message nor a goodbye. */
export function checkSocketUp(x: unknown): SocketUp | null {
  if (!x || typeof x !== "object") return null;
  const m = x as Record<string, unknown>;
  if (m.type === "send") {
    if (typeof m.data === "string") return m.data.length <= MAX_SOCKET_MESSAGE ? { type: "send", data: m.data } : null;
    return m.data instanceof ArrayBuffer && m.data.byteLength <= MAX_SOCKET_MESSAGE ? { type: "send", data: m.data } : null;
  }
  if (m.type === "close") {
    // With neither code nor reason: the page gave no code. A reason with no code is not a goodbye a WebSocket sends.
    if (m.code === undefined && m.reason === undefined) return { type: "close" };
    const code = m.code;
    if (typeof code !== "number" || !(code === 1000 || (Number.isInteger(code) && code >= 3000 && code <= 4999))) return null;
    if (typeof m.reason !== "string" || m.reason.length > 123) return null;
    return { type: "close", code, reason: m.reason };
  }
  return null;
}

/**
 * What the page in the preview's frame shows, as text: for a program in
 * the box that asks (it made the page, and cannot see it). Made by the
 * bridge page from the page itself, so every part of it is the box's word.
 */
export interface PreviewLook {
  port: number;
  /** Path and query in the box. */
  path: string;
  title: string;
  /** document.readyState. */
  state: string;
  /** The frame's size in CSS pixels. */
  width: number;
  height: number;
  /** The page's visible text. */
  text: string;
  textCut: boolean;
  /** The page's markup as it is now, if asked for. */
  html: string | null;
  htmlCut: boolean;
  /** The page's last console messages and errors, oldest first. */
  log: { level: "error" | "warn" | "log"; text: string }[];
}

export const MAX_LOOK_TEXT = 20000;
export const MAX_LOOK_HTML = 60000;
export const MAX_LOOK_LOG = 50;
const MAX_LOG_TEXT = 500;

/** The bridge page's answer to a look, checked and bounded: a look, a reason there is none, or null if it is neither. */
export function checkLook(x: unknown): PreviewLook | { error: string } | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (typeof r.error === "string") return { error: r.error.slice(0, 200) };
  const l = r.look as Record<string, unknown> | null | undefined;
  if (!l || typeof l !== "object") return null;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : null);
  const size = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 100000) : 0);
  if (typeof l.port !== "number" || !Number.isInteger(l.port) || l.port < 1 || l.port > 65535) return null;
  const path = str(l.path, 2048);
  const text = str(l.text, MAX_LOOK_TEXT);
  if (path === null || !path.startsWith("/") || text === null) return null;
  if (l.html !== null && typeof l.html !== "string") return null;
  if (!Array.isArray(l.log)) return null;
  const log: PreviewLook["log"] = [];
  for (const e of l.log.slice(-MAX_LOOK_LOG)) {
    const entry = e as Record<string, unknown> | null;
    const t = str(entry?.text, MAX_LOG_TEXT);
    if (t === null) return null;
    log.push({ level: entry?.level === "error" || entry?.level === "warn" ? entry.level : "log", text: t });
  }
  return {
    port: l.port,
    path,
    title: str(l.title, 300) ?? "",
    state: str(l.state, 20) ?? "",
    width: size(l.width),
    height: size(l.height),
    text,
    textCut: l.textCut === true,
    html: typeof l.html === "string" ? l.html.slice(0, MAX_LOOK_HTML) : null,
    htmlCut: l.htmlCut === true,
    log,
  };
}

/** A look as lines of text for a terminal: what is shown, the console, the visible text, and the markup if it is there. */
export function lookLines(look: PreviewLook, width = 400): string[] {
  const out = [`page: http://localhost:${look.port}${look.path}`, `title: ${look.title}`, `state: ${look.state}`, `window: ${look.width}x${look.height}`];
  const count = (level: string) => look.log.filter((e) => e.level === level).length;
  out.push(`console: ${count("error")} errors, ${count("warn")} warnings, ${count("log")} messages${look.log.length >= MAX_LOOK_LOG ? " (the last of more)" : ""}`);
  const wrapped = (text: string, prefix = "") => {
    for (const line of text.split(/\r?\n/)) {
      const flat = line.replace(/\s+/g, " ").trim();
      for (let i = 0; i < flat.length; i += width) out.push(prefix + flat.slice(i, i + width));
    }
  };
  if (look.log.length) {
    out.push("--- console");
    for (const e of look.log) wrapped(e.text.split(/\r?\n/)[0] ?? "", `[${e.level}] `);
  }
  out.push("--- text");
  if (look.text.trim()) wrapped(look.text);
  else out.push("(the page shows no text)");
  if (look.textCut) out.push("(more text follows, not shown)");
  if (look.html !== null) {
    out.push("--- html");
    wrapped(look.html);
    if (look.htmlCut) out.push("(more markup follows, not shown)");
  }
  return out;
}
