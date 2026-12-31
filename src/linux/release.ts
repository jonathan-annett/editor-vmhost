/**
 * The unkernel release whose distro images the Linux panel boots: "v" and
 * the exact version of the `unkernel` package in package.json. An image
 * only works with the kernel of its own release, so the two change together
 * (test/linux-release.test.ts fails when they differ).
 */
export const UNKERNEL_RELEASE = "v0.3.0-261211-8c60aa6";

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
