import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askBox, VM_PATH, whereTo, type AskedRequest } from "../src/preview/ask";
import { lookAt, runBridge, type BridgeWindow } from "../src/preview/bridge";
import { BRIDGE_SCRIPT_PATH, PAGE_SCRIPT_PATH, WORKER_PATH } from "../src/preview/files";
import { isPage, LOOK, scriptInjector } from "../src/preview/inject";
import { boxSocket, installPage, shown, type PageLogEntry, type PageWindow } from "../src/preview/page";
import { BRIDGE_PATH, checkLook, checkRequest, checkSocket, checkSocketUp, type PreviewReply, type PreviewRequest } from "../src/preview/protocol";
import { OWN_CACHE, OWN_FILES, previewWorker, type WorkerClient, type WorkerScope } from "../src/preview/service-worker";

// The preview origin's own scripts as modules: the service worker's, the
// bridge page's and the page's. The files in static/vm/ are still the ones
// served; these are the same logic, where it can be tested.
//
// Until those files are made from these modules there are two copies. So
// what is asked here of a whole script is asked twice: of the module, and
// of the file as it is served, run with the same stand-ins for its globals.

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (parts: Uint8Array[]) => new TextDecoder().decode(Buffer.concat(parts));
const TAG = enc('<script src="/vm/__ws.js"></script>');
/** Long enough for what was posted on a port to arrive. */
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const staticFile = (name: string) => readFileSync(join(import.meta.dirname, "../static/vm", name), "utf8");

/** A script of the preview origin, in one of its two forms. */
interface Scripts {
  worker(scope: WorkerScope): void;
  page(win: PageWindow): void;
  bridge(win: BridgeWindow, note: HTMLElement, view: HTMLIFrameElement): Promise<void>;
}
const MODULES: Scripts = { worker: previewWorker, page: installPage, bridge: runBridge };
const SERVED: Scripts = {
  worker: (scope) => void new Function("self", "caches", "fetch", staticFile("__sw.js"))(scope, scope.caches, (request: Request) => scope.fetch(request)),
  page: (win) => void new Function("window", "console", "location", "navigator", staticFile("__ws.js"))(win, win.console, win.location, win.navigator),
  bridge: async (win, note, view) => {
    new Function("document", "window", "navigator", staticFile("__bridge.js"))({ getElementById: (id: string) => (id === "note" ? note : view) }, win, win.navigator);
    await tick();
  },
};
const FORMS: [string, Scripts][] = [["the module", MODULES], ["the file that is served", SERVED]];
/** The form the tests of a whole script are run against now. */
let scripts = MODULES;

/** A page fed to an injector in pieces: everything it passed on. */
function through(inject: ReturnType<typeof scriptInjector>, pieces: Uint8Array[]): string {
  const out: Uint8Array[] = [];
  for (const piece of pieces) out.push(...inject.push(piece));
  out.push(...inject.flush());
  return dec(out);
}
const pieces = (text: string, size: number) => {
  const bytes = enc(text);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
};

describe("the script is put into a page as it streams by", () => {
  const S = '<script src="/vm/__ws.js"></script>';
  it("first thing in the head, so that it runs before the page's own scripts", () => {
    expect(through(scriptInjector(TAG), [enc('<!doctype html><html><head lang="x"><script src="a.js"></script></head><body>')])).toBe(`<!doctype html><html><head lang="x">${S}<script src="a.js"></script></head><body>`);
    expect(through(scriptInjector(TAG), [enc("<HTML><HEAD><title>t</title>")])).toBe(`<HTML><HEAD>${S}<title>t</title>`);
  });
  it("after <html> or the doctype if there is no head, and never before the doctype", () => {
    expect(through(scriptInjector(TAG), [enc("<!doctype html><html lang=en><p>x")])).toBe(`<!doctype html><html lang=en>${S}<p>x`);
    expect(through(scriptInjector(TAG), [enc("<!DOCTYPE html><p>x")])).toBe(`<!DOCTYPE html>${S}<p>x`);
    expect(through(scriptInjector(TAG), [enc("<p>x")])).toBe(`${S}<p>x`);
    expect(through(scriptInjector(TAG), [])).toBe(S);
  });
  it("does not take <header> for a head", () => {
    expect(through(scriptInjector(TAG), [enc("<!doctype html><header>x</header>")])).toBe(`<!doctype html>${S}<header>x</header>`);
  });
  it("waits for the place while the page's start is still coming, and no longer than that", () => {
    const inject = scriptInjector(TAG);
    expect(inject.push(enc("<!doctype html><html><he"))).toEqual([]);
    expect(dec(inject.push(enc("ad><title>")))).toBe(`<!doctype html><html><head>${S}<title>`);
    // From then on what comes is passed on as it is.
    const more = enc("</title>");
    expect(inject.push(more)).toEqual([more]);
    expect(inject.flush()).toEqual([]);

    const long = scriptInjector(TAG);
    const filler = "x".repeat(LOOK);
    expect(dec(long.push(enc(`<!doctype html>${filler}<head>`)))).toBe(`<!doctype html>${S}${filler}<head>`);
  });
  it("keeps every byte of the page, however it is cut", () => {
    const page = "<!doctype html><html><head><meta charset=utf-8><title>caf\u00e9 \u2603</title></head><body>\u00fc</body></html>";
    for (const size of [1, 2, 3, 7, 16, 1000]) expect(through(scriptInjector(TAG), pieces(page, size)), `in pieces of ${size}`).toBe(page.replace("<head>", `<head>${S}`));
  });
  it("does the same as the file that is served", () => {
    // Until the files are made from these modules there are two copies: this holds them together.
    const source = /\nfunction scriptInjector\(\) \{\n[\s\S]*?\n\}\n/.exec(staticFile("__sw.js"))?.[0];
    expect(source, "scriptInjector in static/vm/__sw.js").toBeTruthy();
    const served = new Function("WS_SCRIPT", "LOOK", `${source}\nreturn scriptInjector;`)(TAG, LOOK) as () => ReturnType<typeof scriptInjector>;
    const pages = ["", "<p>x", "<!doctype html><p>", "<html><head></head>", "<!doctype html>\n<html lang=en>\n<head>\n<title>t</title>", `<!doctype html>${"y".repeat(5000)}<head>`, `${"z".repeat(4090)}<head><html>`, "<header><head a=b>"];
    for (const page of pages) for (const size of [1, 5, 64, 4096, 10000]) expect(through(scriptInjector(TAG), pieces(page, size)), `${page.slice(0, 30)} in pieces of ${size}`).toBe(through(served(), pieces(page, size)));
  });
  it("is for pages only", () => {
    for (const type of ["text/html", " Text/HTML; charset=utf-8", "application/xhtml+xml"]) expect(isPage(type), type).toBe(true);
    for (const type of [null, "", "text/htmlx", "text/plain", "application/json", "x text/html"]) expect(isPage(type), String(type)).toBe(false);
  });
});

