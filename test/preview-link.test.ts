import { afterEach, describe, expect, it, vi } from "vitest";
import { PreviewHost, PreviewLink, type BoxFetch } from "../src/preview/host";
import { MAX_SOCKETS, type PreviewReply, type SocketDown } from "../src/preview/protocol";

// The editor's side for an editor whose preview has a service worker and
// pages of its own: it is given the port it has to them (PreviewLink), or
// the frame it made (PreviewHost with a frame), in place of the frame and
// the bridge page the package makes. What it answers, and how, is the same.

/** Everything that arrives on a port, and a way to wait for it. */
function heard<T>(port: MessagePort) {
  const got: T[] = [];
  let wake: (() => void) | null = null;
  port.onmessage = (e) => {
    got.push(e.data as T);
    wake?.();
  };
  return {
    got,
    async until(n: number) {
      while (got.length < n) await new Promise<void>((r) => (wake = r));
      return got;
    },
  };
}
/** Long enough for what was posted on a port to arrive: for showing that something did not happen. */
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const get = (over: Record<string, unknown> = {}) => ({ port: 8000, path: "/", method: "GET", headers: [], body: null, ...over });
const text = (out: PreviewReply[]) => out.filter((m) => m.type === "chunk").map((m) => new TextDecoder().decode(m.bytes)).join("");

/** The preview's end of a port given to a link: what the editor's own service worker and pages would do with it. */
function preview(link: PreviewLink) {
  const { port1, port2 } = new MessageChannel();
  link.take(port1);
  const told = heard<{ type: string; port?: number; path?: string; html?: boolean }>(port2);
  return {
    told,
    port: port2,
    /** Asks for a page of the box: the answer comes on a port of the request's own. */
    ask(request: unknown) {
      const back = new MessageChannel();
      port2.postMessage({ type: "request", request }, [back.port2]);
      return { replies: heard<PreviewReply>(back.port1), port: back.port1 };
    },
    /** Opens a WebSocket of a page of the box: it is spoken on a port of its own. */
    socket(socket: unknown = { port: 3000, path: "/", protocols: [] }) {
      const back = new MessageChannel();
      port2.postMessage({ type: "socket", socket }, [back.port2]);
      return { down: heard<SocketDown>(back.port1), port: back.port1 };
    },
    close: () => port2.close(),
  };
}

