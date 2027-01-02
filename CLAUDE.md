# editor-vmhost: rules for whoever works here

Linux in a browser editor, as a package more than one editor uses. `README.md` says what is
in it. This file is the rules. It is public: it holds rules and nothing else.

## Who does what

- **Work on a branch and open a pull request. Nothing goes straight to `main`.**
- **Only the owner merges to `main`, and only the owner makes a `v*` tag.** An agent can
  prepare a release and cannot make one. A tag is never moved or deleted.
- **Never edit the `approved` line of `SURFACE.json`.** It is the owner's.
- Two rulesets of the repository hold part of this for everyone, the owner included, with
  no exceptions: `main` takes changes by pull request only, and can be neither force-pushed
  nor deleted; a `v*` tag, once made, can be neither moved nor deleted. **They cannot hold
  the rest.** An agent commissioned by the owner acts on GitHub as the owner, so GitHub
  cannot tell them apart: that an agent never merges and never tags is a rule you keep,
  not one that is kept for you.
- Each editor pins a tag, so nothing here reaches an editor until the owner has tagged it
  and that editor's pin is changed. A release is taken by aceedit first; jzed takes
  releases marked proven in `RELEASES.md`.

## This repository is public

- **Nothing of anyone's deployment is ever in it**: no address of a relay, no list of
  allowed origins or hosts, no hostname of a site, nothing about anyone's machines. Not in
  code, not in tests, not in docs, not in a commit message. Those are options an editor
  passes, or settings of the service that runs the proxy. `test/boundary.test.ts` holds
  part of this; the rest is yours to hold.
- No name of an editor in `src/`: the account, the storage names and the console's label
  are the editor's to give.

## The surface does not change without the owner's word

`SURFACE.json` is what an editor and its owner agree to. `test/surface.test.ts` fails when
the code and it differ. If your change makes it fail:

1. Stop and ask whether the change to the surface is wanted at all.
2. If it is, run `npm run surface`, and put the change to `SURFACE.json` first in the pull
   request's description, in plain words, for the owner.
3. A release that changes the surface is never a patch release.

The surface is: `vmhost`'s version line, actions and arguments; the preview's messages;
the proxy's sources and paths; what the page must allow (`src/page-needs.ts`); the names
written into the user's folder (`src/fs/hidden-names.ts`); the files written into the machine.

## Rules that travel with this code

They were learnt in the editor this came from. Do not weaken one without the owner's word.

- **Pages from a server in the machine never run on the editor's origin.** They could read
  its storage. The preview shows them on another origin, and there is no same-origin
  fallback: `PreviewHost` throws if given the editor's origin. What arrives from the preview
  is hostile: `checkRequest`, `checkSocket`, `checkSocketUp` and `boxUrl` let it reach only
  `localhost:<port>` inside the machine. The server in the machine is no more trusted:
  `websocket.ts` checks and bounds every frame.
- **What a program in the machine can ask of the editor is a short fixed list, and it is
  not trusted.** `parseCall` checks every argument. Never add an action that reads the
  editor's storage, reaches outside the open folder, or evaluates anything in the page.
  Never show its text as HTML. A question to the user never takes the keyboard and never
  invents an answer.
- **A picture of the preview is of the preview alone**, only while the user has allowed
  it by a click of their own. `capture.ts` restricts the tab's capture to one element and
  has no fallback that crops: a crop would take in whatever of the editor lies over it.
- **The proxy is a public proxy, so it stays narrow**: only its listed sources, only paths
  their patterns allow, GET and HEAD, no query but the block number, nothing of the
  request passed on but `Range`. A stored file's `ETag` comes from its path. On a site of
  its own it tells only the pages its operator listed (`LINUX_PROXY_ORIGINS`) that they
  may read its answers: never every page (`*`), and with no list, none elsewhere.
- **The machine may write the clipboard and never read it.**
- **Only the machine's own disk can make it run something at boot, never the folder.**
  Opening a folder from someone else must not run its code.
- **The machine is stopped, and suspended, only after its disk is written out.**
- **A suspended machine is resumed once, in its own folder, and never after another boot.**
  It is resumed with the memory it had, whatever is asked for now, and with its disk as it
  is: a disk is grown only at a boot. **A machine with more memory than
  `MAX_SUSPENDABLE_MEMORY_MIB` cannot be suspended** (a browser passes no piece of two
  gigabytes between a worker and its page): it says so (`suspendable`), and an editor that
  lets its user ask for more tells them that leaving the page ends such a machine.
- **The terminal is the editor's named user's shell, never root's.**
- **Hidden names are never shown to the machine's programs**, and an editor never lists
  or shares them.
- **A write the browser refuses is not tried again** for that file or its kind.
- **`unkernel` is pinned to an exact version**, and the image must be of the same release
  (`test/linux-release.test.ts`). `uncacheWritten` and `uncacheChanged` in
  `unix-folder.ts` work around a stale-read fault of that version: keep their tests
  passing when upgrading.
- **Nothing is loaded or done on import.** Only `session.ts` imports the kernel and the
  terminal (`test/boundary.test.ts`). `disk-worker.ts` imports the kernel too: it is the
  body of a worker an editor starts to replace a disk, and no file of the page imports it.
