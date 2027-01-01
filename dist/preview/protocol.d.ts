/** The preview origin's own files live under this path; box pages are at /vm/<port>/…. */
export declare const PREVIEW_PREFIX = "/vm/";
export declare const BRIDGE_PATH = "/vm/__bridge.html";
/** A request the preview origin relays: what the browser asked of /vm/<port><path>. */
export interface PreviewRequest {
    /** The port in the box, on its own localhost. */
    port: number;
    /** Path and query, beginning with "/". */
    path: string;
    method: string;
    headers: [string, string][];
    body: ArrayBuffer | null;
}
/** What the host sends back on the request's own port, in this order: one head, chunks, then end or error. */
export type PreviewReply = {
    type: "head";
    status: number;
    statusText: string;
    headers: [string, string][];
} | {
    type: "chunk";
    bytes: ArrayBuffer;
} | {
    type: "end";
} | {
    type: "error";
    status: number;
    message: string;
};
/** The largest request body taken (an upload to the box's server). */
export declare const MAX_REQUEST_BODY: number;
/**
 * A request as it arrived over the port, checked. The other side is the
 * preview origin, where pages from the box run and can reach the bridge:
 * treat everything as hostile. Null if it is not a request we answer.
 */
export declare function checkRequest(x: unknown): PreviewRequest | null;
/**
 * The address in the box for a request: always its own localhost at that
 * port. Null if the path would lead anywhere else.
 */
export declare function boxUrl(port: number, path: string): string | null;
/**
 * A Location header from the box's server, made to stay in the preview:
 * "/login" and "http://localhost:8000/login" both become "/vm/8000/login".
 * Other sites and relative paths are left as they are.
 */
export declare function previewLocation(value: string, port: number): string;
/** A WebSocket a page of the box wants: ws://localhost:<port><path> inside the box. */
export interface PreviewSocket {
    port: number;
    /** Path and query, beginning with "/". */
    path: string;
    /** Subprotocols offered. */
    protocols: string[];
}
/**
 * What the page sends on the socket's port: messages, and one goodbye.
 *
 * A goodbye has a code and a reason, or neither. The form with neither came later (the feature
 * "close-no-code"): it is the page's `close()` with no code, and the server is told a goodbye with no code. An
 * editor from before it takes a goodbye only with a code and drops a page that sends one without, so a script
 * sends that form only to an editor whose open message named the feature, and 1000 to any other.
 */
export type SocketUp = {
    type: "send";
    data: string | ArrayBuffer;
} | {
    type: "close";
    code: number;
    reason: string;
} | {
    type: "close";
    code?: undefined;
    reason?: undefined;
};
/**
 * What the host sends on the socket's port: at most one open, messages, then one close.
 *
 * `features` on the open message came later and may be absent: an editor from before it sends none, and a script
 * from before it does not look at it. It names what this editor takes or says beyond the first form of these
 * messages (`SOCKET_FEATURES`). A script takes an absent list as an empty one, and a name it does not know as
 * nothing.
 *
 * `error` on the close message came later too (the feature "close-no-error"), and is only ever `false`, on a close
 * that is not clean: there is no error to tell the page before this close, because the connection did not fail. It
 * was open and ended with no goodbye from the server, or with none in answer to the page's in time, and a browser
 * tells a page of that with a close event alone. Absent, it means what a close that is not clean always meant: the
 * connection failed, and the page is told an error and then the close. So a script from before it tells an error
 * before every close that is not clean, as it always did, and the script of now does the same when an editor from
 * before it says only `clean`. A script takes nothing but `false` for it, and looks at it only when the close is
 * not clean and the page was told that the socket is open.
 */
export type SocketDown = {
    type: "open";
    protocol: string;
    features?: string[];
} | {
    type: "message";
    data: string | ArrayBuffer;
} | {
    type: "close";
    code: number;
    reason: string;
    clean: boolean;
    error?: false;
};
/**
 * What the editor's side takes or says beyond the first form of the socket's messages, as it tells the page's
 * script when a socket opens. A name is added here with what it stands for, and none is ever taken away or given
 * another meaning.
 *   "close-no-code"   a goodbye from the page with neither code nor reason (`{ type: "close" }`) is taken.
 *   "close-no-error"  a close that is not clean says so when there is no error to tell the page (`error: false`).
 *                     A script need not look for this name: the close message says it itself, or does not.
 */
export declare const SOCKET_FEATURES: readonly string[];
/** WebSockets open at once, over all pages of the preview. */
export declare const MAX_SOCKETS = 32;
/** The largest message passed either way. */
export declare const MAX_SOCKET_MESSAGE: number;
/** A socket request as it arrived, checked like a request (the page is hostile). Null if it is not one. */
export declare function checkSocket(x: unknown): PreviewSocket | null;
/** What a page sent on a socket's port, checked. Null if it is neither a message nor a goodbye. */
export declare function checkSocketUp(x: unknown): SocketUp | null;
/**
 * What the page in the preview's frame shows, as text: for a program in
 * the box that asks (it made the page, and cannot see it). Made by the
 * bridge page from the page itself, so every part of it is the box's word.
 */
export interface PreviewLook {
    port: number;
    /** Path and query in the box. */
    path: string;
    title: string;
    /** document.readyState. */
    state: string;
    /** The frame's size in CSS pixels. */
    width: number;
    height: number;
    /** The page's visible text. */
    text: string;
    textCut: boolean;
    /** The page's markup as it is now, if asked for. */
    html: string | null;
    htmlCut: boolean;
    /** The page's last console messages and errors, oldest first. */
    log: {
        level: "error" | "warn" | "log";
        text: string;
    }[];
}
export declare const MAX_LOOK_TEXT = 20000;
export declare const MAX_LOOK_HTML = 60000;
export declare const MAX_LOOK_LOG = 50;
/** The bridge page's answer to a look, checked and bounded: a look, a reason there is none, or null if it is neither. */
export declare function checkLook(x: unknown): PreviewLook | {
    error: string;
} | null;
/** A look as lines of text for a terminal: what is shown, the console, the visible text, and the markup if it is there. */
export declare function lookLines(look: PreviewLook, width?: number): string[];
