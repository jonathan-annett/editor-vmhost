import { describe, expect, it } from "vitest";
import { clipboardKey, osc52Text, OSC52_MAX, PBCOPY_SCRIPT } from "../src/linux/clipboard";

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const key = (key: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({ key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });

describe("what the guest may put on the clipboard (OSC 52)", () => {
  it("decodes UTF-8 text", () => {
    expect(osc52Text(`c;${b64("héllo ✓\nline 2")}`)).toBe("héllo ✓\nline 2");
    expect(osc52Text(`;${b64("x")}`)).toBe("x");
  });
  it("never answers a question about the clipboard", () => {
    expect(osc52Text("c;?")).toBeNull();
  });
  it("refuses what is not base64 of UTF-8, or too long", () => {
    expect(osc52Text("c")).toBeNull();
    expect(osc52Text("c;not base64!")).toBeNull();
    expect(osc52Text(`c;${btoa("\xff\xfe")}`)).toBeNull();
    expect(osc52Text(`c;${"A".repeat(OSC52_MAX + 4)}`)).toBeNull();
  });
});

describe("clipboard keys in the terminal", () => {
  it("on a Mac, Cmd+C copies a selection and Ctrl+C is always the interrupt", () => {
    expect(clipboardKey(key("c", { metaKey: true }), true, true)).toBe("copy");
    expect(clipboardKey(key("c", { metaKey: true }), true, false)).toBeNull();
    expect(clipboardKey(key("c", { ctrlKey: true }), true, true)).toBeNull();
    expect(clipboardKey(key("v", { metaKey: true }), true, false)).toBeNull(); // the browser's own paste
  });
  it("elsewhere, Ctrl+C copies only when something is selected", () => {
    expect(clipboardKey(key("c", { ctrlKey: true }), false, false)).toBeNull();
    expect(clipboardKey(key("c", { ctrlKey: true }), false, true)).toBe("copy");
    expect(clipboardKey(key("C", { ctrlKey: true, shiftKey: true }), false, false)).toBe("copy");
    expect(clipboardKey(key("V", { ctrlKey: true, shiftKey: true }), false, false)).toBe("paste");
    expect(clipboardKey(key("v", { ctrlKey: true }), false, false)).toBeNull();
  });
});

describe("pbcopy", () => {
  it("only writes: it sends no question", () => {
    expect(PBCOPY_SCRIPT).toContain("]52;c;%s");
    expect(PBCOPY_SCRIPT).not.toContain("?");
  });
});
