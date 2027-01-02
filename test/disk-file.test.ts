// A machine's disk as one file (src/linux/disk-file.ts): written and read back, protected or not, and what a
// file that is not as it was written comes to. The file is not trusted when it is read.
import { describe, expect, it } from "vitest";
import { DiskFileError, checkInfo, readDiskFile, wholeBody, whyNotHere, writeDiskFile, type DiskFileInfo } from "../src/linux/disk-file";

const fits = { kernel: "v1.2.3-x", system: "debian" };
const about = { fits, size: 4 * 2 ** 30, blocks: 2230, note: "with the tools", made: "2027-01-02T03:04:05.000Z" };

/** A stream of these bytes, in pieces of the given lengths (then whatever is left). */
function streamOf(bytes: Uint8Array, cuts: number[] = []): ReadableStream<Uint8Array> {
  let at = 0;
  const lengths = [...cuts];
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      const n = lengths.shift() ?? bytes.length - at;
      controller.enqueue(bytes.slice(at, at + n));
      at += n;
    },
  });
}
async function all(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const body = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8)) & 255);
const made = async (bytes: Uint8Array, passphrase?: string, cuts?: number[]) => all(await writeDiskFile(about, streamOf(bytes, cuts), passphrase));
const problem = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (err) {
    return err instanceof DiskFileError ? err.problem : `not a DiskFileError: ${err}`;
  }
  return "nothing was wrong";
};
/** Reads a file through, and gives its body. */
const read = async (file: Uint8Array, passphrase?: string, cuts?: number[]) => {
  const opened = await readDiskFile(streamOf(file, cuts));
  return new Uint8Array(await wholeBody(await opened.body(passphrase)));
};

describe("a disk's file, unprotected", () => {
  it("says what it is and gives its body back as it was", async () => {
    const image = body(300_000);
    const file = await made(image);
    expect(new TextDecoder().decode(file.subarray(0, 19))).toBe("editor-vmhost-disk\n");
    const opened = await readDiskFile(streamOf(file, [5, 1, 40, 7]));
    expect(opened.info).toEqual({ version: 1, ...about, protected: null } satisfies DiskFileInfo);
    expect(await all(await opened.body())).toEqual(image);
  });
  it("can be empty, and is read in whatever pieces it comes", async () => {
    expect(await read(await made(new Uint8Array()))).toEqual(new Uint8Array());
    const image = body(5000);
    const file = await made(image, undefined, [1, 2, 3]);
    expect(await read(file, undefined, Array.from({ length: 200 }, () => 13))).toEqual(image);
  });
  it("says whether it is of use here", async () => {
    const { info } = await readDiskFile(streamOf(await made(body(10))));
    expect(whyNotHere(info, fits)).toBeNull();
    expect(whyNotHere(info, { ...fits, kernel: "v9" })).toBe("It was made with another release of the kernel (v1.2.3-x; this is v9).");
    expect(whyNotHere(info, { ...fits, system: "alpine" })).toBe("It was made over another system (debian; this is alpine).");
  });
});

