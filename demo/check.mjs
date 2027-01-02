// Boots Linux in the demo page, in headless Chrome, and uses it as an editor would.
//   node demo/check.mjs
// It serves the demo itself (demo/server.mjs): no Cloudflare Worker, the package's
// handlers called by a plain server, the editor's origin under a strict content
// policy with exactly the additions of src/page-needs.ts, and a preview whose
// service worker and page are the demo's own, made from the package's parts. So
// it shows at every release that the package works without a Worker, without a
// panel of its own, with no file of the package's on the preview's origin, and
// that it asks no more of the page than it says.
//   CHROME=/path/to/chrome names the browser (default /usr/bin/google-chrome).
import assert from "node:assert/strict";
import http from "node:http";
import puppeteer from "puppeteer-core";
import { serve } from "./server.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A small server for the machine: one page, with a script that asks it for more, and a WebSocket
// that says each short text back.
const SERVER = String.raw`use IO::Socket::INET; $|=1;
# A WebSocket needs SHA-1 and base64 for its answer, and this perl has no module for either.
sub sha1 { my $m = shift; my @h = (0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0); my $bits = length($m) * 8;
  $m .= "\x80"; $m .= "\0" while length($m) % 64 != 56; $m .= pack("N2", 0, $bits);
  for (my $i = 0; $i < length($m); $i += 64) { my @w = unpack("N16", substr($m, $i, 64));
    for my $t (16..79) { my $x = $w[$t-3] ^ $w[$t-8] ^ $w[$t-14] ^ $w[$t-16]; $w[$t] = (($x << 1) | ($x >> 31)) & 0xFFFFFFFF; }
    my ($a, $b, $c, $d, $e) = @h;
    for my $t (0..79) {
      my ($f, $k) = $t < 20 ? (($b & $c) | (~$b & $d), 0x5A827999) : $t < 40 ? ($b ^ $c ^ $d, 0x6ED9EBA1) : $t < 60 ? (($b & $c) | ($b & $d) | ($c & $d), 0x8F1BBCDC) : ($b ^ $c ^ $d, 0xCA62C1D6);
      my $n = (((($a << 5) | ($a >> 27)) & 0xFFFFFFFF) + ($f & 0xFFFFFFFF) + $e + $k + $w[$t]) & 0xFFFFFFFF;
      ($e, $d, $c, $b, $a) = ($d, $c, (($b << 30) | ($b >> 2)) & 0xFFFFFFFF, $a, $n); }
    my @n = ($a, $b, $c, $d, $e); $h[$_] = ($h[$_] + $n[$_]) & 0xFFFFFFFF for 0..4; }
  pack("N5", @h) }
sub b64 { my $r = pack("u", $_[0]); $r =~ s/^.//mg; $r =~ s/\n//g; $r =~ tr|\x60 -_|AA-Za-z0-9+/|; my $p = (3 - length($_[0]) % 3) % 3; substr($r, -$p) = "=" x $p if $p; $r }
sub frame { my ($op, $data) = @_; chr(0x80 | $op) . chr(length $data) . $data }
my $s = IO::Socket::INET->new(LocalAddr=>'127.0.0.1', LocalPort=>8000, Listen=>8, ReuseAddr=>1) or die $!;
print "listening\n";
while (my $c = $s->accept) {
  my $first = <$c>; my $key;
  while (defined(my $l = <$c>)) { $key = $1 if $l =~ /^Sec-WebSocket-Key:\s*(\S+)/i; last if $l =~ /^\r?\n$/; }
  if ($first =~ m{^GET /ws} && $key) {
    # A WebSocket that says each short text back, until the page says goodbye.
    print $c "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " . b64(sha1($key . "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")) . "\r\n\r\n";
    while (read($c, my $head, 2) == 2) { my ($one, $two) = unpack("C2", $head); my $len = $two & 127;
      read($c, my $mask, 4); read($c, my $data, $len) if $len; $data //= ""; $data ^= substr($mask x ($len / 4 + 1), 0, $len);
      if (($one & 15) == 8) { print $c frame(8, $data); last; }
      print $c frame(1, "echo:$data"); }
    close $c; next;
  }
  my ($type, $out) = ('text/html', '<!doctype html><title>from linux</title><h1 id="h">served by Linux</h1><script src="/more.js"></script>');
  ($type, $out) = ('text/javascript', 'fetch("/data").then(r => r.text()).then(t => { document.body.dataset.got = t; });') if $first =~ m{^GET /more\.js};
  ($type, $out) = ('text/plain', 'data-42') if $first =~ m{^GET /data};
  print $c "HTTP/1.1 200 OK\r\nContent-Type: $type\r\nContent-Length: " . length($out) . "\r\nConnection: close\r\n\r\n$out"; close $c;
}
`;

