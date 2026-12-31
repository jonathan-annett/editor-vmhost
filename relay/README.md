# The relay

The Linux in the browser reaches most of the internet only through a relay: a
small server that carries its TCP connections (Wisp version 1, over a
WebSocket). This is one, in Go, from the standard library alone: one program to
run with nothing to install. An editor is given its address as an option; a
site without a relay still has Linux, with `apt` through the proxy and nothing
else of the network.

It is not part of the package an editor installs, and not part of its surface.

## What it will do

- Serve only pages whose origin is in `allowed-origins.txt`. Any other is
  refused with 403, and any path but `/` with 404.
- Connect only by TCP, only to a name in `allowed-hosts.txt` exactly, only on
  port 443 (close reason 0x48 otherwise). A name that is not listed is never
  looked up, and an address is never accepted in place of a name.
- Refuse a listed name that resolves to this machine or a private network.
- Carry no more than 64 streams for a connection, 16 of them to one host (0x49).
- End a connection on a message over 1 MiB, on a frame that is not a client's
  binary frame, and after 90 seconds of silence (it pings every 30).

The two lists are what keeps it from being an open proxy. **They are the
operator's and are never committed here**: `.gitignore` leaves them out. The
example of the pages' list names only a made-up site; the example of the hosts'
list is a starting point of public services (npm, Node, Python, GitHub, Claude
Code) for an operator to cut down or add to.

## Build and run

    cd relay
    go build -o vmhost-relay .
    cp allowed-origins.example.txt allowed-origins.txt    # then put your editor's origin in it
    cp allowed-hosts.example.txt allowed-hosts.txt        # then take out or add hosts Linux may reach
    ./vmhost-relay

`-dir` names the folder with the two lists (the current one if left out) and
`-listen` the address (127.0.0.1:5001 if left out). A list that cannot be read,
or with an entry that is not an origin or a host name, starts nothing.

On the machine the browser runs on, the editor's relay address is
`ws://127.0.0.1:5001/`. For anyone else it has to be `wss://`, so a web server
in front of it terminates TLS and passes `/` on; the relay itself listens on
this machine only.

For another machine: `GOOS=linux GOARCH=amd64 go build -o vmhost-relay .`
(`darwin`/`arm64` for a recent Mac, `windows`/`amd64` for Windows).

## Tests

    go test -race ./...

They run it against a made-up server, so nothing leaves the machine. To put the
questions that need no connection to a relay that is already running, this one
or another Wisp server set up the same way:

    RELAY=127.0.0.1:5001 ORIGIN=https://editor.example go test -run TestARunningRelay -v ./...
