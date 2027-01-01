// The script of a page of the box (see protocol.ts for the picture). The
// preview's service worker puts it at the top of every such page. A
// WebSocket never reaches a service worker, so this replaces the page's
// WebSocket with one that hands the connection to the editor, which speaks
// it to localhost:<port> inside the box.
//
// It also keeps the page's last console messages and errors, for the
// editor's "look" (the bridge page reads them): what a program in the box is
// told when it asks what the preview shows.
//
// Only addresses of the box are taken over: this preview's own host (the
// page's port, or /vm/<port>/…) and localhost:<port>. Any other address is
// the browser's to connect to, as on any page: the socket is one of the
// browser's own, made for the page's class.
import { VM_PATH } from "./ask.js";
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** A value as text, as Web IDL makes a DOMString: a symbol is none, and what the value's own code throws is let through. */
const text = (value) => `${value}`;
/**
 * The subprotocols, as Web IDL converts (DOMString or sequence<DOMString>): an object that can be gone through is
 * a list, each entry made text; anything else is one text (5 is "5", null is "null").
 */
function offered(protocols) {
    if ((typeof protocols !== "object" && typeof protocols !== "function") || protocols === null)
        return [text(protocols)];
    const method = protocols[Symbol.iterator];
    if (method === undefined || method === null)
        return [text(protocols)];
    if (typeof method !== "function")
        throw new TypeError("The subprotocols cannot be gone through.");
    const iterator = method.call(protocols);
    if (Object(iterator) !== iterator)
        throw new TypeError("The subprotocols cannot be gone through.");
    const next = iterator.next;
    const list = [];
    for (;;) {
        const step = next.call(iterator);
        if (Object(step) !== step)
            throw new TypeError("The subprotocols cannot be gone through.");
        if (step.done)
            return list;
        list.push(text(step.value));
    }
}
/**
 * A close code, as a browser converts it. The standard gives close() a [Clamp] unsigned short: the code is made a
 * number as any value is ("3001" is 3001, null is 0, a symbol or a BigInt is a TypeError), no number is 0, and it
 * is held between 0 and 65535. Web IDL then rounds to the nearest whole number; Chrome, which is the measure
 * (npm run check:ws), drops the fraction instead (2999.5 is 2999), and so does this.
 */
function clamped(code) {
    const x = Math.trunc(Math.min(Math.max(+code, 0), 65535));
    return Number.isNaN(x) ? 0 : x;
}
/**
 * What send() is given, as Web IDL takes it (a Blob, an ArrayBuffer, a view of one, or else text): text and bytes
 * as they are, anything else made text. Memory that is shared between threads is refused, itself or under a view,
 * and so is memory that can change its size.
 */
