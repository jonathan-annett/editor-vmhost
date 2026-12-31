import { describe, expect, it } from "vitest";
import { UNIX_META_FILE, isHiddenName } from "../src/fs/hidden-names";
import { unixFolder, type FolderChange, type UnixFolder } from "../src/fs/unix-folder";
import { MemFolder } from "./support/folder";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const bytes = (s: string) => new TextEncoder().encode(s);
const quiet = { log: () => {} };
/** The errno a call fails with, or null. */
const code = (p: unknown) => Promise.resolve(p).then(() => null, (e: { code?: string }) => e.code ?? "?");
const RW = { read: true, write: true, truncate: false, append: false };
const RO = { read: true, write: false, truncate: false, append: false };

async function put(fs: UnixFolder, path: string, data: string, mode = 0o644): Promise<void> {
  const f = (await code(fs.getattr(path))) ? await fs.create!(path, mode) : await fs.open(path, { ...RW, truncate: true });
  await f.write!(0, bytes(data));
  await f.close!();
}
async function get(fs: UnixFolder, path: string): Promise<string> {
  const f = await fs.open(path, RO);
  try {
    return text(await f.read(0, 1 << 20));
  } finally {
    await f.close!();
  }
}
const sidecar = (folder: MemFolder, dir = "") => JSON.parse(folder.read(`${dir}${UNIX_META_FILE}`)!).entries as Record<string, Record<string, unknown>>;
const names = async (fs: UnixFolder, path = "/") => (await fs.readdir(path)).map((e) => e.name).sort();

describe("hidden names", () => {
  it("covers the metadata file and Chrome's swap files, whatever their case", () => {
    expect(isHiddenName(".unixmeta.json")).toBe(true);
    expect(isHiddenName(".UnixMeta.JSON")).toBe(true);
    expect(isHiddenName("notes.txt.crswap")).toBe(true);
    expect(isHiddenName("unixmeta.json")).toBe(false);
    expect(isHiddenName("app.ts")).toBe(false);
  });
});

