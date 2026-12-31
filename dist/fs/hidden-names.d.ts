/** The file of Unix metadata, one in each directory that needs one. */
export declare const UNIX_META_FILE = ".unixmeta.json";
/**
 * Whether a name is one of them: the metadata file, or Chrome's swap file of
 * a write in progress ("name.crswap", there until the write's stream closes).
 * Ignores case, as Mac and Windows disks do.
 */
export declare function isHiddenName(name: string): boolean;