describe("the editor's side on a port it is given", () => {
  const links: PreviewLink[] = [];
  const linked = (fetch: BoxFetch | null = async () => new Response("hello", { headers: { "content-type": "text/plain" } }), more: Partial<ConstructorParameters<typeof PreviewLink>[0]> = {}) => {
    const link = new PreviewLink({ fetch: () => fetch, ...more });
    links.push(link);
    return link;
  };
  afterEach(() => {
    for (const link of links.splice(0)) link.dispose();
  });

  it("answers a request for the box with the box's fetch: the head, the body and the end", async () => {
    const asked: string[] = [];
    const p = preview(linked(async (url) => (asked.push(url), new Response("hello", { status: 201, headers: { "content-type": "text/plain" } }))));
    const { replies } = p.ask(get({ path: "/a?b=1" }));
    const out = await replies.until(3);
    expect(asked).toEqual(["http://localhost:8000/a?b=1"]);
    expect(out[0]).toMatchObject({ type: "head", status: 201 });
    expect(text(out)).toBe("hello");
    expect(out.at(-1)).toEqual({ type: "end" });
    p.close();
  });

  it("checks what arrives, whoever sends it: what is no request of the box is refused, and the box is not asked", async () => {
    let asked = 0;
    const p = preview(linked(async () => (asked++, new Response("x"))));
    for (const bad of [null, get({ port: 0 }), get({ path: "//evil.example/" }), get({ method: "CONNECT" })]) {
      expect((await p.ask(bad).replies.until(1))[0], JSON.stringify(bad)).toMatchObject({ type: "error", status: 400 });
    }
    expect(asked).toBe(0);
    p.close();
  });

  it("says so when there is no box", async () => {
    const p = preview(linked(null));
    expect((await p.ask(get()).replies.until(1))[0]).toMatchObject({ type: "error", status: 503 });
    const { down } = p.socket();
    expect((await down.until(1))[0]).toEqual({ type: "close", code: 1006, reason: "", clean: false });
    p.close();
  });

  it("gives a request up when the preview says so", async () => {
    let gone = false;
    const p = preview(linked((_url, init) => new Promise((_ok, fail) => init.signal!.addEventListener("abort", () => ((gone = true), fail(new Error("aborted")))))));
    const { replies, port } = p.ask(get());
    await settle();
    port.postMessage({ type: "cancel" });
    await vi.waitFor(() => expect(gone).toBe(true));
    await settle();
    expect(replies.got).toEqual([]);
    p.close();
  });

  it("tells the preview where to go: at once, and again to a port taken later", async () => {
    const link = linked();
    link.navigate(8000, "app");
    const first = preview(link);
    expect((await first.told.until(1))[0]).toEqual({ type: "navigate", port: 8000, path: "/app" });
    link.reload();
    link.navigate(3000);
    expect(await first.told.until(3)).toEqual([{ type: "navigate", port: 8000, path: "/app" }, { type: "reload" }, { type: "navigate", port: 3000, path: "/" }]);
    // The preview began anew: its new port is told where it was.
    const second = preview(link);
    expect((await second.told.until(1))[0]).toEqual({ type: "navigate", port: 3000, path: "/" });
    link.blank();
    expect((await second.told.until(2))[1]).toEqual({ type: "blank" });
    // After that there is nowhere to go back to.
    const third = preview(link);
    await settle();
    expect(third.told.got).toEqual([]);
    for (const p of [first, second, third]) p.close();
  });

  it("is told where the user has got to, bounded", async () => {
    const seen: [number, string][] = [];
    const p = preview(linked(undefined, { onLocation: (port, path) => void seen.push([port, path]) }));
    p.port.postMessage({ type: "location", port: 8000, path: "/x?y#z" });
    p.port.postMessage({ type: "location", port: "8000", path: "/no" });
    p.port.postMessage({ type: "location", port: 8000, path: `/${"x".repeat(5000)}` });
    await vi.waitFor(() => expect(seen.length).toBe(2));
    expect(seen[0]).toEqual([8000, "/x?y#z"]);
    expect(seen[1]![1].length).toBe(2048);
    p.close();
  });

  it("looks at the page in the preview, and says why when it cannot", async () => {
    const link = linked();
    await expect(link.look()).rejects.toThrow("not connected yet");
    const p = preview(link);
    const look = { port: 8000, path: "/", title: "t", state: "complete", width: 300, height: 200, text: "seen", textCut: false, html: null, htmlCut: false, log: [] };
    p.port.onmessage = (e) => {
      const data = e.data as { type: string; html: boolean };
      if (data.type === "look") e.ports[0]!.postMessage(data.html ? { type: "looked", error: "nothing there" } : { type: "looked", look });
    };
    expect(await link.look()).toEqual(look);
    await expect(link.look(true)).rejects.toThrow("nothing there");
    p.port.onmessage = () => {};
    await expect(link.look(false, 30)).rejects.toThrow("did not answer");
    p.close();
  });

  it(`speaks a page's WebSocket on that socket's own port, ${MAX_SOCKETS} at once and no more`, async () => {
    const asked: number[] = [];
    // A box whose connections are never made: each socket waits, and holds its place.
    const p = preview(linked(undefined, { connect: () => (port) => (asked.push(port), new Promise(() => {})) }));
    const sockets = Array.from({ length: MAX_SOCKETS }, () => p.socket({ port: 3000, path: "/hmr", protocols: [] }));
    await vi.waitFor(() => expect(asked.length).toBe(MAX_SOCKETS));
    expect(new Set(asked)).toEqual(new Set([3000]));
    const over = p.socket();
    expect((await over.down.until(1))[0]).toEqual({ type: "close", code: 1006, reason: "", clean: false });
    // The page gave one up while it was connecting: it is told an error's close, and its place is free again.
    sockets[0]!.port.postMessage({ type: "close", code: 1000, reason: "" });
    expect((await sockets[0]!.down.until(1))[0]).toMatchObject({ type: "close", code: 1006, clean: false });
    p.socket();
    await vi.waitFor(() => expect(asked.length).toBe(MAX_SOCKETS + 1));
    p.close();
  });

  it("lets the sockets of the pages that are gone go when it takes another port, and when it is disposed of", async () => {
    const link = linked(undefined, { connect: () => () => new Promise(() => {}) });
    const first = preview(link);
    const a = first.socket();
    await settle();
    const second = preview(link);
    expect((await a.down.until(1))[0]).toMatchObject({ type: "close", code: 1006, clean: false });
    const b = second.socket();
    await settle();
    link.dispose();
    expect((await b.down.until(1))[0]).toMatchObject({ type: "close", code: 1006, clean: false });
    // Nothing is answered after that.
    const late = second.ask(get());
    await settle();
    expect(late.replies.got).toEqual([]);
    first.close();
    second.close();
  });
});

