/// <reference lib="webworker" />
// Built to <base>sw.js as one classic script (vite.config.ts serviceWorker). Page-side code lives in swPage.ts.
import { previewBridge, previewColorScheme, previewDevtools, previewWebSocket } from "#sw-page";
import { injectScripts, injectScriptsInStream } from "./previewInject";
import { hasDevtools, patchDevtools } from "./devtoolsPatch";
import { HEADERS_HEADER, PANEL_COOKIE, mergeHeaders, unpackHeaders } from "./request";

declare const self: ServiceWorkerGlobalScope;

type HeaderList = [string, string][];
/** What a page answers a `module` request with (moduleServer.ts). */
interface ModuleReply {
  status: number;
  statusText?: string;
  headers: HeaderList;
  body: BodyInit | null;
}
/** What a page sends back over a preview request's port (see sendResponse in worker/runtime.ts). */
type StreamMessage = { type: "head"; status: number; statusText: string; headers: HeaderList } | { type: "chunk"; data: ArrayBuffer } | { type: "end" } | { type: "error"; message: string };
interface StreamHead {
  status: number;
  statusText: string;
  headers: HeaderList;
}
interface PreviewRequest {
  path: string;
  method: string;
  headers: HeaderList;
  body: ArrayBuffer | null;
  /** The preview's base path (`/__preview/@<id>`): its cookies live under it in the browser (runner.ts). */
  base: string;
}
/** Sent to a page. */
type Ask = { type: "module"; path: string; target: "browser" | "bun"; worker?: string; quiet?: boolean } | { type: "preview"; req: PreviewRequest };
/** A preview page's WebSocket, from previewWebSocket (swPage.ts). */
interface WsRequest {
  type: "ws";
  path: string;
  headers: HeaderList;
  port: number | undefined;
  base?: string;
}

// The app's base path: the worker is served at <base>sw.js.
const BASE = new URL("./", self.location.href).pathname;
const VFS = `${BASE}__vfs/`;
const PREVIEW = `${BASE}__preview`;
/** npm for the VM's guest (vmBun.ts): its plain-HTTP requests to registry.npmjs.org arrive here (serveNpm). */
const NPM = `${BASE}__npm/`;
/**
 * A blank page in any directory under a preview's base, whose document.cookie is what the browser holds for that
 * directory (previewCookies.ts reads it).
 */
const COOKIE_PAGE = /(?:^|\/)__runbun_cookies__$/;
/** Pages other sites frame (embed.html, configure.html): an iframe navigating to one isn't a preview leaving `/__preview`. */
const FRAMED = new RegExp(`^${BASE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(embed|configure|host)(\\.html)?$`);
/** Registered on the content origin (`sw.js?content`, src/host/main.ts): its responses are framed by the editor, another origin. */
const CONTENT = new URL(self.location.href).searchParams.has("content");

/**
 * The editor origins a content-origin preview may talk to: the hosting file's editorOrigins, as contentOrigin.ts reads
 * them. sw.js's first lines set `__HOSTING__` (hosting/configure.ts in builds, vite.config.ts in dev). The bridge posts
 * to one of these, found from the host frame that owns the preview.
 */
declare const __HOSTING__: { editorOrigins: string[] } | undefined;
const EDITOR_ORIGINS: string[] = typeof __HOSTING__ === "object" && __HOSTING__ ? __HOSTING__.editorOrigins : [];
/** The bridge protocol's version (contentProtocol.ts PROTOCOL_VERSION; vite.config.ts defines it too). */
declare const __PROTOCOL_VERSION__: number;

/** The editor a host frame serves: its `?editor=` (host.html), only if it is one of the configured origins. */
function editorOf(owner: Client): string | undefined {
  try {
    const asked = new URL(owner.url).searchParams.get("editor") ?? "";
    return EDITOR_ORIGINS.includes(asked) ? asked : undefined;
  } catch {
    return undefined;
  }
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(Promise.all([self.clients.claim(), pruneShell()])));

