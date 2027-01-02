// A page that is not an editor, to show what an editor has to do to have Linux,
// and for the headless check to drive (window.__demo). It draws its own small
// interface: the package gives it no panel. Its folder is one of the browser's
// own storage, so that nothing has to be picked.
import type { FolderChange } from "../src/fs/unix-folder";
import { isHiddenName } from "../src/fs/hidden-names";
import type { LinuxSession } from "../src/linux/session";
import { suspendStore, type KeyValueStore } from "../src/linux/suspend";
import { DiskFileError, readDiskFile, wholeBody, whyNotHere, writeDiskFile } from "../src/linux/disk-file";
import { DISK_FITS } from "../src/linux/release";
import { PreviewHost } from "../src/preview/host";
import { VMHOST_PORT, type VmHostActions } from "../src/vmhost/protocol";
import { serveVmHost } from "../src/vmhost/server";
import notes from "../notes/neutral.md?raw";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($("status").textContent = text);

// The editor's names. An editor never changes these once it has users.
const USER = { name: "demo", uid: 1001 };
const MOUNT = "/work";
const FOLDER = "demo-folder";

/** A key and value store that can hold a folder's handle: IndexedDB. */
const store: KeyValueStore = (() => {
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open("editor-vmhost-demo", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      void db.then((d) => {
        const req = fn(d.transaction("kv", mode).objectStore("kv"));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }, reject);
    });
  return {
    get: <T>(key: string) => run("readonly", (s) => s.get(key) as IDBRequest<T | undefined>),
    set: async (key, value) => void (await run("readwrite", (s) => s.put(value, key))),
    del: async (key) => void (await run("readwrite", (s) => s.delete(key))),
  };
})();
let diskFile: Uint8Array<ArrayBuffer> | null = null;
/** What the next start asks for (the check sets it). */
let machineSizeAsked: { memoryMiB?: number; diskBytes?: number } | undefined;
const suspended = suspendStore({ store, key: "suspended", dir: "demo-suspended" });

let folder: FileSystemDirectoryHandle | null = null;
let session: LinuxSession | null = null;
let stopVmHost = () => {};
let preview: PreviewHost | null = null;
const changes: FolderChange[] = [];
const said: string[] = [];

async function openFolder(): Promise<FileSystemDirectoryHandle> {
  folder ??= await (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });
  return folder;
}

/** The folder's files, as an editor would list them: without the names the folder layer hides. */
async function list(): Promise<string[]> {
  const names: string[] = [];
  for await (const name of (await openFolder()).keys()) if (!isHiddenName(name)) names.push(name);
  names.sort();
  $("list").replaceChildren(...names.map((n) => Object.assign(document.createElement("li"), { textContent: n })));
  return names;
}

/** What a program in the machine may ask of this page: the package's fixed list, each as little as it can be. */
const actions: Partial<VmHostActions> = {
  open: async (path) => {
    const name = path.startsWith(`${MOUNT}/`) ? path.slice(MOUNT.length + 1) : "";
    if (!name || !(await list()).includes(name)) throw new Error("no such file in the folder");
    said.push(`open ${name}`);
    $("said").textContent = said.join("\n");
    return [`opened ${name}`];
  },
  toast: async (text) => {
    said.push(`Linux: ${text}`);
    $("said").textContent = said.join("\n"); // as text, never as HTML
    return [];
  },
  preview: async (port, path) => {
    showPreview(port, path);
    return [`showing http://localhost:${port}${path}`];
  },
  status: async () => [`folder: ${FOLDER}`, `mounted: ${MOUNT}`, `files: ${(await list()).length}`],
};

/** What the demo's server says of its sites: the proxy's, and the preview's with the demo's own page there. */
interface Sites {
  proxy: string;
  preview: { origin: string; bridge: string };
}
const sites = async () => (await (await fetch("/demo/config.json")).json()) as Sites;

