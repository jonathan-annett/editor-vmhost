/** How much of a page is looked at for the place to put the script. */
export declare const LOOK = 4096;
/** Whether an answer with this Content-Type is a page, and so is given the script. */
export declare function isPage(contentType: string | null): boolean;
export interface Injector {
    /** The next bytes of the page: what to pass on now (nothing, while the place is still looked for). */
    push(bytes: Uint8Array): Uint8Array[];
    /** The page has ended: what is still held. */
    flush(): Uint8Array[];
}
/**
 * Puts `script` (the bytes of a script element) into an HTML page as it
 * streams by: first thing in <head>, so that it runs before the page's own
 * scripts (after <html> or the doctype if there is no <head>; never before
 * the doctype, which would change how the page is laid out).
 */
export declare function scriptInjector(script: Uint8Array): Injector;
