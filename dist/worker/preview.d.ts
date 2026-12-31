export interface PreviewEnv {
    /** "https://preview.example": the hostname of this Worker that shows previews. */
    LINUX_PREVIEW_ORIGIN?: string;
    /** The editor's origins, separated by spaces: they may frame the preview. */
    LINUX_PREVIEW_PARENTS?: string;
    ASSETS: {
        fetch(request: Request): Promise<Response>;
    };
}
/** Whether `url` is on the preview origin. */
export declare function isPreviewOrigin(url: URL, env: PreviewEnv): boolean;
/**
 * Whether the preview's origin answers this path at all. It serves its own
 * files under /vm/ and says what it is, and nothing else: above all not the
 * editor's page. An editor used at that address would keep its sessions and
 * folders in the storage of the origin where pages from Linux run.
 */
export declare function servedOnPreview(pathname: string): boolean;
/** The preview origin for an editor at `url`, or null if there is none (or `url` is it). */
export declare function previewOriginFor(url: URL, env: PreviewEnv): string | null;
/**
 * Whether a page of the preview can also be shown in a browser tab of its
 * own. The preview's service worker is registered from inside the editor's
 * frame, and a browser keeps such a worker apart for each top-level site:
 * a tab of the preview origin finds it only if the editor and the preview
 * are the same site. Without the browser's list of what a site is, this
 * takes as one site two hosts under one parent of two labels or more
 * (linux.example.net and preview.example.net), and a preview that is a
 * host under the editor's own (example.net and preview.example.net). That
 * leaves out localhost and the hosts of a shared parent.
 */
export declare function previewTabs(editor: URL, preview: string | null): boolean;
/** The origins that may frame the preview at `url`. */
export declare function previewParents(url: URL, env: PreviewEnv): string[];
/** Answers /vm/*. */
export declare function previewFiles(request: Request, env: PreviewEnv): Promise<Response>;
/** Answers /linux/preview.json: { origin, tabs } for the editor that asks; origin is null if there is no preview. */
export declare function previewConfig(request: Request, env: PreviewEnv): Response;
