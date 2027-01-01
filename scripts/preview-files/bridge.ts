// What /vm/__bridge.js is made from (scripts/preview-files.mjs): the bridge
// page's script, run in the page that bridge-page.ts makes.
import { runBridge } from "../../src/preview/bridge.js";
import { NOTE_ID, VIEW_ID } from "./bridge-page.js";

void runBridge(window, document.getElementById(NOTE_ID)!, document.getElementById(VIEW_ID) as HTMLIFrameElement);
