// Proves the page's WebSocket in a real browser, against the browser's own.
//   npm run check:ws        (node scripts/ws-shim-check.mjs)
// docs/ws-shim-proof.md says what this is part of.
//
// A page of a server in the machine gets a script (static/vm/__ws.js) that
// replaces its WebSocket with one the editor speaks for it. This check has
// no machine and needs no network: its "box" is a WebSocket server on this
// computer (test/support/ws-server.mjs). It loads one page twice in headless
// Chrome:
//
//   by itself, from the server:  WebSocket is Chrome's own, straight to the server;
//   in the preview:              the package's own files and code all the way:
//                                the service worker puts the script into the page, the
//                                page's WebSocket goes by the bridge page to the editor's
//                                PreviewHost, which speaks it to the same server.
//
// Then it runs every scenario of test/support/ws-scenarios.mjs (and a few
// that only a browser can show, test/support/ws-check/page.js) in both, and
// compares what the page saw. Each scenario says how the two stand:
//
//   same     they must be equal, or the check fails;
//   fault    they are known to differ, and should not: the check fails when they
//            no longer do, so that the fault is taken off the list when it is put right;
//   differs  they differ on purpose, or cannot be made equal: the check fails if they are equal.
//
// It also compares the WebSocket interface itself, property by property, and
// fails on any difference that is not listed below (KNOWN_SHAPE).
//
//   CHROME=/path/to/chrome   names the browser (default /usr/bin/google-chrome)
//   ONLY="part of a name"    runs only the scenarios whose name has it
//   TRACES=file.json         writes what both pages saw to a file
import assert from "node:assert/strict";
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import puppeteer from "puppeteer-core";
import { createServer as createVite } from "vite";
import { accept, connection, deadPort, wsServer } from "../test/support/ws-server.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const support = join(root, "test/support");

/**
 * Where the preview's WebSocket is known not to look like the browser's own
 * to a script that examines it, by place and property: what the browser has,
 * and what the preview has. Anything else that differs fails the check, and
 * so does a line here that no longer holds. None of these is a difference in
 * what a socket does; docs/ws-shim-proof.md says which matter.
 */
