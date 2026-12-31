/** The longest text the guest may put on the clipboard, as base64 characters. */
export declare const OSC52_MAX: number;
/**
 * The text an OSC 52 request wants on the clipboard, given what follows
 * "52;". Null if it is a question, too long, or not base64 of UTF-8.
 */
export declare function osc52Text(data: string): string | null;
/** Where `pbcopy` is put in the guest. */
export declare const PBCOPY_PATH = "/usr/local/bin/pbcopy";
/** `pbcopy`: its input goes to the browser's clipboard, by way of the terminal it runs in. */
export declare const PBCOPY_SCRIPT = "#!/bin/sh\n# Put by the editor that hosts this machine. Copies standard input to the clipboard of\n# the browser this Linux runs in: it asks the terminal to (OSC 52). Needs to run in the terminal.\nif ! { : > /dev/tty; } 2>/dev/null; then\n  echo \"pbcopy: no terminal to send the text to\" >&2\n  exit 1\nfi\nprintf '\\033]52;c;%s\\a' \"$(base64 -w0)\" > /dev/tty\n";
/** What a key in the terminal means for the clipboard, if anything. */
export type ClipboardKey = "copy" | "paste" | null;
/**
 * On a Mac, Cmd+C copies a selection (Cmd+V is the browser's own paste, so
 * it is not named here). Elsewhere Ctrl+Shift+C copies and Ctrl+Shift+V
 * pastes, and Ctrl+C copies when something is selected: without a
 * selection it stays the interrupt key.
 */
export declare function clipboardKey(e: {
    key: string;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    metaKey: boolean;
}, mac: boolean, selected: boolean): ClipboardKey;