describe("a disk's file, protected", () => {
  it("gives its body back with the passphrase, whatever its size against a piece's", async () => {
    for (const n of [0, 1, (1 << 20) - 1, 1 << 20, (1 << 20) + 1, 3 * (1 << 20) + 17]) {
      const image = body(n);
      const file = await made(image, "correct horse", [100, 70_000]);
      const opened = await readDiskFile(streamOf(file, [3, 900, 1 << 19]));
      expect(opened.info.protected).toMatchObject({ kdf: "PBKDF2-SHA-256", iterations: 600_000, cipher: "AES-256-GCM", chunk: 1 << 20 });
      const back = await all(await opened.body("correct horse"));
      expect(back.length, `${n} bytes`).toBe(n);
      expect(back.every((b, i) => b === image[i]), `${n} bytes`).toBe(true);
    }
  }, 60_000);
  it("has nothing of the body to be seen in it, and is not the same file twice", async () => {
    const image = new TextEncoder().encode("a secret key: hunter2 ".repeat(2000));
    const one = await made(image, "p");
    const two = await made(image, "p");
    expect(new TextDecoder("latin1").decode(one)).not.toContain("hunter2");
    expect(one.length).toBe(two.length);
    expect(one.every((b, i) => b === two[i])).toBe(false);
  });
  it("is refused without its passphrase, and with another", async () => {
    const file = await made(body(5000), "right");
    expect(await problem(() => read(file))).toBe("needs-passphrase");
    expect(await problem(() => read(file, ""))).toBe("needs-passphrase");
    expect(await problem(() => read(file, "wrong"))).toBe("wrong-passphrase");
    expect(await problem(() => read(file, "Right"))).toBe("wrong-passphrase");
    expect((await read(file, "right")).length).toBe(5000);
  });
  it("takes a passphrase in either way of writing its letters", async () => {
    const file = await made(body(100), "caf\u00e9"); // é as one letter
    expect((await read(file, "cafe\u0301")).length).toBe(100); // e and an accent
  });
  it("is not given out when a byte of it was changed, anywhere: header, a piece, its length", async () => {
    const image = body(2 * (1 << 20) + 5000);
    const file = await made(image, "p");
    const headerLength = new DataView(file.buffer).getUint32(19);
    const bodyStart = 19 + 4 + headerLength;
    // In the header: what it says it fits. Still a header as it should be, and not the one that was written.
    const text = new TextDecoder().decode(file.subarray(23, bodyStart));
    const forged = file.slice();
    forged.set(new TextEncoder().encode(text.replace("v1.2.3-x", "v1.2.3-y")), 23);
    expect((await readDiskFile(streamOf(forged))).info.fits.kernel).toBe("v1.2.3-y");
    expect(await problem(() => read(forged, "p"))).toBe("wrong-passphrase"); // the first piece does not open: the header is part of what seals it
    // In a later piece, its last byte (the tag), and in the middle.
    for (const at of [file.length - 1, bodyStart + 4 + (1 << 20) + 16 + 4 + 500]) {
      const changed = file.slice();
      changed[at]! ^= 1;
      expect(await problem(() => read(changed, "p")), `byte ${at}`).toBe("damaged");
    }
    // A piece's length that is none.
    const long = file.slice();
    new DataView(long.buffer).setUint32(bodyStart, 64 << 20);
    expect(await problem(() => read(long, "p"))).toBe("damaged");
  }, 60_000);
  it("is not given out cut short, with a piece left off, or with its pieces in another order", async () => {
    const image = body(2 * (1 << 20) + 5000);
    const file = await made(image, "p");
    const bodyStart = 19 + 4 + new DataView(file.buffer).getUint32(19);
    const piece = 4 + (1 << 20) + 16;
    // Cut in the middle of the last piece, and cleanly after the second (the last left off).
    expect(await problem(() => read(file.subarray(0, file.length - 10), "p"))).toBe("damaged");
    expect(await problem(() => read(file.subarray(0, bodyStart + 2 * piece), "p"))).toBe("damaged");
    // Cleanly after the first: it is then the only piece, and was not sealed as the last.
    expect(await problem(() => read(file.subarray(0, bodyStart + piece), "p"))).toBe("wrong-passphrase");
    // The first two pieces the other way round.
    const swapped = file.slice();
    swapped.set(file.subarray(bodyStart + piece, bodyStart + 2 * piece), bodyStart);
    swapped.set(file.subarray(bodyStart, bodyStart + piece), bodyStart + piece);
    expect(await problem(() => read(swapped, "p"))).toBe("wrong-passphrase");
    // The second piece twice.
    const twice = new Uint8Array(file.length + piece);
    twice.set(file.subarray(0, bodyStart + 2 * piece));
    twice.set(file.subarray(bodyStart + piece), bodyStart + 2 * piece);
    expect(await problem(() => read(twice, "p"))).toBe("damaged");
    // With no body at all.
    expect(await problem(() => read(file.subarray(0, bodyStart), "p"))).toBe("damaged");
  }, 60_000);
  it("is not written with an empty passphrase", async () => {
    await expect(writeDiskFile(about, streamOf(body(1)), "")).rejects.toThrow("An empty passphrase protects nothing.");
  });
});

