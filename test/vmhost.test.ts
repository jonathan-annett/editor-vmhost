import { describe, expect, it } from "vitest";
import { vmhostScript } from "../src/vmhost/guest";
import { formatReply, MAX_CALL_BYTES, MAX_PICTURE_BYTES, parseCall, pictureLines, plain, VmHostError, VMHOST_VERSION, type VmHostActions } from "../src/vmhost/protocol";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveVmHost, type VmHostConnection, type VmHostListener } from "../src/vmhost/server";

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
/** A request as the vmhost command writes it. */
const request = (action: string, ...args: string[]) => [`${VMHOST_VERSION} ${action}`, ...args.map(b64), ".", ""].join("\n");
const why = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof VmHostError ? e.message : `not a VmHostError: ${e}`;
  }
  return "no error";
};

/** The eight bytes every PNG begins with, and a few more: enough to be taken for one. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 250, 251, 252, 253, 254, 255]);

describe("a vmhost call is checked before anything is done", () => {
  it("reads each action", () => {
    expect(parseCall(request("open", "/work/src/a b.js"))).toEqual({ action: "open", path: "/work/src/a b.js" });
    expect(parseCall(request("toast", "Build finished ✓"))).toEqual({ action: "toast", text: "Build finished ✓" });
    expect(parseCall(request("preview", "8000"))).toEqual({ action: "preview", port: 8000, path: "/", tab: false });
    expect(parseCall(request("preview", "--tab", "3000", "/a"))).toEqual({ action: "preview", port: 3000, path: "/a", tab: true });
    expect(parseCall(request("preview", "--tab", "3000"))).toEqual({ action: "preview", port: 3000, path: "/", tab: true });
    expect(parseCall(request("preview", "3000", "/docs?x=1"))).toEqual({ action: "preview", port: 3000, path: "/docs?x=1", tab: false });
    expect(parseCall(request("status"))).toEqual({ action: "status" });
  });

  it("makes a message plain: one line, no control characters, bounded", () => {
    expect(parseCall(request("toast", "one\ntwo\u001b[31m red\u0007"))).toEqual({ action: "toast", text: "one two [31m red" });
    expect((parseCall(request("toast", "x".repeat(900))) as { text: string }).text).toHaveLength(200);
    expect(plain("  a \u2028 b  ", 10)).toBe("a b");
  });

  it("refuses what is not a call, and says why", () => {
    expect(why(() => parseCall(""))).toContain("not complete");
    expect(why(() => parseCall(`${VMHOST_VERSION} status\n`))).toContain("not complete");
    expect(why(() => parseCall("vmhost/9 status\n.\n"))).toContain(VMHOST_VERSION);
    expect(why(() => parseCall(request("eval", "alert(1)")))).toContain('no action "eval"');
    expect(why(() => parseCall(`${VMHOST_VERSION} open\nnot base64!\n.\n`))).toContain("not text");
    expect(why(() => parseCall(`${VMHOST_VERSION} toast\n${btoa("\xff\xfe")}\n.\n`))).toContain("not text");
    expect(why(() => parseCall(request("open")))).toContain("usage: vmhost open FILE");
    expect(why(() => parseCall(request("open", "/work/a", "/work/b")))).toContain("usage");
    expect(why(() => parseCall(request("status", "x")))).toContain("usage");
    for (const path of ["relative/a.js", "/work/../etc/passwd", "/work/./a", "/work//a", "/work/a\nb", ""]) expect(why(() => parseCall(request("open", path))), path).toContain("not a path");
    for (const port of ["0", "70000", "80a", "-1", ""]) expect(why(() => parseCall(request("preview", port))), port).toContain("a port is a number");
    expect(why(() => parseCall(request("preview", "8000", "no-slash")))).toContain("must begin with /");
    expect(why(() => parseCall(request("preview", "--tab")))).toContain("preview [--tab] PORT [PATH]");
    expect(why(() => parseCall(request("preview", "8000", "/a", "more")))).toContain("preview [--tab] PORT [PATH]");
    expect(parseCall(request("look"))).toEqual({ action: "look", html: false, image: false });
    expect(parseCall(request("look", "--html"))).toEqual({ action: "look", html: true, image: false });
    expect(parseCall(request("look", "--image"))).toEqual({ action: "look", html: false, image: true });
    // The file's name stays in the box: the editor is never given a path there.
    for (const extra of [["page"], ["--html", "more"], ["--text"], ["--html-only"], ["--html", "--image"]]) expect(why(() => parseCall(request("look", ...extra)))).toContain("usage: vmhost look [--html]");
    // A command from before pictures sends the name: the answer says what to do about it.
    expect(why(() => parseCall(request("look", "--image", "/tmp/shot.png")))).toContain("older vmhost command: restart Linux");
    expect(why(() => parseCall(request("preview", "3000", "--tab")))).toContain("must begin with /"); // the flag comes first
    expect(why(() => parseCall(request("toast", "\n \u0007")))).toContain("nothing to show");
  });

  it("answers in lines a shell can read", () => {
    expect(formatReply("ok", ["opened a.js"])).toBe("ok\nopened a.js\n");
    expect(formatReply("ok", [])).toBe("ok\n");
    expect(formatReply("error", ["no such\nfile"])).toBe("error no such file\n");
    expect(formatReply("none", ["the question was dismissed"])).toBe("none the question was dismissed\n");
  });
});

/** A listener fed by the test: each call is one connection. */
function box() {
  const waiting: ((c: VmHostConnection | null) => void)[] = [];
  const queued: VmHostConnection[] = [];
  const listener: VmHostListener = {
    accept: () => new Promise((resolve) => (queued.length ? resolve(queued.shift()!) : waiting.push(resolve))),
    close: () => waiting.splice(0).forEach((w) => w(null)),
  };
  const call = (text: string | Uint8Array[]): Promise<string> =>
    new Promise((resolve) => {
      let out = "";
      const chunks = typeof text === "string" ? [new TextEncoder().encode(text)] : text;
      const conn: VmHostConnection = {
        readable: new ReadableStream({ start: (c) => chunks.forEach((chunk) => c.enqueue(chunk)) }), // left open, as a connection is
        writable: new WritableStream({ write: (chunk) => void (out += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)) }),
        close: () => resolve(out),
      };
      const next = waiting.shift();
      if (next) next(conn);
      else queued.push(conn);
    });
  return { listener, call };
}

