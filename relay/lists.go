package main

import (
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// readList gives the entries of a list file: one per line, "#" starts a comment.
func readList(path string) ([]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, line := range strings.Split(string(data), "\n") {
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = line[:i]
		}
		if line = strings.TrimSpace(line); line != "" {
			out = append(out, line)
		}
	}
	return out, nil
}

var originShape = regexp.MustCompile(`^https?://[a-z0-9.-]+(:[0-9]{1,5})?$`)

// parseOrigins checks that each entry is a bare origin exactly as a browser
// sends it (lower case, no path, no trailing slash, no default port), because
// an entry is compared with the Origin header byte for byte.
func parseOrigins(entries []string) (map[string]bool, error) {
	set := map[string]bool{}
	for _, o := range entries {
		u, err := url.Parse(o)
		if err != nil || !originShape.MatchString(o) || u.Hostname() == "" ||
			(u.Scheme == "https" && u.Port() == "443") || (u.Scheme == "http" && u.Port() == "80") {
			return nil, fmt.Errorf("allowed-origins.txt: not a bare origin: %s", o)
		}
		set[o] = true
	}
	return set, nil
}

var hostShape = regexp.MustCompile(`^[a-z0-9.-]+$`)

// parseHosts checks that each entry is one exact host name: no wildcard, no
// port, and not an address (the relay never connects to an address it is given).
func parseHosts(entries []string) (map[string]bool, error) {
	set := map[string]bool{}
	for _, h := range entries {
		h = strings.ToLower(h)
		if _, err := netip.ParseAddr(h); err == nil || !hostShape.MatchString(h) {
			return nil, fmt.Errorf("allowed-hosts.txt: not an exact host name: %s", h)
		}
		set[h] = true
	}
	return set, nil
}
