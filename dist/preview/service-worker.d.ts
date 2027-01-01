/** The preview's own files, kept for when there is no network (never the worker's own). */
export declare const OWN_FILES: string[];
export declare const OWN_CACHE = "preview-own-v1";
/** A window the worker can see. */
export interface WorkerClient {
    readonly url: string;
    postMessage(message: unknown, transfer: Transferable[]): void;
}
interface Waiting {
    waitUntil(work: Promise<unknown>): void;
}
interface FetchAsked {
    readonly request: Request;
    readonly clientId: string;
    respondWith(response: Promise<Response>): void;
}
interface MessageAsked extends Waiting {
    readonly data: unknown;
    readonly ports: readonly MessagePort[];
}
/** What is used of a service worker's global scope (TypeScript has its types only in a library of its own). */
export interface WorkerScope {
    readonly location: {
        readonly origin: string;
        readonly href: string;
    };
    readonly caches: CacheStorage;
    readonly clients: {
        matchAll(options: {
            type: "window";
            includeUncontrolled: boolean;
        }): Promise<readonly WorkerClient[]>;
        get(id: string): Promise<WorkerClient | undefined>;
        claim(): Promise<void>;
    };
    fetch(request: Request): Promise<Response>;
    skipWaiting(): Promise<void>;
    addEventListener(type: "install" | "activate", listener: (event: Waiting) => void): void;
    addEventListener(type: "fetch", listener: (event: FetchAsked) => void): void;
    addEventListener(type: "message", listener: (event: MessageAsked) => void): void;
}
/** Makes `scope` the preview's service worker. */
export declare function previewWorker(scope: WorkerScope): void;
export {};