function sendable(data) {
    if (typeof data === "string" || data instanceof Blob)
        return data;
    const view = ArrayBuffer.isView(data);
    const buffer = view ? data.buffer : data;
    if (shared(buffer))
        throw new TypeError("What is sent must not be memory that is shared.");
    if (!view && !(data instanceof ArrayBuffer))
        return text(data);
    if (buffer.resizable)
        throw new TypeError("What is sent must not be memory that can change its size.");
    return data;
}
/** Whether `buffer` is memory shared between threads. It is asked of the memory itself: a page may have no name for its kind. */
function shared(buffer) {
    try {
        Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get.call(buffer);
        return false; // an ArrayBuffer
    }
    catch {
        // not an ArrayBuffer
    }
    try {
        new DataView(buffer);
        return true;
    }
    catch {
        return false; // no memory at all
    }
}
/** A value as the console would show it, more or less. */
export function shown(value) {
    if (typeof value === "string")
        return value;
    if (value instanceof Error)
        return value.stack || String(value);
    try {
        const json = JSON.stringify(value);
        return json === undefined ? String(value) : json;
    }
    catch {
        return String(value);
    }
}
/** Where in the box `url` leads, for a page at `at`: { port, path, href }, or null if it is not the box's. */
export function boxSocket(url, at) {
    let u;
    try {
        u = new URL(String(url), at.href);
    }
    catch {
        return null; // the browser's own WebSocket says what is wrong with it
    }
    if (u.protocol === "http:")
        u.protocol = "ws:";
    if (u.protocol === "https:")
        u.protocol = "wss:";
    if (u.protocol !== "ws:" && u.protocol !== "wss:")
        return null;
    u.hash = "";
    const path = u.pathname + u.search;
    if (u.host === at.host) {
        const m = VM_PATH.exec(u.pathname);
        if (m)
            return { port: Number(m[1]), path: (m[2] || "/") + u.search, href: u.href };
        const own = VM_PATH.exec(at.pathname);
        return own ? { port: Number(own[1]), path, href: u.href } : null;
    }
    if (LOCAL.has(u.hostname))
        return { port: Number(u.port) || (u.protocol === "wss:" ? 443 : 80), path, href: u.href };
    return null;
}
/** Makes `win` a page of the box: keeps its console's last messages, and replaces its WebSocket. Once only. */
export function installPage(win) {
    if (win.__previewLog)
        return;
    const log = [];
    Object.defineProperty(win, "__previewLog", { value: log });
    const note = (level, parts) => {
        let text;
        try {
            text = parts.map(shown).join(" ");
        }
        catch {
            text = "(a message that could not be shown)";
        }
        log.push({ level, text: text.slice(0, 500) });
        if (log.length > 100)
            log.shift();
    };
    for (const [name, level] of [["error", "error"], ["warn", "warn"], ["log", "log"], ["info", "log"]]) {
        const real = win.console[name];
        win.console[name] = function (...parts) {
            note(level, parts);
            return real.apply(this, parts);
        };
    }
    win.addEventListener("error", (e) => {
        const target = e.target;
        // A script, image or style sheet that did not load, or an error nothing caught.
        if (target && target !== win)
            note("error", ["Failed to load " + (target.src || target.href || target.tagName)]);
        else
            note("error", [(e.message || "Error") + (e.filename ? " (" + e.filename + ":" + e.lineno + ")" : "")]);
    }, true);
    win.addEventListener("unhandledrejection", (e) => note("error", ["Unhandled rejection: " + shown(e.reason)]));
    const Native = win.WebSocket;
    if (!Native)
        return;
    // A handler set by name is put among a socket's listeners as the browser does it: not by the page's own
    // addEventListener, which a page may have changed.
    const listen = EventTarget.prototype.addEventListener;
    const unlisten = EventTarget.prototype.removeEventListener;
    /** The sockets that are not over, each with its goodbye for when the page goes away: a page cannot reach it. */
    const open = new Map();
    // The browser's own WebSocket as this script found it: a page has no name for it, so nothing a page changes is there.
    const theirs = Native.prototype;
    /**
     * The sockets of the page's class that are the browser's own, for an address that is not the box's. Such a socket
     * has the page's prototype and none of what this class keeps of a socket of the box: whatever is asked of it is
     * asked of the browser's own attribute or method of that name, with the socket as it is and with exactly what
     * the page gave. Its events are the browser's, told on the socket itself, and its handlers set by name are the
     * browser's too. The browser closes it when the page goes away, and keeps it for as long as it would any other.
     */
    const browsers = new WeakSet();
    class PreviewWebSocket extends EventTarget {
        #port = null;
        #state = 0;
        #url = "";
        #protocol = "";
        /** What was given to send() and is not yet handed to the editor: a Blob that is being read, and whatever was sent after it. */
        #sends = Promise.resolve();
        /** How many of those there are, the page's goodbye among them. */
        #waiting = 0;
        /** The page's goodbye, until it is said to the editor's side: it waits for what was sent before it. */
        #goodbye = null;
        #on = { open: null, message: null, error: null, close: null };
        #calls = {};
        #binaryType = "blob";
        /** Whether the editor's side takes a goodbye with no code: it says so when the socket opens, and one from before does not. */
        #bare = false;
        /** Whether the page was told that the socket is open: one that never was has failed, however it ends. */
        #opened = false;
        /** Whether the page gave the socket up by close() while it was connecting: it is told so by the script, and nothing the editor's side then says is for it. */
        #gaveUp = false;
        constructor(url, protocols = []) {
            // An address must be given, whatever it is: undefined is the address "undefined", and none at all is refused.
            if (arguments.length < 1)
                throw new TypeError("A WebSocket needs an address.");
            // The address is made text once, and the browser's own is given the text.
            const address = text(url);
            const to = boxSocket(address, win.location);
            if (!to) {
                // Not the box's: the browser makes its own socket, at once, for the class the page is making one of, as it
                // does for a class that extends its WebSocket. What it refuses (a bad address, a fragment, subprotocols that
                // are not valid, a page that may not connect there) it throws from here, as it always does.
                const socket = Reflect.construct(Native, [address, protocols], new.target);
                // Made for something that has no prototype to give, it has the browser's own, which to a page is this class's.
                if (Object.getPrototypeOf(socket) === theirs)
                    Object.setPrototypeOf(socket, PreviewWebSocket.prototype);
                browsers.add(socket);
                return socket;
            }
            const list = offered(protocols);
            // An address that leads somewhere has a fragment exactly when it has a "#".
            if (address.includes("#"))
                throw new DOMException("The address of a WebSocket has no fragment.", "SyntaxError");
            if (list.some((p, i) => !TOKEN.test(p) || list.indexOf(p) !== i))
                throw new DOMException("The subprotocols are not valid.", "SyntaxError");
            super();
            this.#url = to.href;
            const worker = win.navigator.serviceWorker?.controller;
            if (!worker) {
                // Told from a task, as a browser does: what the page does in this turn of its loop is in place first.
                const turn = new MessageChannel();
                turn.port1.onmessage = () => {
                    turn.port1.close();
                    this.#closed({ code: 1006, reason: "", clean: false });
                };
                turn.port2.postMessage(null);
                return;
            }
            const { port1, port2 } = new MessageChannel();
            this.#port = port1;
            open.set(this, () => this.#leave());
            port1.onmessage = ({ data }) => {
                // Given up while it was connecting: the page is told of that alone, whatever the editor's side says.
                if (this.#gaveUp)
                    return;
                if (data?.type === "open") {
                    if (this.#state !== 0)
                        return;
                    this.#state = 1;
                    this.#protocol = String(data.protocol || "");
                    this.#bare = Array.isArray(data.features) && data.features.includes("close-no-code");
                    this.#opened = true;
                    this.dispatchEvent(new Event("open"));
                }
                else if (data?.type === "message") {
                    if (this.#state !== 1)
                        return;
                    const value = typeof data.data === "string" ? data.data : this.#binaryType === "arraybuffer" ? data.data : new Blob([data.data]);
                    this.dispatchEvent(new MessageEvent("message", { data: value, origin: new URL(this.#url).origin }));
                }
                else if (data?.type === "close") {
                    this.#closed(data);
                }
            };
            worker.postMessage({ type: "preview:socket", socket: { port: to.port, path: to.path, protocols: list } }, [port2]);
        }
        /**
         * The socket is over: the page is told the close, and before it an error if the connection failed. A close
         * that is not clean is a failure unless the editor's side says there is no error to tell (`error: false`, of a
         * connection that was open and just ended): one from before it says nothing of it, and nothing but false is
         * taken for it, so that an error is told, as it was before every close that is not clean. It is taken only
         * for a socket the page was told is open: one the page closed before that has failed, as a browser's has.
         */
        #closed({ code, reason, clean, error }) {
            if (this.#state === 3)
                return;
            this.#state = 3;
            this.#port?.close();
            open.delete(this);
            if (!clean && !(error === false && this.#opened))
                this.dispatchEvent(new Event("error"));
            this.dispatchEvent(new CloseEvent("close", { code: Number(code) || 1006, reason: String(reason || ""), wasClean: !!clean }));
        }
        get url() {
            return browsers.has(this) ? Reflect.get(theirs, "url", this) : this.#url;
        }
        get readyState() {
            return browsers.has(this) ? Reflect.get(theirs, "readyState", this) : this.#state;
        }
        get protocol() {
            return browsers.has(this) ? Reflect.get(theirs, "protocol", this) : this.#protocol;
        }
        get extensions() {
            return browsers.has(this) ? Reflect.get(theirs, "extensions", this) : "";
        }
        get bufferedAmount() {
            return browsers.has(this) ? Reflect.get(theirs, "bufferedAmount", this) : 0;
        }
        get binaryType() {
            return browsers.has(this) ? Reflect.get(theirs, "binaryType", this) : this.#binaryType;
        }
        set binaryType(value) {
            if (browsers.has(this)) {
                Reflect.set(theirs, "binaryType", value, this);
                return;
            }
            if (!(#state in this))
                throw new TypeError("Illegal invocation");
            // An attribute of an enumeration: the value is made text, and one that is neither of the two is ignored.
            const kind = text(value);
            if (kind === "blob" || kind === "arraybuffer")
                this.#binaryType = kind;
        }
        send(given) {
            if (browsers.has(this))
                return void Reflect.apply(theirs.send, this, arguments);
            if (!(#state in this))
                throw new TypeError("Illegal invocation");
            // Something must be given, whatever it is: undefined is the text "undefined", and nothing at all is refused.
            if (arguments.length < 1)
                throw new TypeError("send() needs something to send.");
            // What is given is converted, and refused if it cannot be sent, before the socket's state is looked at.
            const data = sendable(given);
            if (this.#state === 0)
                throw new DOMException("The WebSocket is still connecting.", "InvalidStateError");
            if (this.#state !== 1)
                return;
            // Whether it is sent was decided here, while the socket is open: a close() that follows does not take it back.
            if (data instanceof Blob)
                return this.#later(data.arrayBuffer(), (value) => this.#hand(value));
            // The page keeps its own bytes: the editor is given a copy.
            const value = typeof data === "string" ? data : data instanceof ArrayBuffer ? data.slice(0) : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            // Handed over at once, unless a Blob sent before it is still being read: then after it, to keep the order.
            if (this.#waiting)
                this.#later(value, (value) => this.#hand(value));
            else
                this.#hand(value);
        }
        /** Hands one message to the editor's side. A socket that is over by now has nowhere to send it: it is dropped, as by a browser. */
        #hand(value) {
            if (this.#state !== 3)
                this.#port.postMessage({ type: "send", data: value }, typeof value === "string" ? [] : [value]);
        }
        /** Does `then` with `what`, once it is there, after everything that waits already. What cannot be had (a Blob that cannot be read) is dropped. */
        #later(what, then) {
            this.#waiting++;
            this.#sends = this.#sends
                .then(() => what)
                .then(then)
                .catch(() => { })
                .then(() => void this.#waiting--);
        }
        /** Says the page's goodbye to the editor's side, once. */
        #bye() {
            const said = this.#goodbye;
            this.#goodbye = null;
            if (said)
                this.#port?.postMessage(said);
        }
        // Neither argument is needed: close.length is 0, as the browser's own.
        close(code = undefined, reason = undefined) {
            if (browsers.has(this))
                return void Reflect.apply(theirs.close, this, arguments);
            if (!(#state in this))
                throw new TypeError("Illegal invocation");
            // Both are converted before either is judged, the code first.
            const given = code === undefined ? undefined : clamped(code);
            const why = reason === undefined ? "" : text(reason);
            if (given !== undefined && !(given === 1000 || (given >= 3000 && given <= 4999))) {
                throw new DOMException("The close code must be 1000, or between 3000 and 4999.", "InvalidAccessError");
            }
            if (new TextEncoder().encode(why).length > 123)
                throw new DOMException("The close reason is too long.", "SyntaxError");
            if (this.#state >= 2)
                return;
            const connecting = this.#state === 0;
            this.#state = 2;
            // With neither a code nor a reason the goodbye has no code, as a browser's. An editor's side that did not say it
            // takes that would drop the socket, and one cannot have said so while the socket is connecting: it is told 1000.
            const said = given === undefined && reason === undefined && this.#bare ? { type: "close" } : { type: "close", code: given ?? 1000, reason: why };
            // After everything that was sent before it: at once, unless some of that still waits to be handed over.
            this.#goodbye = said;
            if (this.#waiting)
                this.#later(null, () => this.#bye());
            else
                this.#bye();
            // A socket closed while it is connecting has failed, as a browser's: the page is told an error and a close
            // with 1006 from a task, by the script itself and whatever the server does, and never that it is open. The
            // goodbye above is for the editor's side, which lets the attempt go; its port is let go once the page is told.
            // (With no service worker in charge there is no port, and the socket's own task tells the page.)
            if (!connecting || !this.#port)
                return;
            this.#gaveUp = true;
            const turn = new MessageChannel();
            turn.port1.onmessage = () => {
                turn.port1.close();
                this.#closed({ code: 1006, reason: "", clean: false });
            };
            turn.port2.postMessage(null);
        }
        /** The page is going away: say goodbye for it, as a browser would. */
        #leave() {
            // Also for a socket whose own goodbye still waits for a Blob to be read: what waits is not sent any more.
            if (this.#state < 2 || this.#goodbye)
                this.#port?.postMessage({ type: "close", code: 1000, reason: "" });
            this.#goodbye = null;
            this.#port?.close();
        }
        /**
         * Sets the handler of an event, as a browser does (the standard's event handler attributes, and Chrome, which
         * is the measure: npm run check:ws). The handler is no listener of the page's: one listener of the socket's
         * own stands for it among the page's, and calls whatever the handler is by then. That listener is added when a
         * handler is set where there was none, which is the handler's place among the listeners; another handler set
         * in its stead has the same place; and it is taken off when the handler is set to none (a handler set after
         * that is the last, as in Chrome: the standard would give it its old place). Any object is kept as the
         * handler and holds its place, and only a function is ever called; anything else is none.
         */
        #handler(type, value) {
            const was = this.#on[type];
            const now = Object(value) === value ? value : null;
            this.#on[type] = now;
            if (was === null && now !== null) {
                listen.call(this, type, (this.#calls[type] ??= (event) => {
                    const fn = this.#on[type];
                    // What the handler throws is let through: it is told like what any listener throws.
                    if (typeof fn === "function" && Reflect.apply(fn, this, [event]) === false)
                        event.preventDefault();
                }));
            }
            else if (was !== null && now === null)
                unlisten.call(this, type, this.#calls[type]);
        }
        get onopen() {
            return browsers.has(this) ? Reflect.get(theirs, "onopen", this) : this.#on.open;
        }
        set onopen(fn) {
            if (browsers.has(this))
                Reflect.set(theirs, "onopen", fn, this);
            else
                this.#handler("open", fn);
        }
        get onmessage() {
            return browsers.has(this) ? Reflect.get(theirs, "onmessage", this) : this.#on.message;
        }
        set onmessage(fn) {
            if (browsers.has(this))
                Reflect.set(theirs, "onmessage", fn, this);
            else
                this.#handler("message", fn);
        }
        get onerror() {
            return browsers.has(this) ? Reflect.get(theirs, "onerror", this) : this.#on.error;
        }
        set onerror(fn) {
            if (browsers.has(this))
                Reflect.set(theirs, "onerror", fn, this);
            else
                this.#handler("error", fn);
        }
        get onclose() {
            return browsers.has(this) ? Reflect.get(theirs, "onclose", this) : this.#on.close;
        }
        set onclose(fn) {
            if (browsers.has(this))
                Reflect.set(theirs, "onclose", fn, this);
            else
                this.#handler("close", fn);
        }
    }
    // To a script that examines it, the class is the browser's own as far as a script can make it: its name, what a
    // socket says it is, and its attributes, constants and methods as Web IDL makes them, enumerable and in the
    // browser's order, the constants fixed on the class and on its prototype.
    const proto = PreviewWebSocket.prototype;
    const again = (name) => {
        const made = Object.getOwnPropertyDescriptor(proto, name);
        delete proto[name];
        Object.defineProperty(proto, name, { ...made, enumerable: true });
    };
    for (const name of ["url", "readyState", "bufferedAmount", "onopen", "onerror", "onclose", "extensions", "protocol", "onmessage", "binaryType"])
        again(name);
    for (const [name, value] of [["CONNECTING", 0], ["OPEN", 1], ["CLOSING", 2], ["CLOSED", 3]]) {
        Object.defineProperty(PreviewWebSocket, name, { value, enumerable: true });
        Object.defineProperty(proto, name, { value, enumerable: true });
    }
    for (const name of ["close", "send"])
        again(name);
    Object.defineProperty(proto, Symbol.toStringTag, { value: "WebSocket", configurable: true });
    Object.defineProperty(PreviewWebSocket, "name", { value: "WebSocket", configurable: true });
    win.addEventListener("pagehide", () => {
        for (const leave of open.values())
            leave();
        open.clear();
    });
    win.WebSocket = PreviewWebSocket;
}