describe("which address of the box a request is for", () => {
  const none = async () => [];
  const at = (path: string) => new URL(path, "https://preview.example");
  it("names the port and the path under /vm/", async () => {
    expect(await whereTo(at("/vm/8000/a/b?c=d"), false, none)).toEqual({ port: "8000", path: "/a/b?c=d" });
    expect(await whereTo(at("/vm/8000/"), true, none)).toEqual({ port: "8000", path: "/" });
  });
  it("sends /vm/<port> to /vm/<port>/, so that relative addresses resolve", async () => {
    expect(await whereTo(at("/vm/8000?x=1"), true, none)).toEqual({ redirect: "/vm/8000/?x=1" });
  });
  it("gives an address from the root to the port of the page that asked", async () => {
    const asked = vi.fn(async () => ["https://preview.example/vm/3000/app/", "https://preview.example/vm/9/"]);
    expect(await whereTo(at("/app.js?v=2"), false, asked)).toEqual({ port: "3000", path: "/app.js?v=2" });
    // The page's own address first, then the referrer.
    expect(await whereTo(at("/x"), false, async () => [undefined, "https://preview.example/vm/9/"])).toEqual({ port: "9", path: "/x" });
    expect(await whereTo(at("/x"), false, async () => ["https://preview.example/vm/__bridge.html", ""])).toBeNull();
  });
  it("sends a navigation to one back under /vm/<port>/, so that the page still says its port", async () => {
    expect(await whereTo(at("/about?x"), true, async () => ["https://preview.example/vm/3000/"])).toEqual({ redirect: "/vm/3000/about?x" });
  });
  it("does not ask who asked when the address says it", async () => {
    const asked = vi.fn(none);
    await whereTo(at("/vm/8000/x"), false, asked);
    expect(asked).not.toHaveBeenCalled();
  });
  it("is no address of the preview otherwise", async () => {
    for (const path of ["/", "/x", "/vm/", "/vm/abc/", "/vm/123456/", "/vmx/1/"]) expect(await whereTo(at(path), true, none), path).toBeNull();
    expect(VM_PATH.exec("/vm/65535/")?.[1]).toBe("65535");
  });
});

/** A request as the worker has it. A real one cannot be a navigation outside a browser. */
function asked(over: Partial<{ method: string; mode: string; headers: [string, string][]; body: string }> = {}): AskedRequest {
  return { method: over.method ?? "GET", mode: (over.mode ?? "navigate") as RequestMode, headers: new Headers(over.headers ?? []), arrayBuffer: async () => enc(over.body ?? "").buffer as ArrayBuffer };
}

describe("asking the editor for a page of the box", () => {
  const open: MessagePort[] = [];
  afterEach(() => {
    for (const port of open.splice(0)) port.close();
    vi.useRealTimers();
  });
  /** Asks, and gives what was sent with the editor's end of the port. */
  async function ask(request: AskedRequest, options: Parameters<typeof askBox>[3] = { pageScript: TAG }) {
    let sent!: { request: PreviewRequest; transfer: Transferable[] };
    let back!: MessagePort;
    const response = askBox(request, { port: 8000, path: "/a?b" }, (r, port, transfer) => {
      sent = { request: r, transfer };
      back = port;
      open.push(port);
    }, options);
    await tick();
    const reply = (message: PreviewReply) => back.postMessage(message);
    return { response, sent, back, reply };
  }
  const chunk = (text: string): PreviewReply => ({ type: "chunk", bytes: enc(text).buffer as ArrayBuffer });

  it("sends a request the editor takes, with the port its answer comes back on", async () => {
    const { sent, back } = await ask(asked({ headers: [["Accept", "text/html"]] }));
    expect(sent.request).toEqual({ port: 8000, path: "/a?b", method: "GET", headers: [["accept", "text/html"]], body: null });
    expect(sent.transfer).toEqual([back]);
    expect(checkRequest(sent.request)).not.toBeNull();
  });
  it("hands over the body of an upload", async () => {
    const { sent, back } = await ask(asked({ method: "POST", body: "name=x" }));
    expect(new TextDecoder().decode(sent.request.body!)).toBe("name=x");
    expect(sent.transfer).toEqual([back, sent.request.body]);
    expect(checkRequest(sent.request)?.method).toBe("POST");
  });
  it("answers with the editor's head, and the body as it comes", async () => {
    const { response, reply } = await ask(asked({ mode: "cors" }));
    reply({ type: "head", status: 201, statusText: "Made", headers: [["content-type", "text/plain"], ["x-a", "b"]] });
    reply(chunk("one "));
    reply(chunk("two"));
    reply({ type: "end" });
    const res = await response;
    expect([res.status, res.statusText, res.headers.get("x-a")]).toEqual([201, "Made", "b"]);
    expect(await res.text()).toBe("one two");
  });
  it("gives a page that is navigated to the script, and nothing else", async () => {
    const html: PreviewReply = { type: "head", status: 200, statusText: "OK", headers: [["content-type", "text/html; charset=utf-8"]] };
    const page = async (request: AskedRequest, head: PreviewReply, options?: Parameters<typeof askBox>[3]) => {
      const { response, reply } = await ask(request, options);
      reply(head);
      reply(chunk("<html><head>"));
      reply(chunk("<title>t</title>"));
      reply({ type: "end" });
      return (await response).text();
    };
    expect(await page(asked(), html)).toBe('<html><head><script src="/vm/__ws.js"></script><title>t</title>');
    // Not what a page fetches, not what is no page, and not when there is no script to give.
    expect(await page(asked({ mode: "cors" }), html)).toBe("<html><head><title>t</title>");
    expect(await page(asked(), { type: "head", status: 200, statusText: "OK", headers: [["content-type", "text/plain"]] })).toBe("<html><head><title>t</title>");
    expect(await page(asked(), html, {})).toBe("<html><head><title>t</title>");
  });
  it("gives no body where there is none to give", async () => {
    for (const [request, status] of [[asked({ method: "HEAD" }), 200], [asked(), 204], [asked(), 304]] as const) {
      const { response, reply } = await ask(request);
      reply({ type: "head", status, statusText: "", headers: [["content-type", "text/html"]] });
      const res = await response;
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
    }
  });
  it("passes a redirect on as one, for the browser to follow", async () => {
    const { response, reply } = await ask(asked());
    reply({ type: "head", status: 302, statusText: "Found", headers: [["location", "/vm/8000/login"]] });
    reply({ type: "end" });
    const res = await response;
    expect([res.status, res.headers.get("location")]).toEqual([302, "/vm/8000/login"]);
  });
  it("says in words what the editor could not do", async () => {
    const { response, reply } = await ask(asked());
    reply({ type: "error", status: 503, message: "Linux is not running." });
    const res = await response;
    expect([res.status, res.headers.get("content-type"), res.headers.get("cache-control")]).toEqual([503, "text/plain; charset=utf-8", "no-store"]);
    expect(await res.text()).toBe("Linux is not running.\n");

    const other = await ask(asked());
    other.reply({ type: "error", status: 0, message: "x" });
    expect((await other.response).status).toBe(502);
  });
  it("breaks off a body that fails on the way", async () => {
    const { response, reply } = await ask(asked({ mode: "cors" }));
    reply({ type: "head", status: 200, statusText: "OK", headers: [] });
    reply(chunk("part"));
    reply({ type: "error", status: 502, message: "the server went away" });
    await expect((await response).text()).rejects.toThrow("the server went away");
  });
  it("tells the editor when the browser no longer wants the answer", async () => {
    const { response, reply, back } = await ask(asked({ mode: "cors" }));
    const told = new Promise((resolve) => (back.onmessage = (e) => resolve(e.data)));
    reply({ type: "head", status: 200, statusText: "OK", headers: [] });
    await (await response).body!.cancel();
    expect(await told).toEqual({ type: "cancel" });
  });
  it("does not wait for ever", async () => {
    const { response } = await ask(asked(), { waitMs: 20 });
    const res = await response;
    expect(res.status).toBe(504);
    expect(await res.text()).toBe("The editor did not answer the preview.\n");
  });
});

