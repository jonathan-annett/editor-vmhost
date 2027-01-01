import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error a plain script, with no types
import { previewFiles } from "../scripts/preview-files.mjs";
import { NOTE_ID, VIEW_ID } from "../scripts/preview-files/bridge-page";
import { BRIDGE_SCRIPT_PATH, PAGE_SCRIPT_PATH, WORKER_PATH } from "../src/preview/files";
import { BRIDGE_PATH } from "../src/preview/protocol";

// The preview origin's own files in static/vm/ are made from the modules in
// src/preview/ and committed. If a module changed and the files were not
// made again, or a file was changed by hand, this fails: run
// `npm run preview-files`. What the files do is asked of them, beside the
// modules, in preview-parts.test.ts and in the proof of the page's WebSocket.

const committed = (name: string) => readFileSync(new URL(`../static/vm/${name}`, import.meta.url), "utf8");
const SCRIPTS = ["__sw.js", "__bridge.js", "__ws.js"];

describe("the preview origin's own files", () => {
  let made: Record<string, string>;
  beforeAll(async () => void (made = await previewFiles()), 120_000);

  it("are the four an editor serves, by the names the modules know them by", () => {
    expect(Object.keys(made).sort()).toEqual([BRIDGE_PATH, BRIDGE_SCRIPT_PATH, WORKER_PATH, PAGE_SCRIPT_PATH].map((path) => path.replace(/^\/vm\//, "")).sort());
  });

  it.each([...SCRIPTS, "__bridge.html"])("%s is as the modules make it: run `npm run preview-files` after changing a module", (name) => {
    expect(committed(name) === made[name], `static/vm/${name} is not what the modules make`).toBe(true);
  });

  it("are made the same every time", async () => {
    expect(await previewFiles()).toEqual(made);
  }, 120_000);

  it.each(SCRIPTS)("%s is a plain script that imports nothing, and says what it is made from", (name) => {
    const text = committed(name);
    expect(text).toMatch(/^\/\/ Made from src\/preview\/[a-z-]+\.ts by `npm run preview-files`\. Never change this file:/);
    expect(/^\s*(import|export)\b/m.test(text), "an import or an export").toBe(false);
    expect(/\bimport\s*\(/.test(text), "an import()").toBe(false);
    // It is read as a script, and not run.
    expect(() => new Function(text)).not.toThrow();
  });

  it("the bridge page loads its script, and has what the script looks for", () => {
    const page = committed("__bridge.html");
    expect(page).toContain(`<script type="module" src="${BRIDGE_SCRIPT_PATH}"></script>`);
    expect(page).toContain(`<div id="${NOTE_ID}">`);
    expect(page).toContain(`<iframe id="${VIEW_ID}" `);
    expect(page.match(/<script\b/g)).toHaveLength(1);
  });
});
