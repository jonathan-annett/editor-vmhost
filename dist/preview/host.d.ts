import { type PreviewLook, type PreviewReply, type SocketDown } from "./protocol.js";
import { type ByteDuplex } from "./websocket.js";
/** Fetches from the box: `url` is http://localhost:<port>/… as seen from inside it. */
export type BoxFetch = (url: string, init: RequestInit) => Promise<Response>;
/** Connects to the box: a stream of bytes to `port` on its own localhost. Rejects if nothing listens there. */
export type BoxConnect = (port: number) => Promise<ByteDuplex>;
/**
 * Answers one relayed request with the box's fetch: a head, the body in
 * chunks, then the end; or an error. `request` is unchecked. `fetch` is null
 * when there is no box to ask (Linux is not running).
 */
export declare function answer(request: unknown, fetch: BoxFetch | null, reply: (message: PreviewReply, transfer?: Transferable[]) => void, signal?: AbortSignal): Promise<void>;
/**
 * Speaks one WebSocket for a page of the box: `request` is unchecked, `down`
 * goes to the page, and what the page sends is given to the returned
 * function. `connect` is null when there is no box. `done` is called once,
 * when the socket is over.
 */
export declare function serveSocket(request: unknown, connect: BoxConnect | null, down: (message: SocketDown, transfer?: Transferable[]) => void, done: () => void): {
    up(message: unknown): void;
    drop(): void;
};
export interface PreviewHostOptions {
    /** The preview origin ("https://preview.example"). Never the editor's own. */
    origin: string;
    /** The box's fetch now, or null if there is no box. Asked at every request. */
    fetch: () => BoxFetch | null;
    /** The box's connect now, for WebSockets, or null if there is no box. Asked at every socket. */
    connect?: () => BoxConnect | null;
    /** The page in the frame changed (the user followed a link). */
    onLocation?: (port: number, path: string) => void;
}
/**
 * The preview's frame and its connection. Put `frame` in the page, then
 * `navigate()`. The frame is the bridge page on the preview origin; the
 * box's pages are shown in a frame inside it.
 */
export declare class PreviewHost {
    private readonly opts;
    readonly frame: HTMLIFrameElement;
    private port;
    private wanted;
    private readonly inFlight;
    private readonly sockets;
    private readonly onMessage;
    private connected;
    /** Settles once the bridge page is connected: from then on the preview origin's pages can be answered. */
    readonly ready: Promise<void>;
    constructor(opts: PreviewHostOptions);
    /** Shows http://localhost:<port><path> of the box. */
    navigate(port: number, path?: string): void;
    reload(): void;
    /** Shows nothing: the page in the frame is let go (its sockets end), and the connection stays for other tabs. */
    blank(): void;
    /**
     * What the page in the frame shows now, as text (and its markup, with
     * `html`). Rejects with the reason if there is nothing to look at.
     */
    look(html?: boolean, timeoutMs?: number): Promise<PreviewLook>;
    /** The address of http://localhost:<port><path> of the box on the preview origin. */
    address(port: number, path?: string): string;
    dispose(): void;
    /** The bridge page says it is ready (again, after a reload of the frame): give it a port of its own. */
    private message;
    private fromBridge;
    private dropSockets;
    /** A page of the box opened a WebSocket: `back` is that socket's own port. */
    private socket;
}
