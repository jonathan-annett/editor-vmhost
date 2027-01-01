/** What the page's log keeps of one message. */
export interface PageLogEntry {
    level: "error" | "warn" | "log";
    text: string;
}
/** A value as the console would show it, more or less. */
export declare function shown(value: unknown): string;
/** Where in the box `url` leads, for a page at `at`: { port, path, href }, or null if it is not the box's. */
export declare function boxSocket(url: unknown, at: {
    href: string;
    host: string;
    pathname: string;
}): {
    port: number;
    path: string;
    href: string;
} | null;
/** What is used of the page's window. */
export type PageWindow = Pick<Window, "addEventListener" | "location" | "navigator"> & {
    console: Console;
    WebSocket?: typeof WebSocket;
    __previewLog?: PageLogEntry[];
};
/** Makes `win` a page of the box: keeps its console's last messages, and replaces its WebSocket. Once only. */
export declare function installPage(win: PageWindow): void;