describe("serving vmhost", () => {
  const actions = (log: string[]): VmHostActions => ({
    open: async (path) => (log.push(`open ${path}`), [`opened ${path}`]),
    toast: async (text) => (log.push(`toast ${text}`), []),
    preview: async (port, path, tab) => (log.push(`preview ${port} ${path}${tab ? " in a tab" : ""}`), ["showing"]),
    look: async (html) => (log.push(`look${html ? " with html" : ""}`), ["page: http://localhost:8000/"]),
    picture: async () => (log.push("picture"), { width: 3, height: 2, png: PNG }),
    status: async () => ["folder: demo", "active: a.js"],
    ask: async (q) => (log.push(`ask ${q.question} [${q.choices.join("|")}]${q.other ? " +other" : ""}`), q.choices[0] ?? "typed"),
  });

  it("does what is asked and answers", async () => {
    const log: string[] = [];
    const { listener, call } = box();
    const stop = serveVmHost(listener, actions(log));
    expect(await call(request("open", "/work/a.js"))).toBe("ok\nopened /work/a.js\n");
    expect(await call(request("status"))).toBe("ok\nfolder: demo\nactive: a.js\n");
    expect(await call(request("preview", "8000", "/x"))).toBe("ok\nshowing\n");
    expect(await call(request("preview", "--tab", "8000"))).toBe("ok\nshowing\n");
    expect(await call(request("look"))).toBe("ok\npage: http://localhost:8000/\n");
    expect(await call(request("look", "--html"))).toBe("ok\npage: http://localhost:8000/\n");
    expect(log).toEqual(["open /work/a.js", "preview 8000 /x", "preview 8000 / in a tab", "look", "look with html"]);
    stop();
  });

  it("sends a picture as its size and its bytes in base64", async () => {
    const log: string[] = [];
    const { listener, call } = box();
    const stop = serveVmHost(listener, actions(log));
    const [ok, about, ...lines] = (await call(request("look", "--image"))).trimEnd().split("\n");
    expect([ok, about]).toEqual(["ok", "image: png 3x2 17"]);
    expect([...Uint8Array.from(atob(lines.join("")), (c) => c.charCodeAt(0))]).toEqual([...PNG]);
    expect(log).toEqual(["picture"]);
    stop();
    // In lines a reply can carry, whatever the size, and only what is a PNG of a size that can be sent.
    const big = new Uint8Array(100_000).fill(7);
    big.set(PNG.subarray(0, 8));
    const sent = pictureLines({ width: 800, height: 600, png: big });
    expect(sent[0]).toBe("image: png 800x600 100000");
    expect(sent.slice(1).every((l) => l.length <= 400 && /^[A-Za-z0-9+/=]+$/.test(l))).toBe(true);
    expect(Uint8Array.from(atob(sent.slice(1).join("")), (c) => c.charCodeAt(0))).toEqual(big);
    for (const bad of [
      { width: 3, height: 2, png: new Uint8Array([1, 2, 3]) },
      { width: 0, height: 2, png: PNG },
      { width: 3.5, height: 2, png: PNG },
      { width: 3, height: 2, png: new Uint8Array(MAX_PICTURE_BYTES + 1) },
    ]) {
      expect(() => pictureLines(bad)).toThrow(VmHostError);
    }
  });

  it("says why there is no picture, as any other refusal", async () => {
    const { listener, call } = box();
    const stop = serveVmHost(listener, {
      ...actions([]),
      picture: async () => {
        throw new VmHostError("the user has not let Linux see the preview");
      },
    });
    expect(await call(request("look", "--image"))).toBe("error the user has not let Linux see the preview\n");
    stop();
  });

  it("tells the caller what was wrong, and nothing of an error of the editor's own", async () => {
    const logged: string[] = [];
    const { listener, call } = box();
    serveVmHost(
      listener,
      {
        open: async () => {
          throw new VmHostError("x.js is not a file of the open folder");
        },
        status: async () => {
          throw new Error("secret detail of the editor");
        },
      },
      (m) => logged.push(m),
    );
    expect(await call(request("open", "/work/x.js"))).toBe("error x.js is not a file of the open folder\n");
    expect(await call(request("status"))).toBe("error the editor could not do that\n");
    expect(logged.join()).toContain("secret detail");
    expect(await call(request("toast", "hi"))).toBe('error this editor does not offer "toast"\n');
    expect(await call("GET / HTTP/1.1\r\n\r\n.\n")).toMatch(/^error /);
  });

  it("refuses a request that is too long, and one that never ends", async () => {
    const { listener, call } = box();
    serveVmHost(listener, actions([]));
    expect(await call([new Uint8Array(MAX_CALL_BYTES + 1)])).toBe("error the request is too long\n");
    expect(await call(`${VMHOST_VERSION} status\n`)).toBe("error the request is not complete\n"); // after the time limit
  }, 10_000);

  it("lets nothing bury the screen in messages", async () => {
    const log: string[] = [];
    const { listener, call } = box();
    serveVmHost(listener, actions(log));
    const replies = [];
    for (let i = 0; i < 5; i++) replies.push(await call(request("toast", `message ${i}`)));
    expect(replies[0]).toBe("ok\n");
    expect(replies.slice(1).every((r) => r === "error too many messages: wait a little\n")).toBe(true);
    expect(log).toEqual(["toast message 0"]);
  });
});

