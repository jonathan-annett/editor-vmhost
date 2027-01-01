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
export interface PreviewLinkOptions {
    /** The box's fetch now, or null if there is no box. Asked at every request. */
    fetch: () => BoxFetch | null;
    /** The box's connect now, for WebSockets, or null if there is no box. Asked at every socket. */
    connect?: () => BoxConnect | null;
    /** The page in the frame changed (the user followed a link). */
    onLocation?: (port: number, path: string) => void;
}
/**
 * The editor's end of the port to its preview: what arrives on it is
 * answered with the box's fetch and connect, and the other end is told
 * where to go. It makes no frame and knows no origin.
 *
 * An editor whose preview has a service worker and pages of its own gives
 * the port it has to them with `take()`. Where that port leads is then the
 * editor's to answer for: nothing here can tell, and **pages of the box
 * must never be shown on the editor's own origin**. What arrives is
 * checked all the same, whoever sends it. An editor that gives the preview
 * an origin to itself uses `PreviewHost`, which makes the port.
 */
export declare class PreviewLink {
    private readonly link;
    private port;
    private wanted;
    private readonly inFlight;
    private readonly sockets;
    constructor(link: PreviewLinkOptions);
    /**
     * Takes `port` as the way to the preview, in place of the one before.
     * The other end began anew, so the pages that had sockets are gone, and
     * it is told where to go if that was said before.
     */
    take(port: MessagePort): void;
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
    /** Ends what is being answered, and lets the port go. */
    dispose(): void;
    private fromBridge;
    private dropSockets;
    /** A page of the box opened a WebSocket: `back` is that socket's own port. */
    private socket;
}
export interface PreviewHostOptions extends PreviewLinkOptions {
    /** The preview origin ("https://preview.example"). Never the editor's own. */
    origin: string;
    /**
     * A frame of the editor's own making, for an editor whose preview has
     * pages of its own in place of the bridge page: it shows a page on the
     * preview origin that does as the bridge page does (bridge.ts). Nothing
     * of it is set or changed here: its address, what it is allowed and its
     * place in the page are the editor's. It is heard only while its page is
     * on `origin`. Left out, the frame is made here, and shows the bridge page.
     */
    frame?: HTMLIFrameElement;
}
/**
 * The preview's frame and its connection. Put `frame` in the page, then
 * `navigate()`. The frame is the bridge page on the preview origin; the
 * box's pages are shown in a frame inside it.
 */
export declare class PreviewHost extends PreviewLink {
    private readonly opts;
    readonly frame: HTMLIFrameElement;
    private readonly onMessage;
    private connected;
    /** Settles once the bridge page is connected: from then on the preview origin's pages can be answered. */
    readonly ready: Promise<void>;
    constructor(opts: PreviewHostOptions);
    /** The address of http://localhost:<port><path> of the box on the preview origin. */
    address(port: number, path?: string): string;
    dispose(): void;
    /** The bridge page says it is ready (again, after a reload of the frame): give it a port of its own. */
    private message;
}
