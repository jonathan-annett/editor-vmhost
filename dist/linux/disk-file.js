// A machine's disk as one file, to keep or to take to another browser:
// what the machine wrote over its system image (the kernel's sparse image
// of the disk, gzipped), behind a header that says what it is and what it
// fits, and optionally protected with a passphrase. No imports: it is
// bytes, streams and the browser's own cryptography, and knows nothing of
// the kernel.
//
// THE FILE IS NOT TRUSTED when it is read. It may come from anywhere, and
// reading it ends in replacing a machine's disk. So: every length in it is
// bounded before anything is allocated; a header that is not exactly what
// is written here is refused; the work a passphrase costs is bounded (a
// file cannot ask for a year of key derivation); and a protected file is
// only ever given out whole and unaltered (below). What it fits is told
// to the caller, who decides: this module does not know which kernel runs.
//
// The layout:
//   "editor-vmhost-disk\n"                the magic, as ASCII
//   u32, big-endian                       the header's length in bytes
//   the header                            JSON, UTF-8 (DiskFileInfo)
//   the body
// An unprotected body is the gzipped image as it is. gzip ends with a
// checksum and a length, so a cut or damaged one fails when it is unpacked:
// whoever replaces a disk with it unpacks it whole first.
//
// A protected body is the same bytes in pieces of at most `chunk` bytes,
// each encrypted by itself:
//   u32, big-endian                       the encrypted piece's length
//   the piece                             AES-256-GCM, with its tag
// The key is PBKDF2-SHA-256 of the passphrase (NFKC, UTF-8) with the
// header's salt and count. A piece's nonce is the header's four random
// bytes and the piece's number; what is authenticated with it is the hash
// of everything before the body, the piece's number, and whether it is the
// last. So a piece cannot be changed, moved, repeated, dropped or left off
// the end, and a header cannot be changed (what the file says it fits
// included) without the reading failing. A wrong passphrase fails at the
// first piece.
export const DISK_FILE_VERSION = 1;
const MAGIC = new TextEncoder().encode("editor-vmhost-disk\n");
const MAX_HEADER = 64 * 1024;
const CHUNK = 1 << 20;
const MAX_CHUNK = 16 << 20;
const TAG = 16;
/** OWASP's count for PBKDF2-SHA-256 (2023). A file may ask for more, within a bound, and not for less than MIN. */
const ITERATIONS = 600_000;
const MIN_ITERATIONS = 100_000;
const MAX_ITERATIONS = 5_000_000;
const MAX_NOTE = 500;
export class DiskFileError extends Error {
    problem;
    constructor(problem, message) {
        super(message);
        this.problem = problem;
    }
}
const bad = (why) => new DiskFileError("damaged", `The file is damaged or was cut off: ${why}.`);
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
function unb64(text, length) {
    if (typeof text !== "string" || text.length > 64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text))
        return null;
    try {
        const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
        return bytes.length === length ? bytes : null;
    }
    catch {
        return null;
    }
}
const u32 = (n) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
function join(...parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}
const whole = (n, min, max) => typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max;
const exactly = (value, keys) => Object.keys(value).sort().join() === [...keys].sort().join();
/** A header as it must be, or null: every field of the kinds and within the bounds written here, and no other field. */
export function checkInfo(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return null;
    const v = value;
    if (!exactly(v, ["version", "made", "fits", "size", "blocks", "note", "protected"]))
        return null;
    if (v.version !== DISK_FILE_VERSION)
        return null;
    if (typeof v.made !== "string" || v.made.length > 40 || Number.isNaN(Date.parse(v.made)))
        return null;
    const fits = v.fits;
    if (typeof fits !== "object" || fits === null || !exactly(fits, ["kernel", "system"]))
        return null;
    for (const name of [fits.kernel, fits.system])
        if (typeof name !== "string" || !/^[\w.+-]{1,80}$/.test(name))
            return null;
    if (!whole(v.size, 4096, 2 ** 44) || !whole(v.blocks, 0, 2 ** 32))
        return null;
    // eslint-disable-next-line no-control-regex
    if (typeof v.note !== "string" || v.note.length > MAX_NOTE || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(v.note))
        return null;
    const p = v.protected;
    if (p !== null) {
        if (typeof p !== "object" || !exactly(p, ["kdf", "iterations", "salt", "cipher", "chunk", "nonce"]))
            return null;
        if (p.kdf !== "PBKDF2-SHA-256" || p.cipher !== "AES-256-GCM")
            return null;
        if (!whole(p.iterations, MIN_ITERATIONS, MAX_ITERATIONS) || !whole(p.chunk, 1024, MAX_CHUNK))
            return null;
        if (!unb64(p.salt, 16) || !unb64(p.nonce, 4))
            return null;
    }
    return v;
}
async function keyOf(passphrase, p) {
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(p.salt, 16), iterations: p.iterations }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
/** A piece's nonce, and what is authenticated with it. */
function sealing(p, before, index, last) {
    const counter = new Uint8Array(8);
    new DataView(counter.buffer).setBigUint64(0, BigInt(index));
    return { name: "AES-GCM", iv: join(unb64(p.nonce, 4), counter), additionalData: join(before, counter, new Uint8Array([last ? 1 : 0])), tagLength: TAG * 8 };
}
/** Bytes as they come, given out in the lengths that are asked for. */
class Bytes {
    held = [];
    have = 0;
    done = false;
    reader;
    constructor(stream) {
        this.reader = stream.getReader();
    }
    async fill(n) {
        while (this.have < n && !this.done) {
            const { value, done } = await this.reader.read();
            if (done)
                this.done = true;
            else if (value.length) {
                this.held.push(value);
                this.have += value.length;
            }
        }
    }
    /** Exactly `n` bytes, or null at the end of the stream with none left. Fewer than asked, with some there, is a cut file. */
    async take(n) {
        await this.fill(n);
        if (this.have === 0 && n > 0)
            return null;
        if (this.have < n)
            throw bad("it ends in the middle of a piece");
        const all = this.held.length === 1 ? this.held[0] : join(...this.held);
        this.held = all.length > n ? [all.subarray(n)] : [];
        this.have = all.length - n;
        return all.subarray(0, n);
    }
    /** Everything that is left, as it comes. */
    rest() {
        const held = this.held;
        this.held = [];
        this.have = 0;
        const reader = this.reader;
        return new ReadableStream({
            async pull(controller) {
                const next = held.shift();
                if (next)
                    return controller.enqueue(next);
                const { value, done } = await reader.read();
                if (done)
                    controller.close();
                else
                    controller.enqueue(value);
            },
            cancel: (reason) => reader.cancel(reason),
        });
    }
    cancel() {
        void this.reader.cancel().catch(() => undefined);
    }
}
/**
 * The file for a disk: `body` is the gzipped image. With a passphrase it is protected, and cannot be read
 * without it: there is no other way in, so a lost passphrase is a lost file.
 */