describe("a question for the user", () => {
  it("reads the options, the question and its choices", () => {
    expect(parseCall(request("ask", "Milk in your coffee?", "yes", "no"))).toEqual({ action: "ask", question: "Milk in your coffee?", choices: ["yes", "no"], other: false, timeoutMs: null, fallback: null });
    expect(parseCall(request("ask", "--other", "--timeout", "60", "--default=no", "Milk?", "yes", "no"))).toEqual({ action: "ask", question: "Milk?", choices: ["yes", "no"], other: true, timeoutMs: 60_000, fallback: "no" });
    expect(parseCall(request("ask", "--other", "What shall I call it?"))).toMatchObject({ choices: [], other: true });
    expect(parseCall(request("ask", "--", "--really?", "yes"))).toMatchObject({ question: "--really?", choices: ["yes"] });
    expect((parseCall(request("ask", "one\ntwo\u001b[2J", "a\tb")) as { question: string; choices: string[] })).toMatchObject({ question: "one two [2J", choices: ["a b"] });
  });

  it("refuses a question that cannot be put", () => {
    expect(why(() => parseCall(request("ask")))).toContain("usage: vmhost ask");
    expect(why(() => parseCall(request("ask", "No choices?")))).toContain("give some choices, or --other");
    expect(why(() => parseCall(request("ask", "Q", "a", "a")))).toContain("two choices are the same");
    expect(why(() => parseCall(request("ask", "Q", "a", " ")))).toContain("a choice is empty");
    expect(why(() => parseCall(request("ask", "Q", ...Array.from({ length: 9 }, (_, i) => `c${i}`))))).toContain("at most 8 choices");
    expect(why(() => parseCall(request("ask", "--timeout", "0", "Q", "a")))).toContain("--timeout is a number of seconds");
    expect(why(() => parseCall(request("ask", "--timeout", "soon", "Q", "a")))).toContain("--timeout is a number of seconds");
    expect(why(() => parseCall(request("ask", "--timeout")))).toContain("--timeout needs a value");
    expect(why(() => parseCall(request("ask", "--default", "a", "Q", "a")))).toContain("give both");
    expect(why(() => parseCall(request("ask", "--timeout", "5", "--default", "c", "Q", "a", "b")))).toContain("--default must be one of the choices");
    expect(why(() => parseCall(request("ask", "--html", "Q", "a")))).toContain("there is no option --html");
  });

  /** A server whose question is answered by the test. */
  function asked() {
    const open: { q: { question: string; choices: string[]; other: boolean }; answer: (a: string | null) => void; signal: AbortSignal }[] = [];
    const { listener, call } = box();
    const stop = serveVmHost(listener, {
      ask: (q, signal) => new Promise((answer) => void open.push({ q, answer, signal })),
      status: async () => ["folder: demo"],
    });
    const next = async () => {
      for (let i = 0; i < 50 && !open.length; i++) await new Promise((r) => setTimeout(r, 5));
      return open.shift()!;
    };
    return { call, next, stop };
  }

  it("waits for the answer and prints it, while other calls are answered", async () => {
    const { call, next } = asked();
    const pending = call(request("ask", "--other", "Milk?", "yes", "no"));
    const q = await next();
    expect(q.q).toEqual({ question: "Milk?", choices: ["yes", "no"], other: true });
    expect(await call(request("status"))).toBe("ok\nfolder: demo\n"); // not held up by the question
    q.answer("no");
    expect(await pending).toBe("ok\nno\n");
  });

  it("makes a typed answer plain, and takes none where typing was not offered", async () => {
    const { call, next } = asked();
    let pending = call(request("ask", "--other", "Name?"));
    (await next()).answer("oat\nmilk\u001b[31m; rm -rf /");
    expect(await pending).toBe("ok\noat milk [31m; rm -rf /\n");
    await new Promise((r) => setTimeout(r, 550));
    pending = call(request("ask", "Milk?", "yes", "no"));
    (await next()).answer("maybe");
    expect(await pending).toBe("none the answer was empty\n");
  });

  it("says when there was no answer: dismissed, out of time, or the machine stopped", async () => {
    const { call, next, stop } = asked();
    let pending = call(request("ask", "Milk?", "yes", "no"));
    (await next()).answer(null);
    expect(await pending).toBe("none the question was dismissed\n");

    await new Promise((r) => setTimeout(r, 550));
    pending = call(request("ask", "--timeout", "1", "Milk?", "yes", "no"));
    let q = await next();
    expect(await pending).toBe("none nobody answered in 1 s\n");
    expect(q.signal.aborted).toBe(true); // the popup is taken away

    await new Promise((r) => setTimeout(r, 550));
    pending = call(request("ask", "--timeout", "1", "--default", "no", "Milk?", "yes", "no"));
    q = await next();
    expect(await pending).toBe("ok\nno\n");
    expect(q.signal.aborted).toBe(true);

    await new Promise((r) => setTimeout(r, 550));
    pending = call(request("ask", "Milk?", "yes", "no"));
    q = await next();
    stop();
    expect(await pending).toBe("none the machine was stopped before an answer\n");
    expect(q.signal.aborted).toBe(true);
  }, 15_000);

  it("puts one question at a time, and not one straight after another", async () => {
    const { call, next } = asked();
    const first = call(request("ask", "One?", "a"));
    const q = await next();
    expect(await call(request("ask", "Two?", "a"))).toBe("error another question is waiting for its answer\n");
    q.answer("a");
    expect(await first).toBe("ok\na\n");
    expect(await call(request("ask", "Three?", "a"))).toBe("error too many questions: wait a little\n");
  });
});

