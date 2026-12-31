// The service worker of a preview origin that is the preview's alone (see
// protocol.ts for the picture). Its scope is the whole origin, which serves
// nothing else. It hands each request for the box to the bridge page, which
// passes it to the editor (ask.ts), and gives every page of the box the
// script that replaces its WebSocket (page.ts): a WebSocket never comes to
// a service worker, so that script asks the editor instead, and this worker
// only passes the socket's port on to the bridge page.
//
// An editor whose preview has a service worker of its own does not use this
// file: it calls ask.ts from that worker.

import { askBox, plainText, whereTo } from "./ask.js";
import { BRIDGE_SCRIPT_PATH, PAGE_SCRIPT_PATH, WORKER_PATH } from "./files.js";
import { BRIDGE_PATH } from "./protocol.js";

/** The preview's own files, kept for when there is no network (never the worker's own). */
export const OWN_FILES = [BRIDGE_PATH, BRIDGE_SCRIPT_PATH, PAGE_SCRIPT_PATH];
export const OWN_CACHE = "preview-own-v1";

/** A window the worker can see. */
export interface WorkerClient {
  readonly url: string;
  postMessage(message: unknown, transfer: Transferable[]): void;
}
interface Waiting {
  waitUntil(work: Promise<unknown>): void;
}
interface FetchAsked {
  readonly request: Request;
  readonly clientId: string;
  respondWith(response: Promise<Response>): void;
}
interface MessageAsked extends Waiting {
  readonly data: unknown;
  readonly ports: readonly MessagePort[];
}
/** What is used of a service worker's global scope (TypeScript has its types only in a library of its own). */
export interface WorkerScope {
  readonly location: { readonly origin: string; readonly href: string };
  readonly caches: CacheStorage;
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WorkerClient[]>;
    get(id: string): Promise<WorkerClient | undefined>;
    claim(): Promise<void>;
  };
  fetch(request: Request): Promise<Response>;
  skipWaiting(): Promise<void>;
  addEventListener(type: "install" | "activate", listener: (event: Waiting) => void): void;
  addEventListener(type: "fetch", listener: (event: FetchAsked) => void): void;
  addEventListener(type: "message", listener: (event: MessageAsked) => void): void;
}

/** Makes `scope` the preview's service worker. */
export function previewWorker(scope: WorkerScope): void {
  const pageScript = new TextEncoder().encode(`<script src="${PAGE_SCRIPT_PATH}"></script>`);

  scope.addEventListener("install", (event) => {
    // Its own files, kept from the start; a failure only means they are kept when first used.
    event.waitUntil(
      scope.caches
        .open(OWN_CACHE)
        .then((cache) => cache.addAll(OWN_FILES))
        .catch(() => {})
        .then(() => scope.skipWaiting()),
    );
  });
  scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));

  scope.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== scope.location.origin) return; // another site: the network's
    if (url.pathname.startsWith("/vm/__")) {
      // The preview's own files: the site's, and the kept copy when there is no network.
      if (event.request.method === "GET" && url.pathname !== WORKER_PATH) event.respondWith(own(event.request));
      return;
    }
    event.respondWith(respond(event, url));
  });

  /** One of the preview's own files (the bridge page, its script, the script put into pages): fresh, or as last seen. */
  async function own(request: Request): Promise<Response> {
    const cache = await scope.caches.open(OWN_CACHE);
    const key = new URL(request.url).pathname;
    try {
      const response = await scope.fetch(request);
      if (response.status === 200) await cache.put(key, response.clone()).catch(() => {});
      return response;
    } catch (err) {
      const saved = await cache.match(key);
      if (saved) return saved;
      throw err;
    }
  }

  async function bridgePage(): Promise<WorkerClient | null> {
    const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
    return windows.filter((c) => new URL(c.url).pathname === BRIDGE_PATH).pop() ?? null;
  }

  // A page's WebSocket (from the page's script): its port goes to the bridge page, and on to the editor.
  scope.addEventListener("message", (event) => {
    const back = event.ports[0];
    const data = event.data as { type?: unknown; socket?: unknown } | null;
    if (data?.type !== "preview:socket" || !back) return;
    event.waitUntil(
      bridgePage().then((bridge) => {
        if (bridge) bridge.postMessage({ type: "preview:socket", socket: data.socket }, [back]);
        else back.postMessage({ type: "close", code: 1006, reason: "", clean: false });
      }),
    );
  });

  async function respond(event: FetchAsked, url: URL): Promise<Response> {
    const request = event.request;
    const where = await whereTo(url, request.mode === "navigate", async () => [(event.clientId ? await scope.clients.get(event.clientId) : null)?.url, request.referrer]);
    if (!where) return plainText(404, "Not an address of the preview.");
    if ("redirect" in where) return Response.redirect(new URL(where.redirect, scope.location.href), 307);

    const bridge = await bridgePage();
    if (!bridge) return plainText(503, "The preview is not open in the editor.");
    return askBox(request, { port: Number(where.port), path: where.path }, (asked, _back, transfer) => bridge.postMessage({ type: "preview:request", request: asked }, transfer), { pageScript });
  }
}
