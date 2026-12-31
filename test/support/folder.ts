/**
 * A folder in memory behind the File System Access API, for the Linux
 * panel's adapter (src/client/fs/unix-folder.ts). Unlike Disk (disk.ts) it
 * has real directories and copies the behaviours of Chrome that the adapter
 * depends on:
 * - errors are DOMExceptions with the browser's names;
 * - a writable stream writes to "name.crswap" beside the file and replaces
 *   the file at close();
 * - a File is a snapshot: reading it after the file changed fails with
 *   NotReadableError;
 * - move() is there only with { move: true } (local folders may lack it).
 */
type FileNode = { kind: "file"; data: Uint8Array<ArrayBuffer>; mtime: number };
type DirNode = { kind: "dir"; children: Map<string, FileNode | DirNode> };

const dom = (name: string, message = name) => new DOMException(message, name);
const badName = (name: unknown) => typeof name !== "string" || !name || name === "." || name === ".." || /[/\\\0]/.test(name);
const toBytes = (data: string | Uint8Array) => (typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data));

export class MemFolder {
  private readonly root: DirNode = { kind: "dir", children: new Map() };
  /** Milliseconds, and later for every write, as a disk's clock is. */
  private clock = Date.now();
  /** How often a file's content was replaced through a writable stream. */
  writes = 0;
  /** How often the browser "asked the user" about a file (opts.ask named an error for it). */
  asked = 0;
  /** As Chrome does for a file type it holds to be dangerous: asks, and the answer is no. */
  private ask(name: string): void {
    const error = this.opts.ask?.(name);
    if (!error) return;
    this.asked++;
    throw dom(error, `the user did not allow ${name}`);
  }

  constructor(
    files: Record<string, string | Uint8Array> = {},
    private readonly opts: { move?: boolean; readOnly?: boolean; ask?: (name: string) => string | undefined } = {},
  ) {
    for (const [path, data] of Object.entries(files)) this.write(path, data);
  }

  // ---- what a test does to the folder "from outside" ---------------------------

  write(path: string, data: string | Uint8Array): void {
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop()!;
    let dir = this.root;
    for (const p of parts) {
      let next = dir.children.get(p);
      if (!next) dir.children.set(p, (next = { kind: "dir", children: new Map() }));
      if (next.kind !== "dir") throw new Error(`${p} is a file`);
      dir = next;
    }
    dir.children.set(name, { kind: "file", data: toBytes(data), mtime: ++this.clock });
  }

  mkdir(path: string): void {
    this.write(`${path}/.keep`, "");
    this.remove(`${path}/.keep`);
  }

  bytes(path: string): Uint8Array<ArrayBuffer> | undefined {
    const node = this.node(path.split("/").filter(Boolean));
    return node?.kind === "file" ? node.data : undefined;
  }

  read(path: string): string | undefined {
    const data = this.bytes(path);
    return data && new TextDecoder().decode(data);
  }

  exists(path: string): boolean {
    return !!this.node(path.split("/").filter(Boolean));
  }

  /** The names in a directory, sorted, hidden ones included. */
  list(path = ""): string[] {
    const node = this.node(path.split("/").filter(Boolean));
    return node?.kind === "dir" ? [...node.children.keys()].sort() : [];
  }

  remove(path: string): void {
    const parts = path.split("/").filter(Boolean);
    const name = parts.pop()!;
    const dir = this.node(parts);
    if (dir?.kind === "dir") dir.children.delete(name);
  }

  get dir(): FileSystemDirectoryHandle {
    return this.directory([]);
  }

  // ---- the handles ---------------------------------------------------------------

  private node(parts: string[]): FileNode | DirNode | undefined {
    let at: FileNode | DirNode | undefined = this.root;
    for (const p of parts) {
      if (at?.kind !== "dir") return undefined;
      at = at.children.get(p);
    }
    return at;
  }

  private dirNode(parts: string[]): DirNode {
    const node = this.node(parts);
    if (node?.kind !== "dir") throw dom("NotFoundError");
    return node;
  }

  private canWrite(): void {
    if (this.opts.readOnly) throw dom("NotAllowedError", "read-only handle");
  }

