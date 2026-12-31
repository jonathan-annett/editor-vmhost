/** A picture of the preview: PNG bytes and its size in pixels. */
export interface PreviewPicture {
    width: number;
    height: number;
    png: Uint8Array<ArrayBuffer>;
}
/** The largest picture given, in bytes. A larger one is scaled down. */
export declare const MAX_PICTURE_BYTES = 1500000;
/** Whether this browser can capture one element of a tab (Chrome and Edge on a computer). */
export declare function canCapture(): boolean;
export declare class PreviewCapture {
    private stream;
    private video;
    private element;
    private nudged;
    /** Called when the capture ends, by `stop()` or by the browser's own "Stop sharing". */
    onEnd: () => void;
    get active(): boolean;
    /**
     * Starts capturing `element` and nothing else. The element is a box
     * around the preview's frame, with `isolation: isolate`: restricted to
     * the frame's own element (a frame of another site), Chrome gives no
     * picture at all. It
     * has to be called in a click: the browser asks the user and may refuse.
     * Rejects, with nothing left running, if the user did not share this very
     * tab or the capture cannot be limited to the element.
     */
    start(element: HTMLElement): Promise<void>;
    stop(): void;
    /**
     * The preview as it is now. Rejects if nothing is captured or no frame
     * comes (the preview is hidden, or its tab is in the background).
     */
    picture(maxBytes?: number): Promise<PreviewPicture>;
}
