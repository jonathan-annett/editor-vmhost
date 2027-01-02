/**
 * The unkernel release whose distro images the Linux panel boots: "v" and
 * the exact version of the `unkernel` package in package.json. An image
 * only works with the kernel of its own release, so the two change together
 * (test/linux-release.test.ts fails when they differ).
 */
export declare const UNKERNEL_RELEASE = "v0.3.0-261211-8c60aa6";
/** How large a machine is: its memory, and its own disk. */
export interface MachineSize {
    /** The guest's memory in MiB. */
    memoryMiB: number;
    /** The machine's disk in bytes. */
    diskBytes: number;
}
/** What a machine has when an editor says nothing. */
export declare const MACHINE_DEFAULT: Readonly<MachineSize>;
/**
 * What an editor may ask for, both ends included. The kernel never gives memory back while it runs, so the
 * memory is also the most a browser's tab can lose to it; the disk is sparse, and takes room in the browser
 * only as it is written, up to what the browser allows a site. It is never smaller than the default, which
 * is the disk every machine was made with.
 */
export declare const MACHINE_LIMITS: {
    readonly memoryMiB: readonly [512, 4096];
    readonly diskBytes: readonly [number, number];
};
/**
 * The most memory a machine can have and still be suspended. A suspended machine is its memory, which the
 * kernel's worker hands to the page in one piece, and a browser passes no piece of two gigabytes or more:
 * with more than this a machine boots and runs, and cannot be suspended (`LinuxSession.suspendable`), so
 * leaving its page ends it. An editor that lets its user ask for more says so. Held by the package's check,
 * which suspends and resumes a machine of this size and sees one of 2048 refuse.
 */
export declare const MAX_SUSPENDABLE_MEMORY_MIB = 2040;
/**
 * A machine's size as the kernel is given it: what was asked for, each part within its limits and a whole
 * number (of MiB; the disk of GiB), and the default for a part that is left out. Throws for anything else:
 * a size is an editor's setting, and one that is not a size is a fault to be seen, not to be guessed at.
 */
export declare function machineSize(asked?: Partial<MachineSize>): MachineSize;
/**
 * What a machine's disk belongs to: it holds what was written over one system image, by one kernel, and is of
 * use only with both (disk-file.ts writes this into a disk's file, and an editor asks `whyNotHere` of one).
 */
export declare const DISK_FITS: {
    readonly kernel: "v0.3.0-261211-8c60aa6";
    readonly system: "debian";
};
/** Where this site serves that release's Debian image from (src/worker/linux-proxy.ts). */
export declare const DEBIAN_IMAGE_PATH = "/linux/image/v0.3.0-261211-8c60aa6/debian.erofs";
/**
 * The guest's network: plain-HTTP requests to these hosts are answered by
 * the page's fetch() from these paths of this site (unkernel's fetch
 * routes), which are sources of the proxy. Debian's apt sources are
 * http://deb.debian.org/debian and /debian-security. No other host exists
 * for the guest.
 */
export declare const DEBIAN_ROUTES: Readonly<Record<string, string>>;
/**
 * The proxy's site as an address to resolve its paths against: the one the
 * editor gave, which has to be a site and nothing more, or the page's own.
 */
export declare function proxySite(given: string | undefined, page: string): string;
