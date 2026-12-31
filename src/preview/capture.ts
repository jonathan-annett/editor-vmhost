// Pictures of the preview, for a program in the box that made the page and
// cannot see it (vmhost look --image). The browser's own tab capture gives
// real pixels of what the user sees, whatever origin the page is of; it is
// the browser that asks the user, at a click, and shows that the tab is
// shared for as long as it is.
//
// The one rule here: **a picture holds the preview and nothing else.** The
// capture is of this tab, which also shows the editor, so the track is
// restricted to the preview's element (Element Capture, `restrictTo`):
// what lies over or beside it is not in the frames at all. Cropping the
// tab's picture to the element's place would also take in a menu or a
// question lying over it, so a browser that cannot restrict gets no
// capture. This file imports nothing.

/** A picture of the preview: PNG bytes and its size in pixels. */
export interface PreviewPicture {
  width: number;
  height: number;
  png: Uint8Array<ArrayBuffer>;
}

/** The largest picture given, in bytes. A larger one is scaled down. */
export const MAX_PICTURE_BYTES = 1_500_000;

interface RestrictionTargetStatic {
  fromElement(element: Element): Promise<unknown>;
}
type RestrictableTrack = MediaStreamTrack & { restrictTo?: (target: unknown) => Promise<void> };

const restrictionTarget = () => (globalThis as { RestrictionTarget?: RestrictionTargetStatic }).RestrictionTarget;

/** Whether this browser can capture one element of a tab (Chrome and Edge on a computer). */
export function canCapture(): boolean {
  return typeof navigator.mediaDevices?.getDisplayMedia === "function" && !!restrictionTarget();
}

export class PreviewCapture {
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private element: HTMLElement | null = null;
  private nudged = false;
  /** Called when the capture ends, by `stop()` or by the browser's own "Stop sharing". */
  onEnd: () => void = () => {};

  get active(): boolean {
    return this.stream !== null;
  }

  /**
   * Starts capturing `element` and nothing else. The element is a box
   * around the preview's frame, with `isolation: isolate`: restricted to
   * the frame's own element (a frame of another site), Chrome gives no
   * picture at all. It
   * has to be called in a click: the browser asks the user and may refuse.
   * Rejects, with nothing left running, if the user did not share this very
   * tab or the capture cannot be limited to the element.
   */
  async start(element: HTMLElement): Promise<void> {
    if (this.stream) return;
    const targets = restrictionTarget();
    if (!canCapture() || !targets) throw new Error("this browser cannot take a picture of the preview alone");
    const stream = await navigator.mediaDevices.getDisplayMedia({
      // As large as the element is: without these the picture is scaled down to a default size.
      video: { displaySurface: "browser", width: { ideal: 4096 }, height: { ideal: 4096 }, frameRate: { ideal: 10 } },
      audio: false,
      // Chrome's: offer this tab, and only tabs. The user can still pick another; that is refused below.
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
      monitorTypeSurfaces: "exclude",
    } as DisplayMediaStreamOptions);
    const track = stream.getVideoTracks()[0] as RestrictableTrack | undefined;
    try {
      if (!track || track.getSettings().displaySurface !== "browser" || typeof track.restrictTo !== "function") throw new Error("only this tab can be shared, and the browser has to be able to limit it to the preview");
      // Rejects for any tab but this one: an element of this page cannot be found in another.
      await track.restrictTo(await targets.fromElement(element));
    } catch (err) {
      for (const t of stream.getTracks()) t.stop();
      throw new Error(`the preview could not be shared alone, so nothing is shared (${(err as Error).message})`);
    }
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = stream;
    // Not waited for: it settles with the first frame, and none comes while the element does not show.
    void video.play().catch(() => {});
    this.stream = stream;
    this.video = video;
    this.element = element;
    track.addEventListener("ended", () => this.stop());
  }

  stop(): void {
    const stream = this.stream;
    if (!stream) return;
    this.stream = null;
    for (const t of stream.getTracks()) t.stop();
    if (this.video) this.video.srcObject = null;
    this.video = null;
    if (this.element) this.element.style.outline = "";
    this.element = null;
    this.onEnd();
  }

  /**
   * The preview as it is now. Rejects if nothing is captured or no frame
   * comes (the preview is hidden, or its tab is in the background).
   */
  async picture(maxBytes = MAX_PICTURE_BYTES): Promise<PreviewPicture> {
    const video = this.video;
    if (!this.stream || !video) throw new Error("the preview is not shared");
    // The browser sends a frame when the element is painted anew, so a page that stands still sends none: the
    // element is made to paint (an outline nobody sees, on and off) until a frame of now has come.
    let fresh = false;
    const onFrame = () => (fresh = true);
    for (let i = 0; i < 20 && this.stream && !(fresh && video.videoWidth && video.videoHeight); i++) {
      (video as HTMLVideoElement & { requestVideoFrameCallback?: (fn: () => void) => void }).requestVideoFrameCallback?.(onFrame);
      this.nudged = !this.nudged;
      if (this.element) this.element.style.outline = this.nudged ? "1px solid transparent" : "";
      await new Promise((r) => setTimeout(r, 300));
      // A browser without that callback: a frame that is there is taken for one of now.
      if (!("requestVideoFrameCallback" in video)) fresh = true;
    }
    if (!this.stream || !video.videoWidth || !video.videoHeight) throw new Error("no picture came: the preview has to be open, and this tab in front");
    let scale = 1;
    for (;;) {
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d")!.drawImage(video, 0, 0, width, height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("the picture could not be made");
      if (blob.size <= maxBytes || scale < 0.2) return { width, height, png: new Uint8Array(await blob.arrayBuffer()) };
      scale *= 0.75;
    }
  }
}
