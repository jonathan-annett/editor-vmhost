// Made from src/preview/service-worker.ts by `npm run preview-files`. Never change this file:
// change the module and run that again. A test fails when the two differ.
//
// The service worker of a preview origin that is the preview's alone (see
// protocol.ts for the picture). Its scope is the whole origin, which serves
// nothing else. It hands each request for the box to the bridge page, which
// passes it to the editor (ask.ts), and gives every page of the box the
// script that replaces its WebSocket (page.ts): a WebSocket never comes to
// a service worker, so that script asks the editor instead, and this worker
// only passes the socket's port on to the bridge page.
//
// An editor whose preview has a service worker of its own does not use this
// file: it calls ask.ts from that worker.

"use strict";
(function() {
	// src/preview/inject.ts
	/** How much of a page is looked at for the place to put the script. */
	var LOOK = 4096;
	/** Whether an answer with this Content-Type is a page, and so is given the script. */
	function isPage(contentType) {
		return /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? "");
	}
	/**
	* Puts `script` (the bytes of a script element) into an HTML page as it
	* streams by: first thing in <head>, so that it runs before the page's own
	* scripts (after <html> or the doctype if there is no <head>; never before
	* the doctype, which would change how the page is laid out).
	*/
	function scriptInjector(script) {
		let held = new Uint8Array(0);
		let done = false;
		const place = (final) => {
			const start = new TextDecoder("latin1").decode(held.subarray(0, LOOK));
			const head = /<head(\s[^>]*)?>/i.exec(start);
			if (!head && !final && held.length < 4096) return null;
			const m = head ?? /<html(\s[^>]*)?>/i.exec(start) ?? /<!doctype[^>]*>/i.exec(start);
			return m ? m.index + m[0].length : 0;
		};
		const cut = (final) => {
			const at = place(final);
			if (at === null) return [];
			done = true;
			const out = [
				held.subarray(0, at),
				script,
				held.subarray(at)
			].filter((part) => part.length);
			held = new Uint8Array(0);
			return out;
		};
		return {
			push(bytes) {
				if (done) return [bytes];
				const next = new Uint8Array(held.length + bytes.length);
				next.set(held);
				next.set(bytes, held.length);
				held = next;
				return cut(false);
			},
			flush: () => done ? [] : cut(true)
		};
	}
	// src/preview/ask.ts
	/** A page of the box on the preview origin: /vm/<port>, and the path in the box after it. */
	var VM_PATH = /^\/vm\/(\d{1,5})(\/.*)?$/;
	/**
	* Where a request for `url` goes. A page from the box also asks for
	* addresses that begin at the root ("/app.js", a link to "/about"). Those
	* belong to the port of the page that asked (`askers` gives the addresses
	* to learn it from: the page's own, then the referrer), and a navigation to
	* one is sent back under /vm/<port>/ so that the page it leads to still
	* says which port it came from. Null: not an address of the preview.
	*/
	async function whereTo(url, navigate, askers) {
		const direct = VM_PATH.exec(url.pathname);
		if (direct) {
			if (!direct[2]) return { redirect: `/vm/${direct[1]}/${url.search}` };
			return {
				port: direct[1],
				path: direct[2] + url.search
			};
		}
		let port = null;
		for (const from of await askers()) {
			const m = from && VM_PATH.exec(new URL(from).pathname);
			if (m) {
				port = m[1];
				break;
			}
		}
		if (!port) return null;
		const path = url.pathname + url.search;
		return navigate ? { redirect: `/vm/${port}${path}` } : {
			port,
			path
		};
	}
	/** A short answer in words, from the preview itself. */
	function plainText(status, message) {
		return new Response(message + "\n", {
			status,
			headers: {
				"content-type": "text/plain; charset=utf-8",
				"cache-control": "no-store"
			}
		});
	}
	/**
	* Asks the editor for `path` at `port` of the box, and gives its answer as
	* a `Response` that streams. `send` hands the request to the editor (by
	* whatever way there is) together with the port its answer comes back on;
	* `transfer` is what must be handed over with them.
	*/
	async function askBox(request, to, send, options = {}) {
		const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
		const { port1, port2 } = new MessageChannel();
		send({
			port: to.port,
			path: to.path,
			method: request.method,
			headers: [...request.headers],
			body
		}, port2, body ? [port2, body] : [port2]);
		return new Promise((resolve) => {
			let out = null;
			let inject = null;
			const timer = setTimeout(() => {
				port1.close();
				resolve(plainText(504, "The editor did not answer the preview."));
			}, options.waitMs ?? 6e4);
			port1.onmessage = ({ data }) => {
				if (data.type === "head") {
					clearTimeout(timer);
					const empty = request.method === "HEAD" || [
						101,
						204,
						205,
						304
					].includes(data.status);
					const stream = new ReadableStream({
						start: (controller) => void (out = controller),
						cancel: () => {
							port1.postMessage({ type: "cancel" });
							port1.close();
						}
					});
					const headers = new Headers(data.headers);
					if (options.pageScript && !empty && request.mode === "navigate" && isPage(headers.get("content-type"))) inject = scriptInjector(options.pageScript);
					resolve(new Response(empty ? null : stream, {
						status: data.status,
						statusText: data.statusText,
						headers
					}));
				} else if (data.type === "chunk") {
					const bytes = new Uint8Array(data.bytes);
					for (const part of inject ? inject.push(bytes) : [bytes]) out?.enqueue(part);
				} else if (data.type === "end") {
					for (const part of inject ? inject.flush() : []) out?.enqueue(part);
					out?.close();
					port1.close();
				} else if (data.type === "error") {
					clearTimeout(timer);
					if (out) out.error(new Error(data.message));
					else resolve(plainText(data.status || 502, data.message));
					port1.close();
				}
			};
		});
	}
	/** The bridge page's script. */
	var BRIDGE_SCRIPT_PATH = "/vm/__bridge.js";
	/** The script put into every page of the box. */
	var PAGE_SCRIPT_PATH = "/vm/__ws.js";
	// src/preview/service-worker.ts
	/** The preview's own files, kept for when there is no network (never the worker's own). */
	var OWN_FILES = [
		"/vm/__bridge.html",
		BRIDGE_SCRIPT_PATH,
		PAGE_SCRIPT_PATH
	];
	var OWN_CACHE = "preview-own-v1";
	/** Makes `scope` the preview's service worker. */
	function previewWorker(scope) {
		const pageScript = new TextEncoder().encode(`<script src="${PAGE_SCRIPT_PATH}"><\/script>`);
		scope.addEventListener("install", (event) => {
			event.waitUntil(scope.caches.open(OWN_CACHE).then((cache) => cache.addAll(OWN_FILES)).catch(() => {}).then(() => scope.skipWaiting()));
		});
		scope.addEventListener("activate", (event) => event.waitUntil(scope.clients.claim()));
		scope.addEventListener("fetch", (event) => {
			const url = new URL(event.request.url);
			if (url.origin !== scope.location.origin) return;
			if (url.pathname.startsWith("/vm/__")) {
				if (event.request.method === "GET" && url.pathname !== "/vm/__sw.js") event.respondWith(own(event.request));
				return;
			}
			event.respondWith(respond(event, url));
		});
		/** One of the preview's own files (the bridge page, its script, the script put into pages): fresh, or as last seen. */
		async function own(request) {
			const cache = await scope.caches.open(OWN_CACHE);
			const key = new URL(request.url).pathname;
			try {
				const response = await scope.fetch(request);
				if (response.status === 200) await cache.put(key, response.clone()).catch(() => {});
				return response;
			} catch (err) {
				const saved = await cache.match(key);
				if (saved) return saved;
				throw err;
			}
		}
		async function bridgePage() {
			return (await scope.clients.matchAll({
				type: "window",
				includeUncontrolled: true
			})).filter((c) => new URL(c.url).pathname === "/vm/__bridge.html").pop() ?? null;
		}
		scope.addEventListener("message", (event) => {
			const back = event.ports[0];
			const data = event.data;
			if (data?.type !== "preview:socket" || !back) return;
			event.waitUntil(bridgePage().then((bridge) => {
				if (bridge) bridge.postMessage({
					type: "preview:socket",
					socket: data.socket
				}, [back]);
				else back.postMessage({
					type: "close",
					code: 1006,
					reason: "",
					clean: false
				});
			}));
		});
		async function respond(event, url) {
			const request = event.request;
			const where = await whereTo(url, request.mode === "navigate", async () => [(event.clientId ? await scope.clients.get(event.clientId) : null)?.url, request.referrer]);
			if (!where) return plainText(404, "Not an address of the preview.");
			if ("redirect" in where) return Response.redirect(new URL(where.redirect, scope.location.href), 307);
			const bridge = await bridgePage();
			if (!bridge) return plainText(503, "The preview is not open in the editor.");
			return askBox(request, {
				port: Number(where.port),
				path: where.path
			}, (asked, _back, transfer) => bridge.postMessage({
				type: "preview:request",
				request: asked
			}, transfer), { pageScript });
		}
	}
	// scripts/preview-files/sw.ts
	previewWorker(self);
})();
