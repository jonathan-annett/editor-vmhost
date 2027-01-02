// One run of Linux in the page: the kernel (unkernel, a Linux kernel compiled
// to WebAssembly), a terminal, and the open folder mounted in it. Everything
// heavy is imported here and nowhere else, so the kernel (13 MB), xterm and
// their styles are downloaded only when the panel first opens (panel.ts
// imports this module on demand).
//
// What boots, and what it has:
// - Debian, from an image that this site serves through its proxy
//   (src/worker/linux-proxy.ts), read lazily by range, so a boot fetches a few
//   megabytes of its 78. If the image cannot be had, the small base system
//   that ships inside the unkernel package boots instead (busybox, as root,
//   with none of the rest of this list) and the panel says so.
// - A disk of its own, kept in this browser (the origin private file
//   system): what is installed or changed outside the folder is still there
//   next time, whichever folder is open then. If the browser refuses it, or
//   another tab holds it, Linux runs without, and the panel says so.
// - A network that reaches Debian's package archive through the proxy:
//   apt's plain-HTTP requests are answered by this page's fetch()
//   (unkernel's fetch routes). Nothing else, unless the user named a Wisp
//   relay: then every other TCP connection of the guest goes through it,
//   and what it may reach is the relay's business.
// - The user the editor names (made at first boot), not root. It may
//   write in the folder and in its home; anything else takes `sudo`, which
//   asks no password. That is a guard against slips, not a wall.
// - The terminal is that user's login shell, started in the folder. The
//   kernel's console is not shown (see kernelLog).
// One CPU, in a Web Worker, so a busy guest does not hold up typing in the
// editor. The folder is still served from the page's thread.
import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { ConsoleRouter, createKernel, decodeSnapshot, encodeSnapshot } from "unkernel/web";
import { unixFolder } from "../fs/unix-folder.js";
import { clipboardKey, osc52Text, PBCOPY_PATH, PBCOPY_SCRIPT } from "./clipboard.js";
import { VMHOST_PATH, vmhostScript } from "../vmhost/guest.js";
import { DEBIAN_IMAGE_PATH, DEBIAN_ROUTES, MACHINE_DEFAULT, MAX_SUSPENDABLE_MEMORY_MIB, UNKERNEL_RELEASE, machineSize, proxySite } from "./release.js";
/**
 * Guest memory in MiB. The kernel never gives memory back while it runs, so
 * this is also the most the tab can lose to it. Debian's is the default: an
 * editor may ask for another (LinuxSessionOptions.size, release.ts).
 */
const MEMORY_MIB = { debian: MACHINE_DEFAULT.memoryMiB, base: 256 };
function checkedUser(user) {
    if (!/^[a-z][a-z0-9_-]{0,30}$/.test(user.name) || !Number.isInteger(user.uid) || user.uid < 1000 || user.uid > 59999)
        throw new Error("not a name and number for an account of Linux");
    return user;
}
/** Makes that account if the system does not have it yet (run as root; with the disk, once). */
const provision = (user) => `id ${user.name} >/dev/null 2>&1 || {
  useradd -m -u ${user.uid} -U -G sudo -s /bin/bash -c ${user.name} ${user.name} &&
  printf '${user.name} ALL=(ALL:ALL) NOPASSWD: ALL\\n' > /etc/sudoers.d/${user.name} &&
  chmod 0440 /etc/sudoers.d/${user.name}
}`;
/** What console messages begin with. The editor's, once a session starts. */
let label = "linux";
/**
 * `shutdown`, which the image lacks (it has halt, poweroff and reboot). Without
 * it, the shell's "command not found" help installs an init system's package to
 * get one, which then cannot signal an init that is not there.
 */
const SHUTDOWN_PATH = "/usr/local/bin/shutdown";
const SHUTDOWN_SCRIPT = `#!/bin/sh
# Put by the editor that hosts this machine. Turns it off, whatever time is asked for: there
# is nobody else on it to warn. "shutdown -r" starts it again.
case " $* " in
  *" -r "*|*" --reboot "*) exec reboot ;;
  *" -c "*) echo "shutdown: nothing is scheduled" >&2; exit 1 ;;
  *) exec poweroff ;;
esac
`;
/**
 * Where Claude Code looks for a machine's own instructions, before the
 * user's (~/.claude/CLAUDE.md) and a project's. The session writes the
 * editor's notes there at every boot, so that they say what this editor's
 * vmhost can do, and never touches the user's own file.
 */
