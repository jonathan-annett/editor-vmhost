// The names of the preview origin's own files (see protocol.ts for the
// picture), for an editor that gives the preview an origin to itself. It
// imports nothing.

/** The service worker of the preview origin. Its scope is the whole origin. */
export const WORKER_PATH = "/vm/__sw.js";
/** The bridge page's script. */
export const BRIDGE_SCRIPT_PATH = "/vm/__bridge.js";
/** The script put into every page of the box. */
export const PAGE_SCRIPT_PATH = "/vm/__ws.js";
