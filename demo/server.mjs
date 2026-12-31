// Serves the demo page the way an editor with no Cloudflare Worker would have to:
// a plain server that calls the package's fetch handlers itself.
//   node demo/server.mjs [--port 4300] [--policy strict|none]
//
//   http://localhost:<port>/demo/           the page ("the editor's origin")
//   http://preview.localhost:<port>/vm/…    the preview's origin: its own files, and nothing else
//   http://files.localhost:<port>/linux/…   the proxy, a site of its own that lists the editor's origin,
//                                           kept in a folder on disk in place of a bucket
//
// With --policy strict (the default) every answer of the editor's origin carries
// a strict Content-Security-Policy, as a careful editor would send: scripts and
// workers of its own origin only, plus exactly what src/page-needs.ts lists.
// If Linux boots here, that list is enough. It holds no address of anyone's.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import http from "node:http";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createServer as createVite } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
export const PORT = Number(arg("--port", "4300"));
const POLICY = arg("--policy", "strict");
const EDITOR = `http://localhost:${PORT}`;
const PREVIEW = `http://preview.localhost:${PORT}`;
// The proxy is on another site than the editor, as it is for an editor with no server to put it on.
const FILES = `http://files.localhost:${PORT}`;

/** A careful editor's policy, before anything is added for Linux. */
const STRICT = {
  "default-src": "'none'",
  "script-src": "'self'",
  "style-src": "'self' 'unsafe-inline'",
  "img-src": "'self' data: blob:",
  "font-src": "'self' data:",
  "connect-src": `'self' ${FILES}`,
  "frame-src": PREVIEW,
  "worker-src": "'self'",
  "base-uri": "'none'",
  "form-action": "'none'",
  "frame-ancestors": "'none'",
};

/** A folder on disk with the part of a bucket the proxy uses (CacheBucket in src/worker/linux-proxy.ts). */
function diskBucket(dir) {
  const at = (key) => join(dir, ...key.split("/").map(encodeURIComponent));
  return {
    async head(key) {
      const s = await stat(at(key)).catch(() => null);
      return s?.isFile() ? { size: s.size } : null;
    },
    async get(key, options) {
      const s = await stat(at(key)).catch(() => null);
      if (!s?.isFile()) return null;
      const m = /^bytes=(\d*)-(\d*)$/.exec(options?.range?.get("range") ?? "");
      let start = 0;
      let end = s.size - 1;
      let range;
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          if (m[2]) end = Math.min(Number(m[2]), s.size - 1);
        } else start = Math.max(0, s.size - Number(m[2]));
        if (start > end) return null;
        range = { offset: start, length: end - start + 1 };
      }
      return { size: s.size, range, body: Readable.toWeb(createReadStream(at(key), { start, end })) };
    },
    async put(key, body) {
      const path = at(key);
      await mkdir(dirname(path), { recursive: true });
      const part = `${path}.part-${process.pid}`;
      try {
        await pipeline(Readable.fromWeb(body), createWriteStream(part));
        await rename(part, path); // only once the whole body has come
      } catch (err) {
        await rm(part, { force: true });
        throw err;
      }
    },
  };
}

const toRequest = (req, origin) =>
  new Request(new URL(req.url, origin), {
    method: req.method,
    headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string")),
    ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Readable.toWeb(req), duplex: "half" }),
  });
async function send(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) return void res.end();
  await pipeline(Readable.fromWeb(response.body), res).catch(() => {});
}

export async function serve() {
  const vite = await createVite({ root, configFile: false, appType: "mpa", logLevel: "warn", server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const worker = async (name) => vite.ssrLoadModule(`/src/worker/${name}.ts`);
  const needs = await vite.ssrLoadModule("/src/page-needs.ts");
  const policy = { ...STRICT };
  for (const part of needs.POLICY_ADDITIONS) {
    const [name, ...values] = part.split(/\s+/);
    policy[name] = `${policy[name] ?? ""} ${values.join(" ")}`.trim();
  }
  const header = Object.entries(policy).map(([k, v]) => `${k} ${v}`).join("; ");
  const bucket = diskBucket(join(root, ".demo-cache"));
  const env = {
    LINUX_PREVIEW_ORIGIN: PREVIEW,
    LINUX_PREVIEW_PARENTS: EDITOR,
    LINUX_CACHE: bucket,
    LINUX_PROXY_ORIGINS: EDITOR,
    // The preview origin's own files are the package's static ones.
    ASSETS: { fetch: async (request) => {
      const name = new URL(request.url).pathname.replace(/^\/vm\//, "");
      if (!/^__[a-z]+\.(js|html)$/.test(name)) return new Response("Not found", { status: 404 });
      const s = await stat(join(root, "static/vm", name)).catch(() => null);
      return s ? new Response(Readable.toWeb(createReadStream(join(root, "static/vm", name)))) : new Response("Not found", { status: 404 });
    } },
  };
  /** What the proxy's site was asked, for the check. */
  const asked = [];
  const pending = new Set();
  const ctx = { waitUntil: (p) => { pending.add(p); void p.finally(() => pending.delete(p)); } };

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? "").split(":")[0];
      const path = new URL(req.url, EDITOR).pathname;
      if (host === "preview.localhost") {
        // The preview's origin serves its own files and says what it is: nothing of the editor.
        if (path.startsWith("/vm/")) return await send(res, await (await worker("preview")).previewFiles(toRequest(req, PREVIEW), env));
        if (path === "/linux/preview.json") return await send(res, (await worker("preview")).previewConfig(toRequest(req, PREVIEW), env));
        res.writeHead(404, { "content-type": "text/plain" });
        return void res.end("Not found");
      }
      if (path.startsWith("/vm/")) return await send(res, await (await worker("preview")).previewFiles(toRequest(req, EDITOR), env)); // refused here
      if (path === "/linux/preview.json") return await send(res, (await worker("preview")).previewConfig(toRequest(req, EDITOR), env));
      if (host === "files.localhost") {
        // The proxy's site serves the proxy and nothing else.
        if (path.startsWith("/linux/image/") || path.startsWith("/linux/deb/")) {
          const response = await (await worker("linux-proxy")).linuxProxy(toRequest(req, FILES), env, ctx);
          asked.push({ method: req.method, path, origin: req.headers.origin ?? null, status: response.status });
          return await send(res, response);
        }
        res.writeHead(404, { "content-type": "text/plain" });
        return void res.end("Not found");
      }
      if (path === "/demo/config.json") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return void res.end(JSON.stringify({ proxy: FILES }));
      }
      if (POLICY === "strict") res.setHeader("Content-Security-Policy", header);
      res.setHeader("X-Content-Type-Options", "nosniff");
      vite.middlewares(req, res, () => {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
      });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
  return { url: `${EDITOR}/demo/`, preview: PREVIEW, files: FILES, editor: EDITOR, asked, policy: POLICY === "strict" ? header : null, close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await vite.close(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = await serve();
  console.log(`demo at ${s.url}`);
  if (s.policy) console.log(`policy: ${s.policy}`);
}
