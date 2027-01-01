// The bridge page of a preview origin that is the preview's alone (see
// protocol.ts for the picture). It sits in the editor's preview frame,
// shows the box's pages in a frame of its own, and relays: the service
// worker gives it each request, and it passes that on to the editor over a
// MessagePort.
//
// It trusts only its parent: the server lets this page be framed by the
// editor's origins and no other (frame-ancestors), so the parent is the editor.

import { VM_PATH } from "./ask.js";
import { WORKER_PATH } from "./files.js";
import type { PageLogEntry } from "./page.js";

/** What the bridge page says of the page in its frame: a look, or why there is none. The editor checks and bounds it again. */
export type Looked = { look: Record<string, unknown> } | { error: string };

/** What the page in `view` shows now, for the editor's "look". */
export function lookAt(view: Pick<HTMLIFrameElement, "contentWindow" | "contentDocument" | "hidden">, html: boolean): Looked {
  let win: (Window & { __previewLog?: unknown }) | null, doc: Document | null, at: RegExpExecArray | null;
  try {
    win = view.contentWindow;
    doc = view.contentDocument;
    at = VM_PATH.exec(win!.location.pathname);
  } catch {
    return { error: "the preview shows a page of another site" };
  }
  if (view.hidden || !doc || !at || !win) return { error: "the preview shows no page of the box" };
  const cut = (value: unknown, max: number) => String(value ?? "").slice(0, max);
  const text = String(doc.body?.innerText ?? "");
  const markup = html ? String(doc.documentElement?.outerHTML ?? "") : null;
  const log = Array.isArray(win.__previewLog) ? (win.__previewLog as Partial<PageLogEntry>[]).slice(-50).map((e) => ({ level: cut(e?.level, 10), text: cut(e?.text, 500) })) : [];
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

/** What is used of the bridge page's window. */
export type BridgeWindow = Pick<Window, "addEventListener" | "postMessage" | "navigator"> & { parent: unknown };

/**
 * Runs the bridge page in `win`: `note` is where it says how it stands, and
 * `view` the frame it shows the box's pages in. It settles when the bridge
 * is ready, or has said why it is not. `worker` is the address of the
 * service worker it registers for the whole origin: the preview's own, or
 * that of an editor whose preview has one of its own.
 */
export function runBridge(win: BridgeWindow, note: HTMLElement, view: HTMLIFrameElement, worker: string = WORKER_PATH): Promise<void> {
  let host: MessagePort | null = null;

  function say(text: string): void {
    note.textContent = text;
    note.hidden = !text;
    view.hidden = !!text;
  }

  async function main(): Promise<void> {
    if (win.parent === win) return say("This page is the editor's preview. It shows nothing by itself.");
    if (!("serviceWorker" in win.navigator)) return say("This browser cannot show previews (no service workers here).");
    const workers = win.navigator.serviceWorker;
    await workers.register(worker, { scope: "/" });
    await workers.ready;

    // Requests from the service worker go to the editor, each with the port its answer comes back on.
    workers.addEventListener("message", (e) => {
      const back = e.ports[0];
      if (e.data?.type === "preview:socket" && back) {
        // A page's WebSocket: the editor speaks it, on that socket's own port.
        if (host) host.postMessage({ type: "socket", socket: e.data.socket }, [back]);
        else back.postMessage({ type: "close", code: 1006, reason: "", clean: false });
        return;
      }
      if (e.data?.type !== "preview:request" || !back) return;
      if (!host) return back.postMessage({ type: "error", status: 503, message: "The preview is not connected to the editor." });
      const body = e.data.request?.body;
      host.postMessage({ type: "request", request: e.data.request }, body ? [back, body] : [back]);
    });
    workers.startMessages();

    win.addEventListener("message", (e) => {
      const port = e.ports[0];
      if (e.source !== win.parent || e.data?.type !== "preview:connect" || !port) return;
      host?.close();
      host = port;
      host.onmessage = (m) => {
        if (m.data?.type === "navigate" && Number.isInteger(m.data.port) && typeof m.data.path === "string") {
          say("");
          view.src = `/vm/${m.data.port}${m.data.path.startsWith("/") ? m.data.path : "/" + m.data.path}`;
        } else if (m.data?.type === "look" && m.ports[0]) {
          m.ports[0].postMessage({ type: "looked", ...lookAt(view, m.data.html === true) });
          m.ports[0].close();
        } else if (m.data?.type === "blank") {
          // The editor closed its pane: the page is let go, and this bridge stays for the preview's other tabs.
          view.src = "about:blank";
          say("Closed.");
        } else if (m.data?.type === "reload") {
          try {
            view.contentWindow!.location.reload();
          } catch {
            view.src = view.src;
          }
        }
      };
    });

    // Tell the editor where the user has got to, for its address bar.
    view.addEventListener("load", () => {
      try {
        const at = view.contentWindow!.location;
        const m = VM_PATH.exec(at.pathname);
        if (m) host?.postMessage({ type: "location", port: Number(m[1]), path: (m[2] || "/") + at.search + at.hash });
      } catch {
        // the page went to another site
      }
    });

    say("Ready.");
    (win.parent as Window).postMessage({ type: "preview:ready" }, "*");
  }

  return main().catch((err: Error) => say(`The preview could not start: ${err.message}`));
}
