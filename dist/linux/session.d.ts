import "@xterm/xterm/css/xterm.css";
import { type WorkerKernel } from "unkernel/web";
import { type FolderChange, type UnixFolder } from "../fs/unix-folder.js";
import type { VmHostListener } from "../vmhost/server.js";
import { type MachineSize } from "./release.js";
import type { SuspendStore } from "./suspend.js";
/**
 * Guest memory in MiB. The kernel never gives memory back while it runs, so
 * this is also the most the tab can lose to it. Debian's is the default: an
 * editor may ask for another (LinuxSessionOptions.size, release.ts).
 */
declare const MEMORY_MIB: {
    debian: number;
    base: number;
};
/** What booted: Debian, or the base system when Debian's image could not be had. */
export type LinuxSystem = keyof typeof MEMORY_MIB;
/**
 * The account the terminal runs as on Debian. Its uid is also the owner the
 * guest sees for the folder's files. The editor names it: a machine's disk
 * has the account it was first booted with, so the name must not change
 * under an editor's users.
 */
export interface LinuxUser {
    /** A plain account name: lower-case letters, digits, `_` and `-`, beginning with a letter. */
    name: string;
    uid: number;
}
/** Ends each file written into the guest. No file may have it as a line. */
export declare const TOOLS_EOF = "VMHOST_TOOLS_EOF";
/**
 * Puts `pbcopy`, `vmhost`, `shutdown` and the editor's notes for an agent in
 * the guest (run as root at every boot: it is small, and may have changed).
 * With no notes, any from an earlier boot are removed: they would describe
 * another editor, or an older one.
 */
export declare function toolsScript(agentNotes: string | null): string;
/** Each terminal is an xterm and a shell in the guest's memory. */
export declare const MAX_TERMINALS = 8;
/**
 * The user's own startup script, run once after each boot (not after a
 * resume: what ran then still runs). It is a file of the machine's disk, in
 * the user's home, never of the folder: a folder from someone else must not
 * be able to make Linux run something just by being opened. It runs as the
 * user, in the folder, with a login shell's environment, apart from any
 * terminal, and what it prints goes to a log beside it.
 * Exit 0: started. 3: there is none. 4: it is there and cannot be run.
 */
