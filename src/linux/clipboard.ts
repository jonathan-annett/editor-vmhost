// The clipboard and the Linux terminal. No imports: session.ts uses this
// with xterm, and the tests use it alone.
//
// The guest may put text on the clipboard, and may never read it. A program
// in the guest asks with the escape sequence terminals know as OSC 52
// ("ESC ] 52 ; c ; <base64> BEL"); `pbcopy` in the guest is a script that
// sends it. The same sequence with "?" asks what the clipboard holds: that
// is not answered, because anything running in the guest (an install
// script, say) could then read what the user last copied elsewhere. Pasting
// is always something the user does: a key, or the panel's menu.

/** The longest text the guest may put on the clipboard, as base64 characters. */
export const OSC52_MAX = 4 * 1024 * 1024;

/**
 * The text an OSC 52 request wants on the clipboard, given what follows
 * "52;". Null if it is a question, too long, or not base64 of UTF-8.
 */
export function osc52Text(data: string): string | null {
  const at = data.indexOf(";");
  if (at < 0) return null;
  const payload = data.slice(at + 1);
  if (payload === "?" || payload.length > OSC52_MAX || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return null;
  try {
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Where `pbcopy` is put in the guest. */
export const PBCOPY_PATH = "/usr/local/bin/pbcopy";

/** `pbcopy`: its input goes to the browser's clipboard, by way of the terminal it runs in. */
export const PBCOPY_SCRIPT = `#!/bin/sh
# Put by the editor that hosts this machine. Copies standard input to the clipboard of
# the browser this Linux runs in: it asks the terminal to (OSC 52). Needs to run in the terminal.
if ! { : > /dev/tty; } 2>/dev/null; then
  echo "pbcopy: no terminal to send the text to" >&2
  exit 1
fi
printf '\\033]52;c;%s\\a' "$(base64 -w0)" > /dev/tty
`;

/** What a key in the terminal means for the clipboard, if anything. */
export type ClipboardKey = "copy" | "paste" | null;

/**
 * On a Mac, Cmd+C copies a selection (Cmd+V is the browser's own paste, so
 * it is not named here). Elsewhere Ctrl+Shift+C copies and Ctrl+Shift+V
 * pastes, and Ctrl+C copies when something is selected: without a
 * selection it stays the interrupt key.
 */
export function clipboardKey(e: { key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }, mac: boolean, selected: boolean): ClipboardKey {
  const key = e.key.toLowerCase();
  if (mac) return e.metaKey && !e.ctrlKey && !e.altKey && key === "c" && selected ? "copy" : null;
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (key === "c" && (e.shiftKey || selected)) return "copy";
  if (key === "v" && e.shiftKey) return "paste";
  return null;
}
