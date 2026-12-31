// A folder opened with the File System Access API, served to the Linux panel
// (unkernel) as a mounted directory: unixFolder(dir) is an unkernel `Fs`.
//
//   const fs = unixFolder(dir);
//   fs.onChange((c) => ...);            // what Linux changed, once it is in the folder
//   await vm.mount("/work", fs);
//
// It imports nothing at run time (the unkernel types are erased), and needs
// only a FileSystemDirectoryHandle, so it also runs on the origin private
// file system and on the tests' in-memory folder.
//
// What it adds to the browser's API:
//
// - Unix metadata. The browser's handles have no permission bits, owners or
//   symlinks. Those are kept in one hidden JSON file per directory
//   (UNIX_META_FILE), written only when something differs from the defaults,
//   removed again when nothing does, and never shown to the guest. Symlinks
//   exist only there. Hard links, devices and FIFOs are not supported.
// - Buffered writes. The browser replaces a file when a writable stream
//   closes, so a file the guest opens for writing is held in memory and
//   written out whole: on fsync, on close, and `flushDelayMs` after the last
//   write. Guest readers of the same path see the buffer. The editor's disk
//   watch therefore never reads a half-written file.
// - Inode numbers that survive a rename done through this adapter.
//
// It is one writer among others: file contents and listings always come
// from the folder, so the editor's saves show in Linux, but an outside edit
// to a file the guest holds open for writing is overwritten by the guest's
// next flush, and an outside edit to a metadata file is not read again
// until the adapter is made again.
//
// docs/linux-panel.md has the background and what was measured.
import { UNIX_META_FILE, isHiddenName } from "./hidden-names.js";
const SIDECAR_VERSION = 1;
/** Chrome's temporary file while a writable stream is open. */
const SWAP_SUFFIX = ".crswap";
/** An Error that unkernel's 9p server answers with that errno. */
class FolderError extends Error {
    code;
    constructor(code, message) {
        super(message ? `${code}: ${message}` : code);
        this.name = "FsError";
        this.code = code;
    }
}
const fsErr = (code, message) => new FolderError(code, message);
/** A browser exception as an errno. `wantDir`: what a TypeMismatchError means here. */
function wrap(e, wantDir = false) {
    const err = e;
    if (typeof err?.code === "string" && /^E[A-Z0-9]+$/.test(err.code))
        return e;
    const m = err?.message ?? String(e);
    switch (err?.name) {
        case "NotFoundError":
            return fsErr("ENOENT", m);
        case "TypeMismatchError":
            return fsErr(wantDir ? "ENOTDIR" : "EISDIR", m);
        case "NotAllowedError":
        case "SecurityError":
            return fsErr("EACCES", m);
        case "InvalidModificationError":
            return fsErr("ENOTEMPTY", m);
        case "NoModificationAllowedError":
            return fsErr("EBUSY", m);
        case "QuotaExceededError":
            return fsErr("ENOSPC", m);
        case "TypeError":
            return fsErr("EINVAL", m);
        default:
            return fsErr("EIO", m);
    }
}
const nameOf = (e) => e?.name;
const codeOf = (e) => e?.code;
const messageOf = (e) => e?.message ?? String(e);
const split = (p) => {
    const at = p.lastIndexOf("/");
    return [at <= 0 ? "/" : p.slice(0, at), p.slice(at + 1)];
};
const join = (dir, name) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const below = (p, dir) => p === dir || p.startsWith(dir === "/" ? "/" : `${dir}/`);
const utf8Length = (s) => new TextEncoder().encode(s).length;
const META_NUMBERS = ["ino", "mode", "uid", "gid", "atimeMs", "mtimeMs", "mtimeDisk"];
/** A folder as an unkernel Fs (see the top of this file). */
export function unixFolder(root, options = {}) {
    const opt = {
        readOnly: false,
        metadata: true,
        fileMode: 0o644,
        dirMode: 0o755,
        uid: 1000,
        gid: 1000,
        flushDelayMs: 400,
        metaDelayMs: 300,
        uncacheWritten: true,
        uncacheChanged: true,
        maxWriteBytes: 256 * 1024 * 1024,
        log: (message) => console.warn(`linux folder: ${message}`),
        ...options,
    };
    const useMeta = opt.metadata;
    const startMs = Date.now();
    const handles = new Map([["/", root]]);
    const dirs = new Map();
    /** Inode numbers of entries that have none in a metadata file. */
    const inoMem = new Map();
    /** No two paths share a number. */
    const inoUsed = new Map();
    const live = new Map();
    /**
     * Kinds of file (the name's last extension, lower case) the browser would
     * not write. Chrome asks the user before a page saves a file of a type it
     * holds to be dangerous (.pyc, for one), file by file; a program that writes
     * hundreds would bring up hundreds of questions. So the first "no" stands
     * for the kind: later creates, writes and renames to it fail at once with
     * EACCES, without asking again, until this adapter is made anew.
     */
    const refusedKinds = new Set();
    const kindOf = (name) => {
        const at = name.lastIndexOf(".");
        return at > 0 ? name.slice(at + 1).toLowerCase() : "";
    };
    /** Whether the browser (or the user, asked by it) said no to this one file, as opposed to the folder's permission having lapsed. */
    async function isRefusal(e) {
        const name = nameOf(e);
        if (name === "AbortError" || name === "SecurityError")
            return true;
        if (name !== "NotAllowedError")
            return false;
        const ask = root.queryPermission;
        try {
            return !ask || (await ask.call(root, { mode: "readwrite" })) === "granted";
        }
        catch {
            return false;
        }
    }
    function refuse(path) {
        const kind = kindOf(split(path)[1]);
        if (kind && !refusedKinds.has(kind)) {
            refusedKinds.add(kind);
            opt.log(`the browser would not write ${path}: .${kind} files are refused from now on`);
            opt.onRefused?.(kind, path);
        }
        return fsErr("EACCES", `the browser would not write ${path}`);
    }
    const barred = (path) => {
        const kind = kindOf(split(path)[1]);
        if (kind && refusedKinds.has(kind))
            throw fsErr("EACCES", `.${kind} files were refused by the browser`);
    };
    /** Files the guest has written (uncacheWritten). */
    const written = new Set();
    /** The size and time last reported for a file as it is on disk, and the files seen to change (uncacheChanged). */
    const shown = new Map();
    const changedOutside = new Set();
    /** When this adapter last changed a directory's entries. */
    const dirTimes = new Map();
    const listeners = new Set();
    const emit = (change) => {
        for (const cb of listeners) {
            try {
                cb(change);
            }
            catch (e) {
                opt.log(`onChange handler: ${messageOf(e)}`);
            }
        }
    };
    // One change at a time: create, mkdir, remove, rename, symlink and setattr by path.
    let queue = Promise.resolve();
    function locked(op) {
        const run = queue.then(op);
        queue = run.catch(() => { });
        return run;
    }
    // ---- inode numbers ----------------------------------------------------------
    function newIno() {
        const r = new Uint32Array(2);
        for (;;) {
            crypto.getRandomValues(r);
            const n = (r[0] & 0xffff) * 0x100000000 + r[1]; // 48 bits
            if (n > 1 && !inoUsed.has(n))
                return n;
        }
    }
    function inoOf(path, entry) {
        if (entry?.ino)
            return entry.ino;
        let n = inoMem.get(path);
        if (!n) {
            n = newIno();
            inoMem.set(path, n);
            inoUsed.set(n, path);
        }
        return n;
    }
    // ---- directories and their metadata files -------------------------------------
    function checkPath(p) {
        if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0"))
            throw fsErr("EINVAL", `bad path ${JSON.stringify(p)}`);
        if (p !== "/" && p.split("/").slice(1).some((c) => c === "" || c === "." || c === ".."))
            throw fsErr("EINVAL", `bad path ${JSON.stringify(p)}`);
    }
    async function dirHandle(path) {
        const have = handles.get(path);
        if (have)
            return have;
        const [parent, name] = split(path);
        if (isHiddenName(name))
            throw fsErr("ENOENT", path);
        const up = await dirHandle(parent);
        let h;
        try {
            h = await up.getDirectoryHandle(name);
        }
        catch (e) {
            throw wrap(e, true);
        }
        handles.set(path, h);
        return h;
    }
    async function loadMeta(handle, path) {
        const meta = new Map();
        if (!useMeta)
            return meta;
        let text;
        try {
            text = await (await (await handle.getFileHandle(UNIX_META_FILE)).getFile()).text();
        }
        catch (e) {
            if (nameOf(e) !== "NotFoundError")
                opt.log(`${join(path, UNIX_META_FILE)}: ${messageOf(e)}`);
            return meta;
        }
        try {
            const doc = JSON.parse(text);
            for (const [name, raw] of Object.entries(doc?.entries ?? {})) {
                if (!raw || typeof raw !== "object" || name.includes("/") || name === "..")
                    continue;
                const entry = {};
                for (const k of META_NUMBERS)
                    if (Number.isFinite(raw[k]))
                        entry[k] = raw[k];
                if (typeof raw.symlink === "string")
                    entry.symlink = raw.symlink;
                // A folder copied outside Linux brings its numbers along: the first path keeps one.
                const at = name === "." ? path : join(path, name);
                if (entry.ino) {
                    const owner = inoUsed.get(entry.ino);
                    if (owner !== undefined && owner !== at)
                        delete entry.ino;
                    else
                        inoUsed.set(entry.ino, at);
                }
                meta.set(name, entry);
            }
        }
        catch (e) {
            opt.log(`${join(path, UNIX_META_FILE)} is not valid JSON and is ignored: ${messageOf(e)}`);
        }
        return meta;
    }
    async function dirState(path) {
        const have = dirs.get(path);
        if (have)
            return have;
        const loading = (async () => {
            const handle = await dirHandle(path);
            const state = { path, handle, meta: await loadMeta(handle, path), dirty: false, timer: undefined, saving: Promise.resolve() };
            dirs.set(path, state);
            return state;
        })();
        dirs.set(path, loading);
        try {
            return await loading;
        }
        catch (e) {
            dirs.delete(path);
            throw e;
        }
    }
    function metaChanged(ds) {
        if (!useMeta || opt.readOnly)
            return;
        ds.dirty = true;
        clearTimeout(ds.timer);
        ds.timer = setTimeout(() => saveMeta(ds).catch((e) => opt.log(`${join(ds.path, UNIX_META_FILE)}: ${messageOf(e)}`)), opt.metaDelayMs);
    }
    function saveMeta(ds) {
        clearTimeout(ds.timer);
        ds.timer = undefined;
        const run = ds.saving.then(async () => {
            if (!ds.dirty || dirs.get(ds.path) !== ds)
                return;
            ds.dirty = false;
            const entries = {};
            for (const [name, e] of [...ds.meta].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
                entries[name] = e;
            try {
                if (!ds.meta.size) {
                    await ds.handle.removeEntry(UNIX_META_FILE).catch((e) => {
                        if (nameOf(e) !== "NotFoundError")
                            throw e;
                    });
                    return;
                }
                const w = await (await ds.handle.getFileHandle(UNIX_META_FILE, { create: true })).createWritable();
                await w.write(`${JSON.stringify({ version: SIDECAR_VERSION, entries }, null, "\t")}\n`);
                await w.close();
            }
            catch (e) {
                if (nameOf(e) === "NotFoundError")
                    return; // the directory is gone
                ds.dirty = true;
                throw wrap(e);
            }
        });
        ds.saving = run.catch(() => { });
        return run;
    }
    /** The metadata entry of `name` in `ds`, made if there is none. */
    function entryFor(ds, name) {
        let e = ds.meta.get(name);
        if (!e) {
            const at = name === "." ? ds.path : join(ds.path, name);
            // The number goes into the file with the entry, so it is the same next session.
            e = { ino: inoMem.get(at) ?? newIno() };
            inoMem.delete(at);
            inoUsed.set(e.ino, at);
            ds.meta.set(name, e);
        }
        return e;
    }
    /** Drops an entry that says nothing but its number (the number stays for this session). */
    function prune(ds, name, type) {
        const e = ds.meta.get(name);
        if (!e)
            return;
        if (e.symlink === undefined) {
            if (e.mode === (type === "dir" ? opt.dirMode : opt.fileMode))
                delete e.mode;
            if (e.uid === opt.uid)
                delete e.uid;
            if (e.gid === opt.gid)
                delete e.gid;
        }
        if (Object.keys(e).some((k) => k !== "ino"))
            return;
        ds.meta.delete(name);
        if (e.ino)
            inoMem.set(name === "." ? ds.path : join(ds.path, name), e.ino);
    }
    function dropEntry(ds, name) {
        const e = ds.meta.get(name);
        const at = join(ds.path, name);
        const n = e?.ino ?? inoMem.get(at);
        if (n)
            inoUsed.delete(n);
        inoMem.delete(at);
        written.delete(at);
        shown.delete(at);
        changedOutside.delete(at);
        if (e) {
            ds.meta.delete(name);
            metaChanged(ds);
        }
    }
    /** Forgets everything cached at or below `path` (a directory that was removed or moved). */
    function forgetTree(path) {
        for (const k of [...handles.keys()])
            if (k !== "/" && below(k, path))
                handles.delete(k);
        for (const [k, ds] of [...dirs]) {
            if (k === "/" || !below(k, path))
                continue;
            if (!(ds instanceof Promise))
                clearTimeout(ds.timer);
            dirs.delete(k);
        }
        for (const k of [...dirTimes.keys()])
            if (below(k, path))
                dirTimes.delete(k);
        for (const k of [...shown.keys()])
            if (below(k, path))
                shown.delete(k);
        for (const k of [...changedOutside])
            if (below(k, path))
                changedOutside.delete(k);
    }
    const touchDir = (path) => dirTimes.set(path, Date.now());
    // ---- lookup ---------------------------------------------------------------------
    /** What is at `path`; ENOENT if nothing. */
    async function lookup(path) {
        checkPath(path);
        if (path === "/") {
            const ds = await dirState("/");
            return { type: "dir", ds, name: ".", handle: root, entry: ds.meta.get("."), path };
        }
        const [parent, name] = split(path);
        if (isHiddenName(name))
            throw fsErr("ENOENT", path);
        const ds = await dirState(parent);
        const entry = ds.meta.get(name);
        let found;
        try {
            found = { type: "file", ds, name, path, handle: await ds.handle.getFileHandle(name), entry };
        }
        catch (e) {
            if (nameOf(e) === "TypeMismatchError") {
                try {
                    found = { type: "dir", ds, name, path, handle: await ds.handle.getDirectoryHandle(name), entry };
                }
                catch (e2) {
                    throw wrap(e2, true);
                }
            }
            else if (nameOf(e) === "NotFoundError") {
                if (entry?.symlink !== undefined)
                    return { type: "symlink", ds, name, path, entry: entry };
                if (entry)
                    dropEntry(ds, name); // removed outside Linux
                throw fsErr("ENOENT", path);
            }
            else
                throw wrap(e);
        }
        if (entry?.symlink !== undefined) {
            // A real file took the link's name outside Linux: the file wins.
            delete entry.symlink;
            metaChanged(ds);
        }
        if (found.type === "dir")
            handles.set(path, found.handle);
        return found;
    }
    async function exists(path) {
        try {
            return await lookup(path);
        }
        catch (e) {
            if (codeOf(e) === "ENOENT")
                return null;
            throw e;
        }
    }
    async function attrOf(at) {
        const e = at.entry;
        const base = { uid: e?.uid ?? opt.uid, gid: e?.gid ?? opt.gid, ino: inoOf(at.path, e) };
        if (at.type === "symlink") {
            const t = at.entry.mtimeMs ?? startMs;
            return { ...base, type: "symlink", mode: 0o777, size: utf8Length(at.entry.symlink), nlink: 1, mtimeMs: t, atimeMs: at.entry.atimeMs ?? t, ctimeMs: t };
        }
        if (at.type === "dir") {
            // The browser reports no time for a directory.
            const t = Math.max(e?.mtimeMs ?? startMs, dirTimes.get(at.path) ?? 0);
            return { ...base, type: "dir", mode: e?.mode ?? opt.dirMode, size: 4096, nlink: 2, mtimeMs: t, atimeMs: e?.atimeMs ?? t, ctimeMs: t };
        }
        const lv = live.get(at.path);
        let size, disk;
        if (lv?.buf) {
            size = lv.size;
            disk = lv.mtimeMs;
        }
        else {
            let f;
            try {
                f = await at.handle.getFile();
            }
            catch (err) {
                throw wrap(err);
            }
            size = f.size;
            disk = f.lastModified;
            if (opt.uncacheChanged && !changedOutside.has(at.path)) {
                const stamp = `${size}:${disk}`;
                const was = shown.get(at.path);
                // The guest's clock and the snapshot are not exact to the second: a file changed just before counts.
                if (was === undefined ? opt.cachedBefore !== undefined && disk > opt.cachedBefore - 5000 : was !== stamp)
                    changedOutside.add(at.path);
                else
                    shown.set(at.path, stamp);
            }
        }
        // A time the guest set (touch, tar, cp -p) holds until the file's content changes.
        const kept = e?.mtimeMs !== undefined && e.mtimeDisk === disk;
        const mtimeMs = kept ? e.mtimeMs : disk;
        const attr = {
            ...base,
            type: "file",
            mode: e?.mode ?? opt.fileMode,
            size,
            nlink: 1,
            mtimeMs,
            atimeMs: kept && e.atimeMs !== undefined ? e.atimeMs : mtimeMs,
            ctimeMs: disk,
        };
        if ((opt.uncacheWritten && written.has(at.path)) || changedOutside.has(at.path))
            attr.version = 0;
        return attr;
    }
    // ---- open files -------------------------------------------------------------------
    function liveOf(path, handle) {
        let lv = live.get(path);
        if (!lv) {
            lv = { path, handle, buf: null, size: 0, dirty: false, refs: 0, unlinked: false, mtimeMs: 0, file: null, timer: undefined, chain: Promise.resolve() };
            live.set(path, lv);
        }
        return lv;
    }
    /** Holds the file's bytes in memory from now on. */
    async function load(lv) {
        if (lv.buf)
            return;
        let f;
        try {
            f = await lv.handle.getFile();
        }
        catch (e) {
            throw wrap(e);
        }
        if (f.size > opt.maxWriteBytes)
            throw fsErr("EFBIG", `${lv.path} is larger than maxWriteBytes`);
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (lv.buf)
            return; // a second caller got there first
        lv.buf = bytes;
        lv.size = bytes.length;
        lv.mtimeMs = f.lastModified;
        lv.file = null;
    }
    function resize(lv, size) {
        const buf = lv.buf;
        if (size > opt.maxWriteBytes)
            throw fsErr("EFBIG", `${lv.path} would be larger than maxWriteBytes`);
        if (size > buf.length) {
            const next = new Uint8Array(Math.max(size, Math.min(buf.length * 2, opt.maxWriteBytes), 4096));
            next.set(buf.subarray(0, lv.size));
            lv.buf = next;
        }
        else if (size < lv.size)
            buf.fill(0, size, lv.size); // a later growth reads zeros
        lv.size = size;
    }
    function changed(lv) {
        if (!lv.unlinked)
            written.add(lv.path);
        lv.dirty = true;
        lv.mtimeMs = Date.now();
        if (lv.unlinked)
            return;
        clearTimeout(lv.timer);
        lv.timer = setTimeout(() => flush(lv).catch((e) => opt.log(`${lv.path}: ${messageOf(e)}`)), opt.flushDelayMs);
    }
    /** Writes the buffered file to the folder (one write at a time per file). */
    function flush(lv) {
        clearTimeout(lv.timer);
        lv.timer = undefined;
        const run = lv.chain.then(async () => {
            if (!lv.dirty || lv.unlinked || !lv.buf)
                return;
            lv.dirty = false;
            const bytes = lv.buf.slice(0, lv.size);
            let w;
            try {
                w = await lv.handle.createWritable();
                await w.write(bytes);
                await w.close();
            }
            catch (e) {
                await w?.abort().catch(() => { });
                // A "no" to this file is final: trying again would only ask again.
                if (await isRefusal(e))
                    throw refuse(lv.path);
                lv.dirty = true;
                throw wrap(e);
            }
            try {
                const wrote = (await lv.handle.getFile()).lastModified;
                if (!lv.dirty)
                    lv.mtimeMs = wrote;
            }
            catch {
                // Gone again already: the next lookup says so.
            }
            emit({ type: "write", path: lv.path });
        });
        lv.chain = run.catch(() => { });
        return run;
    }
    async function release(lv) {
        lv.refs--;
        try {
            if (lv.dirty && !lv.unlinked)
                await flush(lv);
        }
        finally {
            if (lv.refs <= 0 && (!lv.dirty || lv.unlinked)) {
                clearTimeout(lv.timer);
                if (live.get(lv.path) === lv)
                    live.delete(lv.path);
                lv.buf = null;
            }
        }
    }
    function openFile(lv, flags) {
        let closed = false;
        const check = () => {
            if (closed)
                throw fsErr("EBADF", "file closed");
        };
        const file = {
            async read(offset, length) {
                check();
                if (lv.buf)
                    return offset >= lv.size ? new Uint8Array(0) : lv.buf.slice(offset, Math.min(lv.size, offset + length));
                for (let attempt = 0;; attempt++) {
                    try {
                        lv.file ??= await lv.handle.getFile();
                        return new Uint8Array(await lv.file.slice(offset, offset + length).arrayBuffer());
                    }
                    catch (e) {
                        // The file changed on disk since this snapshot of it: take a new one, once.
                        lv.file = null;
                        if (attempt || nameOf(e) !== "NotReadableError")
                            throw wrap(e);
                    }
                }
            },
            async getattr() {
                check();
                if (lv.unlinked) {
                    return { type: "file", mode: opt.fileMode, uid: opt.uid, gid: opt.gid, size: lv.size, nlink: 0, mtimeMs: lv.mtimeMs, atimeMs: lv.mtimeMs, ctimeMs: lv.mtimeMs };
                }
                const [parent, name] = split(lv.path);
                const ds = await dirState(parent);
                return attrOf({ type: "file", ds, name, path: lv.path, handle: lv.handle, entry: ds.meta.get(name) });
            },
            async setattr(attr) {
                check();
                if (attr.size !== undefined) {
                    if (!flags.write)
                        throw fsErr("EBADF");
                    await load(lv);
                    resize(lv, attr.size);
                    changed(lv);
                }
                if (!lv.unlinked)
                    await setMeta(lv.path, attr);
            },
            async fsync() {
                check();
                await flush(lv);
            },
            async close() {
                if (closed)
                    return;
                closed = true;
                await release(lv);
            },
        };
        if (flags.write) {
            file.write = async (offset, data) => {
                check();
                if (!lv.unlinked)
                    barred(lv.path);
                await load(lv);
                if (flags.append)
                    offset = lv.size;
                const end = offset + data.length;
                if (end > lv.size)
                    resize(lv, end);
                lv.buf.set(data, offset);
                changed(lv);
                return data.length;
            };
        }
        return file;
    }
    // ---- metadata changes -----------------------------------------------------------------
    /** chmod, chown and utimes of `path` (a size is the caller's business). */
    async function setMeta(path, attr) {
        const wants = attr.mode !== undefined || attr.uid !== undefined || attr.gid !== undefined || attr.atimeMs !== undefined || attr.mtimeMs !== undefined;
        if (!wants || !useMeta)
            return; // without metadata: accepted and forgotten, as on a FAT drive
        const at = await lookup(path);
        const e = entryFor(at.ds, at.name);
        if (at.type !== "symlink") {
            if (attr.mode !== undefined)
                e.mode = attr.mode & 0o7777;
            if (attr.uid !== undefined)
                e.uid = attr.uid;
            if (attr.gid !== undefined)
                e.gid = attr.gid;
        }
        if (attr.atimeMs !== undefined || attr.mtimeMs !== undefined) {
            if (attr.mtimeMs !== undefined)
                e.mtimeMs = attr.mtimeMs;
            if (attr.atimeMs !== undefined)
                e.atimeMs = attr.atimeMs;
            if (at.type === "file") {
                const lv = live.get(path);
                if (lv?.dirty)
                    await flush(lv);
                e.mtimeDisk = lv?.buf ? lv.mtimeMs : (await at.handle.getFile()).lastModified;
                e.mtimeMs ??= e.mtimeDisk;
            }
        }
        prune(at.ds, at.name, at.type);
        metaChanged(at.ds);
        emit({ type: "attr", path });
    }
    // ---- removing and moving -----------------------------------------------------------------
    async function isEmptyDir(path, handle) {
        for await (const name of handle.keys())
            if (!isHiddenName(name))
                return false;
        const ds = await dirState(path);
        for (const [name, e] of ds.meta)
            if (name !== "." && e.symlink !== undefined)
                return false;
        return true;
    }
    async function removeAt(at, wantDir) {
        const { ds, name, path } = at;
        if (path === "/")
            throw fsErr("EBUSY", "the mount's root");
        if (at.type === "symlink") {
            if (wantDir)
                throw fsErr("ENOTDIR", path);
            dropEntry(ds, name);
        }
        else if (at.type === "dir") {
            if (!wantDir)
                throw fsErr("EISDIR", path);
            if (!(await isEmptyDir(path, at.handle)))
                throw fsErr("ENOTEMPTY", path);
            try {
                await ds.handle.removeEntry(name, { recursive: true }); // only hidden files are left in it
            }
            catch (e) {
                throw wrap(e);
            }
            forgetTree(path);
            dropEntry(ds, name);
        }
        else {
            if (wantDir)
                throw fsErr("ENOTDIR", path);
            const lv = live.get(path);
            if (lv) {
                // Still open in the guest: its readers and writers go on in memory.
                if (lv.refs > 0)
                    await load(lv);
                clearTimeout(lv.timer);
                lv.unlinked = true;
                live.delete(path);
            }
            try {
                await ds.handle.removeEntry(name);
            }
            catch (e) {
                throw wrap(e);
            }
            dropEntry(ds, name);
        }
        touchDir(ds.path);
    }
    async function copyFile(from, toDir, toName) {
        const w = await (await toDir.getFileHandle(toName, { create: true })).createWritable();
        try {
            await w.write(await from.getFile());
            await w.close();
        }
        catch (e) {
            await w.abort().catch(() => { });
            throw e;
        }
    }
    /** Everything in a directory, its hidden metadata files included. */
    async function copyDir(from, to) {
        for await (const [name, h] of from.entries()) {
            if (name.endsWith(SWAP_SUFFIX))
                continue;
            if (h.kind === "directory")
                await copyDir(h, await to.getDirectoryHandle(name, { create: true }));
            else
                await copyFile(h, to, name);
        }
    }
    async function renameAt(from, to) {
        const src = await lookup(from);
        if (from === "/" || to === "/")
            throw fsErr("EBUSY", "the mount's root");
        checkPath(to);
        const [toParent, toName] = split(to);
        if (isHiddenName(toName))
            throw fsErr("EACCES", `${toName} is reserved`);
        if (src.type === "file")
            barred(to);
        if (src.type === "dir" && below(to, from))
            throw fsErr("EINVAL", "a directory into itself");
        const dstDs = await dirState(toParent);
        const dst = await exists(to);
        if (dst) {
            if (src.type === "dir" && dst.type !== "dir")
                throw fsErr("ENOTDIR", to);
            if (src.type !== "dir" && dst.type === "dir")
                throw fsErr("EISDIR", to);
            await removeAt(dst, dst.type === "dir");
        }
        const entry = src.ds.meta.get(src.name);
        const ino = inoOf(from, entry);
        const moved = (p) => to + p.slice(from.length);
        if (src.type === "file") {
            const lv = live.get(from);
            if (lv?.dirty)
                await flush(lv);
            let done = false;
            const handle = src.handle;
            if (typeof handle.move === "function") {
                try {
                    if (src.ds === dstDs)
                        await handle.move(toName);
                    else
                        await handle.move(dstDs.handle, toName);
                    done = true;
                }
                catch (e) {
                    // Not supported for this kind of folder: copy instead. But not after a "no": the copy would ask again.
                    if (await isRefusal(e))
                        throw refuse(to);
                }
            }
            try {
                if (!done) {
                    await copyFile(src.handle, dstDs.handle, toName);
                    await src.ds.handle.removeEntry(src.name);
                }
                if (lv) {
                    live.delete(from);
                    lv.path = to;
                    lv.handle = await dstDs.handle.getFileHandle(toName);
                    lv.file = null;
                    live.set(to, lv);
                }
            }
            catch (e) {
                if (!done && (await isRefusal(e))) {
                    await dstDs.handle.removeEntry(toName).catch(() => { }); // the empty file the copy began with
                    throw refuse(to);
                }
                throw wrap(e);
            }
        }
        else if (src.type === "dir") {
            // The browser cannot move a local directory: copy the tree, then remove the old one.
            for (const [p, lv] of live)
                if (below(p, from) && lv.dirty)
                    await flush(lv);
            for (const [p, ds] of dirs)
                if (!(ds instanceof Promise) && below(p, from) && ds.dirty)
                    await saveMeta(ds);
            try {
                await copyDir(src.handle, await dstDs.handle.getDirectoryHandle(toName, { create: true }));
                await src.ds.handle.removeEntry(src.name, { recursive: true });
            }
            catch (e) {
                throw wrap(e);
            }
            forgetTree(from);
            for (const [p, n] of [...inoMem]) {
                if (p === from || !below(p, from))
                    continue;
                inoMem.delete(p);
                inoMem.set(moved(p), n);
                inoUsed.set(n, moved(p));
            }
            for (const [p, lv] of [...live]) {
                if (!below(p, from))
                    continue;
                live.delete(p);
                lv.path = moved(p);
                lv.file = null;
                try {
                    const [dir, name] = split(lv.path);
                    lv.handle = await (await dirHandle(dir)).getFileHandle(name);
                    live.set(lv.path, lv);
                }
                catch {
                    lv.unlinked = true;
                }
            }
        }
        for (const p of [...written]) {
            if (!below(p, from))
                continue;
            written.delete(p);
            written.add(moved(p));
        }
        // The entry moves with its number, so the guest sees the same file under the new name.
        src.ds.meta.delete(src.name);
        inoMem.delete(from);
        dstDs.meta.set(toName, { ...(entry ?? {}), ino });
        inoUsed.set(ino, to);
        prune(dstDs, toName, src.type);
        if (entry)
            metaChanged(src.ds);
        if (dstDs.meta.has(toName))
            metaChanged(dstDs);
        touchDir(src.ds.path);
        touchDir(dstDs.path);
    }
    // ---- the Fs ---------------------------------------------------------------------------------
    const reserved = (name) => {
        if (isHiddenName(name))
            throw fsErr("EACCES", `${name} is reserved`);
    };
    const fs = {
        async getattr(path) {
            return attrOf(await lookup(path));
        },
        async readdir(path) {
            checkPath(path);
            const ds = await dirState(path);
            const out = [];
            const seen = new Set();
            try {
                for await (const [name, h] of ds.handle.entries()) {
                    if (isHiddenName(name))
                        continue;
                    seen.add(name);
                    out.push({ name, type: h.kind === "directory" ? "dir" : "file", ino: inoOf(join(path, name), ds.meta.get(name)) });
                }
            }
            catch (e) {
                throw wrap(e, true);
            }
            for (const [name, e] of ds.meta) {
                if (name === "." || e.symlink === undefined || seen.has(name))
                    continue;
                out.push({ name, type: "symlink", ino: inoOf(join(path, name), e) });
            }
            return out;
        },
        async readlink(path) {
            const at = await lookup(path);
            if (at.type !== "symlink")
                throw fsErr("EINVAL", `${path} is not a symbolic link`);
            return at.entry.symlink;
        },
        async open(path, flags) {
            if (flags.write && opt.readOnly)
                throw fsErr("EROFS");
            const at = await lookup(path);
            if (at.type === "dir")
                throw fsErr("EISDIR", path);
            if (at.type === "symlink")
                throw fsErr("ELOOP", path);
            const lv = liveOf(path, at.handle);
            lv.refs++;
            try {
                if (flags.write) {
                    if (flags.truncate && !lv.buf) {
                        lv.buf = new Uint8Array(0);
                        lv.size = 0;
                        changed(lv);
                    }
                    else {
                        await load(lv);
                        if (flags.truncate && lv.size) {
                            resize(lv, 0);
                            changed(lv);
                        }
                    }
                }
            }
            catch (e) {
                await release(lv).catch(() => { });
                throw e;
            }
            return openFile(lv, flags);
        },
        statfs() {
            // The browser does not say how large the folder's disk is: plausible numbers, so that df and installers work.
            return { bsize: 4096, blocks: 1 << 22, bfree: 1 << 21, bavail: 1 << 21, files: 1 << 20, ffree: 1 << 19 };
        },
        async close() {
            await fs.flush();
        },
        onChange(cb) {
            listeners.add(cb);
            return () => listeners.delete(cb);
        },
        async flush() {
            await queue;
            for (const lv of [...live.values()])
                if (lv.dirty)
                    await flush(lv).catch((e) => opt.log(`${lv.path}: ${messageOf(e)}`));
            for (const ds of [...dirs.values()])
                if (!(ds instanceof Promise) && ds.dirty)
                    await saveMeta(ds).catch((e) => opt.log(`${ds.path}: ${messageOf(e)}`));
        },
    };
    if (opt.readOnly)
        return fs; // no change methods: the guest gets EROFS
    // unkernel 0.3.0's create() takes no flags: a file created with O_APPEND gets its offsets from the guest.
    fs.create = (path, mode) => locked(async () => {
        checkPath(path);
        const [parent, name] = split(path);
        reserved(name);
        barred(path);
        if (await exists(path))
            throw fsErr("EEXIST", path);
        const ds = await dirState(parent);
        let handle;
        try {
            handle = await ds.handle.getFileHandle(name, { create: true });
        }
        catch (e) {
            throw wrap(e);
        }
        if (useMeta && (mode & 0o7777) !== opt.fileMode) {
            entryFor(ds, name).mode = mode & 0o7777;
            metaChanged(ds);
        }
        touchDir(parent);
        const lv = liveOf(path, handle);
        lv.buf = new Uint8Array(0);
        lv.size = 0;
        lv.mtimeMs = Date.now();
        lv.refs++;
        emit({ type: "create", path });
        return openFile(lv, { read: true, write: true, truncate: false, append: false });
    });
    fs.mkdir = (path, mode) => locked(async () => {
        checkPath(path);
        const [parent, name] = split(path);
        reserved(name);
        if (await exists(path))
            throw fsErr("EEXIST", path);
        const ds = await dirState(parent);
        try {
            handles.set(path, await ds.handle.getDirectoryHandle(name, { create: true }));
        }
        catch (e) {
            throw wrap(e);
        }
        if (useMeta && (mode & 0o7777) !== opt.dirMode) {
            entryFor(ds, name).mode = mode & 0o7777;
            metaChanged(ds);
        }
        touchDir(parent);
        touchDir(path);
        emit({ type: "mkdir", path });
    });
    fs.symlink = (path, target) => locked(async () => {
        if (!useMeta)
            throw fsErr("EPERM", "symbolic links need the metadata files");
        checkPath(path);
        const [parent, name] = split(path);
        reserved(name);
        if (await exists(path))
            throw fsErr("EEXIST", path);
        const ds = await dirState(parent);
        const e = entryFor(ds, name);
        e.symlink = target;
        e.mtimeMs = Date.now();
        metaChanged(ds);
        touchDir(parent);
        emit({ type: "symlink", path });
    });
    fs.remove = (path, dir) => locked(async () => {
        await removeAt(await lookup(path), dir);
        emit({ type: "remove", path });
    });
    fs.rename = (from, to) => locked(async () => {
        if (from === to)
            return;
        await renameAt(from, to);
        emit({ type: "rename", path: from, to });
    });
    fs.setattr = (path, attr) => locked(async () => {
        if (attr.size !== undefined) {
            const at = await lookup(path);
            if (at.type !== "file")
                throw fsErr(at.type === "dir" ? "EISDIR" : "EINVAL", path);
            const lv = liveOf(path, at.handle);
            lv.refs++;
            try {
                await load(lv);
                resize(lv, attr.size);
                changed(lv);
            }
            finally {
                await release(lv);
            }
        }
        await setMeta(path, attr);
    });
    return fs;
}
