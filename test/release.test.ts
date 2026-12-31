import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script, with no types
import { INSTALL_SCRIPTS, installScriptProblems, surfaceProblem } from "../scripts/release.mjs";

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

  it("has a surface the owner approved, by name and date", () => {
    expect(surfaceProblem({ approved: { by: "the owner", on: "2027-01-31" } })).toBe(null);
    for (const bad of [undefined, {}, { approved: null }, { approved: { by: null, on: null } }, { approved: { by: "the owner", on: null } }, { approved: { by: "", on: "2027-01-31" } }, { approved: { by: "the owner", on: "soon" } }]) {
      expect(surfaceProblem(bad)).toMatch(/not approved/);
    }
  });
});
