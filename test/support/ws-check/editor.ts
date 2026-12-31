// The editor's side for the check of the page's WebSocket in a browser
// (scripts/ws-shim-check.mjs): the package's own PreviewHost, with a "box"
// that is a server on this machine. A page cannot open a connection of bytes,
// so the box's connect is a tunnel: a WebSocket of this page to the check's
// own server, which passes the bytes on to the port asked for.
import { PreviewHost, type BoxConnect } from "../../../src/preview/host";

const preview = `${location.protocol}//preview.${location.host}`;

const connect: BoxConnect = (port) =>
  new Promise((resolve, reject) => {
    const tunnel = new WebSocket(`ws://${location.host}/tunnel/${port}`);
    tunnel.binaryType = "arraybuffer";
    let incoming!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start: (c) => void (incoming = c), cancel: () => tunnel.close() });
    const end = () => {
      try {
        incoming.close();
      } catch {
        // ended already
      }
    };
    tunnel.onmessage = (e) => incoming.enqueue(new Uint8Array(e.data as ArrayBuffer));
    tunnel.onclose = () => {
      end();
      reject(new Error(`nothing listens on port ${port}`));
    };
    tunnel.onopen = () =>
      resolve({
        readable,
        writable: new WritableStream<Uint8Array>({ write: (chunk) => tunnel.send(chunk as Uint8Array<ArrayBuffer>), close: () => tunnel.close() }),
        close: () => tunnel.close(),
      });
  });

const host = new PreviewHost({
  origin: preview,
  // The box's pages are this machine's: http://localhost:<port>/… is where they are.
  fetch: () => (url, init) => fetch(url, { method: init.method, body: init.body, redirect: "manual", signal: init.signal }),
  connect: () => connect,
});
document.body.append(host.frame);

declare global {
  interface Window {
    __editor: { host: PreviewHost; show(port: number, path: string): Promise<void> };
  }
}
window.__editor = {
  host,
  async show(port, path) {
    await host.ready;
    host.navigate(port, path);
  },
};
