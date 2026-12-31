// vmhost: a way for a program inside a box (the Linux panel's machine) to ask
// the page that hosts it for something: open a file in the editor, show a
// message, show the preview. In the box it is the command `vmhost`; here it
// is a listener on a channel only the box can reach.
//
//   box:   vmhost open src/main.js
//            |  one connection per call, over the box's own channel to its host (vsock)
//   page:  serveVmHost(listener, actions)   (server.ts)
//            |  checks the call, then
//          VmHostActions                    (what the editor is willing to do)
//
// Anything in the box can call this: an agent, but also the install script of
// some package. So the list of actions is fixed and short, every argument is
// checked here, and nothing in it reads the editor's storage, reaches another
// folder, or runs code in the page. An action the editor does not offer is
// simply not in its VmHostActions.
//
// The wire format is made for a shell script to write and read, without
// having to quote anything:
//
//   request:  "vmhost/1 <action>\n", then one line per argument, base64 of
//             its UTF-8 bytes, then ".\n"
//   answer:   "ok\n", "none <one line>\n" (a question nobody answered) or
//             "error <one line>\n", then lines of text for the caller to
//             print, then the connection closes
//
// This file imports nothing. It is the same for any editor.
/** The port of the box's channel to its host that vmhost uses. */
export const VMHOST_PORT = 5005;
export const VMHOST_VERSION = "vmhost/1";
/** The largest request read, in bytes, and how long one may take to arrive. */
export const MAX_CALL_BYTES = 16 * 1024;
export const CALL_TIMEOUT_MS = 5000;
/** The longest message shown, in characters. */
export const MAX_TOAST = 200;
/** The most choices a question may have, and the longest question, choice and typed answer. */
export const MAX_CHOICES = 8;
export const MAX_QUESTION = 300;
export const MAX_CHOICE = 80;
export const MAX_ANSWER = 500;
/** The longest a caller may ask the question to wait, in seconds. */
export const MAX_ASK_SECONDS = 3600;
/** A message for the caller: not an internal error. */
export class VmHostError extends Error {
}
/** A question that got no answer: the caller is told why, and that it is not a failure of the call. */
export class VmHostNoAnswer extends Error {
}
function fromBase64(line) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(line))
        return null;
    try {
        const bytes = Uint8Array.from(atob(line), (c) => c.charCodeAt(0));
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    catch {
        return null;
    }
}
/** Text that is safe to show and to print: no control characters, one line, bounded. */
export function plain(text, max) {
    return text
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}
/** An absolute path of the box, normal: no "." or ".." parts, no empty ones, no control characters. */
function boxPath(path) {
    return path.length <= 4096 && path.startsWith("/") && !/[\u0000-\u001f\u007f]/.test(path) && !path.split("/").slice(1).some((part) => part === "" || part === "." || part === "..");
}
/**
 * Reads a request as it arrived. Throws a VmHostError that says what is
 * wrong with it: the caller is a person or an agent at a terminal.
 */
