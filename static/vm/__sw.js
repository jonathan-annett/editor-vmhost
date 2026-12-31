// The service worker of the preview origin (src/client/preview/protocol.ts
// has the picture). Its scope is the whole origin, which serves nothing
// else. A request for /vm/<port>/<path> is not sent to the network: it is
// handed to the bridge page, which passes it to the editor, which fetches
// http://localhost:<port>/<path> inside the box.
//
// A page from the box also asks for addresses that begin at the root
// ("/app.js", a link to "/about"). Those belong to the port of the page that
// asked, and a navigation to one is sent back under /vm/<port>/ so that the
// page it leads to still says which port it came from.

//
// A WebSocket never comes here. So every page of the box is given a script
// (/vm/__ws.js) whose WebSocket asks the editor instead, and this worker
// only passes that socket's port on to the bridge page.

const VM = /^\/vm\/(\d{1,5})(\/.*)?$/;
const WAIT_MS = 60000;
const WS_SCRIPT = new TextEncoder().encode('<script src="/vm/__ws.js"></script>');
/** How much of a page is looked at for the place to put the script. */
const LOOK = 4096;

self.addEventListener("install", (event) => {
  // Its own files, kept from the start (docs/offline.md); a failure only means they are kept when first used.
  event.waitUntil(
    caches
      .open("preview-own-v1")
      .then((cache) => cache.addAll(["/vm/__bridge.html", "/vm/__bridge.js", "/vm/__ws.js"]))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return; // another site: the network's
  if (url.pathname.startsWith("/vm/__")) {
    // The preview's own files: the site's, and the kept copy when there is no network (docs/offline.md).
    if (event.request.method === "GET" && url.pathname !== "/vm/__sw.js") event.respondWith(own(event.request));
    return;
  }
  event.respondWith(respond(event, url));
});

/** One of the preview's own files (the bridge page, its script, the script put into pages): fresh, or as last seen. */
async function own(request) {
  const cache = await caches.open("preview-own-v1");
  const key = new URL(request.url).pathname;
  try {
    const response = await fetch(request);
    if (response.status === 200) await cache.put(key, response.clone()).catch(() => {});
    return response;
  } catch (err) {
    const saved = await cache.match(key);
    if (saved) return saved;
    throw err;
  }
}

async function bridgePage() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((c) => new URL(c.url).pathname === "/vm/__bridge.html").pop() ?? null;
}

// A page's WebSocket (from /vm/__ws.js): its port goes to the bridge page, and on to the editor.
self.addEventListener("message", (event) => {
  const back = event.ports[0];
  if (event.data?.type !== "preview:socket" || !back) return;
  event.waitUntil(
    bridgePage().then((bridge) => {
      if (bridge) bridge.postMessage({ type: "preview:socket", socket: event.data.socket }, [back]);
      else back.postMessage({ type: "close", code: 1006, reason: "", clean: false });
    }),
  );
});

/**
 * Puts the WebSocket script into an HTML page as it streams by: first thing
 * in <head>, so that it runs before the page's own scripts (after <html> or
 * the doctype if there is no <head>; never before the doctype, which would
 * change how the page is laid out). `push` and `flush` give what to pass on.
 */
function scriptInjector() {
  let held = new Uint8Array(0);
  let done = false;
  const place = (final) => {
    // One character a byte, so that a place in the text is a place in the bytes.
    const start = new TextDecoder("latin1").decode(held.subarray(0, LOOK));
    const head = /<head(\s[^>]*)?>/i.exec(start);
    if (!head && !final && held.length < LOOK) return null;
    const m = head ?? /<html(\s[^>]*)?>/i.exec(start) ?? /<!doctype[^>]*>/i.exec(start);
    return m ? m.index + m[0].length : 0;
  };
  const cut = (final) => {
    const at = place(final);
    if (at === null) return [];
    done = true;
    const out = [held.subarray(0, at), WS_SCRIPT, held.subarray(at)].filter((part) => part.length);
    held = new Uint8Array(0);
    return out;
  };
  return {
    push(bytes) {
      if (done) return [bytes];
      const next = new Uint8Array(held.length + bytes.length);
      next.set(held);
      next.set(bytes, held.length);
      held = next;
      return cut(false);
    },
    flush: () => (done ? [] : cut(true)),
  };
}

function text(status, message) {
  return new Response(message + "\n", { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

async function portOf(event) {
  const client = event.clientId ? await self.clients.get(event.clientId) : null;
  for (const from of [client?.url, event.request.referrer]) {
    const m = from && VM.exec(new URL(from).pathname);
    if (m) return m[1];
  }
  return null;
}

async function respond(event, url) {
  const request = event.request;
  const direct = VM.exec(url.pathname);
  let port, path;
  if (direct) {
    if (!direct[2]) return Response.redirect(`/vm/${direct[1]}/${url.search}`, 307); // so that relative addresses resolve
    port = direct[1];
    path = direct[2] + url.search;
  } else {
    port = await portOf(event);
    if (!port) return text(404, "Not an address of the preview.");
    path = url.pathname + url.search;
    if (request.mode === "navigate") return Response.redirect(`/vm/${port}${path}`, 307);
  }

  const bridge = await bridgePage();
  if (!bridge) return text(503, "The preview is not open in the editor.");

  const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
  const { port1, port2 } = new MessageChannel();
  bridge.postMessage({ type: "preview:request", request: { port: Number(port), path, method: request.method, headers: [...request.headers], body } }, body ? [port2, body] : [port2]);

  return new Promise((resolve) => {
    let out = null;
    let inject = null;
    const timer = setTimeout(() => {
      port1.close();
      resolve(text(504, "The editor did not answer the preview."));
    }, WAIT_MS);
    port1.onmessage = ({ data }) => {
      if (data.type === "head") {
        clearTimeout(timer);
        const empty = request.method === "HEAD" || [101, 204, 205, 304].includes(data.status);
        const stream = new ReadableStream({
          start: (controller) => void (out = controller),
          cancel: () => {
            port1.postMessage({ type: "cancel" });
            port1.close();
          },
        });
        const headers = new Headers(data.headers);
        // A page (in the frame, or in a frame of its own) gets the WebSocket script.
        if (!empty && request.mode === "navigate" && /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(headers.get("content-type") ?? "")) inject = scriptInjector();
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
        else resolve(text(data.status || 502, data.message));
        port1.close();
      }
    };
  });
}