describe("the editor's side with a frame it is given", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A page to hold the host: what it hears, and a frame of the editor's own making. */
  function editor() {
    const listeners = new Set<(event: object) => void>();
    const made: string[] = [];
    vi.stubGlobal("document", { createElement: (name: string) => (made.push(name), { setAttribute() {}, remove() {}, contentWindow: null }) });
    vi.stubGlobal("window", { addEventListener: (_type: string, l: (event: object) => void) => void listeners.add(l), removeEventListener: (_type: string, l: (event: object) => void) => void listeners.delete(l) });
    vi.stubGlobal("location", { origin: "https://editor.example" });
    const connects: { origin: string; port: MessagePort }[] = [];
    const frame = {
      src: "https://preview.example/own/page.html",
      removed: 0,
      set: [] as string[],
      setAttribute(name: string) {
        this.set.push(name);
      },
      remove() {
        this.removed++;
      },
      contentWindow: { postMessage: (_message: unknown, origin: string, ports: MessagePort[]) => void connects.push({ origin, port: ports[0]! }) },
    };
    const say = (event: object) => {
      for (const l of [...listeners]) l(event);
    };
    return { listeners, made, connects, frame, say };
  }

  it("makes no frame of its own, and changes nothing of the one it was given", () => {
    const e = editor();
    const host = new PreviewHost({ origin: "https://preview.example", frame: e.frame as unknown as HTMLIFrameElement, fetch: () => null });
    expect(e.made).toEqual([]);
    expect(host.frame).toBe(e.frame);
    expect(e.frame.src).toBe("https://preview.example/own/page.html");
    expect(e.frame.set).toEqual([]);
    expect(Object.keys(e.frame).sort()).toEqual(["contentWindow", "remove", "removed", "set", "setAttribute", "src"]);
    host.dispose();
    // It is the editor's to take away.
    expect(e.frame.removed).toBe(0);
    expect(e.listeners.size).toBe(0);
  });

  it("still refuses the editor's own origin", () => {
    const e = editor();
    expect(() => new PreviewHost({ origin: "https://editor.example", frame: e.frame as unknown as HTMLIFrameElement, fetch: () => null })).toThrow("must not be the editor's own");
    expect(e.listeners.size).toBe(0);
  });

  it("gives its page a port when that page says it is ready, and hears only that page, on the preview's origin", async () => {
    const e = editor();
    const host = new PreviewHost({ origin: "https://preview.example", frame: e.frame as unknown as HTMLIFrameElement, fetch: () => async () => new Response("from the box") });
    host.navigate(8000, "/");
    e.say({ origin: "https://elsewhere.example", source: e.frame.contentWindow, data: { type: "preview:ready" } });
    e.say({ origin: "https://preview.example", source: {}, data: { type: "preview:ready" } });
    e.say({ origin: "https://preview.example", source: e.frame.contentWindow, data: { type: "other" } });
    expect(e.connects).toEqual([]);
    e.say({ origin: "https://preview.example", source: e.frame.contentWindow, data: { type: "preview:ready" } });
    await host.ready;
    expect(e.connects.length).toBe(1);
    expect(e.connects[0]!.origin).toBe("https://preview.example");
    // On that port it is told where to go, and is answered.
    const port = e.connects[0]!.port;
    const told = heard<unknown>(port);
    expect((await told.until(1))[0]).toEqual({ type: "navigate", port: 8000, path: "/" });
    const back = new MessageChannel();
    port.postMessage({ type: "request", request: get() }, [back.port2]);
    expect(text(await heard<PreviewReply>(back.port1).until(3))).toBe("from the box");
    back.port1.close();
    host.dispose();
    port.close();
  });

  it("makes its own frame, for the bridge page, when it is given none", () => {
    const e = editor();
    const host = new PreviewHost({ origin: "https://preview.example", fetch: () => null });
    expect(e.made).toEqual(["iframe"]);
    expect((host.frame as unknown as { src: string }).src).toBe("https://preview.example/vm/__bridge.html");
    host.dispose();
  });
});
