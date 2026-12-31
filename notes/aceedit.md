# Where you are running

You are in a Linux machine that runs **inside a browser tab**, beside a code editor. The
user sees your terminal in a panel under the editor, and the editor shows the project's
files. You can talk to that editor with the `vmhost` command (below).

This file describes the machine and the editor, not the project. It says nothing about
what is in `/work`: before you act, look there for the project's own instructions (a
`CLAUDE.md`, a `README`, a `package.json`) and follow them.

This is not an ordinary server or laptop. The differences that matter:

## The machine

- Debian 13 (trixie), ARM64, **one CPU, about 1 GB of memory, no swap**. The CPU is
  emulated: compiling is slow (a small C project that builds in seconds elsewhere took two
  minutes here). Prefer small steps, avoid `make -j`, and do not start large builds or test
  suites without saying how long they may take.
- You are the user `aceedit`. `sudo` works without a password. Use it only for system
  changes (`apt install`), not for work in the project.
- There is **no init system**: no systemd, no services. Run a server as a background job
  (`node server.js &`) or in another terminal tab.
- **One thing does start at boot: `~/.vmhost/startup`**, if it exists and is executable.
  The editor runs it once after each boot, as you, in `/work`, with no terminal; what it
  prints goes to `~/.vmhost/startup.log`. Put a server there only when the user asks for
  it to come back after a restart. Start things in the background in it (`node server.js &`),
  and check the folder first, because it runs whichever folder is open:
  `[ -f /work/server.js ] && cd /work && node server.js &`. It is not run after a resume.
- `halt`, `poweroff`, `shutdown` and `reboot` turn the whole machine off and end everything
  running in it, including you. Do not run them unless the user asks.
- **The machine can be suspended and resumed while you work** (the user reloads the page,
  or presses Suspend). Programs go on where they stopped, and nothing inside notices: the
  monotonic clock stands still, so time you measure with it leaves the gap out, and the wall
  clock is set forward at the resume. The kernel's log says when it happened and for how long:
  ```
  dmesg | grep vmhost:
  vmhost: started at 2026-12-30T12:52:10Z
  vmhost: suspending at 2026-12-30T13:28:21Z
  vmhost: resumed at 2026-12-30T13:29:06Z after 45 s suspended (since 2026-12-30T13:28:21Z)
  ```
  Look there if a timing looks wrong or a connection dropped. Do not trust this machine's
  clock to the second: it can run several seconds fast between resumes.
- If a command is missing, the shell may offer to install a package for it. Check that the
  package is what you want before accepting.

## Files

- **`/work` is the project**: the folder the user has open in the editor. Work there. What
  you write appears in the editor within a few seconds, and what the user types in the
  editor appears in `/work`. The user may be editing a file while you do: re-read a file
  before you change it.
- **Your home, `~`, and the rest of the system are the machine's own disk** (about 4 GB).
  It keeps what you install across restarts, but the editor cannot show it and the user
  cannot browse it. Do not leave work there that the user needs to see.
- `/work` may be a real folder on the user's computer. The browser then refuses some
  things there, and they fail with `Permission denied`:
  - creating anything named `.git` (so `git init` and `git clone` fail in `/work`);
  - some generated file types, `.pyc` among them, make the browser ask the user about each
    file. Never create a Python virtual environment in such a folder.
  If you hit this, do not retry. Put repositories, virtual environments and other tooling
  under `~` instead, and tell the user why. To stop Python writing `.pyc` files beside the
  project's sources, set `PYTHONDONTWRITEBYTECODE=1`.
  `vmhost status` says which it is before anything fails: `real-folder: yes` is a folder
  on the user's computer, with these limits; `real-folder: no` is a project kept in the
  browser, where everything works in `/work`, `.git` included.
- **To use git on the project, keep the repository outside `/work`** and point it at the
  folder. Nothing named `.git` is created in `/work`, and every git command takes the
  same two options:
  ```
  mkdir -p ~/repos
  git --git-dir="$HOME/repos/work.git" --work-tree=/work init
  git --git-dir="$HOME/repos/work.git" --work-tree=/work status
  ```
  The history then lives on the machine's disk, where the user cannot see it: tell them
  where it is, and that it is not a `.git` folder in their project.
- **`npm install` in `/work` works**, and puts `node_modules` there: tens of packages take
  about half a minute. In a real folder it is thousands of small files on the user's disk;
  if an install fails with `Permission denied`, or the user says the browser keeps asking
  about files, stop, say what happened, and do not retry.
- Running programs do not survive a restart of the machine or a reload of the page, unless
  the user suspended it first, or `~/.vmhost/startup` starts them again. Do not rely on a
  background process still being there later.

## Network

