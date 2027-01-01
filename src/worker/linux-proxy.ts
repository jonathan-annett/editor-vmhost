// GET /linux/<source>/<path>: files the Linux panel needs from other sites,
// served from this origin (so the page needs no CORS and a range request
// works), from a short list of upstreams, and kept in R2 once fetched.
//
//   /linux/image/v0.3.0-261211-8c60aa6/debian.erofs
//     -> https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/debian.erofs
//   /linux/deb/debian/pool/main/h/hello/hello_2.10-5_arm64.deb
//     -> https://deb.debian.org/debian/pool/main/h/hello/hello_2.10-5_arm64.deb
//
// What it will and will not do:
// - Only the sources in LINUX_SOURCES, and of each only the paths its
//   pattern allows. GET and HEAD. No request header but Range is passed on,
//   and none of the upstream's cookies come back.
// - No query string, but for `?kwb=<n>`, which is answered as the file
//   itself: unkernel's HTTP disk asks for each 4 MiB block of an image under
//   a URL of its own, so that the browser caches the blocks separately.
// - A file that never changes under its path (a distro image of a release,
//   a package in Debian's pool) is stored in R2 (binding LINUX_CACHE) the
//   first time it is asked for and served from there afterwards. Until it is
//   stored, requests are answered from the upstream directly, range and all,
//   so the first boot does not wait for the whole file. Its ETag is made
//   from the path, never taken from the upstream or from R2: unkernel's HTTP
//   disk holds every range to the validator it saw when it opened the image,
//   and a boot that began on the upstream must be able to go on from R2.
// - A file that does change (Debian's indexes under dists/) is never
//   stored: it is passed through with the upstream's own validators, and
//   with the request's conditions, so that apt gets its "304 Not Modified".
//   Storing one would give apt an index that no longer matches its
//   signature.
//
// - It may be a service of its own, on another site than the editor's
//   (an editor with no server of its own to put it on). Then the pages that
//   may use it are listed (LINUX_PROXY_ORIGINS), and only they are told that
//   their scripts may read its answers; with no list, no page elsewhere can.
//   This keeps other sites' pages from using it; it keeps nobody from asking
//   with a program of their own, which is why the paths are narrow.
//
// It is a public proxy to those paths for anyone who finds it. Keep the list
// short and the patterns tight, and give the bucket a lifecycle rule.

export interface LinuxSource {
  /** Where the files are: the path after /linux/<source>/ is appended. */
  base: string;
  /** The paths served (the whole path after the source's name). */
  allow: RegExp;
  /** The paths whose content never changes, which are kept in R2. The others are passed through. */
  stored: RegExp;
  contentType: string;
}

export const LINUX_SOURCES: Readonly<Record<string, LinuxSource>> = {
  // unkernel's distro images, by release tag. The tag has to be the npm package's version (src/client/linux/release.ts).
  image: {
    base: "https://github.com/pithings/unkernel/releases/download/",
    allow: /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?\/(?:debian|alpine)\.erofs$/,
    stored: /^/,
    contentType: "application/octet-stream",
  },
  // Debian's archive, for apt: the guest's plain-HTTP requests to deb.debian.org come here (src/client/linux/release.ts).
  // Packages (pool/) never change under a name; the indexes (dists/) do, with every archive update.
  deb: {
    base: "https://deb.debian.org/",
    allow: /^(?:debian|debian-security)\/(?:dists|pool)(?:\/[A-Za-z0-9][A-Za-z0-9._+~%-]*)+$/,
    stored: /^(?:debian|debian-security)\/pool\//,
    contentType: "application/octet-stream",
  },
};

