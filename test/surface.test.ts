import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script, with no types
import { surface } from "../scripts/surface.mjs";

// What an editor and its owner agree to when they take a release is written
// down in SURFACE.json, as it was when the owner last approved it. If the code
// no longer matches, this fails: run `npm run surface`, and show the owner
// the change to that file. The owner's "approved" line is theirs to change.

describe("the surface", () => {
  const recorded = JSON.parse(readFileSync(new URL("../SURFACE.json", import.meta.url), "utf8")) as { approved: unknown; surface: unknown };

  it("is as it was recorded: a change to it is a change to SURFACE.json, shown to the owner", () => {
    expect(surface()).toEqual(recorded.surface);
  });

  it("names what it must: the command's version and actions, the messages, the proxy's sources, the page's needs, the names in the folder", () => {
    const s = surface();
    expect(s.vmhost.version).toMatch(/^vmhost\/\d+$/);
    expect(s.vmhost.actions.length).toBeGreaterThan(0);
    for (const action of s.vmhost.actions) expect(s.vmhost.usage.join("\n"), action).toContain(`vmhost ${action}`);
    expect(s.preview.messages.length).toBeGreaterThan(0);
    expect(Object.keys(s.proxy.sources).length).toBeGreaterThan(0);
    for (const source of Object.values(s.proxy.sources) as { base: string }[]) expect(source.base).toMatch(/^https:\/\//);
    expect(s.page.policyAdditions.length).toBeGreaterThan(0);
    expect(s.folder.hiddenNames.join("\n")).toContain(".unixmeta.json");
    expect(s.machine.files).toContain("/usr/local/bin/vmhost");
  });

  it("keeps a line for the owner's approval", () => {
    expect(recorded.approved).toBeTypeOf("object");
  });
});
