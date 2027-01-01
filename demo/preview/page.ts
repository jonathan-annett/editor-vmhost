// The script the demo's worker puts into every page of the box: the
// package's, served by the demo at an address of its own.
import { installPage } from "../../src/preview/page";

installPage(window);
