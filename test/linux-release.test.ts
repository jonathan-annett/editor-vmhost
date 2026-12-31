import { expect, it } from "vitest";
import unkernelPackage from "../node_modules/unkernel/package.json?raw";
import ownPackage from "../package.json?raw";
import { DEBIAN_IMAGE_PATH, UNKERNEL_RELEASE } from "../src/linux/release";
import { linuxTarget } from "../src/worker/linux-proxy";

it("the distro image is of the installed unkernel's release, pinned exactly", () => {
  const installed = (JSON.parse(unkernelPackage) as { version: string }).version;
  expect(UNKERNEL_RELEASE).toBe(`v${installed}`);
  expect((JSON.parse(ownPackage) as { dependencies: Record<string, string> }).dependencies.unkernel).toBe(installed);
});

it("the proxy serves the path the panel asks for", () => {
  expect(linuxTarget(DEBIAN_IMAGE_PATH)?.url).toBe(`https://github.com/pithings/unkernel/releases/download/${UNKERNEL_RELEASE}/debian.erofs`);
});
