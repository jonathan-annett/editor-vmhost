import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

// What the package is made of, that it names no editor, and that only one of
// its files loads the kernel: an editor must be able to take the rest
// (the folder's hidden names, the protocols, the suspend store) without it.

/** The files that are the engine. Everything else under these folders is aceedit's wiring. */
const ENGINE = [
  "src/fs/unix-folder.ts",
  "src/fs/hidden-names.ts",
  "src/linux/session.ts",
  "src/linux/suspend.ts",
  "src/linux/release.ts",
  "src/linux/disk-file.ts",
  "src/linux/disk-worker.ts",
  "src/linux/clipboard.ts",
  "src/preview/protocol.ts",
  "src/preview/host.ts",
  "src/preview/websocket.ts",
  "src/preview/capture.ts",
  "src/preview/files.ts",
  "src/preview/inject.ts",
  "src/preview/ask.ts",
  "src/preview/service-worker.ts",
  "src/preview/page.ts",
  "src/preview/bridge.ts",
  "src/vmhost/protocol.ts",
  "src/vmhost/server.ts",
  "src/vmhost/guest.ts",
  "src/worker/linux-proxy.ts",
  "src/worker/preview.ts",
  "src/page-needs.ts",
];

/** The only file that may load the kernel and the terminal. */
const HEAVY = "src/linux/session.ts";
/**
 * The body of a worker that replaces the machine's disk: it loads the kernel (for the disk's format), and not
 * the terminal. It is not part of the page: no file of the engine imports it, not even for its types.
 */
const DISK_WORKER = "src/linux/disk-worker.ts";

const root = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

/** Every import of a file: what it names, and whether it is of types only (and so gone when built). */
function imports(file: string): { from: string; typeOnly: boolean }[] {
  const out: { from: string; typeOnly: boolean }[] = [];
  const text = read(file);
  for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?[^;]*?\sfrom\s+["']([^"']+)["']/gm)) out.push({ from: m[3]!, typeOnly: !!m[2] });
  for (const m of text.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) out.push({ from: m[1]!, typeOnly: false });
  for (const m of text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) out.push({ from: m[1]!, typeOnly: false });
  return out;
}

const resolved = (file: string, from: string) => {
  // An import names the built file ("./x.js"), which here is "./x.ts".
  const base = normalize(join(dirname(file), from.replace(/\?.*$/, "").replace(/\.js$/, "")));
  return [base, `${base}.ts`, join(base, "index.ts")].find((p) => existsSync(join(root, p))) ?? base;
};

describe("the package keeps to itself", () => {
  it("is these files and no others", () => {
    for (const file of ENGINE) expect(existsSync(join(root, file)), file).toBe(true);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) found.push(join(dir, e.name));
      }
    };
    walk("src");
    expect(found.sort()).toEqual([...ENGINE].sort());
  });

  it("imports only its own files and its two packages", () => {
    for (const file of ENGINE) {
      for (const { from } of imports(file)) {
        if (from.startsWith(".")) expect(ENGINE, `${file} imports ${from}`).toContain(resolved(file, from));
        else expect(/^(unkernel|@xterm)(\/|$)/.test(from), `${file} imports ${from}`).toBe(true);
      }
    }
  });

  it("names no editor: the names are the editor's to give", () => {
    for (const file of ENGINE) expect(/aceedit|jzed/i.test(read(file)), `${file} names an editor`).toBe(false);
  });

  it("holds nothing of anyone's deployment: no address but the proxy's two public sources", () => {
    const allowed = new Set(["github.com", "deb.debian.org"]);
    for (const file of [...ENGINE, "static/vm/__bridge.js", "static/vm/__sw.js", "static/vm/__ws.js", "static/vm/__bridge.html"]) {
      for (const m of read(file).matchAll(/\b(?:https?|wss?):\/\/([A-Za-z0-9.-]+\.[a-z]{2,})/g)) {
        const host = m[1]!;
        if (/(^|\.)example(\.(com|org|net))?$/.test(host) || host.endsWith(".localhost")) continue; // in comments, as examples
        expect(allowed.has(host), `${file} names ${host}`).toBe(true);
      }
    }
  });

  it("names no site of anyone's in its docs, notes or records either", () => {
    for (const file of ["README.md", "CLAUDE.md", "RELEASES.md", "SURFACE.json", "docs/README.md", "notes/neutral.md", "notes/aceedit.md", "package.json"]) {
      const text = read(file);
      expect(/\b[a-z0-9-]+\.(aceedit\.net|jzed\.(dev|net)|workers\.dev)\b|\baceedit\.net\b|\bwss:\/\/(?!host\/|relay\.example)/i.test(text), `${file} names a site or a relay`).toBe(false);
    }
  });

  it("loads the kernel and the terminal from one file only, so that the rest can be had without them", () => {
    for (const file of ENGINE) {
      if (file === HEAVY) continue;
      for (const { from, typeOnly } of imports(file)) {
        // Nothing reaches the worker's body: it is only ever started as a worker, by an editor.
        if (from.startsWith(".")) expect(resolved(file, from), `${file} imports the disk's worker`).not.toBe(DISK_WORKER);
        if (file === DISK_WORKER) {
          expect(/^unkernel(\/|$)/.test(from), `the disk's worker loads ${from}`).toBe(true);
          continue;
        }
        // Types are gone when built: the folder layer names the kernel's, and loads nothing of it.
        if (/^(unkernel|@xterm)(\/|$)/.test(from)) expect(typeOnly, `${file} loads ${from}`).toBe(true);
        // And none reaches the heavy file itself, but for its types.
        if (from.startsWith(".") && resolved(file, from) === HEAVY) expect(typeOnly, `${file} loads the session`).toBe(true);
      }
    }
    expect(imports(HEAVY).some((i) => /^unkernel(\/|$)/.test(i.from) && !i.typeOnly)).toBe(true);
    expect(imports(HEAVY).some((i) => i.from.startsWith(".") && resolved(HEAVY, i.from) === DISK_WORKER)).toBe(false);
  });

  it("writes into the guest only files that cannot end early", async () => {
    const { TOOLS_EOF, toolsScript } = await import("../src/linux/session");
    const withNotes = toolsScript("notes for an agent\nsecond line");
    expect(withNotes).toContain("/etc/claude-code/CLAUDE.md");
    expect(withNotes).toContain("notes for an agent\nsecond line\n" + TOOLS_EOF);
    // With no notes, an earlier editor's are removed and none are written.
    const without = toolsScript(null);
    expect(without).toContain("rm -f /etc/claude-code/CLAUDE.md");
    expect(without).not.toContain("cat > /etc/claude-code/CLAUDE.md");
    expect(() => toolsScript(`fine\n${TOOLS_EOF}\nrm -rf /`)).toThrow(/ends it/);
  });
});