export function parseCall(request) {
    const lines = request.split("\n");
    const end = lines.indexOf(".");
    if (end < 1)
        throw new VmHostError("the request is not complete");
    const [version, action, ...rest] = lines[0].split(" ");
    if (version !== VMHOST_VERSION || rest.length)
        throw new VmHostError(`this host speaks ${VMHOST_VERSION}`);
    const args = [];
    for (const line of lines.slice(1, end)) {
        const arg = fromBase64(line);
        if (arg === null)
            throw new VmHostError("an argument is not text");
        args.push(arg);
    }
    const need = (n, usage) => {
        if (args.length < n || args.length > usage.split(" ").length - 1)
            throw new VmHostError(`usage: vmhost ${usage}`);
    };
    switch (action) {
        case "open": {
            need(1, "open FILE");
            if (!boxPath(args[0]))
                throw new VmHostError("that is not a path");
            return { action, path: args[0] };
        }
        case "toast": {
            need(1, "toast TEXT");
            const text = plain(args[0], MAX_TOAST);
            if (!text)
                throw new VmHostError("there is nothing to show");
            return { action, text };
        }
        case "preview": {
            const tab = args[0] === "--tab";
            if (tab)
                args.shift();
            if (args.length < 1 || args.length > 2)
                throw new VmHostError("usage: vmhost preview [--tab] PORT [PATH]");
            const port = Number(args[0]);
            if (!/^\d{1,5}$/.test(args[0]) || port < 1 || port > 65535)
                throw new VmHostError("a port is a number from 1 to 65535");
            const path = args[1] ?? "/";
            if (!path.startsWith("/") || path.length > 2048 || /[\u0000-\u0020\u007f]/.test(path))
                throw new VmHostError("the path must begin with / and have no spaces");
            return { action, port, path, tab };
        }
        case "look": {
            // The command itself keeps the name of the file a picture goes to: the editor knows nothing of the box's files.
            const flag = args[0] === "--html" || args[0] === "--image" ? args.shift() : undefined;
            // An older command in the box (a machine resumed from before an update) sends the file's name too.
            if (flag === "--image" && args.length)
                throw new VmHostError("this Linux has an older vmhost command: restart Linux from its panel (the disk is kept), then try again");
            if (args.length)
                throw new VmHostError("usage: vmhost look [--html], or vmhost look --image FILE");
            return { action, html: flag === "--html", image: flag === "--image" };
        }
        case "status":
            need(0, "status");
            return { action };
        case "ask":
            return parseAsk(args);
        default:
            throw new VmHostError(`there is no action "${plain(action ?? "", 40)}": try open, toast, preview, look, status or ask`);
    }
}
const ASK_USAGE = "usage: vmhost ask [--other] [--timeout SECONDS [--default CHOICE]] QUESTION [CHOICE...]";
/** `ask`: options first, then the question, then its choices. */
function parseAsk(args) {
    let other = false;
    let seconds = null;
    let fallback = null;
    let at = 0;
    const value = (name) => {
        const arg = args[at];
        if (arg.startsWith(`${name}=`))
            return arg.slice(name.length + 1);
        if (at + 1 >= args.length)
            throw new VmHostError(`${name} needs a value`);
        return args[++at];
    };
    for (; at < args.length && args[at].startsWith("--"); at++) {
        const arg = args[at];
        if (arg === "--") {
            at++;
            break;
        }
        if (arg === "--other")
            other = true;
        else if (arg === "--timeout" || arg.startsWith("--timeout=")) {
            const text = value("--timeout");
            seconds = Number(text);
            if (!/^\d{1,4}$/.test(text) || seconds < 1 || seconds > MAX_ASK_SECONDS)
                throw new VmHostError(`--timeout is a number of seconds from 1 to ${MAX_ASK_SECONDS}`);
        }
        else if (arg === "--default" || arg.startsWith("--default="))
            fallback = plain(value("--default"), MAX_CHOICE);
        else
            throw new VmHostError(`there is no option ${plain(arg, 40)}. ${ASK_USAGE}`);
    }
    const question = plain(args[at] ?? "", MAX_QUESTION);
    if (!question)
        throw new VmHostError(ASK_USAGE);
    const choices = args.slice(at + 1).map((c) => plain(c, MAX_CHOICE));
    if (choices.some((c) => !c))
        throw new VmHostError("a choice is empty");
    if (new Set(choices).size !== choices.length)
        throw new VmHostError("two choices are the same");
    if (choices.length > MAX_CHOICES)
        throw new VmHostError(`a question has at most ${MAX_CHOICES} choices`);
    if (!choices.length && !other)
        throw new VmHostError("give some choices, or --other for an answer to type");
    if (fallback !== null && seconds === null)
        throw new VmHostError("--default is the answer when --timeout runs out: give both");
    if (fallback !== null && !choices.includes(fallback))
        throw new VmHostError("--default must be one of the choices");
    return { action: "ask", question, choices, other, timeoutMs: seconds === null ? null : seconds * 1000, fallback };
}
/** The answer on the wire. */
export function formatReply(kind, lines) {
    const body = lines.map((l) => plain(l, 500));
    return kind === "ok" ? ["ok", ...body, ""].join("\n") : `${kind} ${body[0] || (kind === "none" ? "there was no answer" : "it could not be done")}\n`;
}
/** The largest picture sent to the box, in bytes. */
export const MAX_PICTURE_BYTES = 2_000_000;
/**
 * A picture as the lines of a reply: "image: png WIDTHxHEIGHT BYTES", then
 * the bytes in base64, which the command in the box writes to its file.
 */
export function pictureLines(picture) {
    const { width, height, png } = picture;
    const png8 = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || png.length > MAX_PICTURE_BYTES || !png8.every((b, i) => png[i] === b)) {
        throw new VmHostError("the editor made no picture that can be sent");
    }
    let binary = "";
    for (let i = 0; i < png.length; i += 0x8000)
        binary += String.fromCharCode(...png.subarray(i, i + 0x8000));
    const text = btoa(binary);
    const lines = [`image: png ${width}x${height} ${png.length}`];
    for (let i = 0; i < text.length; i += 400)
        lines.push(text.slice(i, i + 400));
    return lines;
}
