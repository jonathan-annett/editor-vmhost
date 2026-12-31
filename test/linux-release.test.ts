import { describe, expect, it } from "vitest";
import unkernelPackage from "../node_modules/unkernel/package.json?raw";
import ownPackage from "../package.json?raw";
import { DEBIAN_IMAGE_PATH, UNKERNEL_RELEASE, proxySite } from "../src/linux/release";
import { linuxTarget } from "../src/worker/linux-proxy";

it("the distro image is of the installed unkernel's release, pinned exactly", () => {
  const installed = (JSON.parse(unkernelPackage) as { version: string }).version;
  expect(UNKERNEL_RELEASE).toBe(`v${installed}`);
  expect((JSON.parse(ownPackage) as { dependencies: Record<string, string> }).dependencies.unkernel).toBe(installed);
});

it("the proxy serves the path the panel asks for", () => {
  expect(linuxTarget(DEBIAN_IMAGE_PATH)?.url).toBe(`https://github.com/pithings/unkernel/releases/download/${UNKERNEL_RELEASE}/debian.erofs`);
});

describe("the proxy's site", () => {
  it("is the page's own unless the editor gives one", () => {
    expect(proxySite(undefined, "https://myeditor.example/some/page?x#y")).toBe("https://myeditor.example");
    expect(proxySite("https://files.example", "https://myeditor.example/")).toBe("https://files.example");
    expect(proxySite("http://files.localhost:4300/", "http://localhost:4300/demo/")).toBe("http://files.localhost:4300");
  });
  it("has to be a site and nothing more", () => {
    for (const bad of ["files.example", "/linux", "https://files.example/linux", "https://files.example/?a=1", "https://user:pw@files.example", "wss://files.example", "javascript:alert(1)", ""]) {
      expect(() => proxySite(bad, "https://myeditor.example/"), bad).toThrow();
    }
  });
});
