import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { linuxEtag, linuxProxy, linuxTarget, type CacheBucket, type CacheObject } from "../src/worker/linux-proxy";

const IMAGE = "/linux/image/v0.3.0-261211-8c60aa6/debian.erofs";
const UPSTREAM = "https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/debian.erofs";
const DATA = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
const bytes = async (r: Response) => [...new Uint8Array(await r.arrayBuffer())];
const part = (a: number, b: number) => [...DATA.slice(a, b)];

/** The parts of an R2 bucket the proxy uses, in memory. */
class Bucket implements CacheBucket {
  readonly objects = new Map<string, Uint8Array<ArrayBuffer>>();
  puts = 0;
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? { size: o.length } : null;
  }
  async get(key: string, options?: { range?: Headers }): Promise<CacheObject | null> {
    const o = this.objects.get(key);
    if (!o) return null;
    const header = options?.range?.get("range");
    if (!header) return { size: o.length, body: new Response(o).body! };
    const m = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!m || (!m[1] && !m[2])) throw new Error("bad range");
    if (!m[1]) {
      const suffix = Math.min(Number(m[2]), o.length);
      return { size: o.length, range: { suffix }, body: new Response(o.slice(o.length - suffix)).body! };
    }
    const offset = Number(m[1]);
    if (offset >= o.length) throw new Error("range not satisfiable");
    const end = m[2] ? Math.min(Number(m[2]), o.length - 1) : o.length - 1;
    return { size: o.length, range: { offset, length: end - offset + 1 }, body: new Response(o.slice(offset, end + 1)).body! };
  }
  async put(key: string, body: ReadableStream) {
    this.objects.set(key, new Uint8Array(await new Response(body).arrayBuffer()));
    this.puts++;
  }
}

describe("linuxTarget", () => {
  it("allows only unkernel's distro images by release tag", () => {
    expect(linuxTarget(IMAGE)).toMatchObject({ key: "image/v0.3.0-261211-8c60aa6/debian.erofs", url: UPSTREAM });
    expect(linuxTarget("/linux/image/v1.2.3/alpine.erofs")?.url).toBe("https://github.com/pithings/unkernel/releases/download/v1.2.3/alpine.erofs");
    for (const path of [
      "/linux/image/v1.2.3/other.erofs",
      "/linux/image/v1.2.3/debian.erofs/extra",
      "/linux/image/latest/debian.erofs",
      "/linux/image/v1.2.3/../../../../evil/repo/releases/download/v1/debian.erofs",
      "/linux/image/v1.2.3%2F..%2F/debian.erofs",
      "/linux/image//debian.erofs",
      "/linux/other/v1.2.3/debian.erofs",
      "/linux/constructor/v1.2.3/debian.erofs",
      "/linux/image/",
      "/linux/",
      "/ws/abc",
    ]) expect(linuxTarget(path), path).toBeNull();
  });

  it("allows Debian's archive, storing packages and passing indexes through", () => {
    expect(linuxTarget("/linux/deb/debian/pool/main/h/hello/hello_2.10-5_arm64.deb")).toMatchObject({
      url: "https://deb.debian.org/debian/pool/main/h/hello/hello_2.10-5_arm64.deb",
      key: "deb/debian/pool/main/h/hello/hello_2.10-5_arm64.deb",
      stored: true,
    });
    expect(linuxTarget("/linux/deb/debian/pool/main/g/gcc-14/libstdc%2b%2b6_14.2.0-19_arm64.deb")?.stored).toBe(true);
    expect(linuxTarget("/linux/deb/debian-security/pool/updates/main/o/openssl/libssl3t64_3.5.4-1~deb13u2_arm64.deb")?.stored).toBe(true);
    for (const path of ["debian/dists/trixie/InRelease", "debian/dists/trixie/main/binary-arm64/Packages.xz", "debian-security/dists/trixie-security/InRelease", "debian/dists/trixie/main/binary-arm64/by-hash/SHA256/0123abcd"]) {
      expect(linuxTarget(`/linux/deb/${path}`), path).toMatchObject({ url: `https://deb.debian.org/${path}`, stored: false });
    }
    for (const path of [
      "/linux/deb/debian/README",
      "/linux/deb/debian/pool",
      "/linux/deb/debian/pool/",
      "/linux/deb/debian/pool/../../other",
      "/linux/deb/debian/pool/%2e%2e/%2e%2e/other",
      "/linux/deb/debian/pool/main%2F..%2Fx",
      "/linux/deb/debian/pool//x.deb",
      "/linux/deb/debian/pool/.hidden",
      "/linux/deb/ubuntu/pool/main/x.deb",
      "/linux/deb/debian-ports/pool/x.deb",
    ]) expect(linuxTarget(path), path).toBeNull();
    expect(linuxTarget(IMAGE)?.stored).toBe(true);
  });

  it("makes the validator from the name alone", () => {
    expect(linuxEtag("image/a")).toBe(linuxEtag("image/a"));
    expect(linuxEtag("image/a")).not.toBe(linuxEtag("image/b"));
    expect(linuxEtag("image/a")).toMatch(/^"linux-[0-9a-f]{8}-\d+"$/);
  });
});

