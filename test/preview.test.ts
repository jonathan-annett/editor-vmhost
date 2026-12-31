import { describe, expect, it } from "vitest";
import { answer, type BoxFetch } from "../src/preview/host";
import { boxUrl, checkLook, checkRequest, lookLines, MAX_LOOK_HTML, MAX_LOOK_LOG, MAX_LOOK_TEXT, MAX_REQUEST_BODY, previewLocation, type PreviewLook, type PreviewReply } from "../src/preview/protocol";
import { isPreviewOrigin, previewConfig, previewFiles, previewOriginFor, previewParents, previewTabs, servedOnPreview, type PreviewEnv } from "../src/worker/preview";

const get = (over: Record<string, unknown> = {}) => ({ port: 8000, path: "/", method: "GET", headers: [], body: null, ...over });

describe("a relayed request is hostile until checked", () => {
  it("takes a plain request, with header names lowered", () => {
    expect(checkRequest(get({ path: "/a?b=1", headers: [["Accept", "text/html"]] }))).toEqual({ port: 8000, path: "/a?b=1", method: "GET", headers: [["accept", "text/html"]], body: null });
    expect(checkRequest(get({ method: "POST", body: new ArrayBuffer(4) }))?.body?.byteLength).toBe(4);
  });
  it("refuses what is not one", () => {
    for (const bad of [
      null,
      "x",
      get({ port: 0 }),
      get({ port: 70000 }),
      get({ port: 80.5 }),
      get({ port: "8000" }),
      get({ path: "a" }),
      get({ path: "/a b" }),
      get({ path: "/a\nb" }),
      get({ path: `/${"x".repeat(9000)}` }),
      get({ method: "CONNECT" }),
      get({ method: "get" }),
      get({ headers: [["a b", "c"]] }),
      get({ headers: [["a", "b\r\nHost: evil"]] }),
      get({ headers: [["a"]] }),
      get({ headers: "x" }),
      get({ headers: Array.from({ length: 201 }, () => ["a", "b"]) }),
      get({ body: new ArrayBuffer(1) }), // a GET with a body
      get({ method: "POST", body: "text" }),
      get({ method: "POST", body: { byteLength: 1 } }),
    ]) {
      expect(checkRequest(bad), JSON.stringify(bad)?.slice(0, 60)).toBeNull();
    }
    expect(MAX_REQUEST_BODY).toBeGreaterThan(0);
  });
});

describe("where a request goes", () => {
  it("always to the box's own localhost at that port", () => {
    expect(boxUrl(8000, "/a/b?c=d")).toBe("http://localhost:8000/a/b?c=d");
    expect(boxUrl(80, "/")).toBe("http://localhost/");
  });
  it("never elsewhere", () => {
    expect(boxUrl(8000, "//evil.example/x")).toBeNull();
    expect(boxUrl(8000, "/\\evil.example/x")).toBeNull();
  });
});

describe("a redirect from the box's server stays in the preview", () => {
  it("rewrites paths from the root and the box's own addresses", () => {
    expect(previewLocation("/login?next=%2F", 8000)).toBe("/vm/8000/login?next=%2F");
    expect(previewLocation("http://localhost:8000/login", 8000)).toBe("/vm/8000/login");
    expect(previewLocation("http://127.0.0.1:3000/x#y", 8000)).toBe("/vm/3000/x#y");
  });
  it("leaves other sites and relative paths alone", () => {
    expect(previewLocation("https://example.com/", 8000)).toBe("https://example.com/");
    expect(previewLocation("//example.com/x", 8000)).toBe("//example.com/x");
    expect(previewLocation("next", 8000)).toBe("next");
  });
});