/** A service worker's scope, as far as the preview's worker uses it. */
function workerScope(windows: WorkerClient[] = []) {
  const listeners: Record<string, (event: never) => void> = {};
  const kept = new Map<string, Response>();
  const added: string[] = [];
  const state = { claimed: false, skipped: false, network: (async () => new Response("fresh")) as (request: Request) => Promise<Response>, byId: {} as Record<string, WorkerClient> };
  const cache = { addAll: async (list: string[]) => void added.push(...list), put: async (key: string, response: Response) => void kept.set(key, response), match: async (key: string) => kept.get(key) };
  const opened: string[] = [];
  const scope = {
    location: { origin: "https://preview.example", href: "https://preview.example/vm/__sw.js" },
    caches: { open: async (name: string) => (opened.push(name), cache) },
    clients: { matchAll: async () => windows, get: async (id: string) => state.byId[id], claim: async () => void (state.claimed = true) },
    fetch: (request: Request) => state.network(request),
    skipWaiting: async () => void (state.skipped = true),
    addEventListener: (type: string, listener: (event: never) => void) => void (listeners[type] = listener),
  } as unknown as WorkerScope;
  scripts.worker(scope);
  const waited = async (type: string, event: object = {}) => {
    const work: Promise<unknown>[] = [];
    listeners[type]!({ ...event, waitUntil: (p: Promise<unknown>) => work.push(p) } as never);
    await Promise.all(work);
  };
  /** The answer to a fetch, or null if the worker left it to the browser. */
  const fetched = (request: object, clientId = ""): Promise<Response> | null => {
    let answer: Promise<Response> | null = null;
    listeners.fetch!({ request, clientId, respondWith: (p: Promise<Response>) => void (answer = p) } as never);
    return answer;
  };
  return { state, kept, added, opened, waited, fetched };
}
const get = (path: string, over: object = {}) => ({ url: new URL(path, "https://preview.example").href, method: "GET", mode: "navigate", referrer: "", headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0), ...over });
/** The bridge page as the worker sees it: what it was sent. */
function bridgeClient(url = "https://preview.example/vm/__bridge.html") {
  const got: { message: { type: string; request?: PreviewRequest; socket?: unknown }; transfer: Transferable[] }[] = [];
  return { got, client: { url, postMessage: (message: never, transfer: Transferable[]) => void got.push({ message, transfer }) } as WorkerClient };
}