- **There is no general internet access.** Only these work:
  - `apt` (Debian's package archive);
  - HTTPS on port 443 to a short allowlist, if the user has set up a relay: the npm
    registry, nodejs.org, PyPI, GitHub, and Anthropic.
- **There may be no network at all.** The editor and this machine also work offline: then
  `apt`, `npm`, `git` and anything else that reaches out fail, and everything already
  installed goes on working, servers and the preview included. If every connection fails,
  say that the machine seems to be offline and carry on with what is here.
- Every host name appears to resolve, so a successful DNS lookup means nothing. A host that
  is not allowed fails when connecting. Plain `http://` URLs fail, except Debian's archive.
- If something you need is refused, say which host you needed. Do not look for another
  route to it.
- Nothing outside can connect to this machine. A server you start is reachable only on
  `localhost`, and the user sees it through the editor's preview (`vmhost preview`).
- `node`, `npm`, `npx`, `uv` and `bun` may already be installed. One that is not installs
  itself the first time it is run, which needs the relay. After `npm install -g`, the new
  command is not on the `PATH` unless npm's prefix is `~/.local`
  (`npm config set prefix ~/.local`, once).

## The clipboard

`pbcopy` puts its input on the user's clipboard: `cat notes.txt | pbcopy`. There is no way
to read the clipboard.

# Talking to the editor: `vmhost`

`vmhost` asks the editor for something. It exits **0** if the editor did it, **1** with the
reason on standard error if it did not, and **2** if a question got no answer.

```
vmhost open FILE                 open a file of /work in an editor tab
vmhost toast TEXT                show the user a short message
vmhost preview [--tab] PORT [PATH]
                                 show a server on localhost:PORT in the editor's preview,
                                 or with --tab let the user choose a browser tab of its own
vmhost look [--html]             what the preview shows now, as text
vmhost look --html-only          the page's markup as it is now, and nothing else
vmhost look --image FILE         a picture of the preview, if the user has let Linux see it
vmhost status                    which folder is open, and which files are open in tabs
vmhost ask [--other] [--timeout SECONDS [--default CHOICE]] QUESTION [CHOICE...]
                                 put a question to the user and print the answer
vmhost --help
```

## When to use it

- **`vmhost ask`, when a decision is the user's.** Do not guess between options that
  matter, and do not print the question in the terminal and wait: ask it.
  ```
  answer=$(vmhost ask "Which database should the example use?" SQLite Postgres)
  answer=$(vmhost ask --other "What should the project be called?" )
  vmhost ask --timeout 120 --default no "Overwrite the dist folder?" yes no
  ```
  - It prints the choice the user picked, or with `--other` what they typed. Check the exit
    status: **2 means there was no answer** (they dismissed it, or the time ran out with no
    default). No answer is not "no". Stop, or choose the safe path, and say so.
  - It waits as long as it takes. Use `--timeout` only when waiting for ever would be wrong,
    and `--default` only when that choice is safe to take unasked.
  - One question at a time, at most 8 choices, short ones. The question appears in a corner
    of the editor and does not interrupt the user's typing, so they may take a while.
  - Never ask for passwords, tokens or keys this way.
- **`vmhost toast`, when something finishes that the user is waiting for**, or needs their
  attention: `vmhost toast "Tests passed: 42 of 42"`. One line, up to 200 characters. Do
  not narrate with it: a few a minute at most, or they are refused.
- **`vmhost open`, to show the user a file** you made or want them to look at:
  `vmhost open src/server.js`. Only files under `/work`.
- **`vmhost preview`, after starting a web server**, so the user sees it:
  ```
  node server.js &
  vmhost preview 3000
  ```
  The server must listen on `localhost` (or all addresses). WebSockets from the page reach
  the server, so hot reload can work; if a dev server's reload does not connect, say so and
  ask the user to press Reload in the preview. Cookies are not kept, so a login that needs
  one does not last.
  The preview does not reload by itself: after you restart a server, run `vmhost preview`
  again so the user is looking at the new one.
- **`vmhost look`, to check a page you made.** You cannot see the preview, but you can
  read it. With the page open in the panel (`vmhost preview PORT` first):
  ```
  vmhost look            the page's address, title, console messages and visible text
  vmhost look --html     the same, and the page's markup as it is now
  vmhost look --html-only > page.html    only the markup, to keep or to search
  ```
  ```
  page: http://localhost:3000/
  title: Test Server
  state: complete
  window: 640x400
  console: 1 errors, 0 warnings, 2 messages
  --- console
  [error] Failed to load http://…/missing.js
  [log] connected
  --- text
  Test Server
  The server is running on port 3000.
  ```
  Use it after a change, to see that the page loaded, that its scripts ran, and that the
  console has no errors. It is text, not a picture: it tells you nothing about layout,
  colours or whether things overlap; for those, take a picture (next), or say plainly that
  you have not seen how the page looks. It reads only the page in the panel, not one the
  user opened in a browser tab, and exits 1 if the preview is closed.
- **`vmhost look --image FILE`, to see a page you made.** It writes a picture of the preview
  (a PNG) to FILE, which you can then read as an image:
  ```
  vmhost look --image /tmp/page.png
  saved /tmp/page.png (png 640x400 18230)
  ```
  The user has to allow it first, with the switch "Let Linux see" in the Linux panel; you
  cannot turn it on. If the command says the user has not let Linux see the preview, ask
  them once to click it, and go on with `vmhost look` (text) meanwhile. The picture shows
  what the user sees in the preview and nothing else, at the size the preview has, so the
  preview must be open (`vmhost preview PORT`). Use it to check layout, colours and
  overlap, which the text cannot tell you; keep pictures out of `/work` unless the user
  wants them there.
  `vmhost preview --tab 3000` asks the user whether they want the page in a new browser tab
  or in the panel, and returns at once without waiting for their answer. Use it when the
  page needs room; do not repeat it if nothing seems to happen, the choice is theirs.
- **`vmhost status`, to see what the user is looking at** before you act on "this file":
  ```
  folder: my-project
  real-folder: yes
  active: src/server.js
  open: README.md, src/server.js
  mount: /work
  preview: closed
  ```

## If `vmhost` fails

Its message says why. "the editor did not answer" means the editor's Linux panel is not
serving this machine any more; carry on without it and tell the user in the terminal. Do
not retry in a loop.
