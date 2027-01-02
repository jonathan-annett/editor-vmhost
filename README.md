# editor-vmhost

Linux inside a browser-based code editor.

A real Linux kernel, compiled to WebAssembly ([unkernel](https://github.com/pithings/unkernel)),
boots in the editor's page with the user's open folder mounted in it. Programs in it can run
servers that the editor shows in a preview, and can ask the editor for a few things through
a command called `vmhost`. This package is the engine for that, taken out of the editor it
was first built in (aceedit) so that more than one editor can use it.

It is **not finished and not released**. Nothing here is a promise of an interface yet.

## What is in it

| Import | What it is | Loads the kernel |
|---|---|---|
| `editor-vmhost/hidden-names` | The names the folder layer writes into a user's folder, for an editor to hide | no |
| `editor-vmhost/folder` | A folder (File System Access handle) as a Unix file system for the kernel | no (types only) |
| `editor-vmhost/session` | Boots Linux with a folder mounted, terminals, suspend and resume | **yes** |
| `editor-vmhost/suspend` | Where a suspended machine is kept; resetting the machine's disk, and replacing it with a disk's file | no |
| `editor-vmhost/disk-file` | A machine's disk as one file, to keep or to take to another browser, optionally protected with a passphrase | no |
| `editor-vmhost/disk-worker` | The body of the worker that replaces the disk (an editor starts it; the page does not import it) | **yes** |
| `editor-vmhost/release`, `/clipboard` | The image's release and routes; the clipboard rules | no |
| `editor-vmhost/preview/*` | Showing a server in the machine from another origin: wire format, the editor's side, a WebSocket client, pictures | no |
| `editor-vmhost/vmhost/*` | The `vmhost` command: wire format, the editor's side, the command itself | no |
| `editor-vmhost/worker/*` | Fetch handlers for a Cloudflare Worker: the proxy for the image and Debian's archive, the preview origin's files | no |
| `editor-vmhost/static/vm/*` | The preview origin's own files, made from the modules in `src/preview/` | |
| `editor-vmhost/notes/*` | Notes for an AI agent working inside the machine, for the editor to install | |

Only `session` imports the kernel and the terminal, so an editor can take everything else
when its page loads and `import()` the session when the user asks for Linux.

Beside the package, and not part of what an editor installs: `relay/`, a relay for the
machine's network as one Go program (`relay/README.md`). Whoever runs it lists the pages
that may use it and the hosts it may reach; an editor is only given its address.

## What an editor has to provide

- A folder the user opened, as a `FileSystemDirectoryHandle` with write access.
- An element for the terminal.
- If it wants: how large the machine is (`size` of the session's options; `machineSize`,
  `MACHINE_DEFAULT` and `MACHINE_LIMITS` in `editor-vmhost/release`). Memory from 512 MiB to
  4 GiB, a gigabyte by default; the disk from 4 to 64 GiB, grown at a boot with what is on
  it kept and never made smaller. **A machine with more than `MAX_SUSPENDABLE_MEMORY_MIB`
  (2040) cannot be suspended**: an editor that offers more says so to its user.
- Names: the account in the machine, where a suspended machine is kept. **An editor's
  names must never change once it has users**: a machine's disk has the account it was
  first booted with.
- The proxy for the Debian image and archive (`editor-vmhost/worker/linux-proxy`, a fetch
  handler with somewhere to keep files): on the editor's own site, or, for an editor with
  no server of its own, on any site that can run it. There its operator lists the editor's
  origin (`LINUX_PROXY_ORIGINS`), and the editor gives the session that site's address
  (`proxy`). The demo does it this way.
- For the preview: a second origin, so that pages from the machine never run on the
  editor's own. An editor that gives the preview an origin to itself serves the four files
  of `static/vm/` there and uses `PreviewHost`. An editor whose preview origin already has
  a service worker and pages of its own serves none of them: its worker calls the parts in
  `src/preview/` (`ask.ts`), it puts the page script (`page.ts`) into the machine's pages
  itself, and the editor's side is given the frame or the port it has (`PreviewHost` with
  a `frame`, or `PreviewLink`). The demo does it this way (`demo/preview/`). The parts are
  not yet among the package's imports.
- A page that allows what `src/page-needs.ts` lists (see "The surface").

## The surface

`SURFACE.json` records what an editor and its owner agree to when they take a release:
what `vmhost` may ask of the editor, the preview's messages, what the proxy fetches, what
the page must allow, the names written into the user's folder, and the files written into
the machine. A test fails when the code no longer matches that file, so the surface cannot
change without that file changing, and that change is what the owner approves.

## Using it

Not from npm. An editor depends on a tag of this repository and pins it:

```json
"editor-vmhost": "github:jonathan-annett/editor-vmhost#v0.1.0"
```

There is no such tag yet.

## Licence

MIT (see `LICENSE`). It depends on unkernel, whose own licence is MIT for its code and
GPL-2.0 for the Linux kernel it carries; this package does not include unkernel, it
depends on it.