const AGENT_NOTES_PATH = "/etc/claude-code/CLAUDE.md";
/** Ends each file written into the guest. No file may have it as a line. */
export const TOOLS_EOF = "VMHOST_TOOLS_EOF";
/**
 * Puts `pbcopy`, `vmhost`, `shutdown` and the editor's notes for an agent in
 * the guest (run as root at every boot: it is small, and may have changed).
 * With no notes, any from an earlier boot are removed: they would describe
 * another editor, or an older one.
 */
export function toolsScript(agentNotes) {
    const files = [
        [PBCOPY_PATH, PBCOPY_SCRIPT],
        [VMHOST_PATH, vmhostScript("kwbox vsock connect")],
        [SHUTDOWN_PATH, SHUTDOWN_SCRIPT],
    ];
    const write = (path, text) => {
        if (text.split("\n").includes(TOOLS_EOF))
            throw new Error(`${path} has the line that ends it`);
        return `cat > ${path} <<'${TOOLS_EOF}'\n${text.endsWith("\n") ? text : `${text}\n`}${TOOLS_EOF}`;
    };
    const lines = files.map(([path, text]) => write(path, text));
    lines.push(`chmod 0755 ${files.map(([path]) => path).join(" ")}`);
    if (agentNotes === null)
        lines.push(`rm -f ${AGENT_NOTES_PATH}`);
    else
        lines.push(`mkdir -p ${AGENT_NOTES_PATH.slice(0, AGENT_NOTES_PATH.lastIndexOf("/"))}`, write(AGENT_NOTES_PATH, agentNotes), `chmod 0644 ${AGENT_NOTES_PATH}`);
    return lines.join("\n");
}
/** Each terminal is an xterm and a shell in the guest's memory. */
export const MAX_TERMINALS = 8;
/**
 * The user's own startup script, run once after each boot (not after a
 * resume: what ran then still runs). It is a file of the machine's disk, in
 * the user's home, never of the folder: a folder from someone else must not
 * be able to make Linux run something just by being opened. It runs as the
 * user, in the folder, with a login shell's environment, apart from any
 * terminal, and what it prints goes to a log beside it.
 * Exit 0: started. 3: there is none. 4: it is there and cannot be run.
 */
