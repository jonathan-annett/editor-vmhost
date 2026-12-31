// The page's side of vmhost (see protocol.ts): takes connections from the
// box, one call each, and answers them with the editor's actions. It knows
// neither Linux nor the editor: it is given something to accept connections
// from, and the actions.
import { CALL_TIMEOUT_MS, formatReply, MAX_ANSWER, MAX_CALL_BYTES, parseCall, plain, VmHostError, VmHostNoAnswer, pictureLines } from "./protocol.js";
/** A message at most this often, and no more than this many a minute: nothing in the box can bury the screen. */
const TOAST_GAP_MS = 400;
const TOASTS_A_MINUTE = 20;
/** Calls answered at once. A question waits for the user, and must not hold the others up. */
const MAX_CALLS = 8;
/** After a question is closed, the next may not come sooner than this: time to see that it is another. */
const ASK_GAP_MS = 500;
/** Reads the request: up to its end line, the size limit or the time limit. */
async function readCall(conn) {
    const reader = conn.readable.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    const timer = setTimeout(() => void reader.cancel().catch(() => { }), CALL_TIMEOUT_MS);
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.length;
            if (size > MAX_CALL_BYTES)
                throw new VmHostError("the request is too long");
            text += decoder.decode(value, { stream: true });
            if (text.endsWith("\n.\n"))
                break;
        }
    }
    finally {
        clearTimeout(timer);
        reader.releaseLock();
    }
    return text;
}
/**
 * Serves vmhost until the listener closes. Returns a function that stops it,
 * and takes away a question that is still open.
 */
export function serveVmHost(listener, actions, log = () => { }) {
    let stopped = false;
    const stopping = new AbortController();
    const toasts = [];
    let calls = 0;
    let asking = false;
    let askedAt = 0;
    async function ask(call) {
        if (asking)
            throw new VmHostError("another question is waiting for its answer");
        if (Date.now() - askedAt < ASK_GAP_MS)
            throw new VmHostError("too many questions: wait a little");
        asking = true;
        const gone = new AbortController();
        const end = () => gone.abort();
        stopping.signal.addEventListener("abort", end);
        let timer;
        try {
            const timedOut = new Promise((resolve) => {
                if (call.timeoutMs !== null)
                    timer = setTimeout(() => resolve("timeout"), call.timeoutMs);
            });
            const stoppedNow = new Promise((resolve) => gone.signal.addEventListener("abort", () => resolve("stopped")));
            const { question, choices, other } = call;
            const answer = await Promise.race([actions.ask({ question, choices, other }, gone.signal), timedOut, stoppedNow]);
            if (answer === "timeout" && gone.signal.aborted === false) {
                gone.abort();
                if (call.fallback !== null)
                    return [call.fallback];
                throw new VmHostNoAnswer(`nobody answered in ${call.timeoutMs / 1000} s`);
            }
            if (answer === "stopped" && stopping.signal.aborted)
                throw new VmHostNoAnswer("the machine was stopped before an answer");
            if (answer === null || answer === "stopped" || answer === "timeout")
                throw new VmHostNoAnswer("the question was dismissed");
            // One of the choices as it was asked, or what was typed, made plain: it goes to a terminal.
            const text = choices.includes(answer) ? answer : other ? plain(answer, MAX_ANSWER) : "";
            if (!text)
                throw new VmHostNoAnswer("the answer was empty");
            return [text];
        }
        finally {
            clearTimeout(timer);
            stopping.signal.removeEventListener("abort", end);
            asking = false;
            askedAt = Date.now();
        }
    }
    async function run(call) {
        const action = actions[call.action];
        if (!action)
            throw new VmHostError(`this editor does not offer "${call.action}"`);
        switch (call.action) {
            case "open":
                return actions.open(call.path);
            case "toast": {
                const now = Date.now();
                while (toasts.length && now - toasts[0] > 60_000)
                    toasts.shift();
                if (toasts.length >= TOASTS_A_MINUTE || (toasts.length && now - toasts.at(-1) < TOAST_GAP_MS))
                    throw new VmHostError("too many messages: wait a little");
                toasts.push(now);
                return actions.toast(call.text);
            }
            case "preview":
                return actions.preview(call.port, call.path, call.tab);
            case "look":
                return call.image ? pictureLines(await actions.picture()) : actions.look(call.html);
            case "status":
                return actions.status();
            case "ask":
                return ask(call);
        }
    }
    async function answer(conn) {
        let reply;
        try {
            if (calls > MAX_CALLS)
                throw new VmHostError("too many calls at once");
            reply = formatReply("ok", await run(parseCall(await readCall(conn))));
        }
        catch (err) {
            if (err instanceof VmHostNoAnswer)
                reply = formatReply("none", [err.message]);
            else {
                // What a VmHostError says is for the caller. Anything else is ours: say little.
                if (!(err instanceof VmHostError))
                    log(`vmhost: ${err.message}`);
                reply = formatReply("error", [err instanceof VmHostError ? err.message : "the editor could not do that"]);
            }
        }
        try {
            const writer = conn.writable.getWriter();
            await writer.write(reply);
            await writer.close().catch(() => { });
        }
        catch {
            // the caller went away
        }
        await Promise.resolve(conn.close()).catch(() => { });
    }
    void (async () => {
        while (!stopped) {
            const conn = await listener.accept().catch(() => null);
            if (!conn)
                return;
            calls++;
            void answer(conn)
                .catch((err) => log(`vmhost: ${err.message}`))
                .finally(() => calls--);
        }
    })();
    return () => {
        stopped = true;
        stopping.abort();
        listener.close();
    };
}