describe.each(FORMS)("the preview origin's service worker (%s)", (_form, form) => {
  beforeEach(() => void (scripts = form));
  it("keeps its own files from the start, and takes over at once", async () => {
    const w = workerScope();
    await w.waited("install");
    expect(w.opened).toEqual([OWN_CACHE]);
    expect(w.added).toEqual(["/vm/__bridge.html", "/vm/__bridge.js", "/vm/__ws.js"]);
    expect(w.state.skipped).toBe(true);
    await w.waited("activate");
    expect(w.state.claimed).toBe(true);
    expect(OWN_FILES).toEqual([BRIDGE_PATH, BRIDGE_SCRIPT_PATH, PAGE_SCRIPT_PATH]);
    expect(OWN_FILES).not.toContain(WORKER_PATH);
  });
  it("leaves other sites, and its own file, to the browser", () => {
    const w = workerScope();
    expect(w.fetched(get("https://other.example/vm/8000/"))).toBeNull();
    expect(w.fetched(get("/vm/__sw.js"))).toBeNull();
    expect(w.fetched(get("/vm/__bridge.html", { method: "POST" }))).toBeNull();
  });
  it("gives its own files fresh, and as last seen when there is no network", async () => {
    const w = workerScope();
    expect(await (await w.fetched(get("/vm/__bridge.js?x=1"))!).text()).toBe("fresh");
    expect([...w.kept.keys()]).toEqual(["/vm/__bridge.js"]);
    w.state.network = async () => {
      throw new TypeError("no network");
    };
    expect(await (await w.fetched(get("/vm/__bridge.js"))!).text()).toBe("fresh");
    await expect(w.fetched(get("/vm/__ws.js"))).rejects.toThrow("no network");
    // An answer that is not the file is passed on and not kept.
    const missing = workerScope();
    missing.state.network = async () => new Response("gone", { status: 404 });
    expect((await missing.fetched(get("/vm/__ws.js"))!).status).toBe(404);
    expect(missing.kept.size).toBe(0);
  });
  it("refuses what is no address of the preview, and redirects where the address must change", async () => {
    const w = workerScope();
    const no = await w.fetched(get("/favicon.ico"))!;
    expect([no.status, await no.text()]).toEqual([404, "Not an address of the preview.\n"]);
    // Outside a worker a redirect has no address to start from, so only the module, which names it, can be asked.
    if (form !== MODULES) return;
    const slash = await w.fetched(get("/vm/8000"))!;
    expect([slash.status, slash.headers.get("location")]).toEqual([307, "https://preview.example/vm/8000/"]);
    w.state.byId.page = { url: "https://preview.example/vm/3000/app/", postMessage: () => {} };
    const root = await w.fetched(get("/about"), "page")!;
    expect([root.status, root.headers.get("location")]).toEqual([307, "https://preview.example/vm/3000/about"]);
  });
  it("says so when the preview is not open in the editor", async () => {
    const res = await workerScope([{ url: "https://preview.example/vm/8000/", postMessage: () => {} }]).fetched(get("/vm/8000/"))!;
    expect([res.status, await res.text()]).toEqual([503, "The preview is not open in the editor.\n"]);
  });
  it("hands a request for the box to the bridge page, and answers with what comes back", async () => {
    const old = bridgeClient();
    const bridge = bridgeClient("https://preview.example/vm/__bridge.html?again");
    const w = workerScope([old.client, { url: "https://preview.example/vm/8000/", postMessage: () => {} }, bridge.client]);
    const answer = w.fetched(get("/app.js?v=1", { mode: "no-cors", referrer: "https://preview.example/vm/8000/" }))!;
    await tick();
    // The newest bridge page is the one asked.
    expect(old.got).toEqual([]);
    const { message, transfer } = bridge.got[0]!;
    expect(message).toEqual({ type: "preview:request", request: { port: 8000, path: "/app.js?v=1", method: "GET", headers: [], body: null } });
    const back = transfer[0] as MessagePort;
    back.postMessage({ type: "head", status: 200, statusText: "OK", headers: [["content-type", "text/javascript"]] });
    back.postMessage({ type: "chunk", bytes: enc("let a;").buffer });
    back.postMessage({ type: "end" });
    expect(await (await answer).text()).toBe("let a;");
    back.close();
  });
  it("gives a page of the box its script", async () => {
    const bridge = bridgeClient();
    const answer = workerScope([bridge.client]).fetched(get("/vm/8000/"))!;
    await tick();
    const back = bridge.got[0]!.transfer[0] as MessagePort;
    back.postMessage({ type: "head", status: 200, statusText: "OK", headers: [["content-type", "text/html"]] });
    back.postMessage({ type: "chunk", bytes: enc("<head><title>t</title>").buffer });
    back.postMessage({ type: "end" });
    expect(await (await answer).text()).toBe(`<head><script src="${PAGE_SCRIPT_PATH}"></script><title>t</title>`);
    back.close();
  });
  it("passes a page's WebSocket on to the bridge page, or closes it if there is none", async () => {
    const bridge = bridgeClient();
    const socket = { port: 8000, path: "/ws", protocols: [] };
    const { port1, port2 } = new MessageChannel();
    await workerScope([bridge.client]).waited("message", { data: { type: "preview:socket", socket }, ports: [port2] });
    expect(bridge.got).toEqual([{ message: { type: "preview:socket", socket }, transfer: [port2] }]);

    const closed = new Promise((resolve) => (port1.onmessage = (e) => resolve(e.data)));
    await workerScope().waited("message", { data: { type: "preview:socket", socket }, ports: [port2] });
    expect(await closed).toEqual({ type: "close", code: 1006, reason: "", clean: false });
    // Anything else is not for it.
    await workerScope([bridge.client]).waited("message", { data: { type: "other" }, ports: [port2] });
    await workerScope([bridge.client]).waited("message", { data: { type: "preview:socket", socket }, ports: [] });
    expect(bridge.got.length).toBe(1);
    port1.close();
    port2.close();
  });
});

/** A page of the box: its window as far as the page's script uses it. */
function pageWindow(at = "https://preview.example/vm/8000/app/", controlled = true) {
  const listeners = new Map<string, (event: never) => void>();
  const printed: unknown[][] = [];
  const posted: { message: { type: string; socket: unknown }; port: MessagePort }[] = [];
  const natives: { socket: object; url: unknown; protocols: unknown; sent: unknown[] }[] = [];
  /** The browser's own WebSocket: made for whatever class it is asked for, it notes how it was made and what is sent on it. */
  class Native extends EventTarget {
    constructor(url: unknown, protocols: unknown) {
      super();
      natives.push({ socket: this, url, protocols, sent: [] });
    }
    send(data: unknown): void {
      natives.find((n) => n.socket === this)!.sent.push(data);
    }
  }
  const print = (...parts: unknown[]) => void printed.push(parts);
  const win = {
    console: { error: print, warn: print, log: print, info: print },
    addEventListener: (type: string, listener: (event: never) => void) => void listeners.set(type, listener),
    location: new URL(at),
    navigator: { serviceWorker: controlled ? { controller: { postMessage: (message: never, transfer: MessagePort[]) => void posted.push({ message, port: transfer[0]! }) } } : {} },
    WebSocket: Native,
  } as unknown as PageWindow & { WebSocket: new (url: unknown, protocols?: unknown) => WebSocket; __previewLog: PageLogEntry[] };
  scripts.page(win);
  return { win, listeners, printed, posted, Native, natives };
}
const events = (socket: WebSocket) => {
  const seen: string[] = [];
  socket.addEventListener("open", () => seen.push("open"));
  socket.addEventListener("message", (e) => seen.push(`message ${typeof e.data === "string" ? e.data : e.data.constructor.name}`));
  socket.addEventListener("error", () => seen.push("error"));
  socket.addEventListener("close", (e) => seen.push(`close ${e.code} ${e.reason} ${e.wasClean}`));
  return seen;
};
const heard = (port: MessagePort) => {
  const got: unknown[] = [];
  port.onmessage = (e) => got.push(e.data);
  return got;
};

