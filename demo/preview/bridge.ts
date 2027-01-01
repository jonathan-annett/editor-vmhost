// The script of the demo's own page on its preview origin: the package's
// bridge, with the demo's worker in place of the package's.
import { runBridge } from "../../src/preview/bridge";
import { WORKER } from "./site";

void runBridge(window, document.getElementById("note")!, document.getElementById("view") as HTMLIFrameElement, WORKER);