describe("a file that is not a disk's, or not as one is written", () => {
  const header = (info: unknown) => {
    const json = new TextEncoder().encode(typeof info === "string" ? info : JSON.stringify(info));
    const out = new Uint8Array(19 + 4 + json.length);
    out.set(new TextEncoder().encode("editor-vmhost-disk\n"));
    new DataView(out.buffer).setUint32(19, json.length);
    out.set(json, 23);
    return out;
  };
  const good = { version: 1, ...about, protected: null };
  it("is told from one by its first bytes", async () => {
    for (const bytes of [new Uint8Array(), new TextEncoder().encode("PK\u0003\u0004 a zip"), new TextEncoder().encode("editor-vmhost-dis"), new TextEncoder().encode("editor-vmhost-disk\r\n0000{}")]) expect(await problem(() => readDiskFile(streamOf(bytes)))).toBe("not-a-disk-file");
  });
  it("is refused with a header that is cut, too long, not JSON, or of a newer version", async () => {
    const file = header(good);
    expect(await problem(() => readDiskFile(streamOf(file.subarray(0, file.length - 3))))).toBe("damaged");
    expect(await problem(() => readDiskFile(streamOf(file.subarray(0, 21))))).toBe("not-a-disk-file");
    const huge = header(good);
    new DataView(huge.buffer).setUint32(19, 2 ** 31);
    expect(await problem(() => readDiskFile(streamOf(huge)))).toBe("damaged");
    expect(await problem(() => readDiskFile(streamOf(header("{not json"))))).toBe("damaged");
    expect(await problem(() => readDiskFile(streamOf(header({ ...good, version: 2 }))))).toBe("newer-version");
    expect((await readDiskFile(streamOf(header(good)))).info).toEqual(good);
  });
  it("is refused with a header that is not exactly what is written", () => {
    const p = { kdf: "PBKDF2-SHA-256", iterations: 600_000, salt: btoa("0123456789abcdef"), cipher: "AES-256-GCM", chunk: 1 << 20, nonce: btoa("abcd") };
    expect(checkInfo(good)).toEqual(good);
    expect(checkInfo({ ...good, protected: p })).toEqual({ ...good, protected: p });
    const wrong: unknown[] = [
      null, [], "x", { ...good, extra: 1 }, { ...good, version: 0 }, { ...good, made: "yesterday" }, { ...good, made: 5 },
      { ...good, fits: { kernel: "v1" } }, { ...good, fits: { kernel: "v1", system: "a b" } }, { ...good, fits: { kernel: "../x", system: "debian" } }, { ...good, fits: { ...fits, more: 1 } },
      { ...good, size: 0 }, { ...good, size: 1.5 }, { ...good, size: 2 ** 50 }, { ...good, blocks: -1 }, { ...good, blocks: "9" },
      { ...good, note: "x".repeat(501) }, { ...good, note: "a\u0000b" }, { ...good, note: 7 }, { ...good, protected: undefined }, { ...good, protected: {} },
      // The work a passphrase costs is bounded both ways, and a piece's length above.
      { ...good, protected: { ...p, iterations: 1000 } }, { ...good, protected: { ...p, iterations: 10 ** 9 } }, { ...good, protected: { ...p, chunk: 2 ** 31 } }, { ...good, protected: { ...p, chunk: 16 } },
      { ...good, protected: { ...p, kdf: "none" } }, { ...good, protected: { ...p, cipher: "AES-128-CBC" } }, { ...good, protected: { ...p, salt: btoa("short") } }, { ...good, protected: { ...p, nonce: "!!!!" } }, { ...good, protected: { ...p, extra: 1 } },
    ];
    for (const value of wrong) expect(checkInfo(value), JSON.stringify(value)).toBeNull();
  });
  it("does not write what it would not read", async () => {
    await expect(writeDiskFile({ ...about, note: "x".repeat(501) }, streamOf(body(1)))).rejects.toThrow("cannot be written");
    await expect(writeDiskFile({ ...about, fits: { kernel: "a b", system: "debian" } }, streamOf(body(1)))).rejects.toThrow("cannot be written");
  });
});
