/** What the bridge page says of the page in its frame: a look, or why there is none. The editor checks and bounds it again. */
export type Looked = {
    look: Record<string, unknown>;
} | {
    error: string;
};
/** What the page in `view` shows now, for the editor's "look". */
export declare function lookAt(view: Pick<HTMLIFrameElement, "contentWindow" | "contentDocument" | "hidden">, html: boolean): Looked;
/** What is used of the bridge page's window. */
export type BridgeWindow = Pick<Window, "addEventListener" | "postMessage" | "navigator"> & {
    parent: unknown;
};
/**
 * Runs the bridge page in `win`: `note` is where it says how it stands, and
 * `view` the frame it shows the box's pages in. It settles when the bridge
 * is ready, or has said why it is not. `worker` is the address of the
 * service worker it registers for the whole origin: the preview's own, or
 * that of an editor whose preview has one of its own.
 */
export declare function runBridge(win: BridgeWindow, note: HTMLElement, view: HTMLIFrameElement, worker?: string): Promise<void>;
