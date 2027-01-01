/** A connection: what the other end sends, and where to write to it. */
export interface ByteDuplex {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array>;
    close?(): Promise<void> | void;
}
export interface SocketRequest {
    /** The Host header: "localhost:8000". */
    host: string;
    /** Path and query, beginning with "/". */
    path: string;
    /** Subprotocols offered, in order of preference. */
    protocols: readonly string[];
    /** The Origin header, if one is sent. */
    origin?: string;
    /** How long the handshake may take, in ms. */
    timeoutMs?: number;
    /** The largest message taken, in bytes. */
    maxMessage?: number;
}
export interface SocketEvents {
    /** The handshake is done. `protocol` is the subprotocol the server chose: one of those offered, or "" if none was offered. */
    onOpen(protocol: string): void;
    onMessage(data: string | ArrayBuffer): void;
    /**
     * Always the last call, and called once. `clean` if both sides said goodbye. Not clean, with a code other
     * than 1006: the server broke the protocol or sent too much, and this is the code it was told and why.
     *
     * `failed` tells the two kinds of ending that are not clean apart, as a browser does for a page (it tells an
     * error for the first and none for the second). Failed: the connection could not be made, the server broke
     * the protocol or sent too much, or this side gave it up (close() before it was open, abort()). Not failed: a
     * connection that was open ended with no goodbye from the server, or with none in answer to ours in time.
     */
    onClose(code: number, reason: string, clean: boolean, failed: boolean): void;
}
export interface Socket {
    /** Sends a message. Ignored before onOpen and after closing began. */
    send(data: string | ArrayBuffer | Uint8Array): void;
    /** Says goodbye (or, before onOpen, gives up). With no code, a goodbye with no code and no reason, as a browser's close(). */
    close(code?: number, reason?: string): void;
    /** Drops the connection at once. */
    abort(): void;
}
export declare const DEFAULT_MAX_MESSAGE: number;
/** The Sec-WebSocket-Accept value a server must answer `key` with. */
export declare function acceptFor(key: string): Promise<string>;
/** One frame as sent by a client: masked, as the RFC requires. */
export declare function clientFrame(opcode: number, payload: Uint8Array, mask?: Uint8Array): Uint8Array;
/** A close code a page may give: 1000, or one of the application's own. */
export declare function validCloseCode(code: number): boolean;
/**
 * Opens a WebSocket over `stream` and runs it until it closes. Events come
 * in order: onOpen (unless the handshake fails), messages, then onClose.
 */
export declare function runWebSocket(stream: ByteDuplex, request: SocketRequest, events: SocketEvents): Socket;
