export interface LinuxSource {
    /** Where the files are: the path after /linux/<source>/ is appended. */
    base: string;
    /** The paths served (the whole path after the source's name). */
    allow: RegExp;
    /** The paths whose content never changes, which are kept in R2. The others are passed through. */
    stored: RegExp;
    contentType: string;
}
export declare const LINUX_SOURCES: Readonly<Record<string, LinuxSource>>;
export interface LinuxTarget {
    source: LinuxSource;
    /** The object's name in R2. */
    key: string;
    url: string;
    /** Kept in R2, as opposed to passed through. */
    stored: boolean;
}
/** What a path of this route stands for, or null if it is not allowed. */
export declare function linuxTarget(pathname: string): LinuxTarget | null;
/** A validator made from the name alone (FNV-1a): the same whether the bytes come from the upstream or from R2. */
export declare function linuxEtag(key: string): string;
/** The part of an R2 bucket this uses (declared here so that tests need no Workers types). */
export interface CacheBucket {
    head(key: string): Promise<{
        size: number;
    } | null>;
    get(key: string, options?: {
        range?: Headers;
    }): Promise<CacheObject | null>;
    put(key: string, body: ReadableStream, options?: {
        httpMetadata?: {
            contentType?: string;
        };
        customMetadata?: Record<string, string>;
    }): Promise<unknown>;
}
export interface CacheObject {
    size: number;
    /** What part of the object `body` is, when a range was asked for. */
    range?: {
        offset?: number;
        length?: number;
        suffix?: number;
    };
    body: ReadableStream;
}
export interface LinuxProxyEnv {
    LINUX_CACHE: CacheBucket;
    /**
     * Origins of pages on other sites that may use this proxy ("https://editor.example"),
     * separated by spaces. Left out: only pages of the proxy's own site can.
     */
    LINUX_PROXY_ORIGINS?: string;
}
export declare function linuxProxy(request: Request, env: LinuxProxyEnv, ctx: {
    waitUntil(promise: Promise<unknown>): void;
}): Promise<Response>;
