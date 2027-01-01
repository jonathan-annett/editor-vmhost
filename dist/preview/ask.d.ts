import type { PreviewRequest } from "./protocol.js";
/** A page of the box on the preview origin: /vm/<port>, and the path in the box after it. */
export declare const VM_PATH: RegExp;
/** How long the editor may take to begin its answer. */
export declare const WAIT_MS = 60000;
/** What a request on the preview origin is: one for the box, one to send elsewhere on the origin, or neither. */
export type Where = {
    port: string;
    path: string;
} | {
    redirect: string;
} | null;
/**
 * Where a request for `url` goes. A page from the box also asks for
 * addresses that begin at the root ("/app.js", a link to "/about"). Those
 * belong to the port of the page that asked (`askers` gives the addresses
 * to learn it from: the page's own, then the referrer), and a navigation to
 * one is sent back under /vm/<port>/ so that the page it leads to still
 * says which port it came from. Null: not an address of the preview.
 */
export declare function whereTo(url: URL, navigate: boolean, askers: () => Promise<(string | null | undefined)[]>): Promise<Where>;
/** A short answer in words, from the preview itself. */
export declare function plainText(status: number, message: string): Response;
export interface AskOptions {
    /** The bytes of a script element to put into a page that is navigated to; none if left out. */
    pageScript?: Uint8Array | null;
    /** How long the editor may take to begin its answer. */
    waitMs?: number;
}
/** What is used of a request: a `Request`, or anything like one. */
export type AskedRequest = Pick<Request, "method" | "mode" | "headers" | "arrayBuffer">;
/**
 * Asks the editor for `path` at `port` of the box, and gives its answer as
 * a `Response` that streams. `send` hands the request to the editor (by
 * whatever way there is) together with the port its answer comes back on;
 * `transfer` is what must be handed over with them.
 */
export declare function askBox(request: AskedRequest, to: {
    port: number;
    path: string;
}, send: (request: PreviewRequest, back: MessagePort, transfer: Transferable[]) => void, options?: AskOptions): Promise<Response>;
