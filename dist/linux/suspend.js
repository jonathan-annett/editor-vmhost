// A suspended Linux: the machine as unkernel saved it (its memory, a few
// values of the host's, and the terminals to take over again), kept in this
// browser until it is resumed. Small and without imports of the kernel: the
// panel asks it whether there is something to resume before loading any of
// that. session.ts saves and resumes.
//
// The bytes are in a file of the origin private file system (they can be
// hundreds of megabytes); what they belong to is beside them in IndexedDB.
// A suspended machine is good for one resume, and only as long as nothing
// else has started Linux since: its disk must be as the snapshot left it.
// So every boot and every resume removes it.
const FILE = "suspended.kwsnap";
/** The suspended machine of one editor, kept where it says. */
export function suspendStore({ store, key, dir: dirName }) {
    async function file(create) {
        try {
            const root = await navigator.storage.getDirectory();
            return await (await root.getDirectoryHandle(dirName, { create })).getFileHandle(FILE, { create });
        }
        catch (e) {
            if (e.name === "NotFoundError")
                return null;
            throw e;
        }
    }
    async function drop() {
        await store.del(key).catch(() => { });
        try {
            const root = await navigator.storage.getDirectory();
            await (await root.getDirectoryHandle(dirName)).removeEntry(FILE);
        }
        catch {
            // none
        }
    }
    return {
        async save(bytes, info) {
            await store.del(key); // never the old description beside new bytes
            const w = await (await file(true)).createWritable();
            try {
                await w.write(bytes);
                await w.close();
            }
            catch (e) {
                await w.abort().catch(() => { });
                await drop();
                throw e;
            }
            await store.set(key, { ...info, size: bytes.length });
        },
        async for(dir, release) {
            const info = await store.get(key).catch(() => undefined);
            if (!info || info.release !== release)
                return null;
            return (await info.dir.isSameEntry(dir).catch(() => false)) ? info : null;
        },
        async bytes() {
            const handle = await file(false);
            if (!handle)
                return null;
            const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
            return bytes.length ? bytes : null;
        },
        drop,
        async resetDisk() {
            await drop();
            const root = await navigator.storage.getDirectory();
            let last;
            for (let i = 0; i < 20; i++) {
                try {
                    await root.removeEntry(LINUX_DISK_DIR, { recursive: true });
                    return;
                }
                catch (e) {
                    if (e.name === "NotFoundError")
                        return; // there was none
                    last = e;
                    await new Promise((r) => setTimeout(r, 150));
                }
            }
            throw last;
        },
    };
}
/**
 * Where the pinned unkernel keeps the machine's disk: a folder of the origin
 * private file system (its js/web/opfs.ts). Everything installed in Linux
 * is in it; the Debian image is not (it is read-only, and fetched).
 */
export const LINUX_DISK_DIR = "kwdisk";
