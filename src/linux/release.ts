/**
 * The unkernel release whose distro images the Linux panel boots: "v" and
 * the exact version of the `unkernel` package in package.json. An image
 * only works with the kernel of its own release, so the two change together
 * (test/linux-release.test.ts fails when they differ).
 */
export const UNKERNEL_RELEASE = "v0.3.0-261211-8c60aa6";

/**
 * What a machine's disk belongs to: it holds what was written over one system image, by one kernel, and is of
 * use only with both (disk-file.ts writes this into a disk's file, and an editor asks `whyNotHere` of one).
 */
export const DISK_FITS = { kernel: UNKERNEL_RELEASE, system: "debian" } as const;

/** Where this site serves that release's Debian image from (src/worker/linux-proxy.ts). */
export const DEBIAN_IMAGE_PATH = `/linux/image/${UNKERNEL_RELEASE}/debian.erofs`;

/**
 * The guest's network: plain-HTTP requests to these hosts are answered by
 * the page's fetch() from these paths of this site (unkernel's fetch
 * routes), which are sources of the proxy. Debian's apt sources are
 * http://deb.debian.org/debian and /debian-security. No other host exists
 * for the guest.
 */
export const DEBIAN_ROUTES: Readonly<Record<string, string>> = {
  "deb.debian.org": "/linux/deb",
};

/**
 * The proxy's site as an address to resolve its paths against: the one the
 * editor gave, which has to be a site and nothing more, or the page's own.
 */
export function proxySite(given: string | undefined, page: string): string {
  if (given === undefined) return new URL(page).origin;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new Error(`The proxy's address is not one: ${given}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`The proxy's address has to be a site and nothing more ("https://files.example"): ${given}`);
  }
  return url.origin;
}