/**
 * The app's own files, cached so a repeat visit downloads nothing it has (the wasm is ~40 MB) and the playground opens
 * offline. A build puts the manifest in front of this script (vite.config.ts serviceWorker): every file it ships, path
 * (below BASE) → content hash. Entries are keyed by that hash, so a deploy refetches only the files that changed.
 * Files are cached as they're used; pages (`/`, `/embed`) come from the network first, the cache when offline. Dev
 * has no manifest and goes to the network.
 */
declare const __SHELL__: Record<string, string> | undefined;
const SHELL = typeof __SHELL__ === "object" ? __SHELL__ : undefined;
const SHELL_CACHE = "app-shell";
const shellKey = (path: string, hash: string) => new URL(`${BASE}${path}?v=${hash}`, self.location.href).href;

/** The manifest path a request is for: pages by their pretty URLs (`/`, `/embed`) and with any query. */
function shellPath(url: URL, page = false): string | undefined {
  if (!SHELL || !url.pathname.startsWith(BASE) || (url.search && !page)) return;
  const rel = url.pathname.slice(BASE.length);
  for (const p of rel === "" ? ["index.html"] : [rel, `${rel}.html`]) if (p in SHELL) return p;
}

async function sha256(body: ArrayBuffer): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return [...d.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stores `res` as `path` if it holds what the manifest says (a deploy in flight can serve another build's file). */
async function keep(path: string, res: Response): Promise<void> {
  if (!res.ok || res.type !== "basic" || res.status !== 200) return;
  const hash = SHELL![path];
  if ((await sha256(await res.clone().arrayBuffer())) !== hash) return;
  await (await caches.open(SHELL_CACHE)).put(shellKey(path, hash), res);
}

async function fromShell(e: FetchEvent, path: string): Promise<Response> {
  const key = shellKey(path, SHELL![path]);
  if (e.request.mode === "navigate") {
    try {
      const res = await fetch(e.request);
      e.waitUntil(keep(path, res.clone()).catch(() => {}));
      return res;
    } catch (err) {
      const hit = await caches.match(key, { cacheName: SHELL_CACHE });
      if (hit) return hit;
      throw err;
    }
  }
  const hit = await caches.match(key, { cacheName: SHELL_CACHE });
  if (hit) return hit;
  const res = await fetch(e.request);
  e.waitUntil(keep(path, res.clone()).catch(() => {}));
  return res;
}

/** Drops the entries the current manifest doesn't list (files changed or gone in a deploy). */
async function pruneShell(): Promise<void> {
  if (!SHELL) return void (await caches.delete(SHELL_CACHE));
  const cache = await caches.open(SHELL_CACHE);
  const want = new Set(Object.entries(SHELL).map(([p, h]) => shellKey(p, h)));
  await Promise.all((await cache.keys()).filter((r) => !want.has(r.url)).map((r) => cache.delete(r)));
}

/**
 * What a page loaded before this worker controlled it (a first visit), `urls` (its own first): fetched again, which
 * the browser's HTTP cache answers (at most a revalidation), and kept. Only files the page used, so nothing it didn't
 * need is downloaded.
 */
async function adoptShell(urls: string[]): Promise<void> {
  if (!SHELL) return;
  const cache = await caches.open(SHELL_CACHE);
  const have = new Set((await cache.keys()).map((r) => r.url));
  for (const [i, u] of urls.entries()) {
    const url = new URL(u, self.location.href);
    if (url.origin !== self.location.origin) continue;
    const path = shellPath(url, i === 0);
    if (!path || have.has(shellKey(path, SHELL[path]))) continue;
    have.add(shellKey(path, SHELL[path]));
    await keep(path, await fetch(url)).catch(() => {});
  }
}

// Cross-origin isolation: every response we synthesize needs COEP (documents/workers) and CORP (subresources).
function isolated(init: ResponseInit): ResponseInit {
  const headers = new Headers(init.headers);
  headers.set("cross-origin-embedder-policy", "credentialless");
  headers.set("cross-origin-resource-policy", CONTENT ? "cross-origin" : "same-origin");
  // The content origin hosts other people's pages: not for search engines (the server's own headers can't reach these).
  if (CONTENT) headers.set("x-robots-tag", "noindex");
  return { ...init, headers };
}

async function host(): Promise<Client | undefined> {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return all.find((c) => !new URL(c.url).pathname.startsWith(PREVIEW));
}

/**
 * The window client with this id, if any. Not clients.get(): Firefox makes it wait until the client is execution-ready,
 * and a module worker isn't until its imports have loaded, so asking about the worker's own imports deadlocks.
 */
async function windowClient(id?: string): Promise<Client | undefined> {
  if (!id) return undefined;
  return (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).find((c) => c.id === id);
}

/**
 * How long a module request, or a preview response's head, waits for the page. A fetch that never settles keeps this
 * worker busy, and a new service worker stays "waiting" behind it despite skipWaiting().
 */
const ASK_TIMEOUT = 30_000;
const timedOut = () => `No answer from the playground within ${ASK_TIMEOUT / 1000}s`;

/** Asks `owner` (the page a module URL names), else the playground page. */
async function ask(msg: Ask, owner?: Client): Promise<ModuleReply> {
  const client = owner ?? (await host());
  if (!client) throw new Error("playground page not found");
  return new Promise<ModuleReply>((resolve) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => {
      ch.port1.close();
      resolve({ status: 504, statusText: "", headers: [["content-type", "text/plain"]], body: new TextEncoder().encode(timedOut()).buffer });
    }, ASK_TIMEOUT);
    ch.port1.onmessage = (e) => {
      clearTimeout(timer);
      resolve(e.data);
    };
    client.postMessage(msg, [ch.port2]);
  });
}