/**
 * The frame of the preview. The demo's preview has a service worker and a
 * page of its own (demo/preview/), so the frame is the demo's too, and the
 * package is given it. It is on another origin, so scripts and that
 * origin's storage are safe to allow; it may not navigate this page away.
 */
function previewFrame(at: Sites["preview"]): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.title = "Preview of a server in Linux";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads");
  frame.referrerPolicy = "no-referrer";
  frame.src = new URL(at.bridge, at.origin).href;
  return frame;
}

function showPreview(port: number, path = "/"): void {
  if (!preview) throw new Error("no preview origin");
  if (!preview.frame.isConnected) $("preview").append(preview.frame);
  preview.navigate(port, path);
}

/** The other windows this page opened for terminals, by name. */
const others = new Map<string, Window>();

/**
 * Another window of this site for terminals to be put into: blank, with this page's style sheets (the
 * terminal's are among them) and one element that fills it. Closed by the user, it calls `gone` while its page
 * is still there, so that what is in it can be taken back first.
 */
function otherWindow(name: string, gone: () => void): HTMLElement {
  const win = window.open("", name, "popup,width=640,height=320");
  if (!win) throw new Error("the browser did not open a window");
  others.set(name, win);
  win.document.title = name;
  for (const sheet of document.querySelectorAll("style, link[rel=stylesheet]")) win.document.head.append(win.document.importNode(sheet, true));
  const fill = win.document.createElement("style");
  fill.textContent = "html, body { margin: 0; height: 100%; background: #000; } #place { position: fixed; inset: 0; } #place .linux-tab-term { height: 100%; }";
  win.document.head.append(fill);
  const place = Object.assign(win.document.createElement("div"), { id: "place" });
  win.document.body.append(place);
  win.addEventListener("pagehide", () => {
    if (others.get(name) !== win) return;
    others.delete(name);
    gone();
  });
  return place;
}
function closeOther(name: string): void {
  const win = others.get(name);
  others.delete(name);
  win?.close();
}

async function start(): Promise<void> {
  if (session) return;
  status("starting…");
  const dir = await openFolder();
  const at = await sites();
  // The kernel and the terminal are loaded here, when Linux is asked for, and not with the page.
  const { startLinux } = await import("../src/linux/session");
  session = await startLinux($("terminal"), dir, {
    mountAt: MOUNT,
    user: USER,
    suspended,
    size: machineSizeAsked,
    agentNotes: notes,
    label: "demo: linux",
    // The proxy is a site of its own here, as for an editor that has no server to put it on.
    proxy: at.proxy,
    resume: true,
    relay: null,
    onChange: (change) => {
      changes.push(change);
      void list();
    },
    onExit: () => {
      session = null;
      status("Linux ended");
    },
  });
  const listener = session.listen(VMHOST_PORT);
  if (listener) stopVmHost = serveVmHost(listener, actions);
  preview ??= new PreviewHost({ origin: at.preview.origin, frame: previewFrame(at.preview), fetch: () => (session ? (url, init) => session!.fetch(url, init) : null), connect: () => (session ? (port) => session!.connect(port) : null) });
  for (const id of ["suspend", "stop", "show"]) $<HTMLButtonElement>(id).disabled = false;
  status(`${session.system} · ${session.resumed ? "resumed" : `booted in ${Math.round(session.bootMs)} ms`} · user ${session.user}`);
}

async function stop(): Promise<void> {
  stopVmHost();
  stopVmHost = () => {};
  const s = session;
  session = null;
  await s?.stop();
  for (const id of ["suspend", "stop", "show"]) $<HTMLButtonElement>(id).disabled = true;
  status("stopped");
}

async function suspend(): Promise<void> {
  const s = session;
  if (!s) return;
  status("suspending…");
  stopVmHost();
  stopVmHost = () => {};
  await s.suspend();
  session = null;
  for (const id of ["suspend", "stop", "show"]) $<HTMLButtonElement>(id).disabled = true;
  status("suspended");
}

