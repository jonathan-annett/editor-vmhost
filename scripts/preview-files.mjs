// The preview origin's own files, made from the modules in src/preview/.
//   node scripts/preview-files.mjs           says whether static/vm/ is as the modules make it
//   node scripts/preview-files.mjs --write   writes static/vm/
//
// An editor that gives the preview an origin to itself serves these four
// files as they are. They are plain scripts, so each is its module and what
// that imports, put together into one file that imports nothing. They are
// committed, so that a release carries them and a change to one is seen in
// a pull request, and a test fails when they are not what the modules make:
// a file is never changed by hand. What each is made from is in
// scripts/preview-files/.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = new URL("../", import.meta.url);
const from = (name) => fileURLToPath(new URL(`scripts/preview-files/${name}`, root));

/** The scripts: the file, what it is made from, and the module whose account of itself it begins with. */
const SCRIPTS = [
  { file: "__sw.js", entry: "sw.ts", module: "src/preview/service-worker.ts" },
  { file: "__bridge.js", entry: "bridge.ts", module: "src/preview/bridge.ts" },
  { file: "__ws.js", entry: "ws.ts", module: "src/preview/page.ts" },
];
const PAGE = { file: "__bridge.html", entry: "bridge-page.ts" };

/** A module and what it imports as one text, in `format`. Nothing is made smaller: the file is there to be read. */
async function together(entry, format) {
  const made = await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    root: fileURLToPath(root),
    logLevel: "error",
    build: {
      write: false,
      minify: false,
      target: "esnext",
      lib: { entry: from(entry), formats: [format], name: "preview", fileName: "out" },
      rolldownOptions: { output: { strict: true, comments: { annotation: false } } },
    },
  });
  const chunks = (Array.isArray(made) ? made[0] : made).output;
  if (chunks.length !== 1 || chunks[0].type !== "chunk") throw new Error(`${entry} did not come out as one file`);
  return chunks[0].code;
}

/** The comment a module begins with. */
function account(module) {
  const lines = readFileSync(new URL(module, root), "utf8").split("\n");
  return lines.slice(0, lines.findIndex((line) => !line.startsWith("//"))).join("\n");
}

/** The four files as the modules make them now: { name: text }. */
export async function previewFiles() {
  const files = {};
  for (const { file, entry, module } of SCRIPTS) {
    const head = `// Made from ${module} by \`npm run preview-files\`. Never change this file:\n// change the module and run that again. A test fails when the two differ.\n//\n${account(module)}\n\n`;
    files[file] = head + (await together(entry, "iife"));
  }
  const page = await import(`data:text/javascript;base64,${Buffer.from(await together(PAGE.entry, "es")).toString("base64")}`);
  files[PAGE.file] = page.BRIDGE_PAGE;
  return files;
}

/** The names of the files that are not as the modules make them. */
export async function stale() {
  const files = await previewFiles();
  return Object.keys(files).filter((name) => {
    try {
      return readFileSync(new URL(`static/vm/${name}`, root), "utf8") !== files[name];
    } catch {
      return true;
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--write")) {
    const files = await previewFiles();
    for (const [name, text] of Object.entries(files)) writeFileSync(new URL(`static/vm/${name}`, root), text);
    console.log(`static/vm/ written: ${Object.keys(files).join(", ")}.`);
  } else {
    const names = await stale();
    if (names.length) {
      console.error(`Not as the modules make them: ${names.join(", ")}. Run \`npm run preview-files\`.`);
      process.exit(1);
    }
    console.log("static/vm/ is as the modules make it.");
  }
}