export const KNOWN_SHAPE = {
  "the class": {
    // The class has another name, and its constants can be changed.
    name: ["string WebSocket, not writable, not enumerable, configurable", "string PreviewWebSocket, not writable, not enumerable, configurable"],
    CONNECTING: ["number 0, not writable, enumerable, not configurable", "number 0, writable, enumerable, configurable"],
    OPEN: ["number 1, not writable, enumerable, not configurable", "number 1, writable, enumerable, configurable"],
    CLOSING: ["number 2, not writable, enumerable, not configurable", "number 2, writable, enumerable, configurable"],
    CLOSED: ["number 3, not writable, enumerable, not configurable", "number 3, writable, enumerable, configurable"],
    // How it counts the browser's own sockets as its own.
    "Symbol(Symbol.hasInstance)": [undefined, "function of 1, writable, not enumerable, configurable"],
  },
  "the prototype": {
    // What a class makes is not enumerable, so for … in a socket shows nothing.
    url: ["accessor (get), enumerable, configurable", "accessor (get), not enumerable, configurable"],
    readyState: ["accessor (get), enumerable, configurable", "accessor (get), not enumerable, configurable"],
    bufferedAmount: ["accessor (get), enumerable, configurable", "accessor (get), not enumerable, configurable"],
    extensions: ["accessor (get), enumerable, configurable", "accessor (get), not enumerable, configurable"],
    protocol: ["accessor (get), enumerable, configurable", "accessor (get), not enumerable, configurable"],
    onopen: ["accessor (get, set), enumerable, configurable", "accessor (get, set), not enumerable, configurable"],
    onerror: ["accessor (get, set), enumerable, configurable", "accessor (get, set), not enumerable, configurable"],
    onclose: ["accessor (get, set), enumerable, configurable", "accessor (get, set), not enumerable, configurable"],
    onmessage: ["accessor (get, set), enumerable, configurable", "accessor (get, set), not enumerable, configurable"],
    send: ["function of 1, writable, enumerable, configurable", "function of 1, writable, not enumerable, configurable"],
    close: ["function of 0, writable, enumerable, configurable", "function of 2, writable, not enumerable, configurable"],
    // binaryType is a property of each socket, not of the prototype.
    binaryType: ["accessor (get, set), enumerable, configurable", undefined],
    // The constants are read through the prototype, not kept on it.
    CONNECTING: ["number 0, not writable, enumerable, not configurable", "accessor (get), not enumerable, configurable"],
    OPEN: ["number 1, not writable, enumerable, not configurable", "accessor (get), not enumerable, configurable"],
    CLOSING: ["number 2, not writable, enumerable, not configurable", "accessor (get), not enumerable, configurable"],
    CLOSED: ["number 3, not writable, enumerable, not configurable", "accessor (get), not enumerable, configurable"],
    // A method of the script's own, which a page can see and call.
    _leave: [undefined, "function of 0, writable, not enumerable, configurable"],
    // A socket says it is an EventTarget when asked what it is.
    "Symbol(Symbol.toStringTag)": ["string WebSocket, not writable, not enumerable, configurable", undefined],
  },
  "a socket": {
    binaryType: [undefined, "string blob, writable, enumerable, configurable"],
  },
  "in general": {
    "the class as text is the browser's own": [true, false],
    "a socket's chain": ["WebSocket > EventTarget > Object", "PreviewWebSocket > EventTarget > Object"],
    "a socket as text": ["[object WebSocket]", "[object EventTarget]"],
    "the prototype as text": ["[object WebSocket]", "[object EventTarget]"],
    "for … in a socket": [
      "url readyState bufferedAmount onopen onerror onclose extensions protocol onmessage binaryType CONNECTING OPEN CLOSING CLOSED close send addEventListener dispatchEvent removeEventListener when",
      "binaryType addEventListener dispatchEvent removeEventListener when",
    ],
  },
};

/** Every place where two descriptions of the interface differ, as { place, property, own, preview }. */
export function shapeDifferences(own, preview) {
  const out = [];
  for (const place of new Set([...Object.keys(own), ...Object.keys(preview)])) {
    for (const property of new Set([...Object.keys(own[place] ?? {}), ...Object.keys(preview[place] ?? {})])) {
      const a = own[place]?.[property];
      const b = preview[place]?.[property];
      if (!isDeepStrictEqual(a, b)) out.push({ place, property, own: a, preview: b });
    }
  }
  return out;
}

/** What is wrong with the differences found, given the ones that are known: an empty list if they are exactly those. */
export function shapeProblems(found, known = KNOWN_SHAPE) {
  const out = [];
  for (const d of found) {
    const k = known[d.place]?.[d.property];
    if (!k) out.push(`${d.place}, ${d.property}: the browser's own has ${JSON.stringify(d.own)}, the preview's ${JSON.stringify(d.preview)}, and that is not a known difference`);
    else if (!isDeepStrictEqual(k, [d.own, d.preview])) out.push(`${d.place}, ${d.property}: known as ${JSON.stringify(k)}, found ${JSON.stringify([d.own, d.preview])}`);
  }
  for (const [place, properties] of Object.entries(known)) {
    for (const property of Object.keys(properties)) {
      if (!found.some((d) => d.place === place && d.property === property)) out.push(`${place}, ${property}: listed as a known difference, and it no longer differs: take it off the list`);
    }
  }
  return out;
}

/**
 * How a scenario's two traces stand to what the scenario expects: null if as
 * expected, or what is wrong. A racy scenario may come out as the browser's
 * own, or as the one other way that is known (`orElse`), and no third way.
 */