/** A preview response whose body failed before its first chunk: Bun drops the connection, so the page gets a network error. */
class ConnectionReset extends Error {}

/**
 * A preview request: resolves with the response's head and its body as a stream, fed as the server produces it
 * (`head`, `chunk`…, `end` or `error`; see sendResponse in worker/runtime.ts). Cancelling the stream tells the server.
 * As in Bun, the head waits for the first chunk (or the end): until then the page's fetch is pending, and a body that
 * fails first rejects with ConnectionReset.
 */
async function askStream(msg: Ask, owner?: Client): Promise<{ head: StreamHead; body: ReadableStream<Uint8Array> }> {
  const client = owner ?? (await host());
  if (!client) throw new Error("playground page not found");
  const ch = new MessageChannel();
  const port = ch.port1;
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => void (ctrl = c),
    cancel: () => {
      port.postMessage({ type: "cancel" });
      port.close();
    },
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      port.close();
      ctrl.enqueue(new TextEncoder().encode(timedOut()));
      ctrl.close();
      resolve({ head: { status: 504, statusText: "", headers: [["content-type", "text/plain"]] }, body });
    }, ASK_TIMEOUT);
    // The server has answered once the head comes (no timeout after it); the page sees it with the first chunk.
    let head: StreamHead | undefined;
    let settled = false;
    port.onmessage = ({ data }: MessageEvent<StreamMessage>) => {
      if (data.type === "head") {
        clearTimeout(timer);
        head = data;
        return;
      }
      if (data.type === "chunk") ctrl.enqueue(new Uint8Array(data.data));
      else {
        port.close();
        clearTimeout(timer);
        if (data.type === "end") ctrl.close();
        else if (settled) ctrl.error(new Error(data.message));
      }
      if (settled) return;
      settled = true;
      if (data.type === "error" || !head) reject(new ConnectionReset(data.type === "error" ? data.message : "no head"));
      else resolve({ head, body });
    };
    client.postMessage(msg, [ch.port2]);
  });
}

