import { type VmHostActions } from "./protocol.js";
/** One connection from the box: bytes in, bytes or text out. */
export interface VmHostConnection {
    readonly readable: ReadableStream<Uint8Array>;
    readonly writable: WritableStream<Uint8Array | string>;
    close(): void | Promise<void>;
}
/** Where connections come from. `accept` resolves null when there will be no more. */
export interface VmHostListener {
    accept(): Promise<VmHostConnection | null>;
    close(): void;
}
/**
 * Serves vmhost until the listener closes. Returns a function that stops it,
 * and takes away a question that is still open.
 */
export declare function serveVmHost(listener: VmHostListener, actions: Partial<VmHostActions>, log?: (message: string) => void): () => void;