describe("answering a request with the box's fetch", () => {
  const collect = () => {
    const out: PreviewReply[] = [];
    return { out, reply: (m: PreviewReply) => void out.push(m) };
  };
  const text = (out: PreviewReply[]) => out.filter((m) => m.type === "chunk").map((m) => new TextDecoder().decode(m.bytes)).join("");

  it("sends the head, the body and the end", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch: BoxFetch = async (url, init) => {
      seen.push({ url, init });
      return new Response("hello", { status: 201, headers: { "content-type": "text/plain", "set-cookie": "a=b", "content-encoding": "gzip", location: "/next", "x-kept": "yes" } });
    };
    const { out, reply } = collect();
    await answer(get({ path: "/p", headers: [["Cookie", "secret=1"], ["Accept", "*/*"], ["Accept-Encoding", "gzip, br"], ["Host", "preview.example"], ["Origin", "https://preview.example"]] }), fetch, reply);
    expect(seen[0]!.url).toBe("http://localhost:8000/p");
    const sent = new Headers(seen[0]!.init.headers);
    expect([...sent.keys()].sort()).toEqual(["accept", "accept-encoding"]);
    expect(sent.get("accept-encoding")).toBe("identity");
    expect(seen[0]!.init.redirect).toBe("manual");
    const head = out[0] as Extract<PreviewReply, { type: "head" }>;
    expect(head.status).toBe(201);
    expect(Object.fromEntries(head.headers)).toEqual({ "content-type": "text/plain", location: "/vm/8000/next", "x-kept": "yes" });
    expect(text(out)).toBe("hello");
    expect(out.at(-1)).toEqual({ type: "end" });
  });

  it("says so when there is no box, nothing listens, or the request is not one", async () => {
    let { out, reply } = collect();
    await answer(get(), null, reply);
    expect(out).toEqual([{ type: "error", status: 503, message: expect.stringContaining("Linux is not running") }]);

    ({ out, reply } = collect());
    await answer(
      get({ port: 8123 }),
      async () => {
        throw Object.assign(new Error("kwtty: ECONNREFUSED: connect to 127.0.0.1:8123"), { code: "ECONNREFUSED" });
      },
      reply,
    );
    expect(out).toEqual([{ type: "error", status: 502, message: expect.stringContaining("Nothing is listening on port 8123") }]);

    ({ out, reply } = collect());
    let asked = false;
    await answer(get({ path: "//evil.example/" }), async () => ((asked = true), new Response("x")), reply);
    expect(asked).toBe(false);
    expect(out[0]).toMatchObject({ type: "error", status: 400 });
  });

  it("stops quietly when the browser gives the request up", async () => {
    const abort = new AbortController();
    const { out, reply } = collect();
    const done = answer(get(), (_url, init) => new Promise((_ok, fail) => init.signal!.addEventListener("abort", () => fail(new Error("aborted")))), reply, abort.signal);
    abort.abort();
    await done;
    expect(out).toEqual([]);
  });
});