async function serveModule(url: URL, clientId: string): Promise<Response> {
  let path = decodeURIComponent(url.pathname.slice(VFS.length));
  // `@<client id>/`: the page whose project this is (moduleServer.ts setVfsOwner); playgrounds in other tabs, or
  // other embeds on the same page, share this worker.
  const at = /^@([^/]+)\//.exec(path);
  const owner = at ? await windowClient(at[1]) : undefined;
  if (at) path = path.slice(at[0].length);
  if (at && !owner) return new Response("The playground page that served this module is gone", isolated({ status: 410, headers: { "content-type": "text/plain" } }));
  // The worker runs the program (Bun's runtime conditions); a page gets the browser's.
  // `worker`: which Worker asks (each has its own client id), as the page keeps the ES modules each ran itself apart.
  // `?__probe`: a worker looking for why an import failed (worker/importFailure.ts); the page doesn't log its errors again.
  const r = await ask({ type: "module", path, target: (await windowClient(clientId)) ? "browser" : "bun", worker: clientId, quiet: url.searchParams.has("__probe") }, owner);
  // A stylesheet as a `<link>` loads it, CSS imported from code is a module (`__css/<path>`).
  const type = url.pathname.endsWith(".css") && !path.startsWith("__css/") ? "text/css" : "text/javascript";
  return new Response(r.body, isolated({
    status: r.status,
    headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" },
  }));
}

const NO_PLAYGROUND = `<!doctype html><meta name="color-scheme" content="light dark"><title>Preview unavailable</title>
<body style="font: 15px system-ui, sans-serif; max-width: 34rem; margin: 15vh auto; padding: 0 1rem; line-height: 1.5">
<h1 style="font-size: 1.3rem">The playground isn't open</h1>
<p>This preview's server runs in the playground's tab. Open <a href="${BASE}">the playground</a>, press Run, then reload this page.</p>`;

/**
 * `/__preview/@<client id>/…`: the page whose server a preview shows (preview.ts setPreviewOwner), so previews of
 * playgrounds in other tabs, or of other embeds on the same page, reach their own server.
 */
const previewOwnerOf = (pathname: string): string | undefined => (pathname.startsWith(`${PREVIEW}/@`) ? pathname.slice(PREVIEW.length + 2).split("/")[0] : undefined);
const previewBase = (id?: string) => (id ? `${PREVIEW}/@${id}` : PREVIEW);

/**
 * The request panel's headers (request.ts) for the page load that follows an HTML GET sent with them, by owner and
 * path: the playground loads the page in its frame with a second GET, and a navigation can't carry headers. Taken by
 * the first navigation to that path, if it comes within HANDOFF_MS; the page's own loads (scripts, fetches, links) go
 * without them.
 */
const handoff = new Map<string, { headers: [string, string][]; at: number }>();
const HANDOFF_MS = 10_000;