export const STARTUP_PATH = ".vmhost/startup";
export const STARTUP_LOG_PATH = ".vmhost/startup.log";
const STARTUP = `# The home is asked of the system: a command run from outside has no login's environment.
HOME=$(getent passwd "$(id -un)" | cut -d: -f6)
[ -n "$HOME" ] || exit 3
export HOME
f="$HOME/${STARTUP_PATH}"
log="$HOME/${STARTUP_LOG_PATH}"
[ -f "$f" ] || exit 3
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ ! -x "$f" ]; then
  echo "--- $now vmhost: $f is not run, because it is not executable (chmod +x $f)" > "$log"
  exit 4
fi
echo "--- $now vmhost: running $f in $PWD" > "$log"
setsid bash -lc 'exec "$0"' "$f" >> "$log" 2>&1 < /dev/null &
exit 0`;
/** How long stopping waits for the machine to write its disks out. */
const STOP_SYNC_MS = 10_000;
/** A shell that ends sooner than this after it started is not started again. */
const SHELL_MIN_MS = 2000;
/** The machine's own disk among the kernel's disks (the system image is not one of them). */
const DATA_DISK = 0;
/** What the SDK reports about its devices (the disk made or opened, hosts the network cannot reach): not errors. */
const log = (message) => console.debug(`${label}: ${message}`);
/** What Debian boots with: its image, its disk and its network. */
function debianOptions(relay, proxy, memoryMiB, diskBytes) {
    return {
        worker: true,
        log,
        // The worker fetches the image itself, so it needs whole addresses.
        distro: new URL(DEBIAN_IMAGE_PATH, proxy).href,
        memoryMiB,
        // The origin private file system only opens in a worker. Optional: if it cannot be had, boot without (vm.skippedDisks).
        // A size makes a new disk that large and grows a smaller one to it (never shrinks one); none leaves it as it is.
        disks: [{ kind: "data", template: "bundled", backend: "opfs", optional: true, ...(diskBytes !== null && { size: diskBytes }) }], // DATA_DISK is its place here
        // The routed hosts are answered by fetch(); the rest goes to the relay, or nowhere without one.
        net: {
            kind: "net",
            backend: {
                kind: "wisp",
                servers: relay ? [relay] : [],
                routes: Object.fromEntries(Object.entries(DEBIAN_ROUTES).map(([host, path]) => [host, new URL(path, proxy).href])),
            },
        },
    };
}
const baseOptions = () => ({ worker: true, log, memoryMiB: MEMORY_MIB.base });
/** Debian with its disk and network, else the base system. */
async function boot(relay, proxy, size) {
    try {
        return { vm: await createKernel(debianOptions(relay, proxy, size.memoryMiB, size.diskBytes)), system: "debian", fallback: null };
    }
    catch (err) {
        console.warn(`${label}: Debian could not be started, starting the base system`, err);
        return { vm: await createKernel(baseOptions()), system: "base", fallback: err.message };
    }
}
/**
 * The suspended machine, going on where it stopped: the same system, disk
 * and network, and `folder` served again where it was mounted. Rejects if
 * anything is not as the snapshot needs it (the disk written since, for one).
 */