describe("the command put in the box", () => {
  it("speaks this version to the given channel, and quotes nothing itself", () => {
    const script = vmhostScript("kwbox vsock connect", 5005);
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain(`'${VMHOST_VERSION}'`);
    expect(script).toContain("| kwbox vsock connect 5005");
    expect(script).toContain("base64 -w0");
    expect(script).not.toContain("VMHOST_TOOLS_EOF"); // the marker of the heredoc that writes it
  });

  // The script is the box's, for a Linux shell with coreutils: run here where there is one.
  describe.skipIf(process.platform !== "linux")("run by a shell, with a made-up editor at the other end", () => {
    const dir = mkdtempSync(join(tmpdir(), "vmhost-"));
    /** Runs `vmhost ARGS` against an editor that answers `reply`, and gives what it sent, printed and exited with. */
    const run = (reply: string, ...args: string[]) => {
      writeFileSync(join(dir, "reply"), reply);
      // The made-up channel: keeps what the command sends, and answers with the reply.
      writeFileSync(join(dir, "connect"), `#!/bin/sh\ncat > "${dir}/sent"\ncat "${dir}/reply"\n`, { mode: 0o755 });
      writeFileSync(join(dir, "vmhost"), vmhostScript(join(dir, "connect"), 5005), { mode: 0o755 });
      const done = spawnSync("sh", [join(dir, "vmhost"), ...args], { cwd: dir, encoding: "utf8" });
      return { code: done.status, out: done.stdout, err: done.stderr, sent: existsSync(join(dir, "sent")) ? readFileSync(join(dir, "sent"), "utf8") : "" };
    };
    const picture = `ok\n${pictureLines({ width: 3, height: 2, png: PNG }).join("\n")}\n`;

    it("writes a picture to the file named, and sends the editor no name of a file", () => {
      rmSync(join(dir, "sent"), { force: true });
      const r = run(picture, "look", "--image", "shot one.png");
      expect([r.code, r.out, r.err]).toEqual([0, "saved shot one.png (png 3x2 17)\n", ""]);
      expect([...readFileSync(join(dir, "shot one.png"))]).toEqual([...PNG]);
      expect(r.sent).toBe(`${VMHOST_VERSION} look\n${btoa("--image")}\n.\n`);
    });

    it("says so and writes nothing when there is no picture", () => {
      const refused = run("error the user has not let Linux see the preview\n", "look", "--image", "no.png");
      expect([refused.code, refused.err]).toEqual([1, "vmhost: the user has not let Linux see the preview\n"]);
      expect(existsSync(join(dir, "no.png"))).toBe(false);
      // An answer that is no picture is not written as one.
      const text = run("ok\npage: http://localhost:8000/\n", "look", "--image", "no.png");
      expect([text.code, text.err]).toEqual([1, "vmhost: the editor sent no picture\n"]);
      expect(existsSync(join(dir, "no.png"))).toBe(false);
      rmSync(join(dir, "sent"), { force: true });
      const usage = run(picture, "look", "--image");
      expect([usage.code, usage.err, usage.sent]).toEqual([1, "vmhost: usage: vmhost look --image FILE\n", ""]);
    });

    it("still prints a look as text", () => {
      const r = run("ok\npage: http://localhost:8000/\ntitle: Test\n", "look");
      expect([r.code, r.out]).toEqual([0, "page: http://localhost:8000/\ntitle: Test\n"]);
      expect(r.sent).toBe(`${VMHOST_VERSION} look\n.\n`);
    });

    it("prints only the markup for --html-only, asking the editor for a look with html", () => {
      const answer = "ok\npage: http://localhost:8000/\ntitle: Test\n--- text\nHello\n--- html\n<html><body>\n<p>Hello</p>\n--- html\n</body></html>\n";
      const r = run(answer, "look", "--html-only");
      expect([r.code, r.out]).toEqual([0, "<html><body>\n<p>Hello</p>\n--- html\n</body></html>\n"]);
      expect(r.sent).toBe(`${VMHOST_VERSION} look\n${btoa("--html")}\n.\n`);
      rmSync(join(dir, "sent"), { force: true });
      const usage = run(answer, "look", "--html-only", "more");
      expect([usage.code, usage.err, usage.sent]).toEqual([1, "vmhost: usage: vmhost look --html-only\n", ""]);
      const refused = run("error the preview is not open\n", "look", "--html-only");
      expect([refused.code, refused.out, refused.err]).toEqual([1, "", "vmhost: the preview is not open\n"]);
    });
  });
});
