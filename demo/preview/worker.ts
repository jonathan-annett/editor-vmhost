// The demo's own service worker for its preview origin: what an editor does
// that already has a worker there, and so cannot use the package's. It has
// business of its own, and for a page of the box it calls the package's
// parts: which address is meant (whereTo), asking the editor for it
// (askBox), and a script of its own address for the page's WebSocket.
import { askBox, plainText, whereTo } from "../../src/preview/ask";
import type { WorkerScope } from "../../src/preview/service-worker";
import { BRIDGE, HELLO, HELLO_TEXT, OWN, PAGE_SCRIPT } from "./site";

const scope = self as unknown as WorkerScope;
const pageScript = new TextEncoder().encode(`<script src="${PAGE_SCRIPT}"></script>`);

scope.addEventListener("install", (event) => event.waitUntil(scope.skipWaiting()));
scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));

/** The demo's page in the editor's frame: the way to the editor. */
async function bridge() {
  const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((c) => new URL(c.url).pathname === BRIDGE).pop() ?? null;
}

scope.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== scope.location.origin) return; // another site: the network's
  // The worker's own business.
  if (url.pathname === HELLO) return event.respondWith(Promise.resolve(new Response(HELLO_TEXT, { headers: { "content-type": "text/plain; charset=utf-8" } })));
  if (url.pathname.startsWith(OWN)) return; // the demo's own files: the network's
  // Everything else is the box's.
  event.respondWith(
    (async () => {
      const where = await whereTo(url, request.mode === "navigate", async () => [(event.clientId ? await scope.clients.get(event.clientId) : null)?.url, request.referrer]);
      if (!where) return plainText(404, "Not an address of the preview.");
      if ("redirect" in where) return Response.redirect(new URL(where.redirect, scope.location.href), 307);
      const to = await bridge();
      if (!to) return plainText(503, "The preview is not open in the demo.");
      return askBox(request, { port: Number(where.port), path: where.path }, (asked, _back, transfer) => to.postMessage({ type: "preview:request", request: asked }, transfer), { pageScript });
    })(),
  );
});

// A page's WebSocket, from the script put into it: its port goes the same way.
scope.addEventListener("message", (event) => {
  const back = event.ports[0];
  const data = event.data as { type?: unknown; socket?: unknown } | null;
  if (data?.type !== "preview:socket" || !back) return;
  event.waitUntil(
    bridge().then((to) => {
      if (to) to.postMessage({ type: "preview:socket", socket: data.socket }, [back]);
      else back.postMessage({ type: "close", code: 1006, reason: "", clean: false });
    }),
  );
});