describe.each(FORMS)("the script of a page of the box (%s)", (_form, form) => {
  beforeEach(() => void (scripts = form));
  const open: MessagePort[] = [];
  afterEach(() => {
    for (const port of open.splice(0)) port.close();
  });
  /** A socket of the page, with the editor's end of its port. */
  function socketOf(p: ReturnType<typeof pageWindow>, url = "/ws", protocols?: string | string[]) {
    const socket = new p.win.WebSocket(url, protocols);
    const { message, port } = p.posted.at(-1)!;
    open.push(port);
    return { socket, message, port };
  }

  it("keeps the last of what the page's console said, and still prints it", () => {
    const p = pageWindow();
    p.win.console.log("a", 1, { b: [2] }, undefined, null);
    p.win.console.info("i");
    p.win.console.warn("w");
    p.win.console.error(new Error("e").message);
    expect(p.win.__previewLog).toEqual([
      { level: "log", text: 'a 1 {"b":[2]} undefined null' },
      { level: "log", text: "i" },
      { level: "warn", text: "w" },
      { level: "error", text: "e" },
    ]);
    expect(p.printed.length).toBe(4);
    expect(p.printed[0]).toEqual(["a", 1, { b: [2] }, undefined, null]);
    for (let i = 0; i < 150; i++) p.win.console.log("x".repeat(600), i);
    expect(p.win.__previewLog.length).toBe(100);
    expect(p.win.__previewLog[0]!.text.length).toBe(500);
    // The log cannot be put aside by the page.
    expect(() => ((p.win as { __previewLog: unknown }).__previewLog = [])).toThrow();
  });
  it("shows a value that cannot be told as text all the same", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(shown(loop)).toBe("[object Object]");
    expect(shown(() => 1)).toBe("() => 1");
    expect(shown(new Error("bad"))).toContain("Error: bad");
    const p = pageWindow();
    p.win.console.log(loop, () => 1);
    expect(p.win.__previewLog.splice(0)).toEqual([{ level: "log", text: "[object Object] () => 1" }]);
    p.win.console.log({ toJSON: () => { throw new Error("no"); }, toString: () => { throw new Error("no"); } });
    expect(p.win.__previewLog).toEqual([{ level: "log", text: "(a message that could not be shown)" }]);
  });
  it("keeps what did not load, and errors nothing caught", () => {
    const p = pageWindow();
    p.listeners.get("error")!({ target: { src: "https://preview.example/vm/8000/gone.js" } } as never);
    p.listeners.get("error")!({ target: { tagName: "IMG" } } as never);
    p.listeners.get("error")!({ target: p.win, message: "x is not defined", filename: "/a.js", lineno: 3 } as never);
    p.listeners.get("error")!({ target: null } as never);
    p.listeners.get("unhandledrejection")!({ reason: "why" } as never);
    expect(p.win.__previewLog.map((e) => e.text)).toEqual(["Failed to load https://preview.example/vm/8000/gone.js", "Failed to load IMG", "x is not defined (/a.js:3)", "Error", "Unhandled rejection: why"]);
    expect(p.win.__previewLog.every((e) => e.level === "error")).toBe(true);
  });
  it("is put into a page once", () => {
    const p = pageWindow();
    const replaced = p.win.WebSocket;
    scripts.page(p.win);
    expect(p.win.WebSocket).toBe(replaced);
    p.win.console.log("once");
    expect(p.printed.length).toBe(1);
  });

  it("takes over only addresses of the box", () => {
    const at = new URL("https://preview.example/vm/8000/app/");
    expect(boxSocket("/ws?x=1#frag", at)).toEqual({ port: 8000, path: "/ws?x=1", href: "wss://preview.example/ws?x=1" });
    expect(boxSocket("live", at)).toEqual({ port: 8000, path: "/app/live", href: "wss://preview.example/vm/8000/app/live" });
    expect(boxSocket("wss://preview.example/vm/3000/hmr", at)).toEqual({ port: 3000, path: "/hmr", href: "wss://preview.example/vm/3000/hmr" });
    expect(boxSocket("wss://preview.example/vm/3000", at)).toEqual({ port: 3000, path: "/", href: "wss://preview.example/vm/3000" });
    expect(boxSocket("ws://localhost:5173/", at)).toEqual({ port: 5173, path: "/", href: "ws://localhost:5173/" });
    expect(boxSocket("ws://127.0.0.1/x", at)?.port).toBe(80);
    expect(boxSocket("wss://[::1]/x", at)?.port).toBe(443);
    expect(boxSocket("http://localhost:9/", at)?.href).toBe("ws://localhost:9/");
    for (const other of ["wss://example.com/", "ws://preview.example:81/x", "ftp://localhost/", "ws://", "wss://localhost.example/"]) expect(boxSocket(other, at), other).toBeNull();
    // A page that is not under /vm/<port>/ has no port of its own.
    expect(boxSocket("/ws", new URL("https://preview.example/other"))).toBeNull();
    // What it takes over is a socket the editor accepts.
    expect(checkSocket({ ...boxSocket("/ws?x=1", at), protocols: [] })).toEqual({ port: 8000, path: "/ws?x=1", protocols: [] });
  });
  it("leaves every other address to the browser's own WebSocket", () => {
    const p = pageWindow();
    const other = new p.win.WebSocket("wss://example.com/x", ["a"]);
    // The browser made a socket of its own, as the page asked, and the editor is asked for nothing.
    const [made] = p.natives;
    expect([p.natives.length, made!.url, made!.protocols]).toEqual([1, "wss://example.com/x", ["a"]]);
    expect(p.posted).toEqual([]);
    // It is what the page has, and it was made for the page's WebSocket: it is one to the page, it sends by the
    // browser's own send, and the browser's events are told on it.
    expect([made!.socket === other, other instanceof p.win.WebSocket, Object.getPrototypeOf(other) === p.win.WebSocket.prototype]).toEqual([true, true, true]);
    const seen = events(other);
    other.send("x");
    other.dispatchEvent(new MessageEvent("message", { data: "back" }));
    expect([made!.sent, seen]).toEqual([["x"], ["message back"]]);
    // One of the browser's own that was not made for the page's WebSocket is none of the page's, nor is anything else.
    expect((new p.Native("", []) as unknown) instanceof p.win.WebSocket).toBe(false);
    expect({} instanceof p.win.WebSocket).toBe(false);
  });
  it("asks the editor for a socket of the box, by way of the service worker", () => {
    const p = pageWindow();
    const { socket, message } = socketOf(p, "/ws?room=1", ["chat", "v2"]);
    expect(message).toEqual({ type: "preview:socket", socket: { port: 8000, path: "/ws?room=1", protocols: ["chat", "v2"] } });
    expect(checkSocket(message.socket)).not.toBeNull();
    expect([socket.url, socket.readyState, socket.protocol, socket.extensions, socket.bufferedAmount, socket.binaryType]).toEqual(["wss://preview.example/ws?room=1", 0, "", "", 0, "blob"]);
    expect(socket instanceof p.win.WebSocket).toBe(true);
    expect([p.win.WebSocket.CONNECTING, p.win.WebSocket.OPEN, p.win.WebSocket.CLOSING, p.win.WebSocket.CLOSED, socket.OPEN, socket.CLOSED]).toEqual([0, 1, 2, 3, 1, 3]);
    expect(socketOf(p, "/one", "single").message.socket).toMatchObject({ protocols: ["single"] });
  });
  it("refuses subprotocols that are not valid, as a browser does", () => {
    const p = pageWindow();
    for (const bad of [["a b"], ["a", "a"], [""]]) expect(() => new p.win.WebSocket("/ws", bad), String(bad)).toThrow("The subprotocols are not valid.");
    expect(p.posted).toEqual([]);
  });
  it("opens, hears and closes as the editor says", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const seen = events(socket);
    expect(() => socket.send("early")).toThrow("still connecting");
    port.postMessage({ type: "message", data: "too early" });
    port.postMessage({ type: "open", protocol: "chat" });
    port.postMessage({ type: "message", data: "hello" });
    port.postMessage({ type: "message", data: enc("bytes").buffer });
    await tick();
    expect([socket.readyState, socket.protocol]).toEqual([1, "chat"]);
    socket.binaryType = "arraybuffer";
    port.postMessage({ type: "message", data: enc("bytes").buffer });
    port.postMessage({ type: "close", code: 1000, reason: "bye", clean: true });
    port.postMessage({ type: "close", code: 1001, reason: "again", clean: true });
    await tick();
    expect(seen).toEqual(["open", "message hello", "message Blob", "message ArrayBuffer", "close 1000 bye true"]);
    expect(socket.readyState).toBe(3);
  });
  it("reports a socket that could not be opened as an error and a close", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const seen = events(socket);
    port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
    await tick();
    expect(seen).toEqual(["error", "close 1006  false"]);
    // And with no service worker in charge of the page there is nobody to ask.
    const alone = pageWindow("https://preview.example/vm/8000/", false);
    const lost = new alone.win.WebSocket("/ws");
    const lostSeen = events(lost);
    await tick();
    expect(lostSeen).toEqual(["error", "close 1006  false"]);
  });
  it("sends in order, also when a Blob has to be read first, and each kind as the editor takes it", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const got = heard(port);
    port.postMessage({ type: "open", protocol: "" });
    await tick();
    const bytes = enc("abcdef");
    socket.send(new Blob(["blob"]));
    socket.send("text");
    socket.send(bytes.buffer as ArrayBuffer);
    socket.send(bytes.subarray(2, 4));
    socket.send(42 as never);
    await tick(20);
    const text = (m: unknown) => {
      const data = (m as { data: string | ArrayBuffer }).data;
      return typeof data === "string" ? data : `bytes:${new TextDecoder().decode(data)}`;
    };
    expect(got.map(text)).toEqual(["bytes:blob", "text", "bytes:abcdef", "bytes:cd", "42"]);
    for (const m of got) expect(checkSocketUp(m)).not.toBeNull();
    // The page keeps what it sent.
    expect(bytes.byteLength).toBe(6);
  });
  it("closes with a code and a reason a page may give, after what was sent", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const got = heard(port);
    port.postMessage({ type: "open", protocol: "" });
    await tick();
    expect(() => socket.close(1001)).toThrow("The close code must be 1000, or between 3000 and 4999.");
    expect(() => socket.close(1000, "x".repeat(124))).toThrow("The close reason is too long.");
    socket.send(new Blob(["last"]));
    await tick();
    socket.close(3000, "done");
    socket.close();
    socket.send("after");
    expect(socket.readyState).toBe(2);
    await tick();
    expect(got.map((m) => (m as { type: string }).type)).toEqual(["send", "close"]);
    expect(got[1]).toEqual({ type: "close", code: 3000, reason: "done" });
    expect(checkSocketUp(got[1])).not.toBeNull();
  });
  // A fault of the script as it is served today, kept as it is here (this change moves code and
  // changes no behaviour): a message is handed over a moment after send() returns, and only if the
  // socket is still open then, so one sent just before close() is dropped. When that is put right
  // this test passes, and "fails" comes off.
  it.fails("delivers a message sent just before close()", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const got = heard(port);
    port.postMessage({ type: "open", protocol: "" });
    await tick();
    socket.send("last");
    socket.close();
    await tick();
    expect(got).toEqual([{ type: "send", data: "last" }, { type: "close", code: 1000, reason: "" }]);
  });
  it("keeps the handlers a page sets by name, one of each", async () => {
    const p = pageWindow();
    const { socket, port } = socketOf(p);
    const seen: string[] = [];
    socket.onopen = () => seen.push("first");
    socket.onopen = () => seen.push("second");
    socket.onmessage = "not a function" as never;
    expect(socket.onmessage).toBeNull();
    socket.onclose = () => seen.push("closed");
    socket.onerror = () => seen.push("error");
    expect(typeof socket.onopen).toBe("function");
    port.postMessage({ type: "open", protocol: "" });
    port.postMessage({ type: "message", data: "x" });
    port.postMessage({ type: "close", code: 1006, reason: "", clean: false });
    await tick();
    expect(seen).toEqual(["second", "error", "closed"]);
  });
  it("says goodbye for the page's sockets when the page goes away", async () => {
    const p = pageWindow();
    const a = socketOf(p, "/a");
    const b = socketOf(p, "/b");
    const [gotA, gotB] = [heard(a.port), heard(b.port)];
    a.port.postMessage({ type: "open", protocol: "" });
    await tick();
    b.socket.close();
    await tick();
    p.listeners.get("pagehide")!({} as never);
    await tick(20);
    expect(gotA).toEqual([{ type: "close", code: 1000, reason: "" }]);
    // One that was closing already has said it.
    expect(gotB).toEqual([{ type: "close", code: 1000, reason: "" }]);
  });
});