async function servePreview(req: Request, url: URL, path?: string, ownerId = previewOwnerOf(url.pathname)): Promise<Response> {
  const base = previewBase(ownerId);
  path ??= (url.pathname.slice(base.length) || "/") + url.search;
  // The page's window onto the preview's cookies (runner.ts reads its document.cookie); never the server's.
  if (COOKIE_PAGE.test(path)) return new Response("<!doctype html>", isolated({ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }));
  const key = `${ownerId ?? ""} ${path}`;
  let extra = unpackHeaders(req.headers.get(HEADERS_HEADER));
  if (!extra.length && req.mode === "navigate") {
    const left = handoff.get(key);
    handoff.delete(key);
    if (left && Date.now() - left.at < HANDOFF_MS) extra = left.headers;
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const body = hasBody ? await req.arrayBuffer() : null;
  let asked: Awaited<ReturnType<typeof askStream>>;
  let editor: string | undefined;
  try {
    const owner = ownerId ? await windowClient(ownerId) : undefined;
    if (ownerId && !owner) throw new Error("gone");
    if (CONTENT && owner) editor = editorOf(owner);
    asked = await askStream({
      type: "preview",
      // A 304 would reach the page as an empty response (we answer from memory, nothing is cached), so never ask for one.
      req: {
        path,
        method: req.method,
        headers: mergeHeaders(
          [...req.headers].filter(([k]) => k !== "if-none-match" && k !== "if-modified-since" && k !== HEADERS_HEADER),
          extra.map(([k, v]) => [k.toLowerCase() === "cookie" ? PANEL_COOKIE : k, v]),
        ),
        body,
        base,
      },
    }, owner);
  } catch (err) {
    if (err instanceof ConnectionReset) return Response.error();
    // The server runs in the playground's tab: a preview opened in its own tab needs that one open.
    return new Response(NO_PLAYGROUND, isolated({ status: 503, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } }));
  }
  const { head, body: stream } = asked;
  const nullBody = [101, 204, 205, 304].includes(head.status);
  const headers = new Headers(head.headers);
  if (extra.length && req.method === "GET" && req.mode !== "navigate" && headers.get("content-type")?.startsWith("text/html")) handoff.set(key, { headers: extra, at: Date.now() });
  // Redirects to an absolute path stay inside the preview (`redirect("/")` from a form post).
  const location = headers.get("location");
  if (location?.startsWith("/") && !location.startsWith("//") && !location.startsWith(PREVIEW)) headers.set("location", base + location);
  let out: BodyInit | null = stream;
  if (nullBody) {
    out = null;
    stream.cancel().catch(() => {});
  } else if (headers.get("content-type")?.startsWith("text/html")) {
    // The preview scripts go into <head> as the page streams by (previewInject.ts): a page the server sends in
    // parts (streamed SSR) shows in parts.
    out = injectScriptsInStream(stream, previewScripts(base, editor));
    headers.delete("content-length");
  } else if (/javascript/.test(headers.get("content-type") ?? "")) {
    // A prototype: Solid's devtools render where the page says (previewDevtools.ts), whichever script has them. A
    // module runs once all of it is here, so reading it whole first costs the page nothing.
    const js = await new Response(stream).text();
    out = hasDevtools(js) ? patchDevtools(js) : js;
    headers.delete("content-length");
  } else if (editor && req.mode === "navigate" && req.destination === "iframe" && /[/+]json\b|^text\/plain\b/.test(headers.get("content-type") ?? "")) {
    // A frame that follows a link to JSON or text: the editor can't read its document (another origin), so the page is
    // a wrapper that tells it what came (previewBridge reads the metas and the <pre>).
    const type = headers.get("content-type")!;
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
    out = injectScripts(
      `<!doctype html><meta charset="utf-8"><meta name="runbun-type" content="${esc(type)}"><meta name="runbun-status" content="${head.status}"><meta name="color-scheme" content="light dark"><pre style="white-space: pre-wrap">${esc(await new Response(stream).text())}</pre>`,
      previewScripts(base, editor),
    );
    headers.set("content-type", "text/html; charset=utf-8");
    headers.delete("content-length");
  }
  return new Response(out, isolated({ status: head.status, statusText: head.statusText, headers }));
}

/**
 * Runs first in every preview page: same-host WebSockets go to the worker's `Bun.serve` instead of the
 * network, and the page follows the playground's color scheme toggle.
 */
function previewScripts(base: string, editor?: string): string {
  return (
    `<script>(${previewWebSocket})(${JSON.stringify(base)})</script>` +
    `<script>(${previewColorScheme})()</script>` +
    `<script>(${previewDevtools})()</script>` +
    // `editor` is the host frame's, checked against the configured origins: never a value from the page.
    (editor ? `<script>(${previewBridge})(${JSON.stringify(base)}, ${JSON.stringify(editor)}, ${__PROTOCOL_VERSION__})</script>` : "")
  );
}

