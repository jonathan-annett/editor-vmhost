// The Linux panel's adapter against the real kernel: unkernel boots here,
// under Node, and mounts an in-memory folder through unixFolder(). The
// kernel needs WebAssembly JSPI, which Node has from 24.20, so on an older
// Node these tests are skipped (unix-folder.test.ts covers the adapter
// alone on any Node).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { KernelHandle, Mount } from "unkernel/web";
import { UNIX_META_FILE } from "../src/fs/hidden-names";
import { unixFolder, type FolderChange, type UnixFolder, type UnixFolderOptions } from "../src/fs/unix-folder";
import { MemFolder } from "./support/folder";

const wasm = WebAssembly as unknown as { Suspending?: unknown; promising?: unknown };
const hasJspi = typeof wasm.Suspending === "function" && typeof wasm.promising === "function";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

describe.skipIf(!hasJspi)("unixFolder mounted in Linux", () => {
  let vm: KernelHandle;
  const adapters = new Set<UnixFolder>();
  const adapt = (folder: MemFolder, options: UnixFolderOptions = {}) => {
    const fs = unixFolder(folder.dir, { log: () => {}, ...options });
    adapters.add(fs);
    return fs;
  };

  beforeAll(async () => {
    // The package's Node entry ("unkernel" resolves to it here; the page imports "unkernel/web").
    const { createKernel } = (await import("unkernel")) as unknown as typeof import("unkernel/web");
    vm = await createKernel({});
  }, 60_000);
  afterAll(async () => {
    await vm?.stop();
  });

  /**
   * Runs a shell line in the guest. exec() can resolve a few milliseconds
   * before the guest's last close of a file has reached the host (about 1
   * run in 40), so buffered files are flushed before the test looks at the
   * folder.
   */
  async function sh(line: string): Promise<{ out: string; err: string; code: number | null }> {
    const r = await vm.exec("sh", ["-c", line]);
    for (const a of adapters) await a.flush();
    return { out: r.stdout.trimEnd(), err: r.stderr.trimEnd(), code: r.exitCode };
  }
  async function ok(line: string): Promise<string> {
    const r = await sh(line);
    expect(r.code, `${line}\n${r.err}`).toBe(0);
    return r.out;
  }
  const fails = async (line: string) => expect((await sh(line)).code, line).not.toBe(0);

  for (const move of [false, true]) {
    describe(`read-write mount (handle.move ${move ? "available" : "missing"})`, () => {
      const at = `/w${move ? 1 : 0}`;
      const folder = new MemFolder({ "a.txt": "hello\n", "sub/b.txt": "bee\n" }, { move });
      const sidecar = (dir = "") => JSON.parse(folder.read(`${dir}${UNIX_META_FILE}`)!).entries as Record<string, Record<string, unknown>>;
      const changes: FolderChange[] = [];
      let fs: UnixFolder;
      let mount: Mount;

      beforeAll(async () => {
        fs = adapt(folder);
        fs.onChange((c) => changes.push(c));
        mount = await vm.mount(at, fs);
      });
      afterAll(async () => {
        await mount?.unmount();
      });

      it("the guest sees the folder's files", async () => {
        expect(await ok(`ls -a ${at} | sort | tr '\\n' ' '`)).toBe(". .. a.txt sub");
        expect(await ok(`cat ${at}/a.txt ${at}/sub/b.txt`)).toBe("hello\nbee");
      });

      it("a guest write reaches the folder when the file closes", async () => {
        await ok(`echo new > ${at}/c.txt`);
        expect(folder.read("c.txt")).toBe("new\n");
        await ok(`echo more >> ${at}/c.txt`);
        expect(folder.read("c.txt")).toBe("new\nmore\n");
        expect(folder.list()).toEqual(["a.txt", "c.txt", "sub"]); // no metadata for default modes, no swap file left
        expect(changes).toContainEqual({ type: "create", path: "/c.txt" });
        expect(changes).toContainEqual({ type: "write", path: "/c.txt" });
      });

      it("chmod is kept in the hidden metadata file", async () => {
        await ok(`chmod 750 ${at}/c.txt`);
        expect(await ok(`stat -c %a ${at}/c.txt`)).toBe("750");
        expect(sidecar()["c.txt"].mode).toBe(0o750);
      });

      it("the metadata file is invisible and reserved", async () => {
        expect(await ok(`ls -a ${at} | grep -ci unixmeta || true`)).toBe("0");
        await fails(`cat ${at}/${UNIX_META_FILE}`);
        await fails(`echo x > ${at}/${UNIX_META_FILE}`);
        await fails(`echo x > ${at}/.UnixMeta.JSON`);
        await fails(`mv ${at}/a.txt ${at}/${UNIX_META_FILE}`);
        expect(folder.read("a.txt")).toBe("hello\n");
      });

      it("a script made executable runs", async () => {
        await ok(`printf '#!/bin/sh\\necho ran\\n' > ${at}/run.sh`);
        await fails(`${at}/run.sh`);
        await ok(`chmod +x ${at}/run.sh`);
        expect(await ok(`${at}/run.sh`)).toBe("ran");
      });

      it("symlinks live only in the metadata", async () => {
        await ok(`ln -s a.txt ${at}/link`);
        expect(await ok(`readlink ${at}/link`)).toBe("a.txt");
        expect(await ok(`cat ${at}/link`)).toBe("hello");
        expect(await ok(`ls -l ${at}/link`)).toMatch(/^l/);
        expect(folder.exists("link")).toBe(false);
        expect(sidecar().link.symlink).toBe("a.txt");
        await fails(`ln -s x ${at}/link`);
      });

      it("hard links are refused", async () => {
        await fails(`ln ${at}/a.txt ${at}/hard`);
      });

      it("a rename keeps the inode number and the mode", async () => {
        const before = await ok(`stat -c %i ${at}/c.txt`);
        await ok(`mv ${at}/c.txt ${at}/sub/d.txt`);
        expect(await ok(`stat -c '%i %a' ${at}/sub/d.txt`)).toBe(`${before} 750`);
        expect(folder.read("sub/d.txt")).toBe("new\nmore\n");
        expect(folder.exists("c.txt")).toBe(false);
        expect(sidecar("sub/")["d.txt"].mode).toBe(0o750);
        expect(sidecar()["c.txt"]).toBeUndefined();
      });

      it("a directory rename carries its files and their metadata", async () => {
        await ok(`ln -s b.txt ${at}/sub/blink && mv ${at}/sub ${at}/sub2`);
        expect(await ok(`cat ${at}/sub2/b.txt; stat -c %a ${at}/sub2/d.txt; readlink ${at}/sub2/blink`)).toBe("bee\n750\nb.txt");
        expect(folder.exists("sub")).toBe(false);
      });

      it("removal, and a directory with only a symlink is not empty", async () => {
        await ok(`rm ${at}/sub2/d.txt ${at}/sub2/b.txt`);
        await fails(`rmdir ${at}/sub2`);
        await ok(`rm ${at}/sub2/blink && rmdir ${at}/sub2`);
        expect(folder.exists("sub2")).toBe(false);
        await ok(`mkdir -p ${at}/x/y && echo z > ${at}/x/y/z && rm -r ${at}/x`);
        expect(folder.exists("x")).toBe(false);
      });

      it("a change made outside shows in the guest within its 1 s attribute cache", async () => {
        folder.write("a.txt", "changed outside\n");
        folder.write("outside.txt", "o\n");
        await sleep(1300);
        expect(await ok(`cat ${at}/a.txt ${at}/outside.txt`)).toBe("changed outside\no");
      });

      it("a file the guest wrote, then changed outside (an editor save), reads fresh", async () => {
        // unkernel 0.3.0 alone answers "from the ed\0\0\0\0\0": the old bytes at the new size (uncacheWritten).
        await ok(`echo from linux > ${at}/w.txt`);
        folder.write("w.txt", "from the editor\n");
        await sleep(1300);
        expect(await ok(`cat ${at}/w.txt`)).toBe("from the editor");
        await ok(`echo more >> ${at}/w.txt`);
        expect(folder.read("w.txt")).toBe("from the editor\nmore\n");
        await ok(`cp /bin/busybox ${at}/busybox && chmod +x ${at}/busybox`);
        expect(await ok(`${at}/busybox echo a program the guest wrote still runs`)).toBe("a program the guest wrote still runs");
        await ok(`rm ${at}/busybox ${at}/w.txt`);
      });

      it("a file the guest only read, then made longer outside (a paste in the editor), reads whole", async () => {
        // unkernel 0.3.0 alone answers the first 4096 bytes and then zeros, at the right size (uncacheChanged).
        const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} of the file, some text to fill it`).join("\n") + "\n";
        folder.write("grow.js", lines(60));
        expect(await ok(`wc -l < ${at}/grow.js`)).toBe("60");
        folder.write("grow.js", lines(300));
        await sleep(1300);
        expect(await ok(`wc -l < ${at}/grow.js; tr -d '\\000' < ${at}/grow.js | wc -c`)).toBe(`300\n${lines(300).length}`);
        expect(await ok(`tail -n 1 ${at}/grow.js`)).toBe("line 299 of the file, some text to fill it");
        // And again, shorter and longer, with the guest reading in between.
        folder.write("grow.js", lines(10));
        await sleep(1300);
        expect(await ok(`cat ${at}/grow.js`)).toBe(lines(10).trimEnd());
        folder.write("grow.js", lines(500));
        await sleep(1300);
        expect(await ok(`cat ${at}/grow.js`)).toBe(lines(500).trimEnd());
        await ok(`rm ${at}/grow.js`);
      });

      it("saving by temporary file and rename replaces the file", async () => {
        await ok(`echo v2 > ${at}/a.tmp && mv ${at}/a.tmp ${at}/a.txt`);
        expect(folder.read("a.txt")).toBe("v2\n");
        expect(folder.exists("a.tmp")).toBe(false);
        expect(await ok(`cat ${at}/link`)).toBe("v2");
      });

      it("a megabyte round trip", async () => {
        const sum = await ok(`dd if=/dev/urandom of=${at}/big.bin bs=64k count=16 2>/dev/null; sha256sum < ${at}/big.bin`);
        const data = folder.bytes("big.bin")!;
        expect(data.length).toBe(1 << 20);
        expect(`${hex(await crypto.subtle.digest("SHA-256", data))}  -`).toBe(sum);
        expect(await ok(`sha256sum < ${at}/big.bin`)).toBe(sum);
      });

      it("a file removed while open is still readable through the open descriptor", async () => {
        await ok(`echo keep > ${at}/gone.txt`);
        expect(await ok(`exec 3< ${at}/gone.txt; rm ${at}/gone.txt; cat <&3`)).toBe("keep");
        expect(folder.exists("gone.txt")).toBe(false);
      });

      it("a time the guest sets holds until the content changes", async () => {
        await ok(`touch -d '2020-01-02 03:04:05' ${at}/a.txt`);
        const set = await ok(`stat -c %Y ${at}/a.txt`);
        expect(await ok(`date -d '2020-01-02 03:04:05' +%s`)).toBe(set);
        await ok(`echo v3 > ${at}/a.txt`);
        expect(await ok(`stat -c %Y ${at}/a.txt`)).not.toBe(set);
      });

      it("a second adapter on the folder reads the metadata back", async () => {
        const m = await vm.mount(`${at}b`, adapt(folder));
        try {
          expect(await ok(`readlink ${at}b/link; stat -c %a ${at}b/run.sh; ${at}b/run.sh`)).toBe("a.txt\n755\nran");
        } finally {
          await m.unmount();
        }
      });

      it("a read-only adapter refuses changes and writes nothing", async () => {
        const before = folder.list().join();
        const writes = folder.writes;
        const m = await vm.mount(`${at}ro`, adapt(folder, { readOnly: true }), { readOnly: true });
        try {
          expect(await ok(`cat ${at}ro/link; stat -c %a ${at}ro/run.sh`)).toBe("v3\n755");
          for (const line of [`echo x > ${at}ro/new`, `rm ${at}ro/a.txt`, `chmod 600 ${at}ro/a.txt`, `mkdir ${at}ro/d`, `ln -s a ${at}ro/l2`]) await fails(line);
        } finally {
          await m.unmount();
        }
        expect(folder.list().join()).toBe(before);
        expect(folder.writes).toBe(writes);
      });

      it("the adapter's own read-only mode is enough without the mount option", async () => {
        const m = await vm.mount(`${at}ro2`, adapt(folder, { readOnly: true }));
        try {
          await fails(`echo x > ${at}ro2/new`);
          await fails(`echo x >> ${at}ro2/a.txt`);
          expect(folder.read("a.txt")).toBe("v3\n");
        } finally {
          await m.unmount();
        }
      });
    });
  }
});