/** The frame of the bridge page, showing a page of the box. */
function frame(at = "https://preview.example/vm/8000/a/b?c=1#d", page: object = {}) {
  const location = Object.assign(new URL(at), { reload: vi.fn() });
  const listeners = new Map<string, () => void>();
  return {
    listeners,
    view: {
      hidden: false,
      src: "",
      addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
      contentWindow: { location, innerWidth: 800, innerHeight: 600, __previewLog: [{ level: "warn", text: "careful" }] },
      contentDocument: { title: "A page", readyState: "complete", body: { innerText: "visible text" }, documentElement: { outerHTML: "<html><body>visible text</body></html>" }, ...page },
    } as unknown as HTMLIFrameElement & { contentWindow: { location: URL & { reload: () => void }; __previewLog: unknown } },
  };
}

describe("what the bridge page tells of the page in its frame", () => {
  it("is the box's page: where it is, what it shows, what its console said", () => {
    const seen = lookAt(frame().view, false);
    expect(seen).toEqual({ look: { port: 8000, path: "/a/b?c=1", title: "A page", state: "complete", width: 800, height: 600, text: "visible text", textCut: false, html: null, htmlCut: false, log: [{ level: "warn", text: "careful" }] } });
    expect(checkLook(seen)).toMatchObject({ port: 8000, path: "/a/b?c=1", log: [{ level: "warn", text: "careful" }] });
    expect(lookAt(frame().view, true)).toMatchObject({ look: { html: "<html><body>visible text</body></html>", htmlCut: false } });
  });
  it("is bounded, and says where it was cut", () => {
    const f = frame("https://preview.example/vm/8000/", { title: "t".repeat(400), body: { innerText: "x".repeat(20001) }, documentElement: { outerHTML: "y".repeat(60001) } });
    f.view.contentWindow.__previewLog = Array.from({ length: 80 }, (_, i) => ({ level: "a very long level", text: `${i} ${"z".repeat(600)}` }));
    const { look } = lookAt(f.view, true) as { look: { title: string; text: string; textCut: boolean; html: string; htmlCut: boolean; log: { level: string; text: string }[] } };
    expect([look.title.length, look.text.length, look.textCut, look.html.length, look.htmlCut, look.log.length]).toEqual([300, 20000, true, 60000, true, 50]);
    expect([look.log[0]!.text.slice(0, 3), look.log[0]!.text.length, look.log[0]!.level]).toEqual(["30 ", 500, "a very lon"]);
    expect(checkLook({ look })).not.toBeNull();
  });
  it("takes a log that is none for no log", () => {
    const f = frame();
    f.view.contentWindow.__previewLog = "not a list";
    expect(lookAt(f.view, false)).toMatchObject({ look: { log: [] } });
  });
  it("says why there is nothing to tell", () => {
    const hidden = frame();
    hidden.view.hidden = true;
    expect(lookAt(hidden.view, false)).toEqual({ error: "the preview shows no page of the box" });
    expect(lookAt(frame("https://preview.example/vm/__bridge.html").view, false)).toEqual({ error: "the preview shows no page of the box" });
    expect(lookAt(frame("about:blank").view, false)).toEqual({ error: "the preview shows no page of the box" });
    const elsewhere = { hidden: false, contentDocument: null, get contentWindow(): Window {
      throw new Error("another origin");
    } };
    expect(lookAt(elsewhere, false)).toEqual({ error: "the preview shows a page of another site" });
  });
});