$("start").addEventListener("click", () => void start().catch((e) => status(`could not start: ${(e as Error).message}`)));
$("stop").addEventListener("click", () => void stop());
$("suspend").addEventListener("click", () => void suspend().catch((e) => status(`could not suspend: ${(e as Error).message}`)));
$("show").addEventListener("click", () => showPreview(Number($<HTMLInputElement>("port").value)));
void list();

// For the headless check.
Object.assign(window, {
  __demo: {
    start, stop, suspend, list, showPreview,
    // The machine's disk as a file (kept in the page, for the check), protected with a passphrase or not.
    exportDisk: async (passphrase?: string) => {
      const disk = await session!.exportDisk();
      const file = await writeDiskFile({ fits: DISK_FITS, size: disk.size, blocks: disk.blocks, note: "the demo's" }, new Blob(disk.parts).stream().pipeThrough(new CompressionStream("gzip")), passphrase);
      diskFile = new Uint8Array(await new Response(file).arrayBuffer());
      return { bytes: diskFile.length, blocks: disk.blocks, size: disk.size };
    },
    diskFile: () => diskFile,
    setSize: (size: typeof machineSizeAsked): void => void (machineSizeAsked = size),
    setDiskFile: (bytes: Uint8Array<ArrayBuffer>): void => void (diskFile = bytes),
    // The machine's disk replaced with that file's, with Linux stopped; what went wrong is told by its kind.
    importDisk: async (passphrase?: string, here: { kernel: string; system: string } = DISK_FITS) => {
      await stop();
      try {
        const opened = await readDiskFile(new Blob([diskFile!]).stream());
        const why = whyNotHere(opened.info, here);
        if (why) {
          opened.cancel();
          return { refused: why };
        }
        const image = await wholeBody(await opened.body(passphrase));
        // The disk's worker is the package's, started by the page: same origin, a module.
        const worker = new Worker(new URL("../src/linux/disk-worker.ts", import.meta.url), { type: "module" });
        try {
          return { replaced: await suspended.replaceDisk(worker, image, opened.info.size) };
        } finally {
          worker.terminate();
        }
      } catch (err) {
        return { failed: err instanceof DiskFileError ? err.problem : (err as Error).message, touched: (err as { touched?: boolean }).touched ?? false };
      }
    },
    // A terminal out of the tabs, in a box of the page's own, and back among them.
    undock: (id: number) => session?.undockTerminal(id, $("apart")),
    dock: (id: number) => {
      session?.dockTerminal(id);
      closeOther(`terminal-${id}`);
    },
    // A terminal in a window of the browser's, and all the tabs in one: closed, what was in it comes back here.
    toWindow: (id: number) => session?.undockTerminal(id, otherWindow(`terminal-${id}`, () => session?.dockTerminal(id))),
    tabsToWindow: () => session?.moveTabs(otherWindow("tabs", () => session?.moveTabs($("terminal")))),
    tabsBack: () => {
      session?.moveTabs($("terminal"));
      closeOther("tabs");
    },
    closeWindows: () => {
      for (const name of [...others.keys()]) closeOther(name);
    },
    session: () => session,
    changes: () => changes,
    said: () => said,
    preview: () => preview,
    write: async (name: string, text: string) => {
      const w = await (await (await openFolder()).getFileHandle(name, { create: true })).createWritable();
      await w.write(text);
      await w.close();
      await list();
    },
    read: async (name: string) => (await (await (await openFolder()).getFileHandle(name)).getFile()).text(),
    rawNames: async () => { const out: string[] = []; for await (const n of (await openFolder()).keys()) out.push(n); return out.sort(); },
    reset: async () => { await stop(); await suspended.resetDisk(); await (await navigator.storage.getDirectory()).removeEntry(FOLDER, { recursive: true }).catch(() => {}); folder = null; },
  },
});
