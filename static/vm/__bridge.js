// The bridge page of the preview origin (src/client/preview/protocol.ts has
// the picture). It sits in the editor's preview frame, shows the box's pages
// in a frame of its own, and relays: the service worker gives it each
// request, and it passes that on to the editor over a MessagePort.
//
// It trusts only its parent: the server lets this page be framed by the
// editor's origins and no other (frame-ancestors), so the parent is the editor.

const note = document.getElementById("note");
const view = document.getElementById("view");
const VM = /^\/vm\/(\d{1,5})(\/.*)?$/;
let host = null;

function say(text) {
  note.textContent = text;
  note.hidden = !text;
  view.hidden = !!text;
}

/** What the page in the frame shows now, for the editor's "look". The editor checks and bounds it again. */
function look(html) {
  let win, doc, at;
  try {
    win = view.contentWindow;
    doc = view.contentDocument;
    at = VM.exec(win.location.pathname);
  } catch {
    return { error: "the preview shows a page of another site" };
  }
  if (view.hidden || !doc || !at) return { error: "the preview shows no page of the box" };
  const cut = (value, max) => String(value ?? "").slice(0, max);
  const text = String(doc.body?.innerText ?? "");
  const markup = html ? String(doc.documentElement?.outerHTML ?? "") : null;
  const log = Array.isArray(win.__previewLog) ? win.__previewLog.slice(-50).map((e) => ({ level: cut(e?.level, 10), text: cut(e?.text, 500) })) : [];
  return {
    look: {
      port: Number(at[1]),
      path: cut((at[2] || "/") + win.location.search, 2048),
      title: cut(doc.title, 300),
      state: cut(doc.readyState, 20),
      width: win.innerWidth,
      height: win.innerHeight,
      text: cut(text, 20000),
      textCut: text.length > 20000,
      html: markup === null ? null : cut(markup, 60000),
      htmlCut: markup !== null && markup.length > 60000,
      log,
    },
  };
}

async function main() {
  if (window.parent === window) return say("This page is the editor's preview. It shows nothing by itself.");
  if (!("serviceWorker" in navigator)) return say("This browser cannot show previews (no service workers here).");
  await navigator.serviceWorker.register("/vm/__sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;

  // Requests from the service worker go to the editor, each with the port its answer comes back on.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type === "preview:socket" && e.ports[0]) {
      // A page's WebSocket: the editor speaks it, on that socket's own port.
      if (host) host.postMessage({ type: "socket", socket: e.data.socket }, [e.ports[0]]);
      else e.ports[0].postMessage({ type: "close", code: 1006, reason: "", clean: false });
      return;
    }
    if (e.data?.type !== "preview:request" || !e.ports[0]) return;
    if (!host) return e.ports[0].postMessage({ type: "error", status: 503, message: "The preview is not connected to the editor." });
    const body = e.data.request?.body;
    host.postMessage({ type: "request", request: e.data.request }, body ? [e.ports[0], body] : [e.ports[0]]);
  });
  navigator.serviceWorker.startMessages();

  window.addEventListener("message", (e) => {
    if (e.source !== window.parent || e.data?.type !== "preview:connect" || !e.ports[0]) return;
    host?.close();
    host = e.ports[0];
    host.onmessage = (m) => {
      if (m.data?.type === "navigate" && Number.isInteger(m.data.port) && typeof m.data.path === "string") {
        say("");
        view.src = `/vm/${m.data.port}${m.data.path.startsWith("/") ? m.data.path : "/" + m.data.path}`;
      } else if (m.data?.type === "look" && m.ports[0]) {
        m.ports[0].postMessage({ type: "looked", ...look(m.data.html === true) });
        m.ports[0].close();
      } else if (m.data?.type === "blank") {
        // The editor closed its pane: the page is let go, and this bridge stays for the preview's other tabs.
        view.src = "about:blank";
        say("Closed.");
      } else if (m.data?.type === "reload") {
        try {
          view.contentWindow.location.reload();
        } catch {
          view.src = view.src;
        }
      }
    };
  });

  // Tell the editor where the user has got to, for its address bar.
  view.addEventListener("load", () => {
    try {
      const at = view.contentWindow.location;
      const m = VM.exec(at.pathname);
      if (m) host?.postMessage({ type: "location", port: Number(m[1]), path: (m[2] || "/") + at.search + at.hash });
    } catch {
      // the page went to another site
    }
  });

  say("Ready.");
  window.parent.postMessage({ type: "preview:ready" }, "*");
}

main().catch((err) => say(`The preview could not start: ${err.message}`));
