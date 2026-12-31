// The editor's side of the preview (see protocol.ts): an iframe on the
// preview origin, and the answering of what it asks for. It knows nothing
// of Linux: it is given a function that fetches from the box.
import { BRIDGE_PATH, MAX_SOCKETS, MAX_SOCKET_MESSAGE, boxUrl, checkLook, checkRequest, checkSocket, checkSocketUp, previewLocation } from "./protocol.js";
import { runWebSocket } from "./websocket.js";
/** Headers of the browser's request that are not the box's business, or that the box's client sets itself. */
const DROP_REQUEST = new Set(["host", "connection", "content-length", "accept-encoding", "origin", "referer", "cookie", "upgrade", "keep-alive", "transfer-encoding", "te", "trailer", "proxy-authorization"]);
/** Headers of the box's answer that describe the connection, not the content, or that a page may not be given this way. */
const DROP_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "set-cookie", "set-cookie2", "upgrade", "trailer", "proxy-authenticate"]);
/**
 * Answers one relayed request with the box's fetch: a head, the body in
 * chunks, then the end; or an error. `request` is unchecked. `fetch` is null
 * when there is no box to ask (Linux is not running).
 */
export async function answer(request, fetch, reply, signal) {
    const req = checkRequest(request);
    if (!req)
        return reply({ type: "error", status: 400, message: "Not a request the preview answers." });
    const url = boxUrl(req.port, req.path);
    if (!url)
        return reply({ type: "error", status: 400, message: "Not an address in the box." });
    if (!fetch)
        return reply({ type: "error", status: 503, message: "Linux is not running. Start it, and the server in it, then reload." });
    const headers = new Headers();
    for (const [name, value] of req.headers)
        if (!DROP_REQUEST.has(name))
            headers.append(name, value);
    // The answer is passed on byte for byte, and the browser will not undo a compression it did not ask the network for.
    headers.set("accept-encoding", "identity");
    let res;
    try {
        res = await fetch(url, { method: req.method, headers, body: req.body, signal, redirect: "manual" });
    }
    catch (err) {
        if (signal?.aborted)
            return;
        const refused = err.code === "ECONNREFUSED" || /ECONNREFUSED/.test(String(err));
        return reply({
            type: "error",
            status: 502,
            message: refused ? `Nothing is listening on port ${req.port} in Linux. Start your server there, on localhost or all addresses, then reload.` : `The server on port ${req.port} did not answer: ${err.message}`,
        });
    }
    const out = [];
    res.headers.forEach((value, name) => {
        if (DROP_RESPONSE.has(name))
            return;
        out.push([name, name === "location" ? previewLocation(value, req.port) : value]);
    });
    reply({ type: "head", status: res.status, statusText: res.statusText, headers: out });
    try {
        const reader = res.body?.getReader();
        for (;;) {
            const part = await reader?.read();
            if (!part || part.done)
                break;
            if (signal?.aborted)
                return void reader?.cancel().catch(() => { });
            // A copy with a buffer of its own, so that it can be handed over.
            const bytes = part.value.slice().buffer;
            reply({ type: "chunk", bytes }, [bytes]);
        }
        reply({ type: "end" });
    }
    catch (err) {
        if (!signal?.aborted)
            reply({ type: "error", status: 502, message: err.message });
    }
}
/**
 * Speaks one WebSocket for a page of the box: `request` is unchecked, `down`
 * goes to the page, and what the page sends is given to the returned
 * function. `connect` is null when there is no box. `done` is called once,
 * when the socket is over.
 */
export function serveSocket(request, connect, down, done) {
    let socket = null;
    let over = false;
    let waiting = null;
    const end = (code, reason, clean) => {
        if (over)
            return;
        over = true;
        down({ type: "close", code, reason, clean });
        done();
    };
    const req = checkSocket(request);
    if (!req || !connect) {
        // As a browser reports any WebSocket that could not be opened.
        queueMicrotask(() => end(1006, "", false));
    }
    else {
        connect(req.port).then((stream) => {
            if (over)
                return void Promise.resolve(stream.close?.()).catch(() => { });
            socket = runWebSocket(stream, 
            // The page is the box's own, so the box's server is told so: servers that check the origin expect their own.
            { host: `localhost:${req.port}`, path: req.path, protocols: req.protocols, origin: `http://localhost:${req.port}`, maxMessage: MAX_SOCKET_MESSAGE }, {
                onOpen: (protocol) => {
                    down({ type: "open", protocol });
                    if (waiting)
                        socket?.close(waiting.code, waiting.reason);
                },
                onMessage: (data) => (typeof data === "string" ? down({ type: "message", data }) : down({ type: "message", data }, [data])),
                onClose: end,
            });
        }, () => end(1006, "", false));
    }
    return {
        up(message) {
            const m = checkSocketUp(message);
            if (over)
                return;
            // A page that sends what a WebSocket could not is not served further.
            if (!m)
                return void (socket ? socket.abort() : end(1006, "", false));
            if (m.type === "send")
                socket?.send(m.data);
            else if (socket)
                socket.close(m.code, m.reason);
            else
                waiting = m; // closed while connecting: said once it is open, as the RFC wants
        },
        drop() {
            if (socket)
                socket.abort();
            else
                end(1006, "", false);
        },
    };
}
/**
 * The preview's frame and its connection. Put `frame` in the page, then
 * `navigate()`. The frame is the bridge page on the preview origin; the
 * box's pages are shown in a frame inside it.
 */