- **A machine's disk given out as a file holds everything in the user's home**, keys and
  histories included: an editor that offers it says so, and can protect it with a
  passphrase (`disk-file.ts`). **A disk's file is not trusted when it is read**: every
  length in it is bounded, a header that is not exactly what is written is refused, the
  work a passphrase costs is bounded, and a protected file is only given out whole and
  unaltered. **A disk is replaced only by an image that was read whole and checked first**
  (`disk-worker.ts`): a file that is cut, damaged, wrongly unlocked or of another kernel
  leaves the disk that is there as it was. Replacing a disk removes any suspended machine.
- **A release has no install scripts** (`prepare`, `postinstall`), and no dependency that
  has one.

## Commands

- `npm run typecheck`, `npm test`, `npm run build` (to `dist/`, which is not committed on `main`).
- `npm run surface`: writes the surface as the code has it into `SURFACE.json`, leaving
  the owner's approval as it was.
- `npm run preview-files`: makes the preview origin's four files in `static/vm/` from the
  modules in `src/preview/` (`scripts/preview-files.mjs`; what each is made from is in
  `scripts/preview-files/`). **A file there is never changed by hand**: change the module,
  run this, and commit both. `test/preview-files.test.ts` fails when the files are not what
  the modules make, and everything asked of a module in `test/preview-parts.test.ts` and
  in the proof of the page's WebSocket is asked of its file too. They are put together by
  the Vite the lock file names: after an upgrade of it, run this again.
- The kernel tests need Node 24.20 or later and are skipped below it.
- `npm run check`: boots Linux in the demo page (`demo/`) in headless Chrome and uses it:
  the folder, `vmhost`, the preview and a WebSocket of a page in it, suspend and resume, a
  stop and a second boot. The demo
  is served by a plain server that calls the package's handlers itself (no Cloudflare
  Worker), keeps the proxy on a site of its own (so every check proves the proxy across
  origins), has its own small interface (no panel of the package's), and sends a strict
  content policy with exactly the additions of `src/page-needs.ts`. **Its preview has a
  service worker and a page of the demo's own** (`demo/preview/`), made from the parts in
  `src/preview/`, and no file of `static/vm/` is served there: so every check proves the
  preview for an editor that cannot use those files. The files themselves are proven in
  Chrome by `npm run check:ws`. It fails if the
  browser refuses anything, so a change that needs more of the page is caught here. It
  needs Chrome (`CHROME=/path`), and the network for the Debian image the first time
  (kept in `.demo-cache/`).
- `npm run demo`: the same page to try by hand, at the address it prints.
- `npm run check:ws`: the WebSocket of a page in the preview beside Chrome's own, in headless
  Chrome, with no machine and no network: one page loaded by itself and in the preview (the
  package's own service worker, bridge page, script and `PreviewHost`), the same scenarios
  run in both against one server on localhost, and what each page saw compared; then the
  scenarios once more against that server by a name that is not the box's, where the
  browser connects itself. It needs Chrome (`CHROME=/path`).
- **The page's WebSocket is proven by its suite** (`docs/ws-shim-proof.md`):
  `test/preview-ws-shim.test.ts` and `test/preview-ws-end-to-end.test.ts` in `npm test`, and
  `npm run check:ws`. A difference from the browser's own is either put right or listed
  there as known. A known fault is a test marked as failing (`it.fails`, `expect: "fault"`):
  when you put one right the suite fails until the mark comes off, and the list is changed
  with it. Never take a mark off, or add one, to make the suite pass.
- `npm run release` (`-- --dry` to try it): makes what the owner tags, and neither tags nor
  pushes. It refuses unless the tree is clean and is `main` as the remote has it, the
  version is new, the surface is approved by the owner and matches the code, nothing runs
  at install, and typecheck, the tests, `npm run check` and `npm run check:ws` pass. Then it builds and makes
  a commit on the local branch `release` (`main`'s tree plus `dist/`), and prints the two
  commands that publish it. **Those two commands are the owner's to run.**

## The relay

`relay/` is a Wisp relay in Go (standard library only: keep it so, a relay with nothing to
download is the point). It is not in the package's `files`, so no editor installs it, and
it is not in the surface.

- `cd relay && go test -race ./...` (needs Go; `npm test` does not run it).
- **What it refuses is the point of it**: a page not listed, a host not listed exactly,
  any port but 443, UDP, an address in place of a name, a listed name that resolves to a
  private network; and a name that is not listed is never looked up. A change that widens
  any of these takes the owner's word, like a change to what the proxy fetches.
- **Its two lists are the operator's and are never here**: `relay/.gitignore` leaves
  `allowed-origins.txt` and `allowed-hosts.txt` out. The example of the pages' list names
  only `.example` sites, and a test holds that: which pages use a relay is someone's
  deployment. The example of the hosts' list names public services a Linux for programming
  needs (the owner's word, 31 December 2026: nothing about them is anyone's deployment);
  never a host that is someone's own.

## Not here yet

The preview's parts among the package's imports (`exports` in `package.json`: the demo takes
them from the source), and in the demo's check: pictures of the preview, and working with
no network.