export declare const STARTUP_PATH = ".vmhost/startup";
export declare const STARTUP_LOG_PATH = ".vmhost/startup.log";
export interface LinuxSessionOptions {
    /** Where the folder is mounted in the guest. */
    mountAt: string;
    /** The guest changed the folder (after the change is in it). */
    onChange(change: FolderChange): void;
    /** The kernel stopped by itself (`poweroff`, or a trap). */
    onExit(kind: string): void;
    /**
     * Show the kernel's own log in the terminal: some 90 lines at boot, and
     * whatever it says later. Off, the kernel's lines go to the browser
     * console (at debug level), and only those that matter (a panic, an
     * out-of-memory kill, a segfault) are still shown, dimmed.
     */
    kernelLog?: boolean;
    /** The browser would not write a file of this kind into the folder, and Linux now refuses the kind itself (until it is restarted). */
    onRefused?(kind: string): void;
    /** Go on with the machine that was suspended in this folder, if there is one, instead of booting. */
    resume?: boolean;
    /** The terminals changed: one was added, closed, selected or renamed by its program. */
    onTerminals?(): void;
    /** A Wisp relay for the guest's TCP connections ("wss://host/"), or null for none. */
    relay?: string | null;
    /**
     * The site of the proxy for the Debian image and archive
     * ("https://files.example"), where it is not the page's own: a service of
     * its own, which lists this page's origin. Left out: the page's own site.
     */
    proxy?: string;
    /**
     * How large the machine is (release.ts: `machineSize`, its defaults and limits). Left out: the default.
     * The memory is what a boot has. A machine that is resumed has the memory it was suspended with, whatever
     * is asked now: the next boot has the new. The disk is made this large, or grown to it at a boot, with
     * what is on it kept, and never made smaller; a resume leaves it as it is.
     */
    size?: Partial<MachineSize>;
    /** The account the terminal runs as on Debian. */
    user: LinuxUser;
    /** Where this editor keeps a suspended machine. */
    suspended: SuspendStore;
    /**
     * The editor's notes for an agent in the machine (what its `vmhost` can
     * do), written to /etc/claude-code/CLAUDE.md at every boot. Null: none.
     */
    agentNotes: string | null;
    /** What console messages begin with ("myeditor: linux"). */
    label?: string;
}
export interface LinuxSession {
    readonly system: LinuxSystem;
    /** Why it is the base system and not Debian, when it is. */
    readonly fallback: string | null;
    /** Whether changes outside the folder are kept in this browser; if not, why. */
    readonly disk: {
        kept: true;
    } | {
        kept: false;
        why: string;
    };
    /** The memory this machine runs with, in MiB: what was asked for at its boot, or what it was suspended with. */
    readonly memoryMiB: number;
    /**
     * Whether it can be suspended: not with more memory than a browser passes in one piece
     * (MAX_SUSPENDABLE_MEMORY_MIB in release.ts). `suspend()` of one that cannot rejects, with the machine running on.
     */
    readonly suspendable: boolean;
    /** The Wisp relay the guest's connections go through, if any. */
    readonly relay: string | null;
    /** The account the terminal runs as. */
    readonly user: string;
    /** How long the kernel took to boot, in ms. */
    readonly bootMs: number;
    /**
     * An HTTP request to a server inside Linux, on its own localhost
     * ("http://localhost:8000/"). Not over any network. For the preview.
     */
    fetch(url: string, init?: RequestInit): Promise<Response>;
    /**
     * A stream of bytes to a server inside Linux, on its own localhost at
     * `port`. Rejects if nothing listens there. For the preview's WebSockets.
     */
    connect(port: number): Promise<{
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
        close(): Promise<void>;
    }>;
    /**
     * Accepts connections that programs in Linux make to this port of their
     * host (the machine's own channel, not a network). For vmhost. Null if
     * this machine has no such channel.
     */
    listen(port: number): VmHostListener | null;
    /** This is a suspended machine going on, not a fresh boot. */
    readonly resumed: boolean;
    /**
     * Saves the machine as it is and stops it: its memory, what runs in it and
     * its terminals, to go on later with `resume` (also after a reload). Its
     * network connections are not kept. Rejects, with the machine running on,
     * if it could not be saved (no room in the browser's storage).
     */
    suspend(): Promise<void>;
    /** Whether anything was typed into a terminal since Linux started. */
    readonly used: boolean;
    /** Fits the terminal to its element and tells the guest. */
    fit(): void;
    focus(): void;
    /** Writes the guest's buffered files and metadata to the folder now. */
    flush(): Promise<void>;
    /**
     * The machine's disk as it is now: everything it wrote over its system image, as the kernel's sparse image
     * in parts (not compressed; Blobs, so that a large one stays out of memory). The machine writes out what
     * it holds first and goes on running. It is the whole disk: the user's home with whatever is in it, keys
     * and histories included, so an editor that gives it out says so, and can protect it (disk-file.ts).
     * Rejects if the machine keeps no disk.
     */
    exportDisk(): Promise<{
        size: number;
        blocks: number;
        parts: BlobPart[];
    }>;
    /** Flushes, stops the kernel and removes the terminal. */
    stop(): Promise<void>;
    /**
     * The terminals, in tab order. `active` is the one that was selected or typed into last: the ones below this
     * act on it. `apart` is one that was taken out of the tabs (`undockTerminal`). `shown` is one that can be
     * seen: every one that is apart, and of the others the one tab that is selected.
     */
    terminals(): {
        id: number;
        title: string;
        active: boolean;
        apart: boolean;
        shown: boolean;
    }[];
    /** Opens another terminal with a shell of its own, and selects it. */
    addTerminal(): Promise<number>;
    /** Makes a terminal the active one, with the keyboard. One of the tabs is shown in place of the tab that was. */
    selectTerminal(id: number): void;
    /**
     * Takes a terminal out of the tabs and puts it into `into`, an element of the editor's in this same page:
     * a window of the editor's own making, say. There it stays shown whichever tab is selected, is fitted to
     * that element whenever its size changes, and is the active one when it is typed into. Another of the tabs
     * is shown in its place, if there is one. A terminal that is out already is moved. When Linux stops or is
     * suspended it is removed like any other: after a resume every terminal is among the tabs again.
     *
     * `into` may be in another window of the same site, one the editor opened. A terminal cannot follow into
     * another window's page, so one is made anew there for the same shell and filled with what was written to
     * the first (the last of it, within a bound): what was selected, and what scrolled out of that bound, is
     * not kept. That page needs the terminal's styles: the editor copies its style sheets there. When such a
     * window is closed its page is gone with all that is in it, so the editor docks the terminal before that
     * (at that window's `pagehide`), or moves it elsewhere.
     */
    undockTerminal(id: number, into: HTMLElement): void;
    /** Puts a terminal that was taken out back among the tabs, and selects it. */
    dockTerminal(id: number): void;
    /**
     * Makes `into` the place of the tabs, in place of the element Linux was started in: the terminals that
     * are tabs are moved there, and a terminal opened later is made there. It may be in another window of the
     * same site, as for `undockTerminal`, and with the same care when that window is closed: the editor moves
     * the tabs back, or elsewhere, first. Terminals that are apart stay where they are.
     */
    moveTabs(into: HTMLElement): void;
    /** Ends the terminal's shell and removes it. The last one cannot be closed. */
    closeTerminal(id: number): void;
    /** What the terminal shows now, scrollback included (for tests). */
    screen(): string;
    /** The text selected in the terminal, or "". */
    selection(): string;
    /** Copies the selection to the clipboard. False if nothing is selected or the browser refused. */
    copy(): Promise<boolean>;
    /** Pastes the clipboard into the terminal. The browser may ask the user first. False if it refused. */
    paste(): Promise<boolean>;
    selectAll(): void;
    /** Types into the terminal's shell, as the keyboard does (for tests). */
    type(text: string): void;
    /** Runs a shell line as the terminal's user, in the folder (for tests and the console). */
    run(line: string): Promise<{
        out: string;
        err: string;
        code: number | null;
    }>;
    readonly vm: WorkerKernel;
    readonly folder: UnixFolder;
}
/** Boots Linux, mounts `dir` and shows a shell in `el`. Rejects (after cleaning up) if any of that fails. */
export declare function startLinux(el: HTMLElement, dir: FileSystemDirectoryHandle, opts: LinuxSessionOptions): Promise<LinuxSession>;
export {};
