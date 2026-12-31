// The Worker's part of the preview (src/client/preview/protocol.ts has the
// picture). Pages from a server in the Linux panel are shown on an origin of
// their own, so that they cannot reach the editor's storage. That origin is
// a second hostname of this same Worker. Here:
//
// - the preview origin's files (/vm/__bridge.html, __bridge.js, __sw.js, __ws.js) are
//   served on the preview origin and refused everywhere else, so that its
//   service worker can never be registered on the editor's origin;
// - the bridge page may be framed by the editor's origins only;
// - the editor is told where the preview origin is (/linux/preview.json).
//
// In development the editor is localhost and the preview is
// preview.localhost, on the same port: two origins with no setup.

export interface PreviewEnv {
  /** "https://preview.example": the hostname of this Worker that shows previews. */
  LINUX_PREVIEW_ORIGIN?: string;
  /** The editor's origins, separated by spaces: they may frame the preview. */
  LINUX_PREVIEW_PARENTS?: string;
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const DEV_EDITOR = "localhost";
const DEV_PREVIEW = "preview.localhost";

function configured(env: PreviewEnv): string | null {
  try {
    return env.LINUX_PREVIEW_ORIGIN ? new URL(env.LINUX_PREVIEW_ORIGIN).origin : null;
  } catch {
    return null;
  }
}

/** Whether `url` is on the preview origin. */
export function isPreviewOrigin(url: URL, env: PreviewEnv): boolean {
  return url.hostname === DEV_PREVIEW || url.origin === configured(env);
}

/**
 * Whether the preview's origin answers this path at all. It serves its own
 * files under /vm/ and says what it is, and nothing else: above all not the
 * editor's page. An editor used at that address would keep its sessions and
 * folders in the storage of the origin where pages from Linux run.
 */
export function servedOnPreview(pathname: string): boolean {
  return pathname.startsWith("/vm/") || pathname === "/linux/preview.json";
}

/** The preview origin for an editor at `url`, or null if there is none (or `url` is it). */
export function previewOriginFor(url: URL, env: PreviewEnv): string | null {
  if (isPreviewOrigin(url, env)) return null;
  if (url.hostname === DEV_EDITOR) return `${url.protocol}//${DEV_PREVIEW}${url.port ? `:${url.port}` : ""}`;
  return configured(env);
}

/** Hosts under these belong to different people, so two of them are never one site. */
const SHARED_PARENTS = new Set(["workers.dev", "pages.dev"]);

/**
 * Whether a page of the preview can also be shown in a browser tab of its
 * own. The preview's service worker is registered from inside the editor's
 * frame, and a browser keeps such a worker apart for each top-level site:
 * a tab of the preview origin finds it only if the editor and the preview
 * are the same site. Without the browser's list of what a site is, this
 * takes as one site two hosts under one parent of two labels or more
 * (linux.example.net and preview.example.net), and a preview that is a
 * host under the editor's own (example.net and preview.example.net). That
 * leaves out localhost and the hosts of a shared parent.
 */
export function previewTabs(editor: URL, preview: string | null): boolean {
  if (!preview) return false;
  const parent = (host: string) => host.split(".").slice(1).join(".");
  const at = new URL(preview);
  if (editor.protocol !== at.protocol) return false;
  // Under the editor's own host: the editor's host is then the site, or under it.
  if (editor.hostname.includes(".") && !SHARED_PARENTS.has(editor.hostname) && at.hostname.endsWith(`.${editor.hostname}`)) return true;
  const a = parent(editor.hostname);
  return a.includes(".") && !SHARED_PARENTS.has(a) && a === parent(at.hostname);
}

/** The origins that may frame the preview at `url`. */
export function previewParents(url: URL, env: PreviewEnv): string[] {
  if (url.hostname === DEV_PREVIEW) return [`${url.protocol}//${DEV_EDITOR}${url.port ? `:${url.port}` : ""}`];
  const out: string[] = [];
  for (const part of (env.LINUX_PREVIEW_PARENTS ?? "").split(/\s+/)) {
    try {
      if (part) out.push(new URL(part).origin);
    } catch {
      // not an origin: left out
    }
  }
  return out;
}

/** The files of the preview origin, by path, and what each is served as. */
const FILES: Record<string, string> = {
  "/vm/__bridge.html": "text/html; charset=utf-8",
  "/vm/__bridge.js": "text/javascript; charset=utf-8",
  "/vm/__sw.js": "text/javascript; charset=utf-8",
  "/vm/__ws.js": "text/javascript; charset=utf-8",
};

function plain(status: number, message: string): Response {
  return new Response(`${message}\n`, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

const NOT_CONNECTED = "The preview is not connected. Open it from the editor.";

/**
 * What a page of the box is answered with when the request came here, to
 * the network, and not to the service worker. For a page that is a hard
 * reload (Shift and reload), which the browser sends past service workers
 * on purpose: the worker is still there, so this page loads itself again,
 * the ordinary way, once. If that brings it back here within a few seconds
 * there is no worker to go to (the preview was never opened in this
 * browser), and it says so.
 */
const RETRY_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Preview</title>
<body style="font: 13px/1.5 system-ui, sans-serif; color: #555; padding: 14px">
<p id="note">Connecting the preview…</p>
<script>
(async () => {
  const KEY = "preview:retried";
  const stop = () => { document.getElementById("note").textContent = ${JSON.stringify(NOT_CONNECTED)}; };
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0);
    if (Date.now() - last < 3000) return stop();
    const worker = await navigator.serviceWorker.getRegistration("/");
    if (!worker || !worker.active) return stop();
    sessionStorage.setItem(KEY, String(Date.now()));
    location.reload();
  } catch {
    stop();
  }
})();
</script>
</body>
</html>
`;

/** Whether the browser asked for a page (and not a script, an image, or a fetch of the page's). */
function isNavigation(request: Request): boolean {
  const mode = request.headers.get("sec-fetch-mode");
  return request.method === "GET" && (mode ? mode === "navigate" : (request.headers.get("accept") ?? "").includes("text/html"));
}

/** Answers /vm/*. */
export async function previewFiles(request: Request, env: PreviewEnv): Promise<Response> {
  const url = new URL(request.url);
  if (!isPreviewOrigin(url, env)) return plain(404, "Not found");
  const type = FILES[url.pathname];
  // Everything else under /vm/ is a page of the box, which the service worker answers. Here, it was not there to.
  if (!type) {
    if (!isNavigation(request)) return plain(503, NOT_CONNECTED);
    return new Response(RETRY_PAGE, { status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
  }
  if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed");
  const file = await env.ASSETS.fetch(new Request(new URL(url.pathname, url), { method: request.method }));
  if (!file.ok) return plain(404, "Not found");
  const headers = new Headers({
    "content-type": type,
    // Small, and each must be the current one: the three work together.
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  if (url.pathname === "/vm/__sw.js") headers.set("service-worker-allowed", "/");
  if (url.pathname === "/vm/__bridge.html") {
    const parents = previewParents(url, env);
    headers.set("content-security-policy", `frame-ancestors ${parents.length ? parents.join(" ") : "'none'"}`);
  }
  return new Response(request.method === "HEAD" ? null : file.body, { status: 200, headers });
}

/** Answers /linux/preview.json: { origin, tabs } for the editor that asks; origin is null if there is no preview. */
export function previewConfig(request: Request, env: PreviewEnv): Response {
  if (request.method !== "GET") return plain(405, "Method not allowed");
  const url = new URL(request.url);
  const origin = previewOriginFor(url, env);
  return Response.json({ origin, tabs: previewTabs(url, origin) }, { headers: { "cache-control": "no-store" } });
}