describe("the Worker's part of the preview", () => {
  const assets = { fetch: async (r: Request) => new Response(`file ${new URL(r.url).pathname}`) };
  const env: PreviewEnv = { LINUX_PREVIEW_ORIGIN: "https://preview.example", LINUX_PREVIEW_PARENTS: "https://editor.example https://other.example  not-an-origin", ASSETS: assets };
  const none: PreviewEnv = { ASSETS: assets };
  const at = (url: string, init?: RequestInit) => new Request(url, init);

  it("knows the preview origin from the editor's", () => {
    expect(isPreviewOrigin(new URL("https://preview.example/vm/__sw.js"), env)).toBe(true);
    expect(isPreviewOrigin(new URL("https://editor.example/vm/__sw.js"), env)).toBe(false);
    expect(isPreviewOrigin(new URL("http://preview.localhost:5173/"), none)).toBe(true);
    expect(previewOriginFor(new URL("https://editor.example/"), env)).toBe("https://preview.example");
    expect(previewOriginFor(new URL("https://preview.example/"), env)).toBeNull();
    expect(previewOriginFor(new URL("https://editor.example/"), none)).toBeNull();
    expect(previewOriginFor(new URL("http://localhost:5173/"), none)).toBe("http://preview.localhost:5173");
    expect(previewParents(new URL("https://preview.example/"), env)).toEqual(["https://editor.example", "https://other.example"]);
    expect(previewParents(new URL("http://preview.localhost:5173/"), none)).toEqual(["http://localhost:5173"]);
  });

  it("serves the preview's files on the preview origin only", async () => {
    for (const path of ["/vm/__sw.js", "/vm/__bridge.html", "/vm/__bridge.js", "/vm/8000/"]) expect((await previewFiles(at(`https://editor.example${path}`), env)).status, path).toBe(404);
    const sw = await previewFiles(at("https://preview.example/vm/__sw.js"), env);
    expect(sw.status).toBe(200);
    expect(sw.headers.get("service-worker-allowed")).toBe("/");
    expect(sw.headers.get("content-type")).toContain("javascript");
    expect(await sw.text()).toBe("file /vm/__sw.js");
    expect((await previewFiles(at("https://preview.example/vm/__sw.js", { method: "POST" }), env)).status).toBe(405);
  });

  it("lets only the editor's origins frame the bridge page", async () => {
    const page = await previewFiles(at("https://preview.example/vm/__bridge.html?x=1"), env);
    expect(page.headers.get("content-security-policy")).toBe("frame-ancestors https://editor.example https://other.example");
    const closed = await previewFiles(at("https://preview.example/vm/__bridge.html"), { ...env, LINUX_PREVIEW_PARENTS: "" });
    expect(closed.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  });

  it("answers a page of the box that reached the network with why, not with the editor", async () => {
    const res = await previewFiles(at("https://preview.example/vm/8000/index.html"), env);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toContain("not connected");
  });

  it("answers a page that was reloaded past the service worker with one that loads itself again, once", async () => {
    for (const headers of [{ "sec-fetch-mode": "navigate" }, { accept: "text/html,application/xhtml+xml" }] as Record<string, string>[]) {
      const res = await previewFiles(at("https://preview.example/vm/8000/index.html", { headers }), env);
      expect(res.status).toBe(503);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const html = await res.text();
      expect(html).toContain("location.reload()");
      expect(html).toContain("not connected"); // what it says when a second try comes back here
    }
    // A script, an image or a fetch of the page's gets the plain answer, as does a form's POST.
    for (const init of [{ headers: { "sec-fetch-mode": "no-cors", accept: "text/html" } }, { method: "POST", headers: { "sec-fetch-mode": "navigate" } }] as RequestInit[]) {
      const res = await previewFiles(at("https://preview.example/vm/8000/app.js", init), env);
      expect([res.status, res.headers.get("content-type")]).toEqual([503, "text/plain; charset=utf-8"]);
    }
    // And never on the editor's origin.
    expect((await previewFiles(at("https://editor.example/vm/8000/", { headers: { "sec-fetch-mode": "navigate" } }), env)).status).toBe(404);
  });

  it("serves nothing of the editor on the preview's origin", () => {
    for (const path of ["/vm/__sw.js", "/vm/__bridge.html", "/vm/8000/", "/vm/8000/a/b?c", "/linux/preview.json"]) expect(servedOnPreview(path)).toBe(true);
    // The page (and every path that falls back to it), the editor's worker, the relay, the proxy.
    for (const path of ["/", "/index.html", "/p/abc", "/pair/room", "/sw.js", "/offline-files.json", "/ws/0123456789abcdefghijkl", "/linux/image/x", "/linux/deb/x", "/vm", "/linux/preview.json/", "/VM/x"]) expect(servedOnPreview(path)).toBe(false);
    expect(isPreviewOrigin(new URL("https://preview.example/"), env)).toBe(true);
    expect(isPreviewOrigin(new URL("https://editor.example/"), env)).toBe(false);
    expect(isPreviewOrigin(new URL("http://preview.localhost:5173/"), none)).toBe(true);
  });

  it("tells the editor where the preview is", async () => {
    expect(await previewConfig(at("https://editor.example/linux/preview.json"), env).json()).toEqual({ origin: "https://preview.example", tabs: false });
    expect(await previewConfig(at("https://editor.example/linux/preview.json"), none).json()).toEqual({ origin: null, tabs: false });
    expect(await previewConfig(at("https://linux.myeditor.net/linux/preview.json"), { ...env, LINUX_PREVIEW_ORIGIN: "https://linux-preview.myeditor.net" }).json()).toEqual({ origin: "https://linux-preview.myeditor.net", tabs: true });
  });

  it("offers tabs only where the editor and the preview are one site", () => {
    const tabs = (editor: string, preview: string | null) => previewTabs(new URL(editor), preview);
    expect(tabs("https://linux.myeditor.net/", "https://linux-preview.myeditor.net")).toBe(true);
    expect(tabs("https://a.b.example.co.uk/", "https://c.b.example.co.uk")).toBe(true);
    // Another domain, a shared parent whose hosts are other people's, development, no preview.
    expect(tabs("https://linux-myeditor.someone.workers.dev/", "https://linux-preview.myeditor.net")).toBe(false);
    expect(tabs("https://one.workers.dev/", "https://two.workers.dev")).toBe(false);
    expect(tabs("https://one.pages.dev/", "https://two.pages.dev")).toBe(false);
    expect(tabs("http://localhost:5173/", "http://preview.localhost:5173")).toBe(false);
    // The editor on a domain's own name, the preview under it.
    expect(tabs("https://myeditor.net/", "https://preview.myeditor.net")).toBe(true);
    expect(tabs("https://someone.workers.dev/", "https://preview.someone.workers.dev")).toBe(true);
    expect(tabs("https://workers.dev/", "https://someone.workers.dev")).toBe(false);
    expect(tabs("https://myeditor.net/", "https://preview.myeditor.net.evil.example")).toBe(false);
    expect(tabs("https://myeditor.net/", "https://notmyeditor.net")).toBe(false);
    expect(tabs("http://localhost:5173/", "http://preview.localhost:5173")).toBe(false);
    expect(tabs("https://editor.example/", "https://preview.example")).toBe(false);
    expect(tabs("http://linux.myeditor.net/", "https://linux-preview.myeditor.net")).toBe(false);
    expect(tabs("https://linux.myeditor.net/", null)).toBe(false);
  });
});

describe("a look at the page in the preview", () => {
  const seen = (over: Record<string, unknown> = {}) => ({
    look: { port: 3000, path: "/a?b=1", title: "Test", state: "complete", width: 640, height: 400.4, text: "Hello\nworld", textCut: false, html: null, htmlCut: false, log: [{ level: "error", text: "boom" }, { level: "log", text: "hi" }], ...over },
  });
  it("is taken as it is when it is one", () => {
    expect(checkLook(seen())).toEqual({ port: 3000, path: "/a?b=1", title: "Test", state: "complete", width: 640, height: 400, text: "Hello\nworld", textCut: false, html: null, htmlCut: false, log: [{ level: "error", text: "boom" }, { level: "log", text: "hi" }] });
    expect(checkLook({ error: "the preview shows no page of the box" })).toEqual({ error: "the preview shows no page of the box" });
  });
  it("is bounded, whatever the page says", () => {
    const big = checkLook(
      seen({ text: "x".repeat(50000), html: "y".repeat(100000), title: "t".repeat(1000), width: -5, height: Infinity, log: Array.from({ length: 200 }, (_, i) => ({ level: i === 199 ? "shout" : "warn", text: "z".repeat(2000) })) }),
    ) as PreviewLook;
    expect([big.text.length, big.html!.length, big.title.length, big.width, big.height, big.log.length]).toEqual([MAX_LOOK_TEXT, MAX_LOOK_HTML, 300, 0, 0, MAX_LOOK_LOG]);
    expect(big.log.at(-1)).toEqual({ level: "log", text: "z".repeat(500) }); // an unknown level is a plain message
    expect((checkLook({ error: "e".repeat(1000) }) as { error: string }).error.length).toBe(200);
  });
  it("is refused when it is not one", () => {
    for (const bad of [null, "x", {}, { look: null }, seen({ port: 0 }), seen({ port: "3000" }), seen({ path: "a" }), seen({ path: 5 }), seen({ text: 5 }), seen({ html: 5 }), seen({ log: "x" }), seen({ log: [{ level: "log" }] })]) {
      expect(checkLook(bad), JSON.stringify(bad)?.slice(0, 60)).toBeNull();
    }
  });
  it("is told in lines a terminal can show", () => {
    const look = checkLook(seen({ text: "Title\n\n  A line   with   gaps \n" + "w".repeat(900), html: "<html>\n  <body>x</body>\n</html>", htmlCut: true, log: [{ level: "error", text: "boom\n    at app.js:1" }, { level: "warn", text: "careful" }, { level: "log", text: "hi" }] })) as PreviewLook;
    expect(lookLines(look)).toEqual([
      "page: http://localhost:3000/a?b=1",
      "title: Test",
      "state: complete",
      "window: 640x400",
      "console: 1 errors, 1 warnings, 1 messages",
      "--- console",
      "[error] boom",
      "[warn] careful",
      "[log] hi",
      "--- text",
      "Title",
      "A line with gaps",
      "w".repeat(400),
      "w".repeat(400),
      "w".repeat(100),
      "--- html",
      "<html>",
      "<body>x</body>",
      "</html>",
      "(more markup follows, not shown)",
    ]);
    expect(lookLines(checkLook(seen({ text: "  \n", log: [] })) as PreviewLook)).toEqual(["page: http://localhost:3000/a?b=1", "title: Test", "state: complete", "window: 640x400", "console: 0 errors, 0 warnings, 0 messages", "--- text", "(the page shows no text)"]);
  });
});