// A page that has finished starting (boot.ts): keep what it loaded.
self.addEventListener("message", (e) => {
  if (e.data?.type === "adopt-shell" && Array.isArray(e.data.urls)) e.waitUntil(adoptShell(e.data.urls));
});

// A page asks which client it is (boot.ts), to put in its module URLs.
self.addEventListener("message", (e) => {
  if (e.data?.type === "whoami") e.ports[0]?.postMessage((e.source as Client | null)?.id);
});

// A preview page's WebSocket (see previewWebSocket): hand its port to the playground, which passes it to the worker.
self.addEventListener("message", (e) => {
  if (e.data?.type !== "ws") return;
  const data: WsRequest = e.data;
  const url = (e.source as Client | null)?.url;
  const ownerId = url && previewOwnerOf(new URL(url).pathname);
  data.base = previewBase(ownerId || undefined);
  e.waitUntil((ownerId ? windowClient(ownerId) : host()).then((c) => (c ? c.postMessage(data,[e.ports[0]]) : e.ports[0].postMessage({ type: "close", code: 1011, reason: "playground page not found" }))));
});

/**
 * A top-level navigation or a non-GET request to `/__preview/…` without an owner (`@<client id>`) is answered by
 * whichever playground tab host() finds, so another site could drive that tab's server by linking or form-posting
 * there. Such a request needs a same-origin referrer (the playground's own frames and tabs have one; no referrer
 * counts as foreign: a service worker can't read Sec-Fetch-Site).
 */
function strangerToPreview(req: Request, url: URL): boolean {
  if (previewOwnerOf(url.pathname) !== undefined) return false;
  if (req.mode !== "navigate" && req.method === "GET") return false;
  try {
    return new URL(req.referrer).origin !== self.location.origin;
  } catch {
    return true;
  }
}

/** npm's registry, whose answers allow any origin (CORS). */
const REGISTRY = "https://registry.npmjs.org/";
/** What Bun asks a manifest for: the abbreviated form, much smaller (the VM's route passes no request headers on). */
const MANIFEST_ACCEPT = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";

/**
 * `/__npm/<path>`: npm's `<path>` over HTTPS, for the VM's guest (vmBun.ts), which reaches no network but plain HTTP to
 * registry.npmjs.org, which unkernel answers with a fetch() from here. Bun downloads tarballs from the URLs a manifest
 * names, so a manifest's https://registry.npmjs.org/ URLs are made http:// to come back this way too.
 */
async function serveNpm(url: URL): Promise<Response> {
  const path = url.pathname.slice(NPM.length);
  const tarball = path.includes("/-/");
  let res: Response;
  try {
    res = await fetch(REGISTRY + path + url.search, tarball ? undefined : { headers: { accept: MANIFEST_ACCEPT } });
  } catch (e) {
    return new Response(`npm unreachable: ${e}`, { status: 502 });
  }
  const type = res.headers.get("content-type") ?? "";
  // A tarball's bytes whole, not its stream passed on: in Safari, after a few installs, some arrived cut short (bun
  // install: "Integrity check failed").
  if (tarball || !type.includes("json")) return new Response(await res.arrayBuffer(), { status: res.status, headers: { "content-type": type || "application/octet-stream" } });
  const text = (await res.text()).replaceAll(REGISTRY, "http://registry.npmjs.org/");
  return new Response(text, { status: res.status, headers: { "content-type": type } });
}

/** The VM's guest images (vmBun.ts): `runbun-<distro>.erofs` and the manifests and parts it is made of. */
const UNKERNEL = `${BASE}__unkernel/`;
/** Cache Storage for an image's parts, by its id: a visit after the first reads it from here. */
const IMAGE_CACHE = "runbun-vm-";
interface ImageManifest {
  id: string;
  size: number;
  part: number;
  parts: number;
}
const manifests = new Map<string, Promise<ImageManifest>>();

