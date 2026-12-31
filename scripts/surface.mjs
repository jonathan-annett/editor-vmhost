// The package's surface: what an editor and its owner agree to when they take a release.
//   node scripts/surface.mjs           prints it, as the code has it now
//   node scripts/surface.mjs --write   writes it into SURFACE.json (the approval is NOT changed)
//
// SURFACE.json holds it as it was when the owner last approved it. A test fails when
// the code and that file differ, so a change to the surface cannot be merged without
// a change to that file, and that change is what the owner is shown and says yes to.
// Agents: never edit "approved" in SURFACE.json. That line is the owner's.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
/** Code without its comments and blank lines: a comment is not surface. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => l.replace(/^\s*\/\/.*$/, "").trimEnd()).filter(Boolean);
const strings = (text, re) => [...new Set([...text.matchAll(re)].map((m) => m[1]))].sort();
const list = (text, name) => {
  const m = new RegExp(`export const ${name}[^=]*=\\s*\\[([\\s\\S]*?)\\];`).exec(text);
  if (!m) throw new Error(`no list ${name}`);
  return [...code(m[1]).join("\n").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((s) => s[1]);
};

export function surface() {
  const protocol = read("src/vmhost/protocol.ts");
  const guest = read("src/vmhost/guest.ts");
  const usage = /cat <<'USAGE'\n([\s\S]*?)\nUSAGE/.exec(guest)?.[1];
  if (!usage) throw new Error("no usage text in the vmhost command");
  const preview = ["src/preview/protocol.ts", "src/preview/host.ts", "static/vm/__bridge.js", "static/vm/__sw.js", "static/vm/__ws.js"].map(read).join("\n");
  const proxy = read("src/worker/linux-proxy.ts");
  const sources = {};
  for (const m of proxy.matchAll(/^  ([a-z]+): \{\n\s+base: "([^"]+)",\n\s+allow: (\/.*\/[a-z]*),\n\s+stored: (\/.*\/[a-z]*),/gm)) sources[m[1]] = { base: m[2], allow: m[3], stored: m[4] };
  if (!Object.keys(sources).length) throw new Error("no sources found in the proxy");
  const needs = read("src/page-needs.ts");
  const guestFiles = strings(["src/linux/session.ts", "src/linux/clipboard.ts", "src/vmhost/guest.ts"].map(read).join("\n"), /_PATH = "([^"]+)"/g);
  return {
    vmhost: {
      // The first line of every call. A machine that is resumed keeps the command it had: a change that an older command cannot speak bumps this.
      version: /export const VMHOST_VERSION = "([^"]+)"/.exec(protocol)?.[1],
      // What a program in the machine may ask of the editor, and nothing else.
      actions: strings(/export function parseCall[\s\S]*?\n}\n/.exec(protocol)?.[0] ?? "", /case "([a-z]+)"/g),
      // The command's own account of its arguments.
      usage: usage.split("\n"),
    },
    preview: {
      // The messages between the editor, the bridge page and the preview's service worker.
      messages: strings(preview, /"(preview:[a-z-]+)"/g),
    },
    proxy: {
      // What the proxy fetches for anyone who asks: only these sites, only these paths.
      sources,
      query: /const BLOCK_QUERY = (\/.*\/);/.exec(proxy)?.[1],
    },
    page: {
      policyAdditions: list(needs, "POLICY_ADDITIONS"),
      browserNeeds: list(needs, "BROWSER_NEEDS"),
      connections: list(needs, "CONNECTIONS"),
    },
    folder: {
      // The names written into, or hidden in, the user's folder: an editor hides them everywhere it shows or sends the folder.
      hiddenNames: code(read("src/fs/hidden-names.ts")),
    },
    machine: {
      // The files the session writes into the machine at every boot, and the user's own it runs.
      files: guestFiles,
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const now = surface();
  if (process.argv.includes("--write")) {
    const path = new URL("SURFACE.json", root);
    let approved = { by: null, on: null, note: "Not approved yet. Only the owner changes this line." };
    try {
      approved = JSON.parse(readFileSync(path, "utf8")).approved ?? approved;
    } catch {
      // the first one
    }
    writeFileSync(path, `${JSON.stringify({ approved, surface: now }, null, 2)}\n`);
    console.log("SURFACE.json written. Its approval is as it was: the owner changes that.");
  } else console.log(JSON.stringify(now, null, 2));
}
