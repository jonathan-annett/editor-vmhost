# The proof of the page's WebSocket

A page of a server in the machine is shown on the preview's origin. A WebSocket never
reaches a service worker, so the preview's service worker puts a script at the top of every
such page (`static/vm/__ws.js`; the same as a module in `src/preview/page.ts`). The script
replaces the page's `WebSocket` with one that hands the connection to the editor over a
`MessagePort`, and the editor speaks real WebSocket to `localhost:<port>` inside the
machine (`host.ts`, `websocket.ts`).

A page's code must not be able to tell. This is the record of how far that holds: what is
tested, where the page's WebSocket differs from a browser's own, and how to run it. **A
difference from the browser's own is either put right or listed here as known.** The suite
passes at every release (`npm run release` refuses otherwise).

## What is tested, in three layers

**1. The script by itself** (`test/preview-ws-shim.test.ts`, in `npm test`). Both forms of
the script, the module and the file as it is served, with the editor's end of each
socket's port played by hand. How an address is taken (against the page's own, `http` for
`ws`, which are the box's and which are left to the browser's own, and what is refused: no
address, one with a fragment); what is asked of the editor, and that the editor takes it
(`checkSocket`, `checkSocketUp`); the socket's properties, constants, `instanceof`, a class
that extends it, a changed prototype; what `binaryType` takes and what it ignores, in every
state of the socket, and that bytes come as the kind it names when they are given to the page; every kind of data given to `send()`, and what it
refuses in every state of the socket (nothing, what cannot be made text, memory that is
shared or can change its size); `close()` and its arguments, and what it says to an editor's
side that is older than the script; a socket closed while it is connecting, which the script
fails by itself, whatever the editor's side says then; the handlers set by name
(`onmessage = f`): their place among the listeners, what is taken for one, what one gives
back, and that a handler is no listener of the page's; what the script does with
anything the other end of the port may say, also what the editor never says; when a close
that is not clean is told with an error before it, and when with none; a page with
no service worker; a page that goes away; that no socket is kept once it is closed; and the
console, as far as it could disturb a page.

**2. From end to end, beside a WebSocket that is not ours**
(`test/preview-ws-end-to-end.test.ts`, in `npm test`). The script, its port, the editor's
`serveSocket` and `runWebSocket`, a real connection, and a real WebSocket server on
localhost (`test/support/ws-server.mjs`: by hand, so that it can also answer wrongly, drop
the connection, and send frames that break the protocol). Every scenario of
`test/support/ws-scenarios.mjs` is run on the page's WebSocket and on Node's own against
the same server, and what the page saw must be the same: the events in order with their
fields, the socket's state at each, what was thrown. Node's own WebSocket is not a
browser's in a few places; there the scenario says what a browser's gives (`inNode`), and
layer 3 holds that against Chrome. Also here: the editor's `PreviewHost` with its bound on
sockets, a socket closed while it is connecting in each order in which the editor's side can
hear of it, a page that goes away, that no connection is left open at the server, and a script
and an editor's side that are not of one version (below), among them the script of the
first release that could be used, as it was served.

**3. In a browser, beside the browser's own** (`scripts/ws-shim-check.mjs`,
`npm run check:ws`). Headless Chrome, no machine and no network. One page is loaded twice:
by itself, where `WebSocket` is Chrome's own; and in the preview, with the package's own
files and code all the way (the service worker puts the script into the page, the bridge
page passes the socket on, `PreviewHost` speaks it). The "box" is the same server as in
layer 2; the editor's page reaches its port through a tunnel of the check's own. The same
scenarios are run in both pages and compared, with a few more that only a browser can
show (a handler that throws, an address that is not the box's, a class that extends
`WebSocket` at such an address). The interface itself is compared property by property
(the class, its prototype, a socket), and any difference that is not listed in the script
(`KNOWN_SHAPE`) fails the check.

A scenario says how the two stand (`expect`):