async function resume(info, bytes, mountAt, folder, proxy) {
    // With the memory it had (a snapshot is of that memory), and its disk as it is: it is grown only at a boot.
    const options = info.system === "debian" ? debianOptions(info.relay, proxy, info.memoryMiB ?? MACHINE_DEFAULT.memoryMiB, null) : baseOptions();
    const vm = await createKernel({ ...options, restore: decodeSnapshot(bytes), mounts: { [mountAt]: folder } });
    return { vm, system: info.system, fallback: null };
}
/** How much of what was written to a terminal is kept, to fill one made anew in another window's page. */
const KEPT_CHARS = 1 << 20;
/** The window an element is in: not always this one. */
const windowOf = (element) => (element.ownerDocument.defaultView ?? window);
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** Boots Linux, mounts `dir` and shows a shell in `el`. Rejects (after cleaning up) if any of that fails. */
export async function startLinux(el, dir, opts) {
    const account = checkedUser(opts.user);
    const size = machineSize(opts.size);
    const proxy = proxySite(opts.proxy, location.href);
    label = opts.label ?? "linux";
    let vm;
    let stopped = false;
    let suspending = false;
    const kernelBacklog = [];
    let folder;
    let stopListening = () => { };
    const tabs = [];
    /** The terminal that was selected or typed into last. */
    let active;
    /** Of the terminals among the tabs, the one that is shown. */
    let docked;
    let nextId = 1;
    /** Something was typed into a terminal: there may be work in it that a reload would end. */
    let used = false;
    /** Where the terminals that are tabs are: the element Linux was started in, until the editor moves them. */
    let home = el;
    let sizes = new (windowOf(home).ResizeObserver)(() => fit());
    /** Copies `text` by the clipboard of the window `from` is in: a browser lets only the window that is used write it. */
    async function copyText(text, from) {
        if (!text)
            return false;
        try {
            await (from ? windowOf(from.el) : window).navigator.clipboard.writeText(text);
            return true;
        }
        catch (err) {
            console.warn(`${label}: the browser did not allow copying`, err);
            return false;
        }
    }
    const copy = () => copyText(active?.term.getSelection() ?? "", active);
    async function paste() {
        const tab = active;
        try {
            const text = await (tab ? windowOf(tab.el) : window).navigator.clipboard.readText();
            if (text && tab && !tab.closed)
                tab.term.paste(text);
            tab?.term.focus();
            return true;
        }
        catch (err) {
            console.warn(`${label}: the browser did not allow pasting`, err);
            return false;
        }
    }
    /** Writes to a terminal, and keeps what was written, within a bound, for a terminal made anew in its place. */
    function write(tab, data) {
        if (tab.closed)
            return;
        tab.kept.push(data);
        tab.keptSize += data.length;
        while (tab.keptSize > KEPT_CHARS && tab.kept.length > 1)
            tab.keptSize -= tab.kept.shift().length;
        tab.term.write(data);
    }
    /**
     * Gives `tab` a terminal in `parent`, in whatever window's page that is: the element is made in that page,
     * and the terminal opened in it is that window's from the start.
     */
    function terminalIn(tab, parent, hidden, size) {
        const host = parent.ownerDocument.createElement("div");
        host.className = "linux-tab-term";
        host.hidden = hidden;
        parent.append(host);
        // A program that takes the mouse for itself (Claude Code, vim) leaves nothing to select with: Option+drag (Shift+drag off a Mac) selects anyway.
        const term = new Terminal({ fontSize: 13, cursorBlink: true, macOptionClickForcesSelection: true, theme: { background: "#101114" }, ...size });
        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.open(host);
        tab.el = host;
        tab.term = term;
        tab.fitAddon = fitAddon;
        // With more than one terminal to be seen, the one the user types into is the one that is meant.
        term.textarea?.addEventListener("focus", () => {
            if (tab.closed || tab.term !== term || active === tab)
                return;
            active = tab;
            opts.onTerminals?.();
        });
        term.attachCustomKeyEventHandler((e) => {
            if (e.type !== "keydown")
                return true;
            const what = clipboardKey(e, MAC, term.hasSelection());
            if (what === "copy") {
                e.preventDefault(); // also keeps Ctrl+Shift+C from opening the browser's inspector
                void copyText(term.getSelection(), tab);
                if (!MAC)
                    term.clearSelection(); // so that the next Ctrl+C interrupts
            }
            // "paste": leaving the key alone lets the browser paste, which xterm takes from its paste event.
            return what === null;
        });
        // The guest may write the clipboard and never read it (./clipboard).
        term.parser.registerOscHandler(52, (data) => {
            // What is written again to fill a terminal made anew was copied when it was first written.
            const text = tab.filling ? "" : osc52Text(data);
            if (text)
                void copyText(text, tab);
            return true;
        });
        term.onTitleChange((title) => {
            tab.title = title.slice(0, 40);
            opts.onTerminals?.();
        });
        term.onData((text) => {
            // A terminal answers some of what is written to it (where its cursor is, what it is): while it is filled
            // with what was written before, those answers were given long ago, and are not sent again.
            if (tab.filling || tab.term !== term)
                return;
            used = true;
            void tab.shell?.write(text);
        });
    }
    /** A terminal among the tabs, not yet with a shell. Hidden until it is selected. */
    function makeTab() {
        const tab = { id: nextId++, shell: undefined, title: "", closed: false, apart: false, kept: [], keptSize: 0, filling: null, watch: null };
        terminalIn(tab, home, true);
        tabs.push(tab);
        return tab;
    }
    /**
     * Puts a terminal into `parent`. In the same page its element is moved. Into another window's page nothing
     * of it can be moved: a terminal is made anew there, of the size the old one had, for the same shell, and
     * filled with what was written to the old one, which is then taken away.
     */
    function rehome(tab, parent) {
        if (parent.ownerDocument === tab.el.ownerDocument) {
            if (tab.el.parentElement !== parent)
                parent.append(tab.el);
            return;
        }
        const old = { el: tab.el, term: tab.term };
        terminalIn(tab, parent, old.el.hidden === true, { cols: old.term.cols, rows: old.term.rows });
        const fill = {};
        let left = tab.kept.length;
        tab.filling = left ? fill : null;
        const filled = () => {
            if (--left === 0 && tab.filling === fill)
                tab.filling = null;
        };
        for (const data of tab.kept)
            tab.term.write(data, filled);
        old.term.dispose();
        old.el.remove();
    }
    /** Watches the size of a terminal that is apart, with the window it is in: another window's does not tell. */
    function watch(tab) {
        tab.watch?.disconnect();
        tab.watch = tab.apart ? new (windowOf(tab.el).ResizeObserver)(() => fit()) : null;
        tab.watch?.observe(tab.el);
    }
    /** Whether an element can be seen at all: one that is hidden, or in something hidden, has no size to fit to. */
    const seen = (element) => element.getClientRects().length > 0;
    /**
     * Draws a terminal anew. What came while it was hidden may have been drawn then, with nothing to measure its
     * letters by: each was then given a whole cell more room, and the text stood spread out until something drew
     * it again (a click in it did). A program that is told its size as another terminal is selected does just
     * that: every terminal but the last after a resume. So it is drawn anew whenever it is shown.
     */
    const redraw = (tab) => tab.term.refresh(0, tab.term.rows - 1);
    /** Shows `tab` as the one of the tabs that is seen. */
    function show(tab) {
        for (const t of tabs)
            if (!t.apart)
                t.el.hidden = t !== tab;
        docked = tab;
    }
    function select(tab) {
        if (tab.closed)
            return;
        if (!tab.apart)
            show(tab);
        active = tab;
        for (const text of kernelBacklog.splice(0))
            write(tab, text);
        fit();
        redraw(tab);
        tab.term.focus();
        opts.onTerminals?.();
    }
    /** The tab to show when the one at `at` is no longer among the tabs: the next one, or else the one before. */
    const tabNear = (at) => tabs.slice(at).find((t) => !t.apart) ?? tabs.slice(0, at).reverse().find((t) => !t.apart);
    function undock(tab, into) {
        if (tab.closed)
            return;
        const at = tabs.indexOf(tab);
        tab.apart = true;
        rehome(tab, into);
        tab.el.hidden = false;
        watch(tab);
        if (docked === tab) {
            docked = undefined;
            const next = tabNear(at);
            if (next) {
                show(next);
                redraw(next);
            }
        }
        select(tab);
    }
    function dock(tab) {
        if (tab.closed || !tab.apart)
            return;
        tab.apart = false;
        watch(tab);
        rehome(tab, home);
        select(tab);
    }
    function moveTabs(into) {
        if (stopped || into === home)
            return;
        home = into;
        sizes.disconnect();
        sizes = new (windowOf(home).ResizeObserver)(() => fit());
        sizes.observe(home);
        for (const tab of tabs)
            if (!tab.apart)
                rehome(tab, home);
        fit();
        if (docked)
            redraw(docked);
        if (active && !active.apart)
            active.term.focus();
        opts.onTerminals?.();
    }
    function dropTab(tab) {
        if (tab.closed)
            return;
        tab.closed = true;
        const at = tabs.indexOf(tab);
        tabs.splice(at, 1);
        try {
            tab.shell?.close();
        }
        catch {
            // ended already
        }
        tab.watch?.disconnect();
        tab.term.dispose();
        tab.el.remove();
        if (docked === tab) {
            // Another tab takes its place, and does not take the keyboard from a terminal that is apart.
            docked = undefined;
            const next = tabNear(at);
            if (next) {
                show(next);
                fit();
                redraw(next);
            }
        }
        if (active === tab) {
            active = undefined;
            const next = docked ?? tabs[Math.min(at, tabs.length - 1)];
            if (next)
                select(next);
        }
        opts.onTerminals?.();
    }
    /** Fits every terminal that is shown to its element: the tab that is selected, and each that is apart. */
    function fit() {
        if (stopped)
            return;
        for (const tab of tabs) {
            if ((!tab.apart && tab !== docked) || !seen(tab.el))
                continue; // hidden: xterm would measure nothing
            tab.fitAddon.fit();
            tab.shell?.resize(tab.term.cols, tab.term.rows);
        }
    }
    async function stop() {
        if (stopped)
            return;
        stopped = true;
        sizes.disconnect();
        try {
            await folder?.flush();
        }
        finally {
            stopListening();
            try {
                // stop() parks the machine at once, with whatever it had not yet written to its disk
                // still in its memory, and lost: so its disks are written out first. Bounded, because
                // a machine that hangs must still be stoppable; one that has ended by itself has
                // nothing to write.
                if (vm && !suspending) {
                    const kernel = vm;
                    await Promise.race([kernel.sync().catch(() => { }), new Promise((done) => setTimeout(done, STOP_SYNC_MS))]);
                }
                await vm?.stop();
            }
            finally {
                for (const tab of [...tabs]) {
                    tab.closed = true;
                    tab.watch?.disconnect();
                    tab.term.dispose();
                    tab.el.remove();
                }
                tabs.length = 0;
            }
        }
    }
    try {
        const t0 = performance.now();
        // A resumed machine still holds what it had read when it was suspended (`cachedBefore`).
        const makeFolder = (debian, cachedBefore) => unixFolder(dir, { ...(debian ? { uid: account.uid, gid: account.uid } : {}), log: (message) => console.warn(`${label} folder: ${message}`), cachedBefore, onRefused: (kind) => opts.onRefused?.(kind) });
        // A suspended machine first, if asked for and there: it can be used once, and not after anything else has started Linux.
        let booted;
        let resumedFrom = null;
        let served;
        const info = opts.resume ? await opts.suspended.for(dir, UNKERNEL_RELEASE) : null;
        const saved = info && (await opts.suspended.bytes());
        if (info && saved) {
            const again = makeFolder(info.system === "debian", info.at);
            try {
                booted = await resume(info, saved, opts.mountAt, again, proxy);
                resumedFrom = info;
                served = again;
            }
            catch (err) {
                console.warn(`${label}: the suspended Linux could not be resumed, starting anew`, err);
            }
        }
        await opts.suspended.drop();
        const relay = resumedFrom ? resumedFrom.relay : (opts.relay ?? null);
        booted ??= await boot(relay, proxy, size);
        const kernel = (vm = booted.vm);
        const { system, fallback } = booted;
        const memoryMiB = system !== "debian" ? MEMORY_MIB.base : resumedFrom ? (resumedFrom.memoryMiB ?? MACHINE_DEFAULT.memoryMiB) : size.memoryMiB;
        const bootMs = Math.round(performance.now() - t0);
        const debian = system === "debian";
        const user = debian ? account.name : "root";
        if (resumedFrom)
            used = true;
        // The console carries the kernel's log, and a login shell of its own that nobody uses: only the log matters.
        const router = new ConsoleRouter({
            onKernelLine: (line, info) => {
                const term = active?.term;
                if (opts.kernelLog) {
                    if (term)
                        write(active, info.raw);
                    else
                        kernelBacklog.push(info.raw); // the boot log, before there is a terminal: shown in the first
                }
                else if (term && info.important)
                    write(active, `\x1b[2m${line}\x1b[0m\r\n`);
                else
                    console.debug(`${label}: ${line}`);
            },
        });
        void kernel.output.pipeTo(new WritableStream({ write: (bytes) => router.write(bytes) })).catch(() => { });
        void kernel.exited.then(({ kind }) => {
            if (!stopped && !suspending)
                opts.onExit(kind);
        });
        const skipped = kernel.skippedDisks[0];
        const disk = !debian ? { kept: false, why: "the base system has no disk" } : skipped ? { kept: false, why: skipped.reason } : { kept: true };
        if (!served) {
            if (debian) {
                const made = await kernel.exec("sh", ["-c", provision(account)], { user: "root" });
                if (made.exitCode !== 0)
                    throw new Error(`could not make the user ${account.name}: ${made.stderr.trim() || `exit ${made.exitCode}`}`);
                const tools = await kernel.exec("sh", ["-c", toolsScript(opts.agentNotes)], { user: "root" });
                if (tools.exitCode !== 0)
                    console.warn(`${label}: could not install pbcopy and vmhost: ${tools.stderr.trim()}`);
            }
            // The guest sees the folder's files as the terminal's user's own.
            served = makeFolder(debian);
            await kernel.mount(opts.mountAt, served);
        }
        const mounted = (folder = served);
        /**
         * A line in the guest's kernel log (dmesg), from its host. A program in
         * the machine cannot otherwise tell that it was suspended, or for how
         * long: its monotonic clock stood still, and only the wall clock moved.
         */
        const kernelNote = async (text) => {
            try {
                await kernel.exec("sh", ["-c", 'printf "%s\\n" "$1" > /dev/kmsg', "sh", `vmhost: ${text}`], { user: "root" });
            }
            catch {
                // a note only
            }
        };
        const stamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
        if (resumedFrom)
            void kernelNote(`resumed at ${stamp(Date.now())} after ${Math.max(0, Math.round((Date.now() - resumedFrom.at) / 1000))} s suspended (since ${stamp(resumedFrom.at)})`);
        else
            void kernelNote(`started at ${stamp(Date.now())}`);
        if (!resumedFrom && debian) {
            // Not awaited for long: the script itself runs on in the machine, and a terminal does not wait for it.
            try {
                const ran = await kernel.exec("sh", ["-c", STARTUP], { user, cwd: opts.mountAt });
                if (ran.exitCode === 0)
                    void kernelNote(`ran the startup script ~/${STARTUP_PATH} (its output: ~/${STARTUP_LOG_PATH})`);
                else if (ran.exitCode === 4)
                    void kernelNote(`did not run ~/${STARTUP_PATH}: it is not executable`);
                else if (ran.exitCode !== 3)
                    console.warn(`${label}: the startup script could not be started: ${ran.stderr.trim() || `exit ${ran.exitCode}`}`);
            }
            catch (err) {
                console.warn(`${label}: the startup script could not be started`, err);
            }
        }
        stopListening = mounted.onChange(opts.onChange);
        sizes.observe(home);
        /** Shows what the shell on the tab's terminal writes. When it ends (`exit`), the tab closes; the last tab gets a new shell instead. */
        const wire = (tab, sh) => {
            const started = performance.now();
            tab.shell = sh;
            void sh.output.pipeTo(new WritableStream({ write: (bytes) => write(tab, bytes) })).catch(() => { });
            void sh.ended.then(() => {
                if (stopped || suspending || tab.closed || tab.shell !== sh)
                    return;
                if (tabs.length > 1)
                    return dropTab(tab);
                if (performance.now() - started < SHELL_MIN_MS)
                    write(tab, "\r\n\x1b[2mThe shell ended as soon as it started. Restart Linux to try again.\x1b[0m\r\n");
                else {
                    // Without a word, the prompt that follows looks as if `exit` had done nothing.
                    write(tab, "\x1b[2mThat was the last terminal, so here is a new shell. Hide closes the panel and leaves Linux running.\x1b[0m\r\n");
                    void startShell(tab).catch((err) => write(tab, `\r\n\x1b[2mCould not start a shell: ${err.message}\x1b[0m\r\n`));
                }
            });
        };
        /** The user's login shell on the tab's terminal, started in the folder. Detachable: it can be taken over again after a suspend. */
        const startShell = async (tab) => {
            const sh = await kernel.spawn(undefined, undefined, { user, cwd: opts.mountAt, cols: tab.term.cols, rows: tab.term.rows, detachable: true });
            if (tab.closed || stopped) {
                sh.close();
                return;
            }
            wire(tab, sh);
        };
        // The suspended machine's terminals, taken over again in their order; its programs are told the size, and so draw themselves anew.
        for (const tty of (resumedFrom?.ttys ?? [])) {
            const tab = makeTab();
            select(tab);
            try {
                wire(tab, await kernel.attach(tty, { cols: tab.term.cols, rows: tab.term.rows }));
            }
            catch (err) {
                console.warn(`${label}: a suspended terminal could not be taken over`, err);
                dropTab(tab);
            }
        }
        if (tabs.length)
            select(tabs[Math.min(resumedFrom?.active ?? 0, tabs.length - 1)]);
        else {
            const first = makeTab();
            select(first);
            await startShell(first);
        }
        const suspend = async () => {
            if (stopped || suspending)
                throw new Error("Linux is not running");
            suspending = true;
            try {
                await kernelNote(`suspending at ${stamp(Date.now())}`);
                await mounted.flush();
                // A machine still writing its disk out cannot be held still (the snapshot fails with
                // "kworker … did not park"), so it is let finish first. Bounded, as when stopping.
                await Promise.race([kernel.sync().catch(() => { }), new Promise((done) => setTimeout(done, STOP_SYNC_MS))]);
                await kernel.snapshot({
                    // Runs with the machine held still. Resolved: it stops there. Rejected: it runs on.
                    commit: async (snap) => {
                        const byId = new Map((snap.ttys ?? []).map((t) => [t.id, t]));
                        const ttys = tabs.map((t) => byId.get(t.shell?.sessionId ?? "")).filter((t) => t !== undefined);
                        if (!ttys.length)
                            throw new Error("this system cannot keep its terminals over a suspend");
                        const at = Math.max(0, tabs.filter((t) => byId.has(t.shell?.sessionId ?? "")).indexOf(active));
                        await opts.suspended.save(encodeSnapshot(snap), { dir, release: UNKERNEL_RELEASE, system, relay: debian ? relay : null, at: Date.now(), ttys, active: at, memoryMiB });
                    },
                });
            }
            catch (err) {
                suspending = false;
                await opts.suspended.drop();
                throw err;
            }
            await stop();
        };
        const addTerminal = async () => {
            if (stopped)
                throw new Error("Linux has stopped");
            if (tabs.length >= MAX_TERMINALS)
                throw new Error(`No more than ${MAX_TERMINALS} terminals at a time`);
            const tab = makeTab();
            select(tab); // shown first, so that it has a size for the shell to start with
            try {
                await startShell(tab);
            }
            catch (err) {
                dropTab(tab);
                throw err;
            }
            return tab.id;
        };
        const byId = (id) => tabs.find((t) => t.id === id);
        const screen = () => {
            const lines = [];
            const buffer = active?.term.buffer.active;
            for (let i = 0; buffer && i < buffer.length; i++)
                lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
            return lines.join("\n").trimEnd();
        };
        const run = async (line) => {
            const r = await kernel.exec("sh", ["-c", line], { user, cwd: opts.mountAt });
            return { out: r.stdout.trimEnd(), err: r.stderr.trimEnd(), code: r.exitCode };
        };
        const type = (text) => void active?.shell?.write(text);
        return {
            system,
            fallback,
            disk,
            relay: debian ? relay : null,
            user,
            bootMs,
            fit,
            fetch: (url, init) => kernel.fetch(url, init),
            connect: (port) => kernel.connect(port, { timeout: 10000 }),
            listen: (port) => kernel.vsock?.listen(port) ?? null,
            resumed: !!resumedFrom,
            suspend,
            get used() {
                return used;
            },
            focus: () => active?.term.focus(),
            flush: () => mounted.flush(),
            exportDisk: async () => {
                if (!disk.kept)
                    throw new Error(`This machine keeps no disk: ${disk.why}.`);
                // What the machine has not written yet is not on its disk: it is asked to write it, as before a stop.
                await kernel.sync();
                return kernel.exportDisk(DATA_DISK);
            },
            stop,
            // The shell's own title is "user@host: directory": the directory is the part that tells tabs apart.
            terminals: () => tabs.map((t, n) => ({ id: t.id, title: `${n + 1}: ${t.title.replace(/^\S+@\S+:\s*/, "") || "shell"}`, active: t === active, apart: t.apart, shown: t.apart || t === docked })),
            addTerminal,
            selectTerminal: (id) => {
                const tab = byId(id);
                if (tab)
                    select(tab);
            },
            undockTerminal: (id, into) => {
                const tab = byId(id);
                if (tab)
                    undock(tab, into);
            },
            dockTerminal: (id) => {
                const tab = byId(id);
                if (tab)
                    dock(tab);
            },
            moveTabs,
            closeTerminal: (id) => {
                const tab = byId(id);
                if (tab && tabs.length > 1)
                    dropTab(tab);
            },
            screen,
            selection: () => active?.term.getSelection() ?? "",
            copy,
            paste,
            selectAll: () => active?.term.selectAll(),
            type,
            run,
            vm: kernel,
            folder: mounted,
            memoryMiB,
            suspendable: memoryMiB <= MAX_SUSPENDABLE_MEMORY_MIB,
        };
    }
    catch (err) {
        await stop().catch(() => { });
        throw err;
    }
}
