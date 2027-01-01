// The demo's own names on its preview origin. An editor whose preview has a
// service worker and pages of its own has names like these, and none of the
// package's: the package's files (static/vm/) are not served here at all.
// They begin alike, so that the worker can tell them from a page of the box.

/** What every address of the demo's own on the preview origin begins with. */
export const OWN = "/__demo/";
/** The demo's service worker, for the whole preview origin. */
export const WORKER = `${OWN}worker.js`;
/** The page in the editor's frame, which shows the box's pages in a frame of its own. */
export const BRIDGE = `${OWN}bridge.html`;
export const BRIDGE_SCRIPT = `${OWN}bridge.js`;
/** The script the worker puts into every page of the box. */
export const PAGE_SCRIPT = `${OWN}page.js`;
/** Something the worker answers by itself: what it did before it had a preview. */
export const HELLO = `${OWN}hello`;
export const HELLO_TEXT = "from the demo's own worker";

export const BRIDGE_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>The demo's preview</title>
    <style>
      html, body { margin: 0; height: 100%; background: #fff; }
      iframe { border: 0; width: 100%; height: 100%; display: block; }
      #note { font: 13px/1.5 system-ui, sans-serif; color: #555; padding: 14px; }
    </style>
  </head>
  <body>
    <div id="note">Connecting the demo's preview…</div>
    <iframe id="view" title="Page from Linux" hidden></iframe>
    <script src="${BRIDGE_SCRIPT}"></script>
  </body>
</html>
`;