export class PreviewHost {
    opts;
    frame = document.createElement("iframe");
    port = null;
    wanted = null;
    inFlight = new Set();
    sockets = new Set();
    onMessage = (e) => this.message(e);
    connected;
    /** Settles once the bridge page is connected: from then on the preview origin's pages can be answered. */
    ready = new Promise((resolve) => (this.connected = resolve));
    constructor(opts) {
        this.opts = opts;
        if (new URL(opts.origin).origin === location.origin)
            throw new Error("The preview origin must not be the editor's own.");
        this.frame.className = "preview-frame";
        this.frame.title = "Preview of a server in Linux";
        // Another origin, so scripts and its own origin's storage are safe to allow. It may not navigate the editor away.
        this.frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads");
        this.frame.referrerPolicy = "no-referrer";
        this.frame.src = new URL(BRIDGE_PATH, opts.origin).href;
        window.addEventListener("message", this.onMessage);
    }
    /** Shows http://localhost:<port><path> of the box. */
    navigate(port, path = "/") {
        this.wanted = { port, path: path.startsWith("/") ? path : `/${path}` };
        this.port?.postMessage({ type: "navigate", ...this.wanted });
    }
    reload() {
        this.port?.postMessage({ type: "reload" });
    }
    /** Shows nothing: the page in the frame is let go (its sockets end), and the connection stays for other tabs. */
    blank() {
        this.wanted = null;
        this.port?.postMessage({ type: "blank" });
    }
    /**
     * What the page in the frame shows now, as text (and its markup, with
     * `html`). Rejects with the reason if there is nothing to look at.
     */
    look(html = false, timeoutMs = 3000) {
        const port = this.port;
        if (!port)
            return Promise.reject(new Error("the preview is not connected yet"));
        return new Promise((resolve, reject) => {
            const { port1, port2 } = new MessageChannel();
            const done = (fn) => {
                clearTimeout(timer);
                port1.close();
                fn();
            };
            const timer = setTimeout(() => done(() => reject(new Error("the preview did not answer"))), timeoutMs);
            port1.onmessage = (e) => {
                const seen = checkLook(e.data);
                done(() => (!seen ? reject(new Error("the preview gave no answer that could be read")) : "error" in seen ? reject(new Error(seen.error)) : resolve(seen)));
            };
            port.postMessage({ type: "look", html }, [port2]);
        });
    }
    /** The address of http://localhost:<port><path> of the box on the preview origin. */
    address(port, path = "/") {
        return new URL(`/vm/${port}${path.startsWith("/") ? path : `/${path}`}`, this.opts.origin).href;
    }
    dispose() {
        window.removeEventListener("message", this.onMessage);
        for (const c of this.inFlight)
            c.abort();
        this.inFlight.clear();
        this.dropSockets();
        this.port?.close();
        this.port = null;
        this.frame.remove();
    }
    /** The bridge page says it is ready (again, after a reload of the frame): give it a port of its own. */
    message(e) {
        if (e.origin !== new URL(this.opts.origin).origin || e.source !== this.frame.contentWindow)
            return;
        if (e.data?.type !== "preview:ready")
            return;
        this.port?.close();
        // The bridge page loaded anew, so the pages that had these are gone.
        this.dropSockets();
        const channel = new MessageChannel();
        this.port = channel.port1;
        channel.port1.onmessage = (m) => this.fromBridge(m);
        this.frame.contentWindow.postMessage({ type: "preview:connect" }, new URL(this.opts.origin).origin, [channel.port2]);
        if (this.wanted)
            channel.port1.postMessage({ type: "navigate", ...this.wanted });
        this.connected();
    }
    fromBridge(m) {
        const data = m.data;
        if (data?.type === "location") {
            if (typeof data.port === "number" && typeof data.path === "string")
                this.opts.onLocation?.(data.port, data.path.slice(0, 2048));
            return;
        }
        if (data?.type === "socket")
            return this.socket(m.data.socket, m.ports[0]);
        if (data?.type !== "request")
            return;
        const back = m.ports[0];
        if (!back)
            return;
        const abort = new AbortController();
        this.inFlight.add(abort);
        back.onmessage = (c) => {
            if (c.data?.type === "cancel")
                abort.abort();
        };
        void answer(data.request, this.opts.fetch(), (message, transfer) => back.postMessage(message, transfer ?? []), abort.signal).finally(() => {
            this.inFlight.delete(abort);
            back.close();
        });
    }
    dropSockets() {
        for (const s of [...this.sockets])
            s.drop();
        this.sockets.clear();
    }
    /** A page of the box opened a WebSocket: `back` is that socket's own port. */
    socket(request, back) {
        if (!back)
            return;
        if (this.sockets.size >= MAX_SOCKETS) {
            back.postMessage({ type: "close", code: 1006, reason: "", clean: false });
            return back.close();
        }
        const served = serveSocket(request, this.opts.connect?.() ?? null, (message, transfer) => back.postMessage(message, transfer ?? []), () => {
            this.sockets.delete(served);
            back.close();
        });
        this.sockets.add(served);
        back.onmessage = (e) => served.up(e.data);
        // The page went away without a goodbye (Chrome tells; elsewhere the page's own pagehide does).
        back.addEventListener("close", () => served.drop());
    }
}