/** The bridge page's window, in the editor's frame or by itself. */
function bridgeWindow(framed = true) {
  const fromWorker: ((event: object) => void)[] = [];
  const fromParent: ((event: object) => void)[] = [];
  const toParent: unknown[][] = [];
  const registered: unknown[][] = [];
  const state = { started: false };
  const parent = { postMessage: (...args: unknown[]) => void toParent.push(args) };
  const win = {
    navigator: {
      serviceWorker: {
        register: async (...args: unknown[]) => void registered.push(args),
        ready: Promise.resolve(),
        addEventListener: (_type: string, listener: (event: object) => void) => void fromWorker.push(listener),
        startMessages: () => void (state.started = true),
      },
    },
    addEventListener: (_type: string, listener: (event: object) => void) => void fromParent.push(listener),
    postMessage: () => {},
  } as unknown as BridgeWindow & { parent: unknown };
  win.parent = framed ? parent : win;
  const note = { textContent: "Connecting the preview…", hidden: false } as HTMLElement;
  return { win, parent, note, fromWorker, fromParent, toParent, registered, state };
}

describe.each(FORMS)("the bridge page (%s)", (_form, form) => {
  beforeEach(() => void (scripts = form));
  const open: MessagePort[] = [];
  afterEach(() => {
    for (const port of open.splice(0)) port.close();
  });
  const channel = () => {
    const c = new MessageChannel();
    open.push(c.port1, c.port2);
    return c;
  };
  /** A bridge that is running, and connected to the editor if asked: `editor` is the editor's end. */
  async function running(connect = true) {
    const b = bridgeWindow();
    const f = frame();
    await scripts.bridge(b.win, b.note, f.view);
    const { port1: editor, port2 } = channel();
    if (connect) b.fromParent[0]!({ source: b.parent, data: { type: "preview:connect" }, ports: [port2] });
    return { ...b, ...f, editor, got: heard(editor) };
  }

  it("shows nothing by itself, and says so where there are no service workers", async () => {
    const alone = bridgeWindow(false);
    await scripts.bridge(alone.win, alone.note, frame().view);
    expect(alone.note.textContent).toBe("This page is the editor's preview. It shows nothing by itself.");
    expect(alone.registered).toEqual([]);
    const old = bridgeWindow();
    (old.win as { navigator: object }).navigator = {};
    await scripts.bridge(old.win, old.note, frame().view);
    expect(old.note.textContent).toBe("This browser cannot show previews (no service workers here).");
    const broken = bridgeWindow();
    (broken.win.navigator.serviceWorker as { register: unknown }).register = async () => {
      throw new Error("refused");
    };
    await scripts.bridge(broken.win, broken.note, frame().view);
    expect(broken.note.textContent).toBe("The preview could not start: refused");
  });
  it("starts the origin's service worker, then tells the editor it is ready", async () => {
    const b = await running(false);
    expect(b.registered).toEqual([[WORKER_PATH, { scope: "/" }]]);
    expect(b.state.started).toBe(true);
    expect(b.toParent).toEqual([[{ type: "preview:ready" }, "*"]]);
    expect([b.note.textContent, b.note.hidden, b.view.hidden]).toEqual(["Ready.", false, true]);
  });
  it("takes a connection from its parent only", async () => {
    const b = await running(false);
    const { port1, port2 } = channel();
    const got = heard(port1);
    b.fromParent[0]!({ source: {}, data: { type: "preview:connect" }, ports: [port2] });
    b.fromParent[0]!({ source: b.parent, data: { type: "other" }, ports: [port2] });
    b.fromParent[0]!({ source: b.parent, data: { type: "preview:connect" }, ports: [] });
    // Not connected: a request is answered at once, and a socket closed.
    const request = channel();
    const answered = heard(request.port1);
    b.fromWorker[0]!({ data: { type: "preview:request", request: { port: 8000, path: "/", method: "GET", headers: [], body: null } }, ports: [request.port2] });
    const socket = channel();
    const closed = heard(socket.port1);
    b.fromWorker[0]!({ data: { type: "preview:socket", socket: {} }, ports: [socket.port2] });
    await tick();
    expect(got).toEqual([]);
    expect(answered).toEqual([{ type: "error", status: 503, message: "The preview is not connected to the editor." }]);
    expect(closed).toEqual([{ type: "close", code: 1006, reason: "", clean: false }]);
  });
  it("passes the worker's requests and sockets on to the editor, each with its own port", async () => {
    const b = await running();
    const sent: { message: unknown; transfer: unknown[] }[] = [];
    // What it hands over is seen where it is handed over: the editor's end is this bridge's port.
    const host = { postMessage: (message: unknown, transfer: unknown[]) => void sent.push({ message, transfer }), close: () => {} };
    b.fromParent[0]!({ source: b.parent, data: { type: "preview:connect" }, ports: [host] });
    const back = channel().port2;
    const body = new ArrayBuffer(3);
    const request = { port: 8000, path: "/up", method: "POST", headers: [], body };
    b.fromWorker[0]!({ data: { type: "preview:request", request }, ports: [back] });
    b.fromWorker[0]!({ data: { type: "preview:request", request: { ...request, method: "GET", body: null } }, ports: [back] });
    b.fromWorker[0]!({ data: { type: "preview:socket", socket: { port: 8000, path: "/ws", protocols: [] } }, ports: [back] });
    b.fromWorker[0]!({ data: { type: "preview:request", request }, ports: [] });
    b.fromWorker[0]!({ data: { type: "something else" }, ports: [back] });
    expect(sent).toEqual([
      { message: { type: "request", request }, transfer: [back, body] },
      { message: { type: "request", request: { ...request, method: "GET", body: null } }, transfer: [back] },
      { message: { type: "socket", socket: { port: 8000, path: "/ws", protocols: [] } }, transfer: [back] },
    ]);
  });
  it("shows the page the editor names, lets it go, and loads it again", async () => {
    const b = await running();
    b.editor.postMessage({ type: "navigate", port: 8000, path: "docs/" });
    await tick();
    expect([b.view.src, b.view.hidden, b.note.hidden]).toEqual(["/vm/8000/docs/", false, true]);
    b.editor.postMessage({ type: "navigate", port: 3000, path: "/x?y" });
    b.editor.postMessage({ type: "navigate", port: "3001", path: "/no" });
    b.editor.postMessage({ type: "navigate", port: 3001 });
    await tick();
    expect(b.view.src).toBe("/vm/3000/x?y");
    b.editor.postMessage({ type: "reload" });
    await tick();
    expect(b.view.contentWindow.location.reload).toHaveBeenCalledTimes(1);
    b.editor.postMessage({ type: "blank" });
    await tick();
    expect([b.view.src, b.note.textContent, b.view.hidden]).toEqual(["about:blank", "Closed.", true]);
  });
  it("tells the editor what the page shows, on the port it is asked on", async () => {
    const b = await running();
    b.editor.postMessage({ type: "navigate", port: 8000, path: "/a/b" });
    const { port1, port2 } = channel();
    const got = heard(port1);
    b.editor.postMessage({ type: "look", html: true }, [port2]);
    await tick(20);
    expect(got.length).toBe(1);
    expect(got[0]).toMatchObject({ type: "looked", look: { port: 8000, path: "/a/b?c=1", text: "visible text", html: "<html><body>visible text</body></html>" } });
    expect(checkLook(got[0])).not.toBeNull();
  });
  it("tells the editor where the user has got to", async () => {
    const b = await running();
    b.listeners.get("load")!();
    b.view.contentWindow.location.href = "https://preview.example/vm/__bridge.html";
    b.listeners.get("load")!();
    await tick();
    expect(b.got).toEqual([{ type: "location", port: 8000, path: "/a/b?c=1#d" }]);
  });
});
