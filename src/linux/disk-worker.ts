// The body of a dedicated worker that replaces the machine's disk with an
// image (suspend.ts, `replaceDisk`). It is a file of its own because the
// disk is in the origin private file system, which only opens in a worker,
// and because it needs the kernel's own code for the disk's format: so it
// is, with session.ts, one of the two files that load the kernel package.
// The page never imports it: an editor starts a worker from it, when the
// user asks for a disk to be replaced, and ends the worker after.
//
// THE IMAGE IS NOT TRUSTED, and what is replaced is the user's machine. So
// the image is unpacked and read whole, and must be a disk of the size the
// caller expects, BEFORE anything of the disk that is there is touched: a
// file that is cut, damaged or of another disk is refused with that disk
// as it was. Linux must be stopped: the disk's files are held while it runs.
import { decodeKwsparse, gunzipIfNeeded, importDataDisk } from "unkernel/web";

export type DiskWorkerRequest = { image: ArrayBuffer; size: number };
export type DiskWorkerAnswer = { ok: true; size: number; blocks: number } | { ok: false; error: string; touched: boolean };

/** The kernel's block, and the largest disk that is taken. */
const BLOCK = 4096;
const MAX_DISK = 64 * 2 ** 30;

addEventListener("message", (event: MessageEvent<DiskWorkerRequest>) => {
  void (async (): Promise<DiskWorkerAnswer> => {
    let touched = false;
    try {
      const { image, size } = event.data;
      if (!(image instanceof ArrayBuffer) || !Number.isSafeInteger(size)) throw new Error("not a disk's image");
      const plain = await gunzipIfNeeded(image).catch(() => {
        throw new Error("the image is damaged or was cut off");
      });
      let decoded;
      try {
        decoded = decodeKwsparse(plain);
      } catch {
        throw new Error("the image is not a disk's");
      }
      if (decoded.blockSize !== BLOCK || decoded.size !== size || size < BLOCK || size > MAX_DISK || size % BLOCK !== 0) throw new Error("the image is of another disk than the file says");
      if (decoded.data.length !== decoded.indices.length * BLOCK) throw new Error("the image is damaged or was cut off");
      for (let i = 0, last = -1; i < decoded.indices.length; last = decoded.indices[i++]!) {
        const index = decoded.indices[i]!;
        if (!Number.isSafeInteger(index) || index <= last || index >= size / BLOCK) throw new Error("the image is not a disk's");
      }
      touched = true;
      const done = await importDataDisk(plain, { backend: "opfs", size });
      return { ok: true, size: done.size, blocks: done.blocks };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), touched };
    }
  })().then((answer) => postMessage(answer));
});
