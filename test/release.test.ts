import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script, with no types
import { CHECKS, INSTALL_SCRIPTS, installScriptProblems, surfaceProblem } from "../scripts/release.mjs";
// @ts-expect-error a plain script, with no types
import { KNOWN_SHAPE, shapeDifferences, shapeProblems, verdict, verdictElsewhere } from "../scripts/ws-shim-check.mjs";

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));

describe("what a release must be", () => {
  it("runs nothing at install: not this package, and nothing a user of it would install", () => {
    // As it is now.
    expect(installScriptProblems(read("package.json"), read("package-lock.json"))).toEqual([]);
    // And each way of getting it wrong is seen.
    for (const name of INSTALL_SCRIPTS) expect(installScriptProblems({ scripts: { [name]: "node x.js" } }, { packages: {} })).toEqual([`package.json has a "${name}" script`]);
    const lock = { packages: { "node_modules/a": { dependencies: { b: "1" } }, "node_modules/b": { hasInstallScript: true }, "node_modules/dev": { hasInstallScript: true } } };
    expect(installScriptProblems({ dependencies: { a: "1" } }, lock)).toEqual(["b runs a script at install"]); // through a dependency
    expect(installScriptProblems({ dependencies: {}, devDependencies: { dev: "1" } }, lock)).toEqual([]); // a user never installs those
    expect(installScriptProblems({ dependencies: { gone: "1" } }, lock)).toEqual(["the lock file does not have gone"]);
  });

  it("has passed typecheck, the tests, and both checks in a browser: Linux in the demo page, and the page's WebSocket", () => {
    const scripts = (CHECKS as [string, string][]).map(([, script]) => script);
    expect(scripts).toEqual(["typecheck", "test", "check", "check:ws"]);
    // Each is a script of this package, and the page's WebSocket has its two test files and its check.
    const pkg = read("package.json");
    for (const script of scripts) expect(pkg.scripts[script], script).toBeTruthy();
    expect(pkg.scripts["check:ws"]).toBe("node scripts/ws-shim-check.mjs");
    expect(pkg.scripts.test).toBe("vitest run");
    for (const file of ["test/preview-ws-shim.test.ts", "test/preview-ws-end-to-end.test.ts", "scripts/ws-shim-check.mjs"]) expect(readFileSync(new URL(`../${file}`, import.meta.url), "utf8").length, file).toBeGreaterThan(0);
  });

  it("has a surface the owner approved, by name and date", () => {
    expect(surfaceProblem({ approved: { by: "the owner", on: "2027-01-31" } })).toBe(null);
    for (const bad of [undefined, {}, { approved: null }, { approved: { by: null, on: null } }, { approved: { by: "the owner", on: null } }, { approved: { by: "", on: "2027-01-31" } }, { approved: { by: "the owner", on: "soon" } }]) {
      expect(surfaceProblem(bad)).toMatch(/not approved/);
    }
  });

  describe("the check of the page's WebSocket beside the browser's own", () => {
    const same = { name: "s", expect: "same" };
    const known = { name: "f", expect: "fault" };
    const meant = { name: "d", expect: "differs" };
    it("fails when the preview's WebSocket does not do as the browser's own", () => {
      expect(verdict(same, ["open"], ["open"])).toBeNull();
      expect(verdict(same, ["open"], ["open", "error"])).toMatch(/did not do as the browser's own/);
    });
    it("fails when a known fault is put right, so that it is taken off the list", () => {
      expect(verdict(known, ["open"], ["error"])).toBeNull();
      expect(verdict(known, ["open"], ["open"])).toMatch(/no longer there/);
    });
    it("fails when a difference that is meant is no longer there", () => {
      expect(verdict(meant, [0], [1])).toBeNull();
      expect(verdict(meant, [1], [1])).toMatch(/no longer there/);
    });
    it("lets a scenario that depends on what happens first come out as the browser's own or in the one other way that is known", () => {
      expect(verdict({ ...known, racy: true, orElse: [2] }, [1], [1])).toBeNull();
      expect(verdict({ ...known, racy: true, orElse: [2] }, [1], [2])).toBeNull();
      expect(verdict({ ...known, racy: true, orElse: [2] }, [1], [3])).toMatch(/neither/);
      expect(verdict({ ...same, racy: true }, [1], [2])).toMatch(/neither/);
    });
    it("fails on any difference at an address that is not the box's, whatever the scenario says of a socket of the box", () => {
      expect(verdictElsewhere(["open"], ["open"])).toBeNull();
      expect(verdictElsewhere(["open"], ["open", "error"])).toMatch(/did not do as the browser's own at an address that is not the box's/);
    });
    it("fails on a difference in the interface that is not listed, on one that changed, and on one that is gone", () => {
      const own = { "the prototype": { send: "a function", extra: "here" }, "a socket": {} };
      const preview = { "the prototype": { send: "another function" }, "a socket": { binaryType: "a string" } };
      const found = shapeDifferences(own, preview);
      expect(found).toEqual([
        { place: "the prototype", property: "send", own: "a function", preview: "another function" },
        { place: "the prototype", property: "extra", own: "here", preview: undefined },
        { place: "a socket", property: "binaryType", own: undefined, preview: "a string" },
      ]);
      const list = { "the prototype": { send: ["a function", "another function"], extra: ["here", undefined] }, "a socket": { binaryType: [undefined, "a string"] } };
      expect(shapeProblems(found, list)).toEqual([]);
      expect(shapeProblems(found, { ...list, "a socket": {} })).toEqual([expect.stringMatching(/a socket, binaryType: .* not a known difference/)]);
      expect(shapeProblems(found, { ...list, "a socket": { binaryType: [undefined, "a number"] } })).toEqual([expect.stringMatching(/a socket, binaryType: known as/)]);
      expect(shapeProblems(found.slice(0, 2), list)).toEqual([expect.stringMatching(/a socket, binaryType: .* no longer differs/)]);
      expect(shapeDifferences(own, own)).toEqual([]);
      // The list as it is names only places the check looks at.
      expect(Object.keys(KNOWN_SHAPE)).toEqual(["the class", "the prototype", "a socket", "in general"]);
    });
  });
});