for (const move of [false, true]) {
  describe(`unixFolder (handle.move ${move ? "available" : "missing"})`, () => {
    const start = (files: Record<string, string> = { "a.txt": "hello\n", "sub/b.txt": "bee\n" }) => {
      const folder = new MemFolder(files, { move });
      const fs = unixFolder(folder.dir, quiet);
      const changes: FolderChange[] = [];
      fs.onChange((c) => changes.push(c));
      return { folder, fs, changes };
    };

    it("lists and reads the folder, without the hidden files", async () => {
      const { folder, fs } = start();
      folder.write(UNIX_META_FILE, '{"version":1,"entries":{}}');
      folder.write("x.crswap", "partial");
      expect(await names(fs)).toEqual(["a.txt", "sub"]);
      expect(await get(fs, "/sub/b.txt")).toBe("bee\n");
      expect(await code(fs.getattr(`/${UNIX_META_FILE}`))).toBe("ENOENT");
      expect(await code(fs.getattr("/.UNIXMETA.JSON"))).toBe("ENOENT");
      expect(await code(fs.create!(`/${UNIX_META_FILE}`, 0o644))).toBe("EACCES");
      expect(await code(fs.rename!("/a.txt", "/y.crswap"))).toBe("EACCES");
      expect(folder.read("a.txt")).toBe("hello\n");
    });

    it("answers with errnos", async () => {
      const { fs } = start();
      expect(await code(fs.getattr("/nope"))).toBe("ENOENT");
      expect(await code(fs.open("/sub", RO))).toBe("EISDIR");
      expect(await code(fs.readdir("/a.txt"))).toBe("ENOTDIR");
      expect(await code(fs.create!("/a.txt", 0o644))).toBe("EEXIST");
      expect(await code(fs.mkdir!("/sub", 0o755))).toBe("EEXIST");
      expect(await code(fs.remove!("/sub", true))).toBe("ENOTEMPTY");
      expect(await code(fs.remove!("/sub", false))).toBe("EISDIR");
      expect(await code(fs.remove!("/a.txt", true))).toBe("ENOTDIR");
      expect(await code(fs.rename!("/sub", "/sub/inside"))).toBe("EINVAL");
      expect(await code(fs.getattr("/a/../b"))).toBe("EINVAL");
    });

    it("writes a file once, when it closes, and says so", async () => {
      const { folder, fs, changes } = start();
      const f = await fs.create!("/c.txt", 0o644);
      await f.write!(0, bytes("one "));
      await f.write!(4, bytes("two"));
      expect(folder.read("c.txt")).toBe(""); // made, but nothing written out yet
      expect(await get(fs, "/c.txt")).toBe("one two"); // a reader in the guest sees the buffer
      expect((await fs.getattr("/c.txt")).size).toBe(7);
      await f.close!();
      expect(folder.read("c.txt")).toBe("one two");
      expect(folder.writes).toBe(1);
      expect(folder.list()).toEqual(["a.txt", "c.txt", "sub"]); // no swap file left, no metadata needed
      expect(changes).toEqual([{ type: "create", path: "/c.txt" }, { type: "write", path: "/c.txt" }]);
    });

    it("appends, overwrites inside, truncates and grows with zeros", async () => {
      const { folder, fs } = start({ "t.bin": "0123456789" });
      let f = await fs.open("/t.bin", { ...RW, append: true });
      await f.write!(0, bytes("AB")); // the offset of an append is the end
      await f.close!();
      expect(folder.read("t.bin")).toBe("0123456789AB");
      f = await fs.open("/t.bin", RW);
      await f.write!(3, bytes("xy"));
      await f.setattr!({ size: 6 });
      await f.setattr!({ size: 8 });
      await f.close!();
      expect([...folder.bytes("t.bin")!]).toEqual([...bytes("012xy5"), 0, 0]);
      await fs.setattr!("/t.bin", { size: 2 });
      expect(folder.read("t.bin")).toBe("01");
      await (await fs.open("/t.bin", { ...RW, truncate: true })).close!();
      expect(folder.bytes("t.bin")!.length).toBe(0);
    });

    it("keeps chmod in the hidden file, and removes the file when it says nothing", async () => {
      const { folder, fs } = start();
      await fs.setattr!("/a.txt", { mode: 0o750 });
      expect((await fs.getattr("/a.txt")).mode).toBe(0o750);
      await fs.flush();
      expect(sidecar(folder)["a.txt"].mode).toBe(0o750);
      expect(typeof sidecar(folder)["a.txt"].ino).toBe("number");
      expect(await names(fs)).toEqual(["a.txt", "sub"]);

      const again = unixFolder(folder.dir, quiet);
      const seen = await again.getattr("/a.txt");
      expect(seen.mode).toBe(0o750);
      expect(seen.ino).toBe((await fs.getattr("/a.txt")).ino);

      await fs.setattr!("/a.txt", { mode: 0o644 });
      await fs.flush();
      expect(folder.exists(UNIX_META_FILE)).toBe(false);
    });

    it("a file created with another mode gets it; chown is kept too", async () => {
      const { folder, fs } = start();
      await put(fs, "/run.sh", "#!/bin/sh\n", 0o755);
      await fs.setattr!("/run.sh", { uid: 0, gid: 0 });
      await fs.flush();
      expect(sidecar(folder)["run.sh"]).toMatchObject({ mode: 0o755, uid: 0, gid: 0 });
      expect(await fs.getattr("/run.sh")).toMatchObject({ mode: 0o755, uid: 0, gid: 0 });
    });

    it("symlinks live only in the metadata", async () => {
      const { folder, fs } = start();
      await fs.symlink!("/link", "a.txt");
      expect(await fs.readlink!("/link")).toBe("a.txt");
      expect(await fs.getattr("/link")).toMatchObject({ type: "symlink", size: 5 });
      expect((await fs.readdir("/")).find((e) => e.name === "link")?.type).toBe("symlink");
      expect(await code(fs.symlink!("/link", "x"))).toBe("EEXIST");
      expect(await code(fs.readlink!("/a.txt"))).toBe("EINVAL");
      await fs.flush();
      expect(folder.exists("link")).toBe(false);
      expect(sidecar(folder).link.symlink).toBe("a.txt");

      // A directory holding only a link is not empty, though the folder shows no file in it.
      await fs.mkdir!("/d", 0o755);
      await fs.symlink!("/d/l", "../a.txt");
      expect(await code(fs.remove!("/d", true))).toBe("ENOTEMPTY");
      await fs.remove!("/d/l", false);
      await fs.remove!("/d", true);
      expect(folder.exists("d")).toBe(false);

      // A real file that takes the link's name outside Linux wins.
      folder.write("link", "real");
      expect((await fs.getattr("/link")).type).toBe("file");
    });

    it("refuses hard links (there is no method for them)", () => {
      expect(start().fs.link).toBeUndefined();
    });

    it("a rename keeps the inode number and the mode", async () => {
      const { folder, fs, changes } = start();
      await fs.setattr!("/a.txt", { mode: 0o700 });
      const before = (await fs.getattr("/a.txt")).ino;
      await fs.rename!("/a.txt", "/sub/z.txt");
      expect(await fs.getattr("/sub/z.txt")).toMatchObject({ ino: before, mode: 0o700 });
      expect(folder.read("sub/z.txt")).toBe("hello\n");
      expect(folder.exists("a.txt")).toBe(false);
      await fs.flush();
      expect(sidecar(folder, "sub/")["z.txt"].mode).toBe(0o700);
      expect(folder.exists(UNIX_META_FILE)).toBe(false);
      expect(changes.at(-1)).toEqual({ type: "rename", path: "/a.txt", to: "/sub/z.txt" });

      // A file with no metadata keeps its number for the session too.
      const plain = (await fs.getattr("/sub/b.txt")).ino;
      await fs.rename!("/sub/b.txt", "/b2.txt");
      expect((await fs.getattr("/b2.txt")).ino).toBe(plain);
    });

    it("a rename replaces a file, and a directory rename carries its files and metadata", async () => {
      const { folder, fs } = start({ "a.txt": "new", "old.txt": "old", "sub/b.txt": "bee", "sub/deep/c.txt": "sea" });
      await fs.rename!("/a.txt", "/old.txt");
      expect(folder.read("old.txt")).toBe("new");
      await fs.setattr!("/sub/b.txt", { mode: 0o600 });
      await fs.symlink!("/sub/l", "b.txt");
      await fs.rename!("/sub", "/moved");
      expect(folder.exists("sub")).toBe(false);
      expect(folder.read("moved/deep/c.txt")).toBe("sea");
      expect((await fs.getattr("/moved/b.txt")).mode).toBe(0o600);
      expect(await fs.readlink!("/moved/l")).toBe("b.txt");
      expect(await code(fs.rename!("/old.txt", "/moved"))).toBe("EISDIR");
    });

    it("a file removed while open stays readable through the open file", async () => {
      const { folder, fs } = start();
      const f = await fs.open("/a.txt", RO);
      await fs.remove!("/a.txt", false);
      expect(folder.exists("a.txt")).toBe(false);
      expect(text(await f.read(0, 100))).toBe("hello\n");
      expect((await f.getattr!()).nlink).toBe(0);
      await f.close!();
      expect(await code(fs.getattr("/a.txt"))).toBe("ENOENT");
    });

    it("sees what other programs do to the folder", async () => {
      const { folder, fs } = start();
      expect(await get(fs, "/a.txt")).toBe("hello\n");
      folder.write("a.txt", "changed outside\n");
      folder.write("new.txt", "n");
      folder.remove("sub/b.txt");
      expect(await get(fs, "/a.txt")).toBe("changed outside\n");
      expect(await names(fs)).toEqual(["a.txt", "new.txt", "sub"]);
      expect(await code(fs.getattr("/sub/b.txt"))).toBe("ENOENT");
    });

    it("a file changed outside while the guest has it open for reading is read afresh", async () => {
      const { folder, fs } = start();
      const f = await fs.open("/a.txt", RO);
      expect(text(await f.read(0, 100))).toBe("hello\n");
      folder.write("a.txt", "second\n");
      expect(text(await f.read(0, 100))).toBe("second\n");
      await f.close!();
    });

    it("a time the guest sets holds until the content changes", async () => {
      const { fs } = start();
      await fs.setattr!("/a.txt", { mtimeMs: 1_577_934_245_000, atimeMs: 1_577_934_245_000 });
      expect((await fs.getattr("/a.txt")).mtimeMs).toBe(1_577_934_245_000);
      await put(fs, "/a.txt", "v2");
      expect((await fs.getattr("/a.txt")).mtimeMs).not.toBe(1_577_934_245_000);
    });

    it("reports version 0 for a file the guest wrote, so the guest does not cache it", async () => {
      const { fs } = start();
      expect((await fs.getattr("/a.txt")).version).toBeUndefined();
      await put(fs, "/a.txt", "from linux");
      expect((await fs.getattr("/a.txt")).version).toBe(0);
      await fs.rename!("/a.txt", "/b.txt");
      expect((await fs.getattr("/b.txt")).version).toBe(0);
      await fs.remove!("/b.txt", false);
      await put(fs, "/sub/b.txt", "x");
      await fs.rename!("/sub", "/s2");
      expect((await fs.getattr("/s2/b.txt")).version).toBe(0);

      const plain = unixFolder(new MemFolder({ "a.txt": "a" }, { move }).dir, { ...quiet, uncacheWritten: false, uncacheChanged: false });
      await put(plain, "/a.txt", "from linux");
      expect((await plain.getattr("/a.txt")).version).toBeUndefined();
    });

    it("reports version 0 for a file from when it is seen to change outside", async () => {
      const { fs, folder } = start();
      expect((await fs.getattr("/a.txt")).version).toBeUndefined();
      expect((await fs.getattr("/a.txt")).version).toBeUndefined(); // looked at again, unchanged
      folder.write("a.txt", "a longer text, saved by the editor");
      expect((await fs.getattr("/a.txt")).version).toBe(0);
      expect((await fs.getattr("/a.txt")).version).toBe(0); // and from then on
      // A file never looked at before it changed is not cached by the guest: nothing to work around.
      folder.write("new.txt", "one");
      folder.write("new.txt", "two, longer");
      expect((await fs.getattr("/new.txt")).version).toBeUndefined();
      // Removed and made again, it is another file.
      await fs.remove!("/a.txt", false);
      folder.write("a.txt", "again");
      expect((await fs.getattr("/a.txt")).version).toBeUndefined();

      const plain = unixFolder(new MemFolder({ "a.txt": "a" }, { move }).dir, { ...quiet, uncacheChanged: false });
      await plain.getattr("/a.txt");
      expect((await plain.getattr("/a.txt")).version).toBeUndefined();
    });

    it("after a resume, a file changed since the snapshot counts as changed outside", async () => {
      const folder = new MemFolder({ "a.txt": "x" }, { move });
      const saved = (await (await folder.dir.getFileHandle("a.txt")).getFile()).lastModified;
      // Saved a minute before the snapshot: the guest's copy of it is good.
      expect((await unixFolder(folder.dir, { ...quiet, cachedBefore: saved + 60_000 }).getattr("/a.txt")).version).toBeUndefined();
      // Saved a minute after it, or within the seconds around it that cannot be told apart.
      expect((await unixFolder(folder.dir, { ...quiet, cachedBefore: saved - 60_000 }).getattr("/a.txt")).version).toBe(0);
      expect((await unixFolder(folder.dir, { ...quiet, cachedBefore: saved + 2000 }).getattr("/a.txt")).version).toBe(0);
    });

    it("without metadata: chmod is forgotten, symlinks fail, nothing hidden is written", async () => {
      const folder = new MemFolder({ "a.txt": "a" }, { move });
      const fs = unixFolder(folder.dir, { ...quiet, metadata: false });
      await fs.setattr!("/a.txt", { mode: 0o755 });
      expect((await fs.getattr("/a.txt")).mode).toBe(0o644);
      expect(await code(fs.symlink!("/l", "a.txt"))).toBe("EPERM");
      await put(fs, "/y.txt", "y", 0o755);
      await fs.flush();
      expect(folder.list()).toEqual(["a.txt", "y.txt"]);
    });

    it("read-only: no change methods, no writes, but existing metadata is read", async () => {
      const folder = new MemFolder({ "a.txt": "a", [UNIX_META_FILE]: JSON.stringify({ version: 1, entries: { "a.txt": { mode: 0o755 }, l: { symlink: "a.txt" } } }) }, { move, readOnly: true });
      const fs = unixFolder(folder.dir, { ...quiet, readOnly: true });
      for (const method of ["create", "mkdir", "symlink", "remove", "rename", "setattr"] as const) expect(fs[method]).toBeUndefined();
      expect(await code(fs.open("/a.txt", RW))).toBe("EROFS");
      expect((await fs.getattr("/a.txt")).mode).toBe(0o755);
      expect(await fs.readlink!("/l")).toBe("a.txt");
      expect(await get(fs, "/a.txt")).toBe("a");
      await fs.flush();
      expect(folder.writes).toBe(0);
      expect(folder.list()).toEqual([UNIX_META_FILE, "a.txt"]);
    });

    it("ignores a metadata file that is not JSON, and inode numbers copied with a folder", async () => {
      const folder = new MemFolder({ "a.txt": "a", [UNIX_META_FILE]: "not json", "x/f": "1", "y/f": "2" }, { move });
      const same = JSON.stringify({ version: 1, entries: { f: { ino: 4242, mode: 0o600 } } });
      folder.write(`x/${UNIX_META_FILE}`, same);
      folder.write(`y/${UNIX_META_FILE}`, same); // as after `cp -r x y` outside Linux
      const fs = unixFolder(folder.dir, quiet);
      expect((await fs.getattr("/a.txt")).mode).toBe(0o644);
      const x = await fs.getattr("/x/f");
      const y = await fs.getattr("/y/f");
      expect([x.mode, y.mode]).toEqual([0o600, 0o600]);
      expect(x.ino).toBe(4242);
      expect(y.ino).not.toBe(4242);
    });
  });
}