  private directory(parts: string[]): FileSystemDirectoryHandle {
    const self = this;
    const entries = async function* (): AsyncGenerator<[string, FileSystemHandle]> {
      for (const [name, node] of [...self.dirNode(parts).children]) {
        yield [name, node.kind === "dir" ? self.directory([...parts, name]) : self.file([...parts, name])];
      }
    };
    return {
      kind: "directory",
      name: parts.at(-1) ?? "folder",
      /** Not in the browser: where a move() to this directory goes. */
      parts,
      async getFileHandle(name: string, { create = false } = {}) {
        if (badName(name)) throw new TypeError("Name is not allowed.");
        const dir = self.dirNode(parts);
        const node = dir.children.get(name);
        if (node?.kind === "dir") throw dom("TypeMismatchError");
        if (!node) {
          if (!create) throw dom("NotFoundError");
          self.canWrite();
          dir.children.set(name, { kind: "file", data: new Uint8Array(0), mtime: ++self.clock });
        }
        return self.file([...parts, name]);
      },
      async getDirectoryHandle(name: string, { create = false } = {}) {
        if (badName(name)) throw new TypeError("Name is not allowed.");
        const dir = self.dirNode(parts);
        const node = dir.children.get(name);
        if (node?.kind === "file") throw dom("TypeMismatchError");
        if (!node) {
          if (!create) throw dom("NotFoundError");
          self.canWrite();
          dir.children.set(name, { kind: "dir", children: new Map() });
        }
        return self.directory([...parts, name]);
      },
      async removeEntry(name: string, { recursive = false } = {}) {
        if (badName(name)) throw new TypeError("Name is not allowed.");
        self.canWrite();
        const dir = self.dirNode(parts);
        const node = dir.children.get(name);
        if (!node) throw dom("NotFoundError");
        if (node.kind === "dir" && node.children.size && !recursive) throw dom("InvalidModificationError");
        dir.children.delete(name);
      },
      entries,
      async *keys() {
        for await (const [name] of entries()) yield name;
      },
      async *values() {
        for await (const [, handle] of entries()) yield handle;
      },
      async isSameEntry() {
        return false;
      },
      queryPermission: async () => "granted",
      requestPermission: async () => "granted",
    } as unknown as FileSystemDirectoryHandle;
  }

  private file(parts: string[]): FileSystemFileHandle {
    const self = this;
    let at = parts;
    const fileNode = () => {
      const node = self.node(at);
      if (node?.kind !== "file") throw dom("NotFoundError");
      return node;
    };
    const blob = (snapshot: FileNode, mtime: number, start: number, end: number) => {
      const from = Math.min(start, snapshot.data.length);
      const to = Math.max(from, Math.min(end, snapshot.data.length));
      const read = async () => {
        const now = self.node(at);
        if (now !== snapshot || snapshot.mtime !== mtime) throw dom("NotReadableError", "the file changed since it was read");
        return snapshot.data.slice(from, to).buffer;
      };
      return {
        name: at.at(-1),
        size: to - from,
        lastModified: mtime,
        slice: (a = 0, b = to - from) => blob(snapshot, mtime, from + a, from + b),
        arrayBuffer: read,
        text: async () => new TextDecoder().decode(await read()),
      };
    };
    const handle = {
      kind: "file",
      get name() {
        return at.at(-1)!;
      },
      async getFile() {
        const node = fileNode();
        return blob(node, node.mtime, 0, node.data.length);
      },
      async createWritable({ keepExistingData = false } = {}) {
        self.canWrite();
        self.ask(at.at(-1)!);
        const target = fileNode();
        const dir = self.dirNode(at.slice(0, -1));
        const swapName = `${at.at(-1)}.crswap`;
        let data = keepExistingData ? target.data.slice() : new Uint8Array(0);
        let pos = 0;
        let done = false;
        dir.children.set(swapName, { kind: "file", data, mtime: ++self.clock });
        const put = async (chunk: unknown) => {
          const bytes =
            typeof chunk === "string"
              ? new TextEncoder().encode(chunk)
              : chunk instanceof Uint8Array
                ? chunk
                : new Uint8Array(await (chunk as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer());
          if (pos + bytes.length > data.length) {
            const grown = new Uint8Array(pos + bytes.length);
            grown.set(data);
            data = grown;
          }
          data.set(bytes, pos);
          pos += bytes.length;
        };
        return {
          async write(chunk: unknown) {
            if (done) throw new TypeError("closed");
            await put(chunk);
          },
          async close() {
            if (done) throw new TypeError("closed");
            done = true;
            const parent = self.dirNode(at.slice(0, -1));
            parent.children.delete(swapName);
            parent.children.set(at.at(-1)!, { kind: "file", data, mtime: ++self.clock });
            self.writes++;
          },
          async abort() {
            if (done) return;
            done = true;
            self.node(at.slice(0, -1)) && self.dirNode(at.slice(0, -1)).children.delete(swapName);
          },
        };
      },
    } as Record<string, unknown>;
    if (this.opts.move) {
      handle.move = async (a: string | FileSystemDirectoryHandle, b?: string) => {
        const node = fileNode();
        const toParts = typeof a === "string" ? [...at.slice(0, -1), a] : [...(a as unknown as { parts: string[] }).parts, b ?? at.at(-1)!];
        self.ask(toParts.at(-1)!);
        self.dirNode(at.slice(0, -1)).children.delete(at.at(-1)!);
        self.dirNode(toParts.slice(0, -1)).children.set(toParts.at(-1)!, node);
        at = toParts;
      };
    }
    return handle as unknown as FileSystemFileHandle;
  }
}
