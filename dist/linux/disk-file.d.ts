export declare const DISK_FILE_VERSION = 1;
export interface DiskProtection {
    kdf: "PBKDF2-SHA-256";
    iterations: number;
    /** 16 random bytes, base64. */
    salt: string;
    cipher: "AES-256-GCM";
    /** The most bytes in a piece before it is encrypted. */
    chunk: number;
    /** 4 random bytes, base64: the start of every piece's nonce. */
    nonce: string;
}
export interface DiskFileInfo {
    version: typeof DISK_FILE_VERSION;
    /** When it was made (ISO 8601). */
    made: string;
    /** What the disk belongs to: it is of use only over the same system image, with the same kernel. */
    fits: {
        kernel: string;
        system: string;
    };
    /** The disk's size in bytes, and how many of its blocks have content. */
    size: number;
    blocks: number;
    /** A word of the user's about it, shown before it is taken. Plain text. */
    note: string;
    protected: DiskProtection | null;
}
export type DiskFileProblem = "not-a-disk-file" | "newer-version" | "damaged" | "needs-passphrase" | "wrong-passphrase";
export declare class DiskFileError extends Error {
    readonly problem: DiskFileProblem;
    constructor(problem: DiskFileProblem, message: string);
}
/** A header as it must be, or null: every field of the kinds and within the bounds written here, and no other field. */
export declare function checkInfo(value: unknown): DiskFileInfo | null;
/**
 * The file for a disk: `body` is the gzipped image. With a passphrase it is protected, and cannot be read
 * without it: there is no other way in, so a lost passphrase is a lost file.
 */
export declare function writeDiskFile(about: Pick<DiskFileInfo, "fits" | "size" | "blocks"> & {
    note?: string;
    made?: string;
}, body: ReadableStream<Uint8Array>, passphrase?: string): Promise<ReadableStream<Uint8Array>>;
export interface OpenedDiskFile {
    /** What the file says of itself. Of a protected file it is only known to be unaltered once the body was read through. */
    info: DiskFileInfo;
    /**
     * The gzipped image. Of a protected file it takes the passphrase, and rejects at once if that is wrong; the
     * stream then fails, and must not be used, if any piece of the file is not as it was written.
     */
    body(passphrase?: string): Promise<ReadableStream<Uint8Array>>;
    /** Lets the file go without reading its body. */
    cancel(): void;
}
/** Opens a disk's file: its header is read and checked, its body is not read yet. */
export declare function readDiskFile(file: ReadableStream<Uint8Array>): Promise<OpenedDiskFile>;
/**
 * A body read through, as one piece: what replacing a disk takes (suspend.ts). It fails as the body fails,
 * with the DiskFileError that says why (a stream handed to the browser's own readers loses that), so a file
 * that is not as it was written is known before anything is done with it.
 */
export declare function wholeBody(body: ReadableStream<Uint8Array>): Promise<ArrayBuffer>;
/** Whether a disk's file is of use here: its disk belongs over one system image and one kernel. Null if it is, else why not. */
export declare function whyNotHere(info: DiskFileInfo, here: DiskFileInfo["fits"]): string | null;
