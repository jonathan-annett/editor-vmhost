// What /vm/__bridge.html is made from (scripts/preview-files.mjs): the bridge
// page, which holds the frame the box's pages are shown in, and its script.
import { BRIDGE_SCRIPT_PATH } from "../../src/preview/files.js";

/** Where the bridge page says how it stands. */
export const NOTE_ID = "note";
/** The frame the box's pages are shown in. */
export const VIEW_ID = "view";

export const BRIDGE_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Preview</title>
    <style>
      html, body { margin: 0; height: 100%; background: #fff; }
      iframe { border: 0; width: 100%; height: 100%; display: block; }
      #${NOTE_ID} { font: 13px/1.5 system-ui, sans-serif; color: #555; padding: 14px; }
    </style>
  </head>
  <body>
    <div id="${NOTE_ID}">Connecting the preview…</div>
    <iframe id="${VIEW_ID}" title="Page from Linux" hidden></iframe>
    <script type="module" src="${BRIDGE_SCRIPT_PATH}"></script>
  </body>
</html>
`;
