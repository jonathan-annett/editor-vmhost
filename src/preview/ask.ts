// A service worker's part of the preview (see protocol.ts for the picture):
// which address of the box a request is for, and asking the editor for it.
// A request for /vm/<port>/<path> is not sent to the network: it is handed
// on to the editor, which fetches http://localhost:<port>/<path> inside the
// box, and the answer comes back on a port of the request's own.
//
// It knows no service worker: it is given the request, and a way to send
// it to the editor. So an editor with a worker of its own can call it too.

import { isPage, scriptInjector, type Injector } from "./inject.js";
import type { PreviewReply, PreviewRequest } from "./protocol.js";

/** A page of the box on the preview origin: /vm/<port>, and the path in the box after it. */
export const VM_PATH = /^\/vm\/(\d{1,5})(\/.*)?$/;

/** How long the editor may take to begin its answer. */
export const WAIT_MS = 60000;

/** What a request on the preview origin is: one for the box, one to send elsewhere on the origin, or neither. */
export type Where = { port: string; path: string } | { redirect: string } | null;

/**
 * Where a request for `url` goes. A page from the box also asks for
 * addresses that begin at the root ("/app.js", a link to "/about"). Those
 * belong to the port of the page that asked (`askers` gives the addresses
 * to learn it from: the page's own, then the referrer), and a navigation to
 * one is sent back under /vm/<port>/ so that the page it leads to still
 * says which port it came from. Null: not an address of the preview.
 */
export async function whereTo(url: URL, navigate: boolean, askers: () => Promise<(string | null | undefined)[]>): Promise<Where> {
  const direct = VM_PATH.exec(url.pathname);
  if (direct) {
    if (!direct[2]) return { redirect: `/vm/${direct[1]}/${url.search}` }; // so that relative addresses resolve
    return { port: direct[1]!, path: direct[2] + url.search };
  }
  let port: string | null = null;
  for (const from of await askers()) {
    const m = from && VM_PATH.exec(new URL(from).pathname);
    if (m) {
      port = m[1]!;
      break;
    }
  }
  if (!port) return null;
  const path = url.pathname + url.search;
  return navigate ? { redirect: `/vm/${port}${path}` } : { port, path };
}

/** A short answer in words, from the preview itself. */
export function plainText(status: number, message: string): Response {
  return new Response(message + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export interface AskOptions {
  /** The bytes of a script element to put into a page that is navigated to; none if left out. */
  pageScript?: Uint8Array | null;
  /** How long the editor may take to begin its answer. */
  waitMs?: number;
}

/** What is used of a request: a `Request`, or anything like one. */
export type AskedRequest = Pick<Request, "method" | "mode" | "headers" | "arrayBuffer">;

/**
 * Asks the editor for `path` at `port` of the box, and gives its answer as
 * a `Response` that streams. `send` hands the request to the editor (by
 * whatever way there is) together with the port its answer comes back on;
 * `transfer` is what must be handed over with them.
 */
export async function askBox(
  request: AskedRequest,
  to: { port: number; path: string },
  send: (request: PreviewRequest, back: MessagePort, transfer: Transferable[]) => void,
  options: AskOptions = {},
): Promise<Response> {
  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
  const { port1, port2 } = new MessageChannel();
  send({ port: to.port, path: to.path, method: request.method, headers: [...request.headers], body }, port2, body ? [port2, body] : [port2]);

  return new Promise((resolve) => {
    let out: ReadableStreamDefaultController<Uint8Array> | null = null;
    let inject: Injector | null = null;
    const timer = setTimeout(() => {
      port1.close();
      resolve(plainText(504, "The editor did not answer the preview."));
    }, options.waitMs ?? WAIT_MS);
    port1.onmessage = ({ data }: { data: PreviewReply }) => {
      if (data.type === "head") {
        clearTimeout(timer);
        const empty = request.method === "HEAD" || [101, 204, 205, 304].includes(data.status);
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) => void (out = controller),
          cancel: () => {
            port1.postMessage({ type: "cancel" });
            port1.close();
          },
        });
        const headers = new Headers(data.headers);
        // A page (in the frame, or in a frame of its own) gets the script.
        if (options.pageScript && !empty && request.mode === "navigate" && isPage(headers.get("content-type"))) inject = scriptInjector(options.pageScript);
        // A redirect is the browser's to follow: answer it as one.
        resolve(new Response(empty ? null : stream, { status: data.status, statusText: data.statusText, headers }));
      } else if (data.type === "chunk") {
        const bytes = new Uint8Array(data.bytes);
        for (const part of inject ? inject.push(bytes) : [bytes]) out?.enqueue(part);
      } else if (data.type === "end") {
        for (const part of inject ? inject.flush() : []) out?.enqueue(part);
        out?.close();
        port1.close();
      } else if (data.type === "error") {
        clearTimeout(timer);
        if (out) out.error(new Error(data.message));
        else resolve(plainText(data.status || 502, data.message));
        port1.close();
      }
    };
  });
}