export async function writeDiskFile(about, body, passphrase) {
    if (passphrase !== undefined && !passphrase)
        throw new Error("An empty passphrase protects nothing.");
    const protection = passphrase === undefined ? null : { kdf: "PBKDF2-SHA-256", iterations: ITERATIONS, salt: b64(crypto.getRandomValues(new Uint8Array(16))), cipher: "AES-256-GCM", chunk: CHUNK, nonce: b64(crypto.getRandomValues(new Uint8Array(4))) };
    const info = checkInfo({ version: DISK_FILE_VERSION, made: about.made ?? new Date().toISOString(), fits: about.fits, size: about.size, blocks: about.blocks, note: about.note ?? "", protected: protection });
    if (!info)
        throw new Error("That cannot be written as a disk's file: something about it is not as the file's header has it.");
    const header = new TextEncoder().encode(JSON.stringify(info));
    const before = join(MAGIC, u32(header.length), header);
    if (!protection) {
        let first = true;
        return body.pipeThrough(new TransformStream({
            transform(chunk, controller) {
                if (first)
                    controller.enqueue(before);
                first = false;
                controller.enqueue(chunk);
            },
            flush(controller) {
                if (first)
                    controller.enqueue(before);
            },
        }));
    }
    const key = await keyOf(passphrase, protection);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", before));
    // One piece is held back, so that the last can be sealed as the last.
    let held = [];
    let have = 0;
    let index = 0;
    let started = false;
    const seal = async (piece, last) => {
        const sealed = new Uint8Array(await crypto.subtle.encrypt(sealing(protection, hash, index++, last), key, piece));
        return join(u32(sealed.length), sealed);
    };
    return body.pipeThrough(new TransformStream({
        async transform(chunk, controller) {
            if (!started)
                controller.enqueue(before);
            started = true;
            held.push(chunk);
            have += chunk.length;
            // Strictly more than a piece: what is left is never empty, and is sealed as the last at the end.
            while (have > protection.chunk) {
                const all = join(...held);
                controller.enqueue(await seal(all.subarray(0, protection.chunk), false));
                held = [all.subarray(protection.chunk)];
                have = all.length - protection.chunk;
            }
        },
        async flush(controller) {
            if (!started)
                controller.enqueue(before);
            controller.enqueue(await seal(join(...held), true));
        },
    }));
}
/** Opens a disk's file: its header is read and checked, its body is not read yet. */
export async function readDiskFile(file) {
    const bytes = new Bytes(file);
    const fail = (err) => {
        bytes.cancel();
        return err;
    };
    const notOne = () => fail(new DiskFileError("not-a-disk-file", "This is not a file of a Linux disk."));
    let magic;
    let length;
    try {
        magic = await bytes.take(MAGIC.length);
        if (!magic || magic.some((b, i) => b !== MAGIC[i]))
            throw notOne();
        length = await bytes.take(4);
    }
    catch (err) {
        throw err instanceof DiskFileError && err.problem !== "damaged" ? err : notOne();
    }
    const n = length ? new DataView(length.buffer, length.byteOffset, 4).getUint32(0) : 0;
    if (!length || n < 2 || n > MAX_HEADER)
        throw fail(bad("its header's length is not one"));
    const header = await bytes.take(n).catch((err) => {
        throw fail(err);
    });
    if (!header)
        throw fail(bad("its header is missing"));
    let parsed;
    try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header));
    }
    catch {
        throw fail(bad("its header cannot be read"));
    }
    const version = parsed?.version;
    if (whole(version, DISK_FILE_VERSION + 1, 1e6))
        throw fail(new DiskFileError("newer-version", "This file was made by a newer version and cannot be read here."));
    const info = checkInfo(parsed);
    if (!info)
        throw fail(bad("its header is not as it should be"));
    const before = join(MAGIC, length, header);
    let taken = false;
    return {
        info,
        cancel: () => bytes.cancel(),
        async body(passphrase) {
            if (taken)
                throw new Error("The file's body was taken already.");
            const p = info.protected;
            if (!p) {
                taken = true;
                return bytes.rest();
            }
            if (!passphrase)
                throw new DiskFileError("needs-passphrase", "This file is protected: it takes its passphrase.");
            taken = true;
            const key = await keyOf(passphrase, p);
            const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", before));
            const piece = async () => {
                const head = await bytes.take(4);
                if (!head)
                    return null;
                const size = new DataView(head.buffer, head.byteOffset, 4).getUint32(0);
                if (size < TAG || size > p.chunk + TAG)
                    throw bad("a piece's length is not one");
                const sealed = await bytes.take(size);
                if (!sealed)
                    throw bad("a piece is missing");
                return sealed;
            };
            let index = 0;
            const open = async (sealed, last) => new Uint8Array(await crypto.subtle.decrypt(sealing(p, hash, index++, last), key, sealed));
            // A piece is opened when the next is there, or the end: only then is it known whether it is the last.
            let current = await piece().catch((err) => {
                throw fail(err);
            });
            if (!current)
                throw fail(bad("it has no body"));
            let next = await piece().catch((err) => {
                throw fail(err);
            });
            let first;
            try {
                first = await open(current, next === null);
            }
            catch {
                // The first piece that does not open: the passphrase, far more likely than the file.
                throw fail(new DiskFileError("wrong-passphrase", "That is not the file's passphrase (or the file is damaged)."));
            }
            let pending = first;
            return new ReadableStream({
                async pull(controller) {
                    try {
                        if (pending) {
                            controller.enqueue(pending);
                            pending = null;
                            if (next === null)
                                controller.close();
                            return;
                        }
                        current = next;
                        next = await piece();
                        const opened = await open(current, next === null).catch(() => {
                            throw bad("a piece of it is not as it was written");
                        });
                        controller.enqueue(opened);
                        if (next === null)
                            controller.close();
                    }
                    catch (err) {
                        bytes.cancel();
                        controller.error(err);
                    }
                },
                cancel: () => bytes.cancel(),
            });
        },
    };
}
/**
 * A body read through, as one piece: what replacing a disk takes (suspend.ts). It fails as the body fails,
 * with the DiskFileError that says why (a stream handed to the browser's own readers loses that), so a file
 * that is not as it was written is known before anything is done with it.
 */
export async function wholeBody(body) {
    const reader = body.getReader();
    const parts = [];
    for (;;) {
        const { value, done } = await reader.read();
        if (done)
            break;
        parts.push(value);
    }
    return join(...parts).buffer;
}
/** Whether a disk's file is of use here: its disk belongs over one system image and one kernel. Null if it is, else why not. */
export function whyNotHere(info, here) {
    if (info.fits.kernel !== here.kernel)
        return `It was made with another release of the kernel (${info.fits.kernel}; this is ${here.kernel}).`;
    if (info.fits.system !== here.system)
        return `It was made over another system (${info.fits.system}; this is ${here.system}).`;
    return null;
}
