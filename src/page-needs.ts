// What the page that holds the engine must allow, in one place. Data only: no imports.
//
// An editor with a strict content policy has to add exactly these, by name,
// and its owner has to agree to each. They are part of the package's surface
// (SURFACE.json): a release that needs more of the page is never a patch
// release, and needs the owner's word. The package's own check boots Linux
// under a strict policy with these additions and nothing else.

/** Additions to a Content-Security-Policy that otherwise allows scripts and workers of the page's own origin only. */
export const POLICY_ADDITIONS: readonly string[] = [
  // The kernel is WebAssembly, and makes modules while it runs.
  "script-src 'wasm-unsafe-eval'",
  // unkernel starts its kernel's worker from a blob: address.
  "worker-src blob:",
];

/** What the browser must have. Cross-origin isolation is not among them: the machine has one CPU. */
export const BROWSER_NEEDS: readonly string[] = [
  "WebAssembly JSPI (WebAssembly.Suspending, WebAssembly.promising)",
  "the origin private file system, with createWritable",
  "Web Workers",
];

/** Connections the page makes: its policy's connect-src has to cover them. */
export const CONNECTIONS: readonly string[] = [
  "the proxy for the Debian image and archive (an option; the page's own origin by default)",
  "a Wisp relay over wss:, only if the editor gives one",
];
