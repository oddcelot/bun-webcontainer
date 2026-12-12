// Registers the service worker (sw.ts) for the editor page (boot.ts) and the content origin's host frame (host/main.ts).
//
// The worker's URL names its content: `sw.js?v=<hash>`. A deploy changes sw.js (its manifest lists every file's hash),
// so a new deploy is a new URL, and register() installs that worker at once; it takes over (skipWaiting, claim) before
// this page asks for anything an older worker's cache would answer with another deploy's files (the wasm keeps its
// name). The same deploy is the same URL, and register() has nothing to do. reg.update() found that out too, but early
// in a browser session Chrome runs it after its own startup work: 2-3 s on every visit, measured, for a check that
// takes 5 ms once it starts.

/** SHA-256 of the current sw.js (16 hex digits), fetched past the HTTP cache; undefined if it can't be read (offline). */
async function scriptVersion(script: string): Promise<string | undefined> {
  try {
    const res = await fetch(script, { cache: "no-cache" });
    if (!res.ok) return;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await res.arrayBuffer()));
    return [...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return;
  }
}

/**
 * Registers `<base>sw.js` (with `query`'s parameters, e.g. `content`) as the current deploy's worker and resolves with
 * the worker that controls this page once it does: at once on a return visit, once the new one claims it on a first
 * visit or after a deploy. Undefined if none does within 3 s (a hard reload bypasses service workers).
 */
export async function registerWorker(base: string, query = ""): Promise<ServiceWorker | undefined> {
  const sw = navigator.serviceWorker;
  // Listening from the start: a new worker can claim this page before ready resolves.
  const controlled = new Promise<void>((r) => sw.addEventListener("controllerchange", () => r(), { once: true }));
  const script = `${base}sw.js`;
  const version = await scriptVersion(script);
  // Offline with a worker in control: it stays (there is nothing newer to install).
  if (!version && sw.controller) return sw.controller;
  const params = new URLSearchParams(query);
  if (version) params.set("v", version);
  const search = params.toString();
  const reg = await sw.register(search ? `${script}?${search}` : script, { scope: base });
  const updating = reg.installing ?? reg.waiting;
  await sw.ready;
  if (!sw.controller || updating) await Promise.race([controlled, new Promise((r) => setTimeout(r, 3000))]);
  return sw.controller ?? undefined;
}
