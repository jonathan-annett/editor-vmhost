/** Additions to a Content-Security-Policy that otherwise allows scripts and workers of the page's own origin only. */
export declare const POLICY_ADDITIONS: readonly string[];
/** What the browser must have. Cross-origin isolation is not among them: the machine has one CPU. */
export declare const BROWSER_NEEDS: readonly string[];
/** Connections the page makes: its policy's connect-src has to cover them. */
export declare const CONNECTIONS: readonly string[];