/** The largest file kept in R2. */
const MAX_CACHED_BYTES = 512 * 1024 * 1024;
const ROUTE = /^\/linux\/([a-z]+)\/([^?#]+)$/;
/** The only query allowed: the block number of unkernel's HTTP disk, which names no other file. */
const BLOCK_QUERY = /^\?kwb=\d{1,6}$/;

export interface LinuxTarget {
  source: LinuxSource;
  /** The object's name in R2. */
  key: string;
  url: string;
  /** Kept in R2, as opposed to passed through. */
  stored: boolean;
}

/** What a path of this route stands for, or null if it is not allowed. */
export function linuxTarget(pathname: string): LinuxTarget | null {
  const m = ROUTE.exec(pathname);
  if (!m) return null;
  const source = Object.hasOwn(LINUX_SOURCES, m[1]) ? LINUX_SOURCES[m[1]] : undefined;
  // An escaped dot, slash or backslash could spell "../" to the upstream.
  if (!source || !source.allow.test(m[2]) || /%(?:2e|2f|5c)/i.test(m[2])) return null;
  return { source, key: `${m[1]}/${m[2]}`, url: source.base + m[2], stored: source.stored.test(m[2]) };
}

/** A validator made from the name alone (FNV-1a): the same whether the bytes come from the upstream or from R2. */
export function linuxEtag(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193) >>> 0;
  return `"linux-${h.toString(16).padStart(8, "0")}-${key.length}"`;
}

function headersFor(target: LinuxTarget, cache: "hit" | "miss" | "pass"): Headers {
  const headers = new Headers({
    "content-type": target.source.contentType,
    "accept-ranges": "bytes",
    "cache-control": target.stored ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
    "x-linux-cache": cache,
  });
  if (target.stored) headers.set("etag", linuxEtag(target.key));
  return headers;
}

/** What a passed-through request may carry on, and its answer bring back. */
const CONDITIONS = ["range", "if-range", "if-modified-since", "if-none-match"];
const VALIDATORS = ["etag", "last-modified"];

/** A file that changes under its path: the upstream's answer, with its validators, never stored. */
async function passThrough(request: Request, target: LinuxTarget): Promise<Response> {
  const ask = new Headers();
  for (const name of CONDITIONS) {
    const value = request.headers.get(name);
    if (value) ask.set(name, value);
  }
  let upstream: Response;
  try {
    upstream = await fetch(target.url, { method: request.method, headers: ask, redirect: "follow" });
  } catch (err) {
    console.warn(`linux proxy: ${target.url}`, err);
    return new Response("The upstream could not be reached", { status: 502 });
  }
  if (![200, 206, 304].includes(upstream.status)) {
    await upstream.body?.cancel();
    return new Response(`The upstream answered ${upstream.status}`, { status: upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502 });
  }
  const headers = headersFor(target, "pass");
  for (const name of ["content-length", "content-range", ...VALIDATORS]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(upstream.status === 304 ? null : upstream.body, { status: upstream.status, headers });
}

/** The part of an R2 bucket this uses (declared here so that tests need no Workers types). */
export interface CacheBucket {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string, options?: { range?: Headers }): Promise<CacheObject | null>;
  put(
    key: string,
    body: ReadableStream,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
}
export interface CacheObject {
  size: number;
  /** What part of the object `body` is, when a range was asked for. */
  range?: { offset?: number; length?: number; suffix?: number };
  body: ReadableStream;
}

/** Fills in progress in this isolate, so that the ranges of one boot start one fill, not fifty. */
const filling = new Map<string, Promise<void>>();

/** Fetches the whole file and stores it. R2 keeps an object only if the whole body arrived. */
function fill(target: LinuxTarget, bucket: CacheBucket): Promise<void> {
  let run = filling.get(target.key);
  if (run) return run;
  run = (async () => {
    try {
      const r = await fetch(target.url, { redirect: "follow" });
      const length = Number(r.headers.get("content-length"));
      if (r.status !== 200 || !r.body || !Number.isFinite(length) || length <= 0 || length > MAX_CACHED_BYTES) {
        await r.body?.cancel();
        console.warn(`linux proxy: not caching ${target.url}: status ${r.status}, length ${r.headers.get("content-length")}`);
        return;
      }
      await bucket.put(target.key, r.body, {
        httpMetadata: { contentType: target.source.contentType },
        customMetadata: { source: target.url, fetched: new Date().toISOString() },
      });
    } catch (err) {
      console.warn(`linux proxy: could not cache ${target.url}`, err);
    } finally {
      filling.delete(target.key);
    }
  })();
  filling.set(target.key, run);
  return run;
}

export interface LinuxProxyEnv {
  LINUX_CACHE: CacheBucket;
  /**
   * Origins of pages on other sites that may use this proxy ("https://editor.example"),
   * separated by spaces. Left out: only pages of the proxy's own site can.
   */
  LINUX_PROXY_ORIGINS?: string;
}

/** What a page elsewhere may send (the proxy itself passes on none but the conditions), and what it may read. */
const PAGE_MAY_SEND = "range, if-range, if-modified-since, if-none-match, cache-control, pragma, accept";
const PAGE_MAY_READ = "content-length, content-range, accept-ranges, etag, last-modified, x-linux-cache";

/** The request's origin, if it is a listed page of another site. */
function listedPage(request: Request, env: LinuxProxyEnv): string | null {
  const origin = request.headers.get("origin");
  if (!origin || !env.LINUX_PROXY_ORIGINS) return null;
  return env.LINUX_PROXY_ORIGINS.split(/\s+/).includes(origin) ? origin : null;
}

export async function linuxProxy(request: Request, env: LinuxProxyEnv, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
  const page = listedPage(request, env);
  if (request.method === "OPTIONS" && page && request.headers.has("access-control-request-method")) {
    // The browser asks first whether that page may send such a request.
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": page,
        "access-control-allow-methods": "GET, HEAD",
        "access-control-allow-headers": PAGE_MAY_SEND,
        "access-control-max-age": "86400",
        vary: "Origin",
      },
    });
  }
  const response = await answer(request, env, ctx);
  if (!env.LINUX_PROXY_ORIGINS) return response;
  // With a list, an answer depends on who asked: say so to anything that keeps answers.
  const headers = new Headers(response.headers);
  headers.append("vary", "Origin");
  if (page) {
    headers.set("access-control-allow-origin", page);
    headers.set("access-control-expose-headers", PAGE_MAY_READ);
  }
  return new Response(response.body, { status: response.status, headers });
}

