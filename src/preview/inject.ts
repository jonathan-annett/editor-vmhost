// Putting a script into a page of the box as it streams by (see protocol.ts
// for the picture). A WebSocket never reaches a service worker, so every
// page of the box is given a script that replaces its WebSocket (page.ts):
// this finds the place for it. It imports nothing.

/** How much of a page is looked at for the place to put the script. */
export const LOOK = 4096;

/** Whether an answer with this Content-Type is a page, and so is given the script. */
export function isPage(contentType: string | null): boolean {
  return /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? "");
}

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
export function scriptInjector(script: Uint8Array): Injector {
  let held = new Uint8Array(0);
  let done = false;
  const place = (final: boolean): number | null => {
    // One character a byte, so that a place in the text is a place in the bytes.
    const start = new TextDecoder("latin1").decode(held.subarray(0, LOOK));
    const head = /<head(\s[^>]*)?>/i.exec(start);
    if (!head && !final && held.length < LOOK) return null;
    const m = head ?? /<html(\s[^>]*)?>/i.exec(start) ?? /<!doctype[^>]*>/i.exec(start);
    return m ? m.index + m[0].length : 0;
  };
  const cut = (final: boolean): Uint8Array[] => {
    const at = place(final);
    if (at === null) return [];
    done = true;
    const out = [held.subarray(0, at), script, held.subarray(at)].filter((part) => part.length);
    held = new Uint8Array(0);
    return out;
  };
  return {
    push(bytes) {
      if (done) return [bytes];
      const next = new Uint8Array(held.length + bytes.length);
      next.set(held);
      next.set(bytes, held.length);
      held = next;
      return cut(false);
    },
    flush: () => (done ? [] : cut(true)),
  };
}