/** An image's manifest (unkernel/build-image.ts), once per worker; a new image drops the cached parts of the old. */
function imageManifest(name: string): Promise<ImageManifest> {
  let m = manifests.get(name);
  if (!m) {
    m = fetch(`${UNKERNEL}${name}.json`, { cache: "no-cache" }).then(async (r) => {
      if (!r.ok) throw new Error(`${name}.json: HTTP ${r.status}`);
      const manifest = (await r.json()) as ImageManifest;
      for (const key of await caches.keys())
        if (key.startsWith(IMAGE_CACHE) && key !== IMAGE_CACHE + manifest.id && !(await otherImageUses(key))) await caches.delete(key);
      return manifest;
    });
    m.catch(() => manifests.delete(name));
    manifests.set(name, m);
  }
  return m;
}
/** Whether a cache of image parts belongs to another image this worker has opened (`?vmimage=`). */
async function otherImageUses(key: string): Promise<boolean> {
  for (const m of manifests.values()) if (IMAGE_CACHE + (await m.catch(() => undefined))?.id === key) return true;
  return false;
}

/** Parts being fetched: ranges next to each other often span the same one. */
const partsInFlight = new Map<string, Promise<Uint8Array>>();
/** Each part fetched from the network, `{ bytes }`: a page starting the VM counts them (vmBun.ts VM_DOWNLOADS). */
const vmDownloads = new BroadcastChannel("runbun-vm-downloads");

/**
 * Part `i` of an image: from Cache Storage, else fetched and kept. Its bytes are read before they are cached: in Safari,
 * caching a clone of the response while its body waited unread stalled the read, and the VM's disk with it.
 */
function imagePart(m: ImageManifest, i: number): Promise<Uint8Array> {
  const url = `${UNKERNEL}parts/${m.id}/${i}`;
  let p = partsInFlight.get(url);
  if (!p) {
    p = (async () => {
      const cache = await caches.open(IMAGE_CACHE + m.id);
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
      const res = await fetch(url);
      if (!res.ok) throw new Error(`image part ${i}: HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      vmDownloads.postMessage({ bytes: bytes.length });
      void cache.put(url, new Response(bytes, { headers: { "content-type": "application/octet-stream" } })).catch(() => {});
      return bytes;
    })().finally(() => partsInFlight.delete(url));
    partsInFlight.set(url, p);
  }
  return p;
}

/**
 * `/__unkernel/runbun-<distro>.erofs` with a Range: the VM reads its image lazily (unkernel's HttpBase wants a 206 with
 * the exact Content-Range, and the same ETag throughout), put together from the parts it spans.
 */
async function serveImage(req: Request, url: URL): Promise<Response> {
  const name = url.pathname.slice(UNKERNEL.length, -".erofs".length);
  let m: ImageManifest;
  try {
    m = await imageManifest(name);
  } catch (e) {
    return new Response(String(e), { status: 404 });
  }
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
  const start = range ? Number(range[1]) : 0;
  const end = range && range[2] ? Math.min(Number(range[2]), m.size - 1) : m.size - 1;
  const head = { "accept-ranges": "bytes", etag: `"${m.id}"`, "content-type": "application/octet-stream" };
  if (start > end) return new Response(null, { status: 416, headers: { ...head, "content-range": `bytes */${m.size}` } });
  const first = Math.floor(start / m.part);
  const last = Math.floor(end / m.part);
  // The bytes whole, not a stream: the VM asks for at most 4 MiB at a time, and in Safari a stream answered from here
  // stalled some of its reads for good.
  let parts: Uint8Array[];
  try {
    parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, k) => imagePart(m, first + k)));
  } catch (e) {
    return new Response(String(e), { status: 502 });
  }
  const body = new Uint8Array(end - start + 1);
  let at = 0;
  for (let i = first; i <= last; i++) {
    const bytes = parts[i - first]!;
    const piece = bytes.subarray(i === first ? start - i * m.part : 0, i === last ? end - i * m.part + 1 : bytes.length);
    body.set(piece, at);
    at += piece.length;
  }
  return new Response(body, {
    status: range ? 206 : 200,
    headers: { ...head, "content-length": String(end - start + 1), ...(range && { "content-range": `bytes ${start}-${end}/${m.size}` }) },
  });
}

const forbidden = () =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Blocked</title><p>This preview can only be opened from the playground. <a href="${BASE}">Open the playground</a>.</p>`, {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(CONTENT && { "x-robots-tag": "noindex" }) },
  });

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(VFS)) e.respondWith(serveModule(url, e.clientId));
  else if (url.pathname.startsWith(NPM) && e.request.method === "GET") e.respondWith(serveNpm(url));
  else if (url.pathname.startsWith(UNKERNEL) && !url.pathname.startsWith(`${UNKERNEL}direct/`) && url.pathname.endsWith(".erofs") && e.request.method === "GET")
    e.respondWith(serveImage(e.request, url));
  // A link, form or redirect in the preview frame that leaves `/__preview` (`<a href="/entries/2">`): same server.
  // Not the pages other sites frame.
  else if (e.request.mode === "navigate" && e.request.destination === "iframe" && !url.pathname.startsWith(PREVIEW) && !FRAMED.test(url.pathname))
    e.respondWith(leavePreview(e.request, url));
  else if (url.pathname === PREVIEW || url.pathname.startsWith(`${PREVIEW}/`)) {
    if (strangerToPreview(e.request, url)) e.respondWith(forbidden());
    else e.respondWith(servePreview(e.request, url));
  }
  else if (e.clientId) e.respondWith(fromPreviewOrNetwork(e));
  else if (e.request.mode === "navigate" && e.request.method === "GET") {
    const path = shellPath(url, true);
    if (path) e.respondWith(fromShell(e, path));
  }
});

