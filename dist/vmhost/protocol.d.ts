/** The port of the box's channel to its host that vmhost uses. */
export declare const VMHOST_PORT = 5005;
export declare const VMHOST_VERSION = "vmhost/1";
/** The largest request read, in bytes, and how long one may take to arrive. */
export declare const MAX_CALL_BYTES: number;
export declare const CALL_TIMEOUT_MS = 5000;
/** The longest message shown, in characters. */
export declare const MAX_TOAST = 200;
/** A question for the user: some choices to pick from, and perhaps a field to type another answer in. */
export interface VmHostQuestion {
    question: string;
    choices: string[];
    /** Whether the user may type an answer of their own. */
    other: boolean;
}
/** The most choices a question may have, and the longest question, choice and typed answer. */
export declare const MAX_CHOICES = 8;
export declare const MAX_QUESTION = 300;
export declare const MAX_CHOICE = 80;
export declare const MAX_ANSWER = 500;
/** The longest a caller may ask the question to wait, in seconds. */
export declare const MAX_ASK_SECONDS = 3600;
/** A call, checked. Paths are as the box wrote them: absolute, in its own file system. */
export type VmHostCall = ({
    action: "ask"; /** Give up after this many ms, if set. */
    timeoutMs: number | null; /** The answer then, if any. */
    fallback: string | null;
} & VmHostQuestion) | {
    action: "open";
    path: string;
} | {
    action: "toast";
    text: string;
} | {
    action: "preview";
    port: number;
    path: string;
    tab: boolean;
} | {
    action: "look";
    html: boolean;
    image: boolean;
} | {
    action: "status";
};
/** What the editor offers. Each resolves to lines for the caller to print, or rejects with a message for it. */
export interface VmHostActions {
    /** Opens a file of the folder in the editor. `path` is the box's: absolute. */
    open(path: string): Promise<string[]>;
    /** Shows a short message to the user. `text` is plain and bounded already. */
    toast(text: string): Promise<string[]>;
    /** Shows a server of the box in the preview, or with `tab` in a browser tab of its own. */
    preview(port: number, path: string, tab: boolean): Promise<string[]>;
    /**
     * What the preview shows now, as lines of text: the page's address,
     * title, console and visible text, and with `html` its markup. For a
     * program that made the page and cannot see it.
     */
    look(html: boolean): Promise<string[]>;
    /**
     * A picture of what the preview shows now, as PNG bytes. Only after the
     * user allowed it, and of the preview alone: never of the editor.
     */
    picture(): Promise<{
        width: number;
        height: number;
        png: Uint8Array;
    }>;
    /** What is open: lines of "name: value". */
    status(): Promise<string[]>;
    /**
     * Puts a question to the user and resolves with the answer: one of the
     * choices, or what they typed. Null if they dismissed it. When `signal`
     * aborts (the caller's time ran out, the box stopped), take the question
     * away; what this resolves to then does not matter.
     */
    ask(question: VmHostQuestion, signal: AbortSignal): Promise<string | null>;
}
/** A message for the caller: not an internal error. */
export declare class VmHostError extends Error {
}
/** A question that got no answer: the caller is told why, and that it is not a failure of the call. */
export declare class VmHostNoAnswer extends Error {
}
/** Text that is safe to show and to print: no control characters, one line, bounded. */
export declare function plain(text: string, max: number): string;
/**
 * Reads a request as it arrived. Throws a VmHostError that says what is
 * wrong with it: the caller is a person or an agent at a terminal.
 */
export declare function parseCall(request: string): VmHostCall;
/** The answer on the wire. */
export declare function formatReply(kind: "ok" | "none" | "error", lines: string[]): string;
/** The largest picture sent to the box, in bytes. */
export declare const MAX_PICTURE_BYTES = 2000000;
/**
 * A picture as the lines of a reply: "image: png WIDTHxHEIGHT BYTES", then
 * the bytes in base64, which the command in the box writes to its file.
 */
export declare function pictureLines(picture: {
    width: number;
    height: number;
    png: Uint8Array;
}): string[];