- `same`: they must be equal.
- `fault`: they are known to differ and should not. In `npm test` such a test is marked as
  expected to fail (`it.fails`), and in the check it must still differ: **when a fault is
  put right the suite fails until the mark is taken off**, here and there.
- `differs`: they differ on purpose, or cannot be made equal. Each side is held as it is.

## How to run it

- `npm test`: layers 1 and 2. They need Node's own `WebSocket` and `CloseEvent` (Node 23
  or later) and are skipped below that.
- `npm run check:ws`: layer 3. Needs Chrome (`CHROME=/path`). `ONLY="part of a name"` runs
  some scenarios; `TRACES=file.json` writes what both pages saw.
- `SHOW_FAULTS=1 npx vitest run test/preview-ws-shim.test.ts test/preview-ws-end-to-end.test.ts`
  runs the known faults as ordinary tests, to see each one fail and what it gives.

A new scenario goes into `test/support/ws-scenarios.mjs` (it imports nothing: it runs in
Node and, as it is, in the page). All three runs pick it up.

## Faults: known, and not yet put right

Each is a test marked as failing, with what the page sees, what a browser does, and what it
breaks, in the test's comment or the scenario's `why`. "Chrome" says the fault was seen
beside Chrome's own WebSocket in layer 3. Where the fault lies: the script (both forms), or
the editor's side (`host.ts`, `websocket.ts`).

| | What a page sees | A browser's own | Where | Chrome |
|---|---|---|---|---|
| 1 | `send(x); close()` drops `x`: text, bytes, a Blob, several, also from the open handler. The page is told nothing | sends what was given to `send()` before its goodbye | the script | yes |
| 2 | A class that extends `WebSocket`, used for an address that is not the box's, gets an object that is not of that class: its methods are missing. And any socket of the browser's own counts as `instanceof` such a class | an object of the page's class for any address | the script | yes |
| 7 | A goodbye from the server with a code that RFC 6455 lets no server send, other than 1005, 1006 and 1015 (below 1000, 1004, 1016 to 2999, 5000 and above): error, then close 1006 | Chrome takes any code but 1005, 1006 and 1015, and tells a clean close with it | the editor's side (`validWireCode`) | yes |

## Differences that are meant

Held as they are, by ordinary tests.

| What a page sees | Why |
|---|---|
| `bufferedAmount` is always 0 | every message is handed to the editor at once; the script cannot tell what is still waiting |
| A message of more than 16 MiB from the page: error, close 1006. From the server: error, close 1009 "message too big" | the editor's bound, `MAX_SOCKET_MESSAGE` |
| The 33rd socket open at once, over all pages of the preview: error, close 1006 | the editor's bound, `MAX_SOCKETS` |
| More than 16 subprotocols, one of more than 100 characters, or an address of more than 8192: the socket is made, and then fails (error, close 1006) | the editor's checks of what a page asks for (`checkSocket`) |
| A server that never answers the page's goodbye: close 1006 and no error, after 3 s. Chrome tells the same after 60 s (seen by hand, not by the check: it takes a minute) | the editor does not wait long (`CLOSE_WAIT_MS`) |
| A server that never answers the opening request: error and close 1006, after 10 s. Chrome tells the same after 240 s (seen by hand) | the same, for the handshake |
| `extensions` is always `""` | the editor's client offers none (no compression), and refuses a server that uses one |
| `close(undefined, "why")` sends 1000 and the reason. Chrome throws InvalidAccessError | the standard does not say; Node's own does as the script |
| `close()` with no code, in a preview whose editor's side is older than the script (an editor's tab that was open before an update): the server is told 1000, and the page's close event says 1000 | such an editor's side drops a socket whose goodbye has no code; the script says one only to an editor's side that said it takes it |
| A socket whose port the editor's side lets go with no goodbye stays open and is told nothing | the editor always says goodbye first |
| The class has a `Symbol.hasInstance` of its own, which a browser's has not | a socket of the browser's own, given for an address that is not the box's, is to be `instanceof WebSocket` too; fault 2 is what it does to a class that extends `WebSocket` |