export function verdict(scenario, own, preview) {
  const equal = isDeepStrictEqual(own, preview);
  if (scenario.racy) return equal || (scenario.orElse && isDeepStrictEqual(preview, scenario.orElse)) ? null : "the preview's WebSocket did neither as the browser's own nor in the one other way that is known";
  if (scenario.expect === "same") return equal ? null : "the preview's WebSocket did not do as the browser's own";
  if (scenario.expect === "fault") return equal ? "a known fault is no longer there: change the scenario's `expect` to \"same\", and take it off the list in docs/ws-shim-proof.md" : null;
  return equal ? "a difference that is meant, or cannot be helped, is no longer there: change the scenario's `expect`" : null;
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8" };

/** The box's pages: the page of the check and what it loads. Any page may read them (the editor fetches them from its own origin). */
function boxPages(req, res) {
  const path = new URL(req.url, "http://localhost").pathname;
  const file = { "/page.html": "ws-check/page.html", "/other.html": "ws-check/other.html", "/page.js": "ws-check/page.js", "/ws-scenarios.mjs": "ws-scenarios.mjs" }[path];
  if (!file) return void res.writeHead(404, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end("Not found");
  res.writeHead(200, { "content-type": TYPES[file.slice(file.lastIndexOf("."))], "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(readFileSync(join(support, file)));
}

/**
 * The site of the check: the editor's side at localhost (a page with the
 * package's PreviewHost, by Vite as in the demo), the preview's origin at
 * preview.localhost (the package's own files, by the package's own handler),
 * and the tunnel by which the editor's page reaches a port of this machine.
 */
async function site() {
  const vite = await createVite({ root, configFile: false, appType: "mpa", logLevel: "warn", server: { middlewareMode: true, hmr: false, ws: false, watch: null } });
  const { previewFiles } = await vite.ssrLoadModule("/src/worker/preview.ts");
  let origin = "";
  const env = {
    get LINUX_PREVIEW_ORIGIN() {
      return `http://preview.${origin}`;
    },
    get LINUX_PREVIEW_PARENTS() {
      return `http://${origin}`;
    },
    ASSETS: {
      fetch: async (request) => {
        const name = new URL(request.url).pathname.replace(/^\/vm\//, "");
        const s = /^__[a-z]+\.(js|html)$/.test(name) ? await stat(join(root, "static/vm", name)).catch(() => null) : null;
        return s ? new Response(Readable.toWeb(createReadStream(join(root, "static/vm", name)))) : new Response("Not found", { status: 404 });
      },
    },
  };
  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? "").split(":")[0];
      if (host === "preview.localhost") {
        if (!new URL(req.url, "http://localhost").pathname.startsWith("/vm/")) return void res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        const response = await previewFiles(new Request(new URL(req.url, env.LINUX_PREVIEW_ORIGIN), { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string")) }), env);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (!response.body) return void res.end();
        return void (await pipeline(Readable.fromWeb(response.body), res).catch(() => {}));
      }
      // The editor's page as it is (Vite would put its own client into it); its script, and what that imports, by Vite.
      if (req.url === "/") return void res.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-store" }).end(readFileSync(join(support, "ws-check/editor.html")));
      vite.middlewares(req, res, () => void res.writeHead(404, { "content-type": "text/plain" }).end("Not found"));
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  // The tunnel: /tunnel/<port> is a connection to that port of this machine, its bytes as binary messages.
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => {});
    const m = /^\/tunnel\/(\d{1,5})$/.exec(req.url);
    if (!m || (req.headers.host ?? "").split(":")[0] !== "localhost") return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    const tcp = net.connect(Number(m[1]), "127.0.0.1");
    tcp.once("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"));
    tcp.once("connect", () => {
      accept(req, socket);
      const conn = connection(socket, {
        message: (data) => tcp.write(data),
        close: () => {
          conn.close(1000);
          tcp.end();
        },
        end: () => tcp.destroy(),
      });
      tcp.on("data", (chunk) => conn.binary(chunk));
      tcp.on("end", () => conn.close(1000));
      tcp.on("close", () => conn.close(1000));
      tcp.on("error", () => {});
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `localhost:${server.address().port}`;
  return {
    editor: `http://${origin}`,
    preview: `http://preview.${origin}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await vite.close();
    },
  };
}

const within = (ms, what, promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} s`)), ms)))]).finally(() => clearTimeout(timer));
};

async function main() {
  const only = process.env.ONLY;
  const problems = [];
  const traces = {};
  let browser;
  let web;
  const box = await wsServer(boxPages);
  const dead = await deadPort();
  const step = async (name, fn) => {
    try {
      const note = await fn();
      console.log(`ok  ${name}${note ? ` (${note})` : ""}`);
    } catch (err) {
      problems.push(name);
      console.log(`NOT OK  ${name}\n    ${String(err.message ?? err).split("\n").join("\n    ")}`);
    }
  };
  try {
    web = await site();
    browser = await puppeteer.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
    const errors = [];

    // The page by itself: the browser's own WebSocket.
    const ownPage = await browser.newPage();
    ownPage.on("pageerror", (e) => errors.push(`the page by itself: ${e.message}`));
    await ownPage.goto(`http://localhost:${box.port}/page.html`);
    await ownPage.waitForFunction(() => window.__ws);

    // The same page in the preview: the editor's side, the bridge page, the service worker, and the script in the page.
    const editorPage = await browser.newPage();
    editorPage.on("pageerror", (e) => errors.push(`the editor's page: ${e.message}`));
    await editorPage.goto(`${web.editor}/`);
    await editorPage.waitForFunction(() => window.__editor);
    const address = `${web.preview}/vm/${box.port}/page.html`;
    const shown = async (path) => {
      await editorPage.evaluate((port, p) => window.__editor.show(port, p), box.port, path);
      const at = `${web.preview}/vm/${box.port}${path}`;
      return within(20_000, `showing ${path} in the preview`, (async () => {
        for (;;) {
          const frame = editorPage.frames().find((f) => f.url() === at);
          if (frame) return frame;
          await new Promise((r) => setTimeout(r, 50));
        }
      })());
    };
    let previewPage = await shown("/page.html");
    await previewPage.waitForFunction(() => window.__ws);

    await step("the page in the preview has the script as it is served, by the preview's own service worker; the page by itself has not", async () => {
      assert.equal(previewPage.url(), address);
      assert.deepEqual(await ownPage.evaluate(() => [window.__ws.shim, WebSocket.name, !!navigator.serviceWorker.controller]), [false, "WebSocket", false]);
      assert.deepEqual(await previewPage.evaluate(() => [window.__ws.shim, WebSocket.name, new URL(navigator.serviceWorker.controller.scriptURL).pathname, document.querySelector("script").getAttribute("src")]), [true, "PreviewWebSocket", "/vm/__sw.js", "/vm/__ws.js"]);
      const served = await previewPage.evaluate(async () => (await fetch("/vm/__ws.js")).text());
      assert.equal(served, readFileSync(join(root, "static/vm/__ws.js"), "utf8"));
      return (await browser.version()).replace("HeadlessChrome", "Chrome");
    });

    const list = await ownPage.evaluate(() => window.__ws.list);
    const normal = (trace) => JSON.parse(JSON.stringify(trace ?? null).replaceAll(`${new URL(web.preview).host}/vm/${box.port}`, `localhost:${box.port}`).replaceAll(new URL(web.preview).host, `localhost:${box.port}`));
    const counts = { same: 0, fault: 0, differs: 0, racy: 0 };
    for (const scenario of list) {
      if (only && !scenario.name.includes(only)) continue;
      await step(scenario.name, async () => {
        const began = Date.now();
        const run = (page, who) => within(60_000, `${who}`, page.evaluate((name, port, d) => window.__ws.run(name, port, d), scenario.name, box.port, dead));
        const own = await run(ownPage, "the browser's own");
        // The addresses of the preview's page are the preview's: they are told as the box's, so that the two can be compared.
        const preview = normal(await run(previewPage, "the preview's"));
        traces[scenario.name] = { expect: scenario.expect, own, preview };
        // What the tests take for a browser's own, where Node's is not: held against this browser.
        const filled = (trace) => JSON.parse(JSON.stringify(trace).replaceAll("PORT", String(box.port)));
        if (scenario.preview) assert.deepEqual(preview, filled(scenario.preview), "what the scenario says the preview's WebSocket gives (preview) is not what it gives");
        if (scenario.inNode) assert.deepEqual(own, filled(scenario.inNode.own), "what the scenario says a browser's own WebSocket gives (inNode.own) is not what this browser gives");
        const wrong = verdict({ ...scenario, orElse: scenario.orElse && filled(scenario.orElse) }, own, preview);
        const equal = isDeepStrictEqual(own, preview);
        if (wrong) throw new Error(`${wrong}\n  the browser's own: ${JSON.stringify(own).slice(0, 1200)}\n  the preview's:     ${JSON.stringify(preview).slice(0, 1200)}`);
        counts[scenario.racy ? "racy" : scenario.expect]++;
        const took = Date.now() - began > 2000 ? `${((Date.now() - began) / 1000).toFixed(1)} s; ` : "";
        if (scenario.racy) return `${took}depends on what happens first: this time ${equal ? "as the browser's own" : `not as the browser's own${scenario.why ? ` (a known fault: ${scenario.why})` : ""}`}`;
        return scenario.expect === "same" ? took.slice(0, -2) : `${took}${scenario.expect === "fault" ? "a known fault" : "a known difference"}: ${scenario.why}`;
      });
    }

    if (!only) {
      await step("the interface is the browser's own to a script that examines it, but for the differences that are known", async () => {
        const own = await ownPage.evaluate((a) => window.__ws.reflect(a), `ws://localhost:${box.port}/close?code=1000`);
        const preview = await previewPage.evaluate((a) => window.__ws.reflect(a), `ws://localhost:${box.port}/close?code=1000`);
        traces["the interface"] = { own, preview };
        const wrong = shapeProblems(shapeDifferences(own, preview));
        if (wrong.length) throw new Error(wrong.join("\n"));
        return `${Object.values(KNOWN_SHAPE).reduce((n, p) => n + Object.keys(p).length, 0)} known differences`;
      });

      await step("a worker of the page, and a frame it made with no address, have the browser's own WebSocket: the script is put into pages only", async () => {
        assert.deepEqual(await previewPage.evaluate(() => window.__ws.elsewhere()), { "in the page": "PreviewWebSocket", "in a worker": "WebSocket", "in a frame with no address": "WebSocket" });
      });

      await step("a page that goes away says goodbye for its sockets (with 1000, where the browser's own says 1001)", async () => {
        const gone = async (path) => within(10_000, "the server hearing of it", (async () => {
          for (;;) {
            const end = box.ended.find((e) => e.path === path);
            if (end) return end.goodbye;
            await new Promise((r) => setTimeout(r, 20));
          }
        })());
        assert.equal(await previewPage.evaluate((a) => window.__ws.leaveOpen(a), `ws://localhost:${box.port}/echo?left=preview`), true);
        previewPage = await shown("/other.html");
        assert.equal(await gone("/echo?left=preview"), 1000);
        assert.equal(await ownPage.evaluate((a) => window.__ws.leaveOpen(a), `ws://localhost:${box.port}/echo?left=own`), true);
        await ownPage.goto(`http://localhost:${box.port}/other.html`);
        assert.equal(await gone("/echo?left=own"), 1001);
      });

      await step("no socket is left open at the server, and no page had an error of its own", async () => {
        await within(10_000, "the server's sockets ending", (async () => {
          while (box.live().length) await new Promise((r) => setTimeout(r, 20));
        })()).catch((err) => {
          throw new Error(`${err.message}: still open are ${box.live().join(", ")}`);
        });
        assert.deepEqual(errors, []);
      });
    }
    if (process.env.TRACES) writeFileSync(process.env.TRACES, JSON.stringify(traces, null, 1));
    console.log(`\n${counts.same} scenarios as the browser's own, ${counts.fault} known faults, ${counts.differs} known differences, ${counts.racy} that depend on timing.`);
  } finally {
    await browser?.close();
    await web?.close();
    await box.close();
  }
  if (problems.length) {
    console.error(`\nFAILED: ${problems.length} of the checks of the page's WebSocket.`);
    process.exit(1);
  }
  console.log("The page's WebSocket does as the browser's own, but for what is listed.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