describe("a file type the browser asks the user about", () => {
  // Chrome asks before a page saves a file of a type it holds to be dangerous. Answered "no" here.
  const pyc = (error: string, move = true) => new MemFolder({}, { move, ask: (name) => (name.endsWith(".pyc") ? error : undefined) });

  for (const error of ["AbortError", "SecurityError", "NotAllowedError"]) {
    it(`asks once for the kind, then refuses it without asking (${error})`, async () => {
      const folder = pyc(error);
      const refused: string[] = [];
      const fs = unixFolder(folder.dir, { ...quiet, onRefused: (kind) => refused.push(kind) });
      const a = await fs.create!("/a.pyc", 0o644);
      await a.write!(0, bytes("one"));
      expect(await code(a.close!())).toBe("EACCES");
      expect(folder.asked).toBe(1);
      expect(refused).toEqual(["pyc"]);
      // No second question: not for this file at a flush, and not for the next of its kind.
      await fs.flush();
      expect(await code(fs.create!("/b.PYC", 0o644))).toBe("EACCES");
      expect(folder.asked).toBe(1);
      // Other files are written as before.
      await put(fs, "/ok.py", "print(1)\n");
      expect(folder.read("ok.py")).toBe("print(1)\n");
    });
  }

  it("does not ask twice when a rename to the kind is refused, and keeps the source", async () => {
    for (const move of [true, false]) {
      const folder = pyc("AbortError", move);
      const fs = unixFolder(folder.dir, quiet);
      await put(fs, "/x.pyc.123", "bytecode");
      expect(await code(fs.rename!("/x.pyc.123", "/x.pyc"))).toBe("EACCES");
      expect(folder.asked).toBe(1);
      expect(await names(fs)).toEqual(["x.pyc.123"]);
      expect(await code(fs.rename!("/x.pyc.123", "/y.pyc"))).toBe("EACCES");
      expect(folder.asked).toBe(1);
    }
  });

  it("a write to an open file of a refused kind fails at once", async () => {
    const folder = pyc("AbortError");
    const fs = unixFolder(folder.dir, quiet);
    const a = await fs.create!("/a.pyc", 0o644);
    const b = await fs.create!("/b.pyc", 0o644);
    await a.write!(0, bytes("one"));
    await code(a.close!());
    expect(await code(b.write!(0, bytes("two")))).toBe("EACCES");
    await b.close!();
    expect(folder.asked).toBe(1);
  });
});