describe("linuxProxy", () => {
  let bucket: Bucket;
  let upstream: { url: string; method: string; range: string | null; other: string[] }[];
  let status = 200;
  let pending: Promise<unknown>[];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
  const ask = (path: string, init: RequestInit = {}) => linuxProxy(new Request(`https://myeditor.example${path}`, init), { LINUX_CACHE: bucket }, ctx);
  const settled = () => Promise.all(pending.splice(0));

  beforeEach(() => {
    bucket = new Bucket();
    upstream = [];
    pending = [];
    status = 200;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      upstream.push({ url, method: init.method ?? "GET", range: headers.get("range"), other: [...headers.keys()].filter((k) => k !== "range") });
      if (status !== 200) return new Response(status === 304 ? null : "no", { status });
      const theirs = { etag: '"upstream-etag"', "last-modified": "Tue, 08 Dec 2026 09:12:39 GMT", "set-cookie": "tracking=1" };
      const m = /^bytes=(\d+)-(\d*)$/.exec(headers.get("range") ?? "");
      if (!m) return new Response(init.method === "HEAD" ? null : DATA, { headers: { ...theirs, "content-length": String(DATA.length) } });
      const a = Number(m[1]);
      const b = m[2] ? Math.min(Number(m[2]), DATA.length - 1) : DATA.length - 1;
      return new Response(DATA.slice(a, b + 1), { status: 206, headers: { ...theirs, "content-length": String(b - a + 1), "content-range": `bytes ${a}-${b}/${DATA.length}` } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("answers a first request from the upstream, range and all, and stores the whole file", async () => {
    const r = await ask(IMAGE, { headers: { range: "bytes=10-19", cookie: "session=secret", authorization: "Bearer x" } });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 10-19/1000");
    expect(r.headers.get("x-linux-cache")).toBe("miss");
    expect(await bytes(r)).toEqual(part(10, 20));
    expect(upstream[0]).toEqual({ url: UPSTREAM, method: "GET", range: "bytes=10-19", other: [] }); // nothing of the visitor's but the range
    await settled();
    expect(bucket.puts).toBe(1);
    expect([...bucket.objects.get("image/v0.3.0-261211-8c60aa6/debian.erofs")!]).toEqual([...DATA]);
  });

  it("then serves from the bucket without asking the upstream", async () => {
    await ask(IMAGE);
    await settled();
    upstream.length = 0;
    const whole = await ask(IMAGE);
    expect([whole.status, whole.headers.get("content-length"), whole.headers.get("x-linux-cache")]).toEqual([200, "1000", "hit"]);
    expect(await bytes(whole)).toEqual([...DATA]);
    for (const [range, status, contentRange, from, to] of [
      ["bytes=0-0", 206, "bytes 0-0/1000", 0, 1],
      ["bytes=100-299", 206, "bytes 100-299/1000", 100, 300],
      ["bytes=990-", 206, "bytes 990-999/1000", 990, 1000],
      ["bytes=990-5000", 206, "bytes 990-999/1000", 990, 1000],
      ["bytes=-10", 206, "bytes 990-999/1000", 990, 1000],
    ] as const) {
      const r = await ask(IMAGE, { headers: { range } });
      expect([r.status, r.headers.get("content-range"), r.headers.get("content-length")], range).toEqual([status, contentRange, String(to - from)]);
      expect(await bytes(r), range).toEqual(part(from, to));
    }
    expect((await ask(IMAGE, { headers: { range: "bytes=2000-" } })).status).toBe(416);
    expect(upstream).toEqual([]);
    expect(bucket.puts).toBe(1);
  });

  it("gives the same validator from the upstream and from the bucket, and none of the upstream's own", async () => {
    const miss = await ask(IMAGE, { headers: { range: "bytes=0-9" } });
    await settled();
    const hit = await ask(IMAGE, { headers: { range: "bytes=0-9" } });
    expect(miss.headers.get("x-linux-cache")).toBe("miss");
    expect(hit.headers.get("x-linux-cache")).toBe("hit");
    expect(miss.headers.get("etag")).toBe(hit.headers.get("etag"));
    for (const r of [miss, hit]) {
      expect(r.headers.get("etag")).not.toBe('"upstream-etag"');
      expect(r.headers.get("last-modified")).toBeNull();
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(r.headers.get("accept-ranges")).toBe("bytes");
      expect(r.headers.get("cache-control")).toContain("immutable");
    }
  });

  it("answers unkernel's block URLs (?kwb=n) as the file itself, from one stored object", async () => {
    const miss = await ask(`${IMAGE}?kwb=3`, { headers: { range: "bytes=300-309" } });
    expect([miss.status, miss.headers.get("content-range"), miss.headers.get("x-linux-cache")]).toEqual([206, "bytes 300-309/1000", "miss"]);
    expect(upstream[0]).toMatchObject({ url: UPSTREAM, range: "bytes=300-309" }); // the query is not passed on
    await settled();
    const hit = await ask(`${IMAGE}?kwb=0`, { headers: { range: "bytes=0-9" } });
    expect([hit.status, hit.headers.get("x-linux-cache"), hit.headers.get("etag")]).toEqual([206, "hit", miss.headers.get("etag")]);
    expect(await bytes(hit)).toEqual(part(0, 10));
    expect([...bucket.objects.keys()]).toEqual(["image/v0.3.0-261211-8c60aa6/debian.erofs"]);
  });

  it("the ranges of one boot start one fill", async () => {
    await Promise.all([10, 20, 30, 40].map((a) => ask(IMAGE, { headers: { range: `bytes=${a}-${a + 5}` } })));
    await settled();
    expect(bucket.puts).toBe(1);
    expect(upstream.filter((u) => u.range === null).length).toBe(1);
  });

  it("answers HEAD from either side", async () => {
    const miss = await ask(IMAGE, { method: "HEAD" });
    expect([miss.status, miss.headers.get("content-length"), miss.headers.get("x-linux-cache")]).toEqual([200, "1000", "miss"]);
    await settled();
    const hit = await ask(IMAGE, { method: "HEAD" });
    expect([hit.status, hit.headers.get("content-length"), hit.headers.get("x-linux-cache")]).toEqual([200, "1000", "hit"]);
    expect(hit.headers.get("etag")).toBe(miss.headers.get("etag"));
  });

  it("passes Debian's indexes through with the upstream's validators and apt's conditions, and stores nothing", async () => {
    const index = "/linux/deb/debian/dists/trixie/InRelease";
    const r = await ask(index, { headers: { "if-modified-since": "Mon, 07 Dec 2026 00:00:00 GMT", "if-none-match": '"abc"', cookie: "x=1" } });
    expect([r.status, r.headers.get("x-linux-cache"), r.headers.get("etag"), r.headers.get("last-modified")]).toEqual([200, "pass", '"upstream-etag"', "Tue, 08 Dec 2026 09:12:39 GMT"]);
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await bytes(r)).toEqual([...DATA]);
    expect(upstream[0]).toEqual({ url: "https://deb.debian.org/debian/dists/trixie/InRelease", method: "GET", range: null, other: ["if-modified-since", "if-none-match"] });
    status = 304;
    const same = await ask(index, { headers: { "if-none-match": '"upstream-etag"' } });
    expect([same.status, (await bytes(same)).length]).toEqual([304, 0]);
    await settled();
    expect(pending).toEqual([]);
    expect(bucket.puts).toBe(0);
  });

  it("stores a package from Debian's pool like an image", async () => {
    const deb = "/linux/deb/debian/pool/main/h/hello/hello_2.10-5_arm64.deb";
    const miss = await ask(deb);
    expect([miss.status, miss.headers.get("x-linux-cache")]).toEqual([200, "miss"]);
    expect(await bytes(miss)).toEqual([...DATA]);
    await settled();
    upstream.length = 0;
    const hit = await ask(deb, { headers: { range: "bytes=5-14" } });
    expect([hit.status, hit.headers.get("x-linux-cache"), hit.headers.get("content-range")]).toEqual([206, "hit", "bytes 5-14/1000"]);
    expect(upstream).toEqual([]);
    expect([...bucket.objects.keys()]).toEqual(["deb/debian/pool/main/h/hello/hello_2.10-5_arm64.deb"]);
  });

  it("refuses everything else", async () => {
    expect((await ask(IMAGE, { method: "POST", body: "x" })).status).toBe(405);
    expect((await ask(IMAGE, { method: "DELETE" })).status).toBe(405);
    for (const query of ["?x=1", "?kwb=1&x=2", "?kwb=abc", "?kwb=", "?kwb=12345678"]) expect((await ask(IMAGE + query)).status, query).toBe(404);
    expect((await ask("/linux/image/v1.2.3/secrets.txt")).status).toBe(404);
    expect((await ask("/linux/elsewhere/v1.2.3/debian.erofs")).status).toBe(404);
    expect(upstream).toEqual([]);
    expect(bucket.puts).toBe(0);
  });

  it("passes on a missing file as 404, another failure as 502, and stores neither", async () => {
    status = 404;
    expect((await ask(IMAGE)).status).toBe(404);
    status = 500;
    expect((await ask(IMAGE)).status).toBe(502);
    await settled();
    expect(bucket.puts).toBe(0);
  });

  describe("as a service of its own, for pages of other sites", () => {
    const PAGE = "https://myeditor.example";
    const from = (origin: string | null, path = IMAGE, init: RequestInit = {}, list: string | null = `https://another.example ${PAGE}`) =>
      linuxProxy(
        new Request(`https://files.example${path}`, { ...init, headers: { ...(origin ? { origin } : {}), ...(init.headers as Record<string, string> | undefined) } }),
        list === null ? { LINUX_CACHE: bucket } : { LINUX_CACHE: bucket, LINUX_PROXY_ORIGINS: list },
        ctx,
      );

    it("tells a listed page, and only a listed page, that it may read the answer", async () => {
      bucket.objects.set(`image/${IMAGE.slice("/linux/image/".length)}`, DATA);
      const listed = await from(PAGE, IMAGE, { headers: { range: "bytes=10-19" } });
      expect(listed.status).toBe(206);
      expect(await bytes(listed)).toEqual(part(10, 20));
      expect(listed.headers.get("access-control-allow-origin")).toBe(PAGE);
      expect(listed.headers.get("access-control-expose-headers")).toContain("content-range");
      expect(listed.headers.get("access-control-expose-headers")).toContain("etag");
      expect(listed.headers.get("vary")).toContain("Origin");

      for (const other of ["https://elsewhere.example", "https://myeditor.example.evil.example", "http://myeditor.example", `${PAGE}/`, "null", null]) {
        const r = await from(other);
        expect(r.status, String(other)).toBe(200); // anyone may ask; only a listed page's script may read
        expect(r.headers.get("access-control-allow-origin"), String(other)).toBeNull();
        expect(r.headers.get("vary"), String(other)).toContain("Origin");
        await r.body?.cancel();
      }
    });

    it("never answers with a star, and reads what it refuses to a listed page too", async () => {
      const refused = await from(PAGE, "/linux/deb/etc/passwd");
      expect(refused.status).toBe(404);
      expect(refused.headers.get("access-control-allow-origin")).toBe(PAGE);
      for (const r of [refused, await from(PAGE), await from("https://elsewhere.example")]) {
        expect(r.headers.get("access-control-allow-origin")).not.toBe("*");
        expect(r.headers.has("access-control-allow-credentials")).toBe(false);
        await r.body?.cancel();
      }
    });

    it("answers the browser's question first for a listed page, with what it may send", async () => {
      const ok = await from(PAGE, IMAGE, { method: "OPTIONS", headers: { "access-control-request-method": "GET", "access-control-request-headers": "range" } });
      expect(ok.status).toBe(204);
      expect(ok.headers.get("access-control-allow-origin")).toBe(PAGE);
      expect(ok.headers.get("access-control-allow-methods")).toBe("GET, HEAD");
      expect(ok.headers.get("access-control-allow-headers")).toContain("range");
      expect(upstream).toEqual([]);
      const no = await from("https://elsewhere.example", IMAGE, { method: "OPTIONS", headers: { "access-control-request-method": "GET" } });
      expect(no.status).toBe(405);
      expect(no.headers.get("access-control-allow-origin")).toBeNull();
      expect((await from(PAGE, IMAGE, { method: "POST" })).status).toBe(405);
    });

    it("with no list is as it always was: no page elsewhere, and nothing said of origins", async () => {
      bucket.objects.set(`image/${IMAGE.slice("/linux/image/".length)}`, DATA);
      const r = await from(PAGE, IMAGE, {}, null);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
      expect(r.headers.get("vary")).toBeNull();
      expect((await from(PAGE, IMAGE, { method: "OPTIONS", headers: { "access-control-request-method": "GET" } }, null)).status).toBe(405);
    });
  });
});
