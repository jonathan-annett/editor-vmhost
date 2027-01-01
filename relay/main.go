// A Wisp relay for a Linux in the browser: one program to run, with nothing to
// install. It listens on this machine only; a web server in front of it gives
// it TLS where it serves others.
package main

import (
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:5001", "address to listen on")
	dir := flag.String("dir", ".", "folder that holds allowed-origins.txt and allowed-hosts.txt")
	flag.Parse()

	relay, err := load(*dir)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	server := &http.Server{Addr: *listen, Handler: relay, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("vmhost-relay listening on %s (%d origins, %d hosts)", *listen, len(relay.Origins), len(relay.Hosts))
	log.Fatal(server.ListenAndServe())
}

// load reads the two lists; a list that cannot be read or has an entry that is not what it should be starts nothing.
func load(dir string) (*Relay, error) {
	entries, err := readList(filepath.Join(dir, "allowed-origins.txt"))
	if err != nil {
		return nil, err
	}
	origins, err := parseOrigins(entries)
	if err != nil {
		return nil, err
	}
	if entries, err = readList(filepath.Join(dir, "allowed-hosts.txt")); err != nil {
		return nil, err
	}
	hosts, err := parseHosts(entries)
	if err != nil {
		return nil, err
	}
	return newRelay(origins, hosts), nil
}
