import type { Fs } from "unkernel/web";
export interface UnixFolderOptions {
    /** Refuse every change and write nothing, not even metadata. */
    readOnly?: boolean;
    /** Keep Unix metadata in a hidden file per directory. Off: chmod, chown and utimes succeed and are forgotten, symlinks fail. */
    metadata?: boolean;
    fileMode?: number;
    dirMode?: number;
    uid?: number;
    gid?: number;
    /** A written file reaches the folder this long after the guest's last write (and at fsync and close). */
    flushDelayMs?: number;
    /** Metadata files are written this long after the last change to them. */
    metaDelayMs?: number;
    /**
     * Report version 0 for every file the guest has written through this
     * adapter, which makes the guest read it without its page cache. Works
     * around unkernel 0.3.0 answering with stale bytes for such a file after
     * it next changes outside Linux, which is exactly what an editor save is
     * (docs/linux-panel.md, "Stale reads"). Costs read speed on those files only.
     */
    uncacheWritten?: boolean;
    /**
     * Report version 0 for a file from the moment it is seen to have changed
     * outside Linux (another size or time than was last reported for it). The
     * same bug of unkernel 0.3.0, for a file the guest only read: after it
     * grows outside, the guest reads its first page and then zeros.
     */
    uncacheChanged?: boolean;
    /**
     * For a machine that goes on from a snapshot: the time (ms) the snapshot
     * was taken. The guest still holds what it had read by then, and this
     * adapter is new and knows nothing of it, so a file that changed since is
     * treated as changed outside the first time it is seen.
     */
    cachedBefore?: number;
    /**
     * The browser would not write a file of this kind (the part of the name
     * after its last dot) and the adapter now refuses that kind itself. Called
     * once per kind.
     */
    onRefused?: (kind: string, path: string) => void;
    /** The largest file the guest may open for writing (it is held in memory). */
    maxWriteBytes?: number;
    log?: (message: string) => void;
}
export type FolderChange = {
    type: "write" | "create" | "mkdir" | "remove" | "attr" | "symlink";
    path: string;
} | {
    type: "rename";
    path: string;
    to: string;
};
export interface UnixFolder extends Fs {
    /** Calls `cb` after a guest change has reached the folder. Returns the function that stops it. */
    onChange(cb: (change: FolderChange) => void): () => void;
    /** Writes out every buffered file and metadata file now. */
    flush(): Promise<void>;
}
/** A folder as an unkernel Fs (see the top of this file). */
export declare function unixFolder(root: FileSystemDirectoryHandle, options?: UnixFolderOptions): UnixFolder;