let failed = false;
let browser;
let site;
const step = async (name, fn) => {
  await fn();
  console.log(`ok  ${name}`);
};
try {
  site = await serve();
  browser = await puppeteer.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1300, height: 800 });
  const refused = [];
  page.on("console", (m) => { if (/Content Security Policy/.test(m.text())) refused.push(m.text().replace(/\s+/g, " ").slice(0, 240)); });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    window.__refused = [];
    document.addEventListener("securitypolicyviolation", (e) => window.__refused.push(`${e.effectiveDirective} refused ${e.blockedURI}`));
  });
  const guest = (line) => page.evaluate((l) => window.__demo.session().run(l), line);
  const prompt = (timeout = 120_000) => page.waitForFunction(() => /\/work ⇒\s*$/.test(window.__demo.session()?.screen() ?? ""), { timeout });

  await step("the page loads under a strict policy, and nothing of Linux with it", async () => {
    const asked = [];
    page.on("request", (r) => asked.push(r.url()));
    await page.goto(site.url);
    await page.waitForFunction(() => window.__demo);
    await sleep(500);
    assert.deepEqual(asked.filter((u) => /unkernel|xterm|\/linux\/session|\.wasm/.test(u)), [], "the kernel or the terminal was loaded with the page");
    await page.evaluate(() => window.__demo.reset());
    await page.evaluate(() => window.__demo.write("notes.txt", "in the folder\n"));
    await page.evaluate((s) => window.__demo.write("srv.pl", s), SERVER);
  });

  await step("Linux boots with the folder mounted, as the user the page named", async () => {
    await page.evaluate(() => window.__demo.start());
    await prompt();
    const r = await guest("uname -m; id -un; cat /work/notes.txt");
    assert.equal(r.out, "aarch64\ndemo\nin the folder", r.err);
    assert.match(await page.$eval("#status", (el) => el.textContent), /debian · booted in \d+ ms · user demo/);
  });

  await step("the image and Debian's archive come from a proxy on another site, which lists this page", async () => {
    const image = site.asked.filter((a) => a.path.startsWith("/linux/image/"));
    assert.ok(image.length > 0, "the proxy's site was not asked for the image");
    assert.ok(image.every((a) => a.origin === site.editor), `asked by ${[...new Set(image.map((a) => a.origin))].join(", ")}`);
    assert.ok(image.some((a) => a.status === 206), `answered ${[...new Set(image.map((a) => a.status))].join(", ")}`);
    // The editor's own site has no proxy here: a boot that used it would have failed.
    assert.equal(await page.evaluate(async () => (await fetch(`/linux/image/${"v0"}/debian.erofs`)).status), 404);
    const apt = await guest("sudo -n apt-get update 2>&1 | tail -3");
    const deb = site.asked.filter((a) => a.path.startsWith("/linux/deb/"));
    const paths = deb.map((a) => a.path);
    assert.ok(paths.includes("/linux/deb/debian/dists/trixie/InRelease"), `apt asked: ${paths.join(", ") || "nothing"}\n${apt.out}`);
    assert.ok(deb.every((a) => a.origin === site.editor));
    const statuses = [...new Set(deb.filter((a) => a.method !== "OPTIONS").map((a) => a.status))];
    console.log(`    ${image.length} requests for the image, ${deb.length} for Debian's archive (answered ${statuses.join(", ")}${statuses.every((x) => x === 502) ? ": this machine cannot reach deb.debian.org" : ""}), ${site.asked.filter((a) => a.method === "OPTIONS").length} of them the browser's own questions`);
  });

  await step("a file made in Linux is in the folder, and the names the folder layer writes are hidden from the page's list", async () => {
    const r = await guest("echo made > /work/made.txt && chmod 600 /work/made.txt && ln -s made.txt /work/link && ls /work");
    assert.match(r.out, /made\.txt/, r.err);
    await page.evaluate(() => window.__demo.session().flush());
    await page.waitForFunction(async () => (await window.__demo.list()).includes("made.txt"), { timeout: 10_000 });
    assert.equal(await page.evaluate(() => window.__demo.read("made.txt")), "made\n");
    assert.ok((await page.evaluate(() => window.__demo.changes())).some((c) => c.path === "/made.txt"), "the page was told of the change");
    // The metadata file is really there (a mode and a link need it), and neither the page's list nor Linux shows it.
    await page.waitForFunction(async () => (await window.__demo.rawNames()).includes(".unixmeta.json"), { timeout: 10_000 });
    assert.equal((await page.evaluate(() => window.__demo.list())).includes(".unixmeta.json"), false);
    assert.equal((await guest("ls -a /work | grep -c unixmeta")).out, "0");
  });

  await step("vmhost: a program in Linux asks the page for the things on the list, and for nothing else", async () => {
    let r = await guest("vmhost status");
    assert.match(r.out, /^folder: demo-folder$/m, r.err);
    r = await guest('vmhost toast "<b>hello</b> from linux"');
    assert.equal(r.code, 0, r.err);
    assert.equal(await page.$eval("#said", (el) => el.innerHTML.includes("<b>")), false, "the text was shown as HTML");
    assert.match(await page.$eval("#said", (el) => el.textContent), /Linux: <b>hello<\/b> from linux/);
    assert.equal((await guest("vmhost open /work/made.txt")).code, 0);
    r = await guest("vmhost open /etc/passwd");
    assert.equal(r.code, 1, "a file outside the folder was opened");
    r = await guest("vmhost look");
    assert.equal(r.code, 1, "an action the page does not offer was answered");
    r = await guest("vmhost eval 1+1");
    assert.equal(r.code, 1);
    assert.match(r.err, /there is no action/);
    // The notes the page gave for an agent are where an agent looks, and are the page's.
    assert.match((await guest("head -1 /etc/claude-code/CLAUDE.md")).out, /^# This machine$/);
  });

  await step("a server in Linux is shown in the preview, on another origin, by a service worker and a page of the demo's own made from the package's parts", async () => {
    await page.evaluate(() => window.__demo.session().type("clear; perl /work/srv.pl &\n"));
    await page.waitForFunction(() => /listening$/m.test(window.__demo.session().screen()), { timeout: 20_000 });
    assert.equal((await guest("vmhost preview 8000")).code, 0);
    let frame;
    for (let i = 0; i < 200 && !frame; i++) {
      frame = page.frames().find((f) => f.url() === `${site.preview}/vm/8000/`);
      if (!frame) await sleep(100);
    }
    assert.ok(frame, `no frame at /vm/8000/: ${page.frames().map((f) => f.url()).join(", ")}`);
    await frame.waitForFunction(() => document.body?.dataset.got === "data-42", { timeout: 30_000 });
    assert.equal(await frame.$eval("#h", (el) => el.textContent), "served by Linux");
    // The page of the machine is not on the editor's origin, and cannot reach into it.
    assert.notEqual(new URL(frame.url()).origin, new URL(site.url).origin);
    assert.equal(await frame.evaluate(() => { try { return !!window.top.document; } catch { return false; } }), false, "the machine's page can reach the editor's");
    // The worker in charge of it is the demo's own, which still does its own business beside the preview's.
    assert.equal(await frame.evaluate(() => new URL(navigator.serviceWorker.controller.scriptURL).pathname), site.names.WORKER);
    assert.equal(await frame.evaluate(async (at) => (await fetch(at)).text(), site.names.HELLO), site.names.HELLO_TEXT);
  });

  await step("a WebSocket of that page reaches the server in Linux, by the script the demo's worker put into the page", async () => {
    const frame = page.frames().find((f) => f.url() === `${site.preview}/vm/8000/`);
    // The script is the first in the page, from the demo's own address, and the page is still laid out by the standard.
    assert.deepEqual(await frame.evaluate(() => [document.querySelector("script").getAttribute("src"), document.compatMode, WebSocket.name]), [site.names.PAGE_SCRIPT, "CSS1Compat", "WebSocket"]);
    // At this address the browser's own WebSocket would reach the demo's server, which speaks none: an answer is the machine's.
    const told = await frame.evaluate(() => new Promise((resolve) => {
      const got = [];
      const ws = new WebSocket(`ws://${location.host}/ws`);
      ws.onopen = () => { ws.send("one"); ws.send("two \u00e9"); };
      ws.onmessage = (e) => { got.push(e.data); if (got.length === 2) ws.close(1000, "bye"); };
      ws.onerror = () => got.push("error");
      ws.onclose = (e) => resolve({ got, code: e.code, reason: e.reason, clean: e.wasClean });
      setTimeout(() => resolve({ got, timedOut: true }), 20_000);
    }));
    assert.deepEqual(told, { got: ["echo:one", "echo:two \u00e9"], code: 1000, reason: "bye", clean: true });
    // A port on which nothing listens in the machine: as a browser tells a connection that failed.
    const none = await frame.evaluate(() => new Promise((resolve) => {
      const seen = [];
      const ws = new WebSocket("ws://localhost:8009/");
      ws.onopen = () => seen.push("open");
      ws.onerror = () => seen.push("error");
      ws.onclose = (e) => resolve([...seen, `close ${e.code} ${e.wasClean}`]);
      setTimeout(() => resolve([...seen, "timed out"]), 20_000);
    }));
    assert.deepEqual(none, ["error", "close 1006 false"]);
    await page.evaluate(() => window.__demo.session().type("kill %1; clear\n"));
  });

  await step("no file of the package is on the preview's origin, and nothing of the preview on the editor's", async () => {
    const files = Object.values(site.names).filter((name) => /\.(js|html)$/.test(name));
    const served = site.previewAsked.filter((a) => a.status === 200).map((a) => a.path);
    for (const name of files) assert.ok(served.includes(name), `${name} of the demo's was not served: ${served.join(", ")}`);
    assert.deepEqual(served.filter((path) => !files.includes(path)), [], "the preview's origin served something else");
    assert.deepEqual(site.previewAsked.filter((a) => a.path.startsWith("/vm/__")), [], "a file of the package was asked for");
    // The network's own answer, past every worker: the package's four files are not there, nor are the demo's on the editor's origin.
    const status = (origin, path) => new Promise((resolve, reject) => {
      const at = new URL(origin);
      http.get({ host: "127.0.0.1", port: at.port, path, headers: { host: at.host } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
    });
    for (const path of ["/vm/__sw.js", "/vm/__bridge.html", "/vm/__bridge.js", "/vm/__ws.js"]) assert.equal(await status(site.preview, path), 404, path);
    for (const path of [...files, "/vm/8000/", "/vm/__sw.js"]) assert.equal(await status(site.editor, path), 404, `${path} on the editor's origin`);
    assert.equal(await status(site.preview, "/demo/"), 404, "the editor's page on the preview's origin");
  });

  await step("Linux is suspended and resumed, with its terminal and what it had", async () => {
    await guest("echo before > ~/kept.txt");
    await page.evaluate(() => window.__demo.suspend());
    assert.equal(await page.$eval("#status", (el) => el.textContent), "suspended");
    await page.evaluate(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 90_000 });
    assert.equal((await guest("cat ~/kept.txt /work/made.txt")).out, "before\nmade");
  });

  await step("with several terminals, each shows its text as it was written when it is selected after a resume", async () => {
    // How far apart the letters of the terminal that is shown stand, in cells: 1 is as written. Letters drawn
    // while their terminal was hidden are given a cell more each, and stand at nearly 2.
    const spread = () => page.evaluate(() => {
      const shown = [...document.querySelectorAll("#terminal .linux-tab-term")].filter((h) => !h.hidden);
      if (shown.length !== 1) throw new Error(`${shown.length} terminals are shown`);
      const rows = shown[0].querySelector(".xterm-rows");
      const probe = Object.assign(document.createElement("span"), { textContent: "W".repeat(20) });
      probe.style.cssText = "position:absolute;visibility:hidden;letter-spacing:0;white-space:pre";
      rows.append(probe);
      const cell = probe.getBoundingClientRect().width / 20;
      probe.remove();
      let worst = 0;
      let lines = 0;
      for (const row of rows.children) {
        if (row.textContent.trimEnd().length < 8) continue;
        lines++;
        const range = document.createRange();
        range.selectNodeContents(row);
        worst = Math.max(worst, range.getBoundingClientRect().width / row.textContent.length / cell);
      }
      return { lines, worst };
    });
    const terminals = () => page.evaluate(() => window.__demo.session().terminals());
    const list = async (what, mark) => {
      await page.evaluate((line) => window.__demo.session().type(line), `clear; ls -l ${what} | head -12; echo ${mark}\n`);
      await page.waitForFunction((m) => new RegExp(`^${m}$`, "m").test(window.__demo.session().screen()) && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 20_000 }, mark);
    };
    await list("/etc", "listed-one");
    for (const [what, mark] of [["/usr", "listed-two"], ["/", "listed-three"]]) {
      await page.evaluate(() => window.__demo.session().addTerminal());
      await prompt();
      await list(what, mark);
    }
    const before = await terminals();
    assert.deepEqual(before.map((t) => t.active), [false, false, true]);
    assert.ok((await spread()).worst < 1.2, "the letters stand apart before anything was suspended");
    await page.evaluate(() => window.__demo.suspend());
    await page.evaluate(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 90_000 });
    assert.deepEqual(await terminals(), before, "the terminals are not as they were");
    // The one that was active, then each of the others, which were shown for a moment and hidden again as they were taken over.
    for (const t of [before[2], before[0], before[1], before[2]]) {
      await page.evaluate((id) => window.__demo.session().selectTerminal(id), t.id);
      await sleep(400);
      assert.match(await page.evaluate(() => window.__demo.session().screen()), new RegExp(`^listed-${["one", "two", "three"][before.indexOf(t)]}$`, "m"));
      const seen = await spread();
      assert.ok(seen.lines >= 8, `terminal ${t.id} shows ${seen.lines} lines`);
      assert.ok(seen.worst < 1.2, `the letters of terminal ${t.id} stand ${seen.worst.toFixed(2)} cells apart`);
    }
    for (const t of before.slice(1)) await page.evaluate((id) => window.__demo.session().closeTerminal(id), t.id);
    assert.equal((await terminals()).length, 1);
    await prompt();
  });

  await step("a terminal is taken out of the tabs into a box of the page's own, fitted and typed into there, and put back; a suspend puts it back too", async () => {
    const terminals = () => page.evaluate(() => window.__demo.session().terminals().map((t) => [t.id, t.active, t.apart, t.shown]));
    // The terminals that can be seen, by where they are.
    const seen = () => page.evaluate(() => [...document.querySelectorAll(".linux-tab-term")].filter((h) => h.getClientRects().length).map((h) => (h.closest("#apart") ? "apart" : h.closest("#terminal") ? "tabs" : "elsewhere")).sort());
    // The size the shell of the active terminal was told, as "rows cols".
    const size = async () => {
      await page.evaluate(() => window.__demo.session().type("clear; stty size > /tmp/size; echo sized\n"));
      await page.waitForFunction(() => /^sized$/m.test(window.__demo.session().screen()) && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 20_000 });
      return (await guest("cat /tmp/size; rm /tmp/size")).out.split(" ").map(Number);
    };
    const [first] = (await terminals())[0];
    const second = await page.evaluate(() => window.__demo.session().addTerminal());
    await prompt();
    const inTabs = await size();
    assert.deepEqual(await seen(), ["tabs"]);

    await page.evaluate((id) => window.__demo.undock(id), second);
    assert.deepEqual(await terminals(), [[first, false, false, true], [second, true, true, true]]);
    assert.deepEqual(await seen(), ["apart", "tabs"], "the terminal that was taken out and the tab that took its place are both to be seen");
    // It is fitted to the box, which is smaller than the tabs' place, and its shell is told.
    const box = await page.$eval("#apart", (el) => ({ width: el.clientWidth, height: el.clientHeight }));
    const apart = await size();
    assert.ok(apart[1] < inTabs[1] && apart[1] > 20, `${apart[1]} columns in a box of ${box.width}px, ${inTabs[1]} among the tabs`);
    assert.ok(apart[0] >= 5 && apart[0] < 24, `${apart[0]} rows in a box of ${box.height}px`);
    // The box is made wider: the terminal follows, and the one among the tabs is not touched.
    await page.$eval("#apart", (el) => (el.style.width = "640px"));
    await page.waitForFunction(() => true);
    await sleep(300);
    const wider = await size();
    assert.ok(wider[1] > apart[1], `${wider[1]} columns after the box was made wider, ${apart[1]} before`);
    // The other one is typed into by selecting it: both stay where they are.
    await page.evaluate((id) => window.__demo.session().selectTerminal(id), first);
    assert.deepEqual(await terminals(), [[first, true, false, true], [second, false, true, true]]);
    assert.deepEqual(await seen(), ["apart", "tabs"]);
    assert.deepEqual(await size(), inTabs, "the terminal among the tabs was given another size");
    // A click in the one that is apart makes it the one that is typed into.
    const at = await page.$eval("#apart", (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    await page.mouse.click(at.x, at.y);
    await page.waitForFunction((id) => window.__demo.session().terminals().find((t) => t.id === id).active, { timeout: 5000 }, second);
    await page.evaluate(() => window.__demo.session().type("clear; echo typed-apart\n"));
    await page.waitForFunction(() => /^typed-apart$/m.test(window.__demo.session().screen()), { timeout: 10_000 });
    // It is in the box that the words are drawn.
    await page.waitForFunction(() => /typed-apart/.test(document.querySelector("#apart .xterm-rows").textContent), { timeout: 5000 });
    assert.equal(await page.$eval("#terminal", (el) => /typed-apart/.test(el.textContent)), false);

    // Put back, it is a tab again, and the one shown.
    await page.evaluate((id) => window.__demo.dock(id), second);
    assert.deepEqual(await terminals(), [[first, false, false, false], [second, true, false, true]]);
    assert.deepEqual(await seen(), ["tabs"]);
    assert.equal(await page.$eval("#apart", (el) => el.children.length), 0);
    assert.deepEqual(await size(), inTabs);

    // The tab that is not shown can be taken out too; closing the one left among the tabs leaves the keyboard where it is.
    await page.evaluate((id) => window.__demo.undock(id), first);
    assert.deepEqual(await terminals(), [[first, true, true, true], [second, false, false, true]]);
    const third = await page.evaluate(() => window.__demo.session().addTerminal());
    await prompt();
    await page.evaluate((id) => window.__demo.session().selectTerminal(id), first);
    await page.evaluate((id) => window.__demo.session().closeTerminal(id), third);
    assert.deepEqual(await terminals(), [[first, true, true, true], [second, false, false, true]]);
    assert.deepEqual(await seen(), ["apart", "tabs"]);

    // Suspended with one out: it is removed with the rest, and after a resume all are among the tabs.
    await page.evaluate(() => window.__demo.suspend());
    assert.equal(await page.$$eval(".linux-tab-term", (all) => all.length), 0, "a terminal was left in the page");
    await page.evaluate(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 90_000 });
    const after = await terminals();
    assert.deepEqual(after.map((t) => t.slice(1)), [[true, false, true], [false, false, false]]);
    assert.deepEqual(await seen(), ["tabs"]);
    await page.evaluate((id) => window.__demo.session().closeTerminal(id), after[1][0]);
    assert.equal((await terminals()).length, 1);
    await prompt();
  });

  await step("a terminal is put into another window of the browser: made anew there with what it showed, fitted and typed into; the window closed, it is a tab again", async () => {
    const terminals = () => page.evaluate(() => window.__demo.session().terminals().map((t) => [t.id, t.active, t.apart, t.shown]));
    const opened = (act) => Promise.all([new Promise((r) => page.once("popup", r)), act()]).then(([popup]) => popup);
    // What a window's terminals have drawn, line by line, and how many terminals are in it and can be seen.
    const drawn = (win) => win.evaluate(() => [...document.querySelectorAll(".linux-tab-term")].filter((h) => h.getClientRects().length).flatMap((h) => [...h.querySelectorAll(".xterm-rows > div")].map((d) => d.textContent.trimEnd())).join("\n"));
    const hosts = (win, within) => win.evaluate((sel) => { const all = [...document.querySelectorAll(`${sel} .linux-tab-term`)]; return [all.length, all.filter((h) => h.getClientRects().length).length]; }, within);
    const size = async () => {
      await page.evaluate(() => window.__demo.session().type("clear; stty size > /tmp/size; echo sized\n"));
      await page.waitForFunction(() => /^sized$/m.test(window.__demo.session().screen()) && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 20_000 });
      return (await guest("cat /tmp/size; rm /tmp/size")).out.split(" ").map(Number);
    };
    const shows = (win, re) => win.waitForFunction((r) => [...document.querySelectorAll(".linux-tab-term")].some((h) => h.getClientRects().length && new RegExp(r, "m").test([...h.querySelectorAll(".xterm-rows > div")].map((d) => d.textContent.trimEnd()).join("\n"))), { timeout: 10_000 }, re.source);
    const errors0 = errors.length;

    const [first] = (await terminals())[0];
    const second = await page.evaluate(() => window.__demo.session().addTerminal());
    await prompt();
    await page.evaluate(() => window.__demo.session().type("clear; export WHERE=second; echo before-the-move\n"));
    await page.waitForFunction(() => /^before-the-move$/m.test(window.__demo.session().screen()), { timeout: 10_000 });

    // Into a window of its own. Nothing of a terminal can be moved to another window's page: it is made anew
    // there, and shows what the first one showed.
    const own = await opened(() => page.evaluate((id) => window.__demo.toWindow(id), second));
    const ownErrors = [];
    own.on("pageerror", (e) => ownErrors.push(e.message));
    await shows(own, /^before-the-move$/);
    assert.deepEqual(await terminals(), [[first, false, false, true], [second, true, true, true]]);
    assert.deepEqual(await hosts(own, "#place"), [1, 1]);
    assert.deepEqual(await hosts(page, "#terminal"), [1, 1], "the tab that took its place is not the one shown here");
    // It is fitted to that window, and follows when the window changes its size: only that window can tell.
    await own.setViewport({ width: 640, height: 320 });
    await sleep(400);
    const small = await size();
    await own.setViewport({ width: 960, height: 560 });
    await sleep(400);
    const large = await size();
    assert.ok(small[1] > 40 && large[0] > small[0] && large[1] > small[1], `${large} in the larger window, ${small} in the smaller`);
    // It is typed into there, and it is the same shell: the keys go to it, and it is the active one.
    await own.bringToFront();
    await own.mouse.click(200, 100);
    await own.keyboard.type("echo typed-in-$WHERE-window\n");
    await shows(own, /^typed-in-second-window$/);
    assert.match(await page.evaluate(() => window.__demo.session().screen()), /^typed-in-second-window$/m);
    assert.equal(/typed-in-second-window/.test(await drawn(page)), false, "it was drawn in the editor's page too");
    // What a terminal answers of itself was answered when it was first written: filling the new one types nothing.
    assert.doesNotMatch(await page.evaluate(() => window.__demo.session().screen()), /\x1b|\[\?|;\d+R/);
    // The window is closed by the user: its terminal is a tab again, in the page, with what it showed.
    await own.close();
    await page.waitForFunction((id) => window.__demo.session().terminals().find((t) => t.id === id).apart === false, { timeout: 10_000 }, second);
    assert.deepEqual(await terminals(), [[first, false, false, false], [second, true, false, true]]);
    assert.deepEqual(await hosts(page, "#terminal"), [2, 1]);
    await shows(page, /^typed-in-second-window$/);
    await page.bringToFront();
    await page.evaluate(() => window.__demo.session().type("echo back-in-$WHERE\n"));
    await shows(page, /^back-in-second$/);

    // All the tabs in a window of theirs: the two that are there, and one opened afterwards, which is made there.
    const all = await opened(() => page.evaluate(() => window.__demo.tabsToWindow()));
    await shows(all, /^back-in-second$/);
    assert.deepEqual(await hosts(all, "#place"), [2, 1]);
    assert.deepEqual(await hosts(page, "#terminal"), [0, 0]);
    const third = await page.evaluate(() => window.__demo.session().addTerminal());
    await prompt();
    assert.deepEqual(await hosts(all, "#place"), [3, 1]);
    assert.deepEqual(await hosts(page, "#terminal"), [0, 0], "a terminal opened afterwards was made in the editor's page");
    await page.evaluate(() => window.__demo.session().type("clear; echo made-in-the-window\n"));
    await shows(all, /^made-in-the-window$/);
    await all.setViewport({ width: 700, height: 300 });
    await sleep(400);
    const inWindow = await size();
    assert.ok(inWindow[0] < 24 && inWindow[1] > 60, `${inWindow} in a window of 700 by 300`);
    // Another tab is selected: it is the one shown there.
    await page.evaluate((id) => window.__demo.session().selectTerminal(id), first);
    await sleep(300);
    assert.deepEqual(await hosts(all, "#place"), [3, 1]);
    assert.equal(/made-in-the-window/.test(await drawn(all)), false);
    // Back in the page, each with what it showed.
    await page.evaluate(() => window.__demo.tabsBack());
    assert.deepEqual(await hosts(page, "#terminal"), [3, 1]);
    await page.evaluate((id) => window.__demo.session().selectTerminal(id), third);
    await shows(page, /^sized$/); // the last thing written there, when its size was asked
    await page.evaluate((id) => window.__demo.session().selectTerminal(id), second);
    await shows(page, /^back-in-second$/);

    // Suspended with the tabs in their window and one terminal in another: nothing is left in either, and
    // after the resume the tabs are where they are started, in the page.
    const again = await opened(() => page.evaluate(() => window.__demo.tabsToWindow()));
    const apart = await opened(() => page.evaluate((id) => window.__demo.toWindow(id), third));
    await shows(apart, /^sized$/);
    assert.deepEqual([await hosts(again, "#place"), await hosts(apart, "#place")], [[2, 1], [1, 1]]);
    await page.evaluate(() => window.__demo.suspend());
    assert.deepEqual([await hosts(again, "#place"), await hosts(apart, "#place"), await hosts(page, "body")], [[0, 0], [0, 0], [0, 0]], "a terminal was left in a window");
    await page.evaluate(() => window.__demo.closeWindows());
    await page.evaluate(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 90_000 });
    const after = await terminals();
    assert.deepEqual(after.map((t) => t.slice(2)), [[false, false], [false, false], [false, true]].map((x, n) => [x[0], after[n][3]]));
    assert.deepEqual(await hosts(page, "#terminal"), [3, 1]);
    for (const t of after.slice(1)) await page.evaluate((id) => window.__demo.session().closeTerminal(id), t[0]);
    assert.equal((await terminals()).length, 1);
    await prompt();
    assert.deepEqual(ownErrors, []);
    assert.deepEqual(errors.slice(errors0), []);
  });

  await step("the machine's disk is taken out as a file, protected with a passphrase, and put back: what was there then is there again, and a file that is wrong leaves the disk alone", async () => {
    const demo = (fn, ...args) => page.evaluate(fn, ...args);
    const boot = async () => {
      await demo(() => window.__demo.start());
      await prompt();
    };
    await guest("echo as-it-was > ~/state.txt; echo a-secret-key-0451 > ~/key.txt");
    const out = await demo(() => window.__demo.exportDisk("correct horse"));
    assert.equal(out.size, 4 * 2 ** 30);
    assert.ok(out.blocks > 100 && out.bytes > 100_000 && out.bytes < 200 * 2 ** 20, JSON.stringify(out));
    // It is the whole home, keys included: with a passphrase, nothing of it can be read in the file.
    assert.equal(await demo(() => new TextDecoder("latin1").decode(window.__demo.diskFile()).includes("a-secret-key-0451")), false);
    assert.equal(await demo(() => new TextDecoder("latin1").decode(window.__demo.diskFile().subarray(0, 19))), "editor-vmhost-disk\n");
    // The machine goes on, and changes.
    await guest("rm ~/state.txt; echo later > ~/later.txt");
    const changed = async () => assert.equal((await guest("ls ~/state.txt ~/later.txt 2>&1 | tr '\\n' ' '")).out, "ls: cannot access '/home/demo/state.txt': No such file or directory /home/demo/later.txt", "the disk was touched");

    // The wrong passphrase, none, a file of another kernel, a file with a byte changed, and a file cut short:
    // each is refused, and the disk is as it was.
    assert.deepEqual(await demo(() => window.__demo.importDisk("wrong horse")), { failed: "wrong-passphrase", touched: false });
    assert.deepEqual(await demo(() => window.__demo.importDisk()), { failed: "needs-passphrase", touched: false });
    assert.match((await demo(() => window.__demo.importDisk("correct horse", { kernel: "v0.0.0-other", system: "debian" }))).refused, /^It was made with another release of the kernel/);
    // (The file stays in the page: it is too large to pass to and fro.)
    await demo(() => { window.__whole = window.__demo.diskFile().slice(); const b = window.__whole.slice(); b[b.length - 40] ^= 1; window.__demo.setDiskFile(b); });
    assert.deepEqual(await demo(() => window.__demo.importDisk("correct horse")), { failed: "damaged", touched: false });
    await demo(() => window.__demo.setDiskFile(window.__whole.slice(0, window.__whole.length - 5000)));
    assert.deepEqual(await demo(() => window.__demo.importDisk("correct horse")), { failed: "damaged", touched: false });
    await boot();
    await changed();

    // Suspended, and then the file put back: the machine is as it was when the file was made, and it boots
    // (what was suspended was of the disk that went, and is not resumed).
    await demo(() => window.__demo.suspend());
    await demo(() => window.__demo.setDiskFile(window.__whole.slice()));
    const back = await demo(() => window.__demo.importDisk("correct horse"));
    assert.deepEqual(back, { replaced: { size: out.size, blocks: out.blocks } });
    await boot();
    assert.equal(await demo(() => window.__demo.session().resumed), false);
    assert.equal((await guest("cat ~/state.txt ~/key.txt; ls ~/later.txt 2>&1; dmesg | grep -ci 'ext4.*error'")).out, "as-it-was\na-secret-key-0451\nls: cannot access '/home/demo/later.txt': No such file or directory\n0");

    // Without a passphrase: the same way round, and a file that is cut is refused by what gzip ends with.
    await guest("echo second > ~/state.txt");
    const plain = await demo(() => window.__demo.exportDisk());
    await guest("echo third > ~/state.txt");
    await demo(() => { window.__open = window.__demo.diskFile().slice(); window.__demo.setDiskFile(window.__open.slice(0, window.__open.length - 2000)); });
    const cut = await demo(() => window.__demo.importDisk());
    assert.deepEqual([cut.failed, cut.touched], ["the image is damaged or was cut off", false]);
    await demo(() => window.__demo.setDiskFile(window.__open.slice()));
    assert.deepEqual(await demo(() => window.__demo.importDisk()), { replaced: { size: plain.size, blocks: plain.blocks } });
    await boot();
    assert.equal((await guest("cat ~/state.txt")).out, "second");
  });

  await step("a machine has the memory and the disk that were asked for: the disk is grown with what is on it kept and never made smaller, a resumed machine keeps the memory it had, and one with two gigabytes or more cannot be suspended and says so", async () => {
    const demo = (fn, ...args) => page.evaluate(fn, ...args);
    const boot = async (size) => {
      await demo((s) => window.__demo.setSize(s), size);
      await demo(() => window.__demo.start());
      await prompt();
    };
    const sizes = async () => (await guest("free -m | awk '/^Mem:/{print $2}'; df -BM --output=size /data | tail -1 | tr -dc 0-9")).out.split("\n").map(Number);
    // As it is: the default, a gigabyte and four.
    let [memory, disk] = await sizes();
    assert.ok(memory > 900 && memory <= 1024 && disk > 3800 && disk <= 4096, `default: ${memory} MiB, ${disk} MiB of disk`);
    assert.equal(await demo(() => window.__demo.session().memoryMiB), 1024);
    await guest("echo before-it-grew > ~/grown.txt");
    await demo(() => window.__demo.stop());

    // Twice the memory and twice the disk: the next boot has both, and what was on the disk is there.
    await boot({ memoryMiB: 1536, diskBytes: 8 * 2 ** 30 });
    [memory, disk] = await sizes();
    assert.ok(memory > 1400 && memory <= 1536 && disk > 7700 && disk <= 8192, `asked for 1536 and 8 GiB: ${memory} MiB, ${disk} MiB of disk`);
    assert.equal(await demo(() => window.__demo.session().memoryMiB), 1536);
    assert.equal((await guest("cat ~/grown.txt; dmesg | grep -ci 'ext4.*error'")).out, "before-it-grew\n0");

    // Suspended, and resumed with less asked for: it goes on with the memory it had, since that is what was saved.
    await demo(() => window.__demo.suspend());
    await demo((s) => window.__demo.setSize(s), { memoryMiB: 512 });
    await demo(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 90_000 });
    [memory, disk] = await sizes();
    assert.ok(memory > 1400 && disk > 7700, `resumed: ${memory} MiB, ${disk} MiB of disk`);
    assert.equal(await demo(() => window.__demo.session().memoryMiB), 1536);
    await demo(() => window.__demo.stop());

    // Booted with less: the memory is the new, and the disk is not made smaller.
    await boot({ memoryMiB: 512 });
    [memory, disk] = await sizes();
    assert.ok(memory > 400 && memory <= 512 && disk > 7700, `asked for 512 and the default disk: ${memory} MiB, ${disk} MiB of disk`);
    assert.equal((await guest("cat ~/grown.txt")).out, "before-it-grew");
    await demo(() => window.__demo.stop());

    // The most memory that can still be suspended: with half of it full of what is not zeros, it is suspended
    // and resumed with that as it was.
    await boot({ memoryMiB: 2040 });
    assert.equal(await demo(() => window.__demo.session().suspendable), true);
    const filled = (await guest("yes 0123456789abcdef | head -c 900M > /dev/shm/fill; md5sum /dev/shm/fill | cut -c1-12")).out;
    await demo(() => window.__demo.suspend());
    await demo(() => window.__demo.start());
    await page.waitForFunction(() => window.__demo.session()?.resumed === true && /⇒\s*$/.test(window.__demo.session().screen()), { timeout: 120_000 });
    assert.equal((await guest("md5sum /dev/shm/fill | cut -c1-12; rm /dev/shm/fill")).out, filled);
    await demo(() => window.__demo.stop());

    // With more it boots and runs, and says that it cannot be suspended: its memory is more than a browser
    // passes from a worker to its page in one piece. Asked to all the same, it refuses and runs on.
    await boot({ memoryMiB: 2048 });
    assert.equal(await demo(() => window.__demo.session().suspendable), false);
    assert.match(await demo(() => window.__demo.session().suspend().then(() => "suspended", (err) => err.message)), /snapshot: not committed/);
    assert.equal((await guest("echo still-running")).out, "still-running");
    await demo(() => window.__demo.stop());
    // The most that may be asked for.
    await boot({ memoryMiB: 4096 });
    [memory] = await sizes();
    assert.ok(memory > 3900 && memory <= 4096, `asked for 4096: ${memory} MiB`);
    assert.equal(await demo(() => window.__demo.session().suspendable), false);
    await demo(() => window.__demo.stop());

    // What is not a size is refused before anything is started.
    for (const bad of [{ memoryMiB: 100 }, { memoryMiB: 8192 }, { memoryMiB: 1024.5 }, { diskBytes: 2 ** 30 }, { diskBytes: 5 * 2 ** 30 + 1 }, { diskBytes: 128 * 2 ** 30 }]) {
      await demo((s) => window.__demo.setSize(s), bad);
      const said = await demo(() => window.__demo.start().then(() => "started", (err) => err.message));
      assert.match(said, /^A machine's (memory|disk) is between /, JSON.stringify(bad));
    }
    await boot(undefined);
  });

  await step("it is stopped with its disk written out, and boots again with what was installed", async () => {
    await guest("echo on-the-disk > ~/disk.txt");
    await page.evaluate(() => window.__demo.stop());
    await page.evaluate(() => window.__demo.start());
    await prompt();
    assert.equal(await page.evaluate(() => window.__demo.session().resumed), false);
    assert.equal((await guest("cat ~/disk.txt")).out, "on-the-disk");
    await page.evaluate(() => window.__demo.stop());
  });

  await step("the browser refused nothing: the page needs no more than src/page-needs.ts says", async () => {
    // Not the package's: the demo's own development server (vite) puts a client in the page that tries
    // a socket of its own for reloading, on another port. Everything else counts.
    const devServers = (line) => /ws:\/\/localhost:\d+\/\?token=/.test(line);
    const all = [...refused, ...(await page.evaluate(() => window.__refused))].filter((line) => !devServers(line));
    assert.deepEqual(all, [], `refused under the policy "${site.policy}"`);
    assert.deepEqual(errors, []);
  });

  console.log("all demo checks passed");
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  await browser?.close().catch(() => {});
  await site?.close().catch(() => {});
}
process.exit(failed ? 1 : 0);