What only the server can see, and no page: the `Origin` it is told is the box's own
(`http://localhost:<port>`), not the preview's; no cookies and no compression are offered;
a page that goes away says goodbye with 1000, where a browser says 1001; a socket the page
closed while it was connecting, when the server had already answered the opening request, is
said goodbye to with the page's code (1000 if it gave none) and ended without waiting for the
answer (what a browser's own lets a server see of such a socket is not held here); a server that
breaks the protocol is told so in the editor's goodbye (1002 or 1007, and the editor's
words for what was wrong), where the page is told only an error and close 1006, as by a
browser.

## When a close has an error before it

A browser tells a page an `error` event before a close only when the connection failed, and
the page's WebSocket does the same. Which endings Chrome takes for a failure was read from
what it tells, in the check and, where the check cannot reach, by hand:

| How a connection ends, not clean | A page is told |
|---|---|
| It could not be made: nothing listens, the server answers with something that is no WebSocket's, or wrongly, or not in time; or its answer does not name exactly one of the subprotocols the page offered (none, when none was offered) | error, close 1006 |
| The page's `close()` before it was open | error, close 1006 |
| The server broke the protocol, also after the page's goodbye; a goodbye with a code that is never sent | error, close 1006 |
| It was open, and the server ended it with no goodbye: at once, after messages, at a message of the page's, in the middle of a frame or of a message in pieces, or by resetting it | close 1006, no error |
| It was open, the page said goodbye, and the server ended it with no goodbye of its own, or never answered | close 1006, no error |

The scenarios hold all of these but two that take too long for the check, seen by hand in
Chrome 159: a goodbye that is never answered (close 1006 and no error, after 60 s) and an
opening request that is never answered (error and close 1006, after 240 s). What the editor
itself refuses is a failure, and is told with an error: a request it does not take, one
socket too many, a message over its bound, a page that sends what a WebSocket could not, and
the sockets of a preview the editor lets go.

The editor's WebSocket client knows which it was (`failed`, to `onClose` in `websocket.ts`),
and the editor's side tells the script on the close message (below).

