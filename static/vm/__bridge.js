// Made from src/preview/bridge.ts by `npm run preview-files`. Never change this file:
// change the module and run that again. A test fails when the two differ.
//
// The bridge page of a preview origin that is the preview's alone (see
// protocol.ts for the picture). It sits in the editor's preview frame,
// shows the box's pages in a frame of its own, and relays: the service
// worker gives it each request, and it passes that on to the editor over a
// MessagePort.
//
// It trusts only its parent: the server lets this page be framed by the
// editor's origins and no other (frame-ancestors), so the parent is the editor.

"use strict";
(function() {
	// src/preview/ask.ts
	/** A page of the box on the preview origin: /vm/<port>, and the path in the box after it. */
	var VM_PATH = /^\/vm\/(\d{1,5})(\/.*)?$/;
	// src/preview/files.ts
	/** The service worker of the preview origin. Its scope is the whole origin. */
	var WORKER_PATH = "/vm/__sw.js";
	// src/preview/bridge.ts
	/** What the page in `view` shows now, for the editor's "look". */
	function lookAt(view, html) {
		let win, doc, at;
		try {
			win = view.contentWindow;
			doc = view.contentDocument;
			at = VM_PATH.exec(win.location.pathname);
		} catch {
			return { error: "the preview shows a page of another site" };
		}
		if (view.hidden || !doc || !at || !win) return { error: "the preview shows no page of the box" };
		const cut = (value, max) => String(value ?? "").slice(0, max);
		const text = String(doc.body?.innerText ?? "");
		const markup = html ? String(doc.documentElement?.outerHTML ?? "") : null;
		const log = Array.isArray(win.__previewLog) ? win.__previewLog.slice(-50).map((e) => ({
			level: cut(e?.level, 10),
			text: cut(e?.text, 500)
		})) : [];
		return { look: {
			port: Number(at[1]),
			path: cut((at[2] || "/") + win.location.search, 2048),
			title: cut(doc.title, 300),
			state: cut(doc.readyState, 20),
			width: win.innerWidth,
			height: win.innerHeight,
			text: cut(text, 2e4),
			textCut: text.length > 2e4,
			html: markup === null ? null : cut(markup, 6e4),
			htmlCut: markup !== null && markup.length > 6e4,
			log
		} };
	}
	/**
	* Runs the bridge page in `win`: `note` is where it says how it stands, and
	* `view` the frame it shows the box's pages in. It settles when the bridge
	* is ready, or has said why it is not. `worker` is the address of the
	* service worker it registers for the whole origin: the preview's own, or
	* that of an editor whose preview has one of its own.
	*/
	function runBridge(win, note, view, worker = WORKER_PATH) {
		let host = null;
		function say(text) {
			note.textContent = text;
			note.hidden = !text;
			view.hidden = !!text;
		}
		async function main() {
			if (win.parent === win) return say("This page is the editor's preview. It shows nothing by itself.");
			if (!("serviceWorker" in win.navigator)) return say("This browser cannot show previews (no service workers here).");
			const workers = win.navigator.serviceWorker;
			await workers.register(worker, { scope: "/" });
			await workers.ready;
			workers.addEventListener("message", (e) => {
				const back = e.ports[0];
				if (e.data?.type === "preview:socket" && back) {
					if (host) host.postMessage({
						type: "socket",
						socket: e.data.socket
					}, [back]);
					else back.postMessage({
						type: "close",
						code: 1006,
						reason: "",
						clean: false
					});
					return;
				}
				if (e.data?.type !== "preview:request" || !back) return;
				if (!host) return back.postMessage({
					type: "error",
					status: 503,
					message: "The preview is not connected to the editor."
				});
				const body = e.data.request?.body;
				host.postMessage({
					type: "request",
					request: e.data.request
				}, body ? [back, body] : [back]);
			});
			workers.startMessages();
			win.addEventListener("message", (e) => {
				const port = e.ports[0];
				if (e.source !== win.parent || e.data?.type !== "preview:connect" || !port) return;
				host?.close();
				host = port;
				host.onmessage = (m) => {
					if (m.data?.type === "navigate" && Number.isInteger(m.data.port) && typeof m.data.path === "string") {
						say("");
						view.src = `/vm/${m.data.port}${m.data.path.startsWith("/") ? m.data.path : "/" + m.data.path}`;
					} else if (m.data?.type === "look" && m.ports[0]) {
						m.ports[0].postMessage({
							type: "looked",
							...lookAt(view, m.data.html === true)
						});
						m.ports[0].close();
					} else if (m.data?.type === "blank") {
						view.src = "about:blank";
						say("Closed.");
					} else if (m.data?.type === "reload") try {
						view.contentWindow.location.reload();
					} catch {
						view.src = view.src;
					}
				};
			});
			view.addEventListener("load", () => {
				try {
					const at = view.contentWindow.location;
					const m = VM_PATH.exec(at.pathname);
					if (m) host?.postMessage({
						type: "location",
						port: Number(m[1]),
						path: (m[2] || "/") + at.search + at.hash
					});
				} catch {}
			});
			say("Ready.");
			win.parent.postMessage({ type: "preview:ready" }, "*");
		}
		return main().catch((err) => say(`The preview could not start: ${err.message}`));
	}
	// scripts/preview-files/bridge.ts
	runBridge(window, document.getElementById("note"), document.getElementById("view"));
})();
