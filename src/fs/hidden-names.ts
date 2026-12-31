// The names the Linux folder layer (unix-folder.ts) puts into, or meets in, a
// user's folder, and which an editor must therefore hide wherever it shows or
// sends that folder: its tree, search, downloads, served pages, shared
// sessions. Kept apart, with no imports, so that an editor can ask without
// loading anything of Linux.
//
// This list is part of what an editor agrees to when it takes the Linux
// engine: a new name here would show up as a stray file in an editor that
// did not know it. It changes only with the owner's word.

/** The file of Unix metadata, one in each directory that needs one. */
export const UNIX_META_FILE = ".unixmeta.json";

/**
 * Whether a name is one of them: the metadata file, or Chrome's swap file of
 * a write in progress ("name.crswap", there until the write's stream closes).
 * Ignores case, as Mac and Windows disks do.
 */
export function isHiddenName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === UNIX_META_FILE || lower.endsWith(".crswap");
}
