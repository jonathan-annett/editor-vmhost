// How large a machine may be asked to be (src/linux/release.ts): the defaults, the limits, and what is not a size.
import { describe, expect, it } from "vitest";
import { MACHINE_DEFAULT, MACHINE_LIMITS, MAX_SUSPENDABLE_MEMORY_MIB, machineSize } from "../src/linux/release";

const GIB = 2 ** 30;

describe("a machine's size", () => {
  it("is the default where nothing is asked, part by part", () => {
    expect(MACHINE_DEFAULT).toEqual({ memoryMiB: 1024, diskBytes: 4 * GIB });
    expect(machineSize()).toEqual(MACHINE_DEFAULT);
    expect(machineSize({})).toEqual(MACHINE_DEFAULT);
    expect(machineSize({ memoryMiB: 2048 })).toEqual({ memoryMiB: 2048, diskBytes: 4 * GIB });
    expect(machineSize({ diskBytes: 16 * GIB })).toEqual({ memoryMiB: 1024, diskBytes: 16 * GIB });
  });
  it("is what was asked within the limits, both ends included", () => {
    expect(MACHINE_LIMITS).toEqual({ memoryMiB: [512, 4096], diskBytes: [4 * GIB, 64 * GIB] });
    for (const memoryMiB of [512, 513, 2040, 4096]) expect(machineSize({ memoryMiB }).memoryMiB).toBe(memoryMiB);
    for (const gib of [4, 5, 32, 64]) expect(machineSize({ diskBytes: gib * GIB }).diskBytes).toBe(gib * GIB);
  });
  it("is refused when it is not one, in words that say what is", () => {
    for (const memoryMiB of [511, 4097, 0, -1024, 1024.5, NaN, Infinity, "1024" as unknown as number]) expect(() => machineSize({ memoryMiB }), String(memoryMiB)).toThrow(/^A machine's memory is between 512 and 4096 MiB, a whole number: /);
    for (const diskBytes of [GIB, 4 * GIB - 1, 4 * GIB + 1, 65 * GIB, 8, NaN, "8" as unknown as number]) expect(() => machineSize({ diskBytes }), String(diskBytes)).toThrow(/^A machine's disk is between 4 and 64 GiB, a whole number: /);
  });
  it("is never a disk smaller than every machine was made with, and the default can be suspended", () => {
    expect(MACHINE_LIMITS.diskBytes[0]).toBe(MACHINE_DEFAULT.diskBytes);
    expect(MACHINE_DEFAULT.memoryMiB).toBeLessThanOrEqual(MAX_SUSPENDABLE_MEMORY_MIB);
    // Under what a browser passes in one piece, two gigabytes.
    expect(MAX_SUSPENDABLE_MEMORY_MIB * 2 ** 20).toBeLessThan(2 ** 31);
  });
});