One of these the script tells by itself: the page's `close()` while the socket is connecting.
The socket is closing at once, and from a task the page is told an error and a close with
1006, whatever the server does and whenever: nothing the editor's side says of that socket
afterwards reaches the page, not that it is open, not a message, not a close. The goodbye the
script still says on the socket's port is for the editor's side, which takes a goodbye that
comes before it has told the page the socket is open to mean that the page gave the attempt
up. It lets it go at once, and the socket no longer counts against `MAX_SOCKETS`: a
connection that is not there yet is closed when it arrives, with nothing spoken on it, and an
opening request that is not answered yet is cut off, with no goodbye. When the editor's side
has already said that the socket is open (its message and the page's `close()` crossed), the
goodbye is one like any other and is said to the server; the page was told by the script.

## A script and an editor's side that are not of one version

The script and the editor's code are released together, and are still not always of one
version: a browser may hold an older script (the preview's service worker keeps it for when
there is no network), and an editor's tab that was open before an update shows pages that
load a newer one. So the messages between them only gain (`src/preview/protocol.ts`): what
was valid stays valid and means what it meant, a field that came later may be absent and
then means what was done before it, and what came later from the page is said only to an
editor's side that takes it. The editor's side names what it takes or says beyond the first
form of the messages when a socket opens (`features` on the open message,
`SOCKET_FEATURES`); an older script does not look at it, and an older editor's side names
nothing.

| What came later | An older script, with the editor's side of now | The script of now, with an older editor's side |
|---|---|---|
| A goodbye with neither code nor reason, for `close()` with no code (`close-no-code`) | says 1000 for `close()`, as it always did: taken as before | is told of no such feature, and says 1000 as an older script does |
| `error: false` on the editor's close message, when the close is not clean and there is no error to tell the page: the connection was open and just ended (`close-no-error`) | does not look at it, and tells an error before every close that is not clean, as it always did | is told only whether the close was clean, and tells an error before every close that is not clean, as an older script does |
| A socket closed while it is connecting has failed: the script tells the page so by itself, and the editor's side gives the attempt up. No message was added for it | waits to be told, and is told at once a close that is not clean: an error and close 1006, as by a browser. (An older editor's side connects, says a proper goodbye and tells it a clean close with 1000, or nothing until the handshake's 10 s are over.) Only when the editor's side had already said that the socket is open is it told a clean close with the page's code, as it always was | tells the page at once, and gives it nothing of what the older editor's side says later (a clean close with 1000, once it has connected and said its goodbye). The older editor's side lets the attempt go when it hears that the script has let go of the socket's port, which Chrome tells it; where a browser does not tell, the attempt holds one of the 32 places until it is over, at most the handshake's 10 s |

The second needs no asking: it travels on the editor's own message, the script takes
nothing but `false` for it, and only for a socket the page was told is open, and a close
without it means what a close that is not clean always meant, that the connection failed. Its name among the features is for the record of
what the editor's side says: the script does not look for it.

Both mixes are held by tests named for them, in layers 1 and 2 and in
`test/preview-websocket.test.ts`. The older side is stood in for there: an editor's side
that names nothing, refuses a goodbye with no code and says of a close only whether it was
clean, and a script that is not told what the editor's side takes or says. And one older
script is there itself: the file of release v0.1.1 as it was served
(`test/support/ws-script-v0.1.1.js`, never edited, and held by its sum), run from end to end
against the editor's side of now and a real server. It connects, sends and hears text and
bytes, closes with a code and with none (the server and the page are told 1000), is told of
a server's goodbye, and of a connection that just ends with an error and close 1006: each
as that release did. One thing it is told otherwise than that release was, and as a browser
tells it: a socket its page closes while connecting is an error and a close with 1006, at
once. The suite is not run against it: it has the faults put right since.

## What cannot be matched

- `isTrusted` is false on every event: an event a script makes is never trusted.
- What a listener left waiting on a promise runs after the last listener of that event,
  not before the next: a browser calls the listeners of its own events from outside any
  script, and a script cannot.
- The class as text (`Function.prototype.toString`) is not "native code", nor is any of its
  methods. What else the check compares of the class, its prototype and a socket is as
  Chrome's own (how every property is defined, the class's name, what a socket says it is,
  what `for … in` shows and in which order), but for the class's `Symbol.hasInstance`, which
  is meant.

## What this does not show

- Any browser but Chrome. Firefox and Safari have a WebSocket of their own, and may differ
  from Chrome where the standard leaves room.
- A close code that is not a whole number, in any browser but Chrome. What is given to the
  constructor and to `close()` is converted as Web IDL says before it is judged, but for
  this: Chrome drops the fraction of a code (`close(2999.5)` is refused, `close(4999.5)`
  taken) where Web IDL rounds it, and the script does as Chrome.
- A `SharedArrayBuffer` a page made by that name, in a browser: the check's pages are not
  isolated and have none, so the shared memory they give `send()` is a WebAssembly
  module's. Layer 1 holds both kinds.
- A handler set by name that was taken off and is set again, in any browser but Chrome.
  Chrome gives it the last place among the listeners, where the standard gives it the place
  it had before, and the script does as Chrome.
- Which listeners an event still reaches while it is delivered (one added meanwhile, one
  taken off), by itself: that is the `EventTarget`'s, which the page's WebSocket is one of.
  In Chrome the two are the same; Node's own is not a browser's there, so layers 1 and 2
  hold it only as far as Node's does as a browser's.
- A page kept for the back and forward buttons and shown again. The script says goodbye for
  its sockets at `pagehide` and does not tell the page: layer 1 holds that as it is.
- A `WebSocket` made in a worker of the page, or in a frame the page made without an
  address (`about:blank`, `srcdoc`): the script is put into pages only, so those have the
  browser's own, which does not reach the machine.
- TLS inside the machine: `wss://localhost:<port>` is taken over like `ws://`, and spoken
  to that port without TLS.
