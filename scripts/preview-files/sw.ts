// What /vm/__sw.js is made from (scripts/preview-files.mjs): the service
// worker of a preview origin that is the preview's alone.
import { previewWorker, type WorkerScope } from "../../src/preview/service-worker.js";

previewWorker(self as unknown as WorkerScope);