/**
 * A 302 to `to`. On the content origin the editor frames us under COEP, which holds every response of a navigation (a
 * redirect included) to the embedder policy: Response.redirect() has no CORP header and the frame fails to load.
 */
const redirect = (to: string): Response => (CONTENT ? new Response(null, isolated({ status: 302, headers: { location: to } })) : Response.redirect(to, 302));

/** A preview frame navigating outside `/__preview` (a link to `/entries/2`): its own server, found from where it came from. */
function leavePreview(req: Request, url: URL): Response | Promise<Response> {
  const ownerId = req.referrer ? previewOwnerOf(new URL(req.referrer).pathname) : undefined;
  if (req.method === "GET") return redirect(previewBase(ownerId) + url.pathname + url.search);
  return servePreview(req, url, url.pathname + url.search, ownerId);
}

// The preview page is the app's origin: its absolute requests (`fetch("/api/hello")`) go to Bun.serve.
async function fromPreviewOrNetwork(e: FetchEvent): Promise<Response> {
  const client = await windowClient(e.clientId);
  if (client && new URL(client.url).pathname.startsWith(PREVIEW)) {
    const url = new URL(e.request.url);
    const ownerId = previewOwnerOf(new URL(client.url).pathname);
    if (e.request.mode === "navigate") {
      // A preview in its own tab following a link out of /__preview: with no playground open there's no server, so
      // it's the playground being opened; otherwise it's the app's own page, as for the iframe above.
      if (!(ownerId ? await windowClient(ownerId) : await host())) return fetch(e.request);
      if (e.request.method === "GET") return redirect(previewBase(ownerId) + url.pathname + url.search);
    }
    return servePreview(e.request, url, url.pathname + url.search, ownerId);
  }
  const path = e.request.method === "GET" && !e.request.headers.has("range") ? shellPath(new URL(e.request.url)) : undefined;
  return path ? fromShell(e, path) : fetch(e.request);
}