async function answer(request: Request, env: LinuxProxyEnv, ctx: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const url = new URL(request.url);
  const target = !url.search || BLOCK_QUERY.test(url.search) ? linuxTarget(url.pathname) : null;
  if (!target) return new Response("Not found", { status: 404 });
  if (!target.stored) return passThrough(request, target);
  const range = request.headers.get("range");

  // From R2, if it is there.
  {
    if (request.method === "HEAD") {
      const head = await env.LINUX_CACHE.head(target.key);
      if (head) {
        const headers = headersFor(target, "hit");
        headers.set("content-length", String(head.size));
        return new Response(null, { headers });
      }
    } else {
      let object: CacheObject | null;
      try {
        object = await env.LINUX_CACHE.get(target.key, range ? { range: request.headers } : {});
      } catch {
        return new Response("Range not satisfiable", { status: 416 });
      }
      if (object) {
        const headers = headersFor(target, "hit");
        const r = object.range;
        if (!range || !r) {
          headers.set("content-length", String(object.size));
          return new Response(object.body, { headers });
        }
        const offset = r.suffix !== undefined ? Math.max(0, object.size - r.suffix) : (r.offset ?? 0);
        const length = r.suffix !== undefined ? object.size - offset : (r.length ?? object.size - offset);
        headers.set("content-length", String(length));
        headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${object.size}`);
        return new Response(object.body, { status: 206, headers });
      }
    }
  }

  // Not stored yet (or never stored): straight from the upstream, and store it for next time.
  let upstream: Response;
  try {
    upstream = await fetch(target.url, { method: request.method, headers: range ? { range } : {}, redirect: "follow" });
  } catch (err) {
    console.warn(`linux proxy: ${target.url}`, err);
    return new Response("The upstream could not be reached", { status: 502 });
  }
  if (upstream.status !== 200 && upstream.status !== 206) {
    await upstream.body?.cancel();
    return new Response(`The upstream answered ${upstream.status}`, { status: upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502 });
  }
  ctx.waitUntil(fill(target, env.LINUX_CACHE));
  const headers = headersFor(target, "miss");
  for (const name of ["content-length", "content-range"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
