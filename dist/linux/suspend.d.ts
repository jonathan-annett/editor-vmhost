/**
 * A key and value store that can hold a folder's handle (IndexedDB can; a
 * store of strings cannot). The editor gives its own.
 */
export interface KeyValueStore {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    del(key: string): Promise<void>;
}
/** Where an editor keeps a suspended machine. The names are the editor's: changing them orphans what is stored. */
export interface SuspendPlace {
    store: KeyValueStore;
    /** The key of its description in the store. */
    key: string;
    /** The folder of the origin private file system that holds its bytes. */
    dir: string;
}
/** What a suspended machine belongs to. */
export interface SuspendedInfo {
    /** The folder that was mounted. A machine is resumed only in the same one. */
    dir: FileSystemDirectoryHandle;
    /** The unkernel release it was saved by: another cannot read it. */
    release: string;
    system: "debian" | "base";
    /** The relay it ran with, or null. Resumed with the same, so that the machine's network is as it was. */
    relay: string | null;
    /** When, in ms since the epoch. */
    at: number;
    /** Its size in bytes. */
    size: number;
    /** The terminals, in tab order: what unkernel needs to take each over again. */
    ttys: unknown[];
    /** Which of them was selected. */
    active: number;
    /** The memory it had, in MiB: it is resumed with the same. Left out by an older release, which had the default. */
    memoryMiB?: number;
}
export interface SuspendStore {
    /** Stores a suspended machine, in place of any other. Rejects if the browser has no room. */
    save(bytes: Uint8Array, info: Omit<SuspendedInfo, "size">): Promise<void>;
    /** The suspended machine that belongs to `dir` and can be read by `release`, if there is one. Reads no bytes. */
    for(dir: FileSystemDirectoryHandle, release: string): Promise<SuspendedInfo | null>;
    /** The bytes of the suspended machine, or null if they are gone. */
    bytes(): Promise<Uint8Array | null>;
    /** Removes the suspended machine, if there is one. */
    drop(): Promise<void>;
    /**
     * Deletes the machine's disk and any suspended machine, so that the next
     * boot is a fresh system. Linux must be stopped: its worker holds the
     * disk's files open, and lets go of them a moment after it ends, so this
     * tries for a while. Rejects if they are still held then.
     */
    resetDisk(): Promise<void>;
    /**
     * Replaces the machine's disk with an image (the gzipped body of a disk's file, disk-file.ts, whose header
     * gives `size`), and removes any suspended machine: it was of the disk that goes. Linux must be stopped.
     * `worker` is a dedicated worker started from this package's `disk-worker`, which the caller ends after.
     * The image is read whole and checked before the disk is touched: if it is refused (`touched` false on the
     * error), the disk is as it was. Rejects with a DiskReplaceError.
     */
    replaceDisk(worker: Worker, image: ArrayBuffer, size: number): Promise<{
        size: number;
        blocks: number;
    }>;
}
/** Why a disk was not replaced. `touched`: the disk that was there is no longer whole (the next boot makes a new one). */
export declare class DiskReplaceError extends Error {
    readonly touched: boolean;
    constructor(message: string, touched: boolean);
}
/** The suspended machine of one editor, kept where it says. */
export declare function suspendStore({ store, key, dir: dirName }: SuspendPlace): SuspendStore;
/**
 * Where the pinned unkernel keeps the machine's disk: a folder of the origin
 * private file system (its js/web/opfs.ts). Everything installed in Linux
 * is in it; the Debian image is not (it is read-only, and fetched).
 */
export declare const LINUX_DISK_DIR = "kwdisk";
