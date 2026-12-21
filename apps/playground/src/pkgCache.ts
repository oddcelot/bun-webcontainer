import { bucket, cachedSize, cacheEntry, needsRestamp, trimCache, type Bucket } from "./storage";
import { authFor, parseNpmrc, registryFor, type Npmrc } from "./npmrc";

/** The project's .npmrc (install.ts sets it before it fetches): which registry a package comes from, and the credentials for it. */
let npmrc: Npmrc = parseNpmrc(undefined);
export const setNpmrc = (rc: Npmrc) => void (npmrc = rc);
export const registryOf = (name: string) => registryFor(npmrc, name);

/**
 * `fetch` for a registry: sends the project's credentials for that URL, if .npmrc has any (such a response isn't cached),
 * and says what a failure of a registry other than npm's usually is: it didn't allow this page's origin (CORS).
 */
async function registryFetch(url: string, headers: Record<string, string> = {}): Promise<Response> {
  const auth = authFor(npmrc, url);
  try {
    return await fetch(url, { headers: auth ? { ...headers, authorization: auth } : headers });
  } catch (e) {
    if (url.startsWith("https://registry.npmjs.org/")) throw e;
    throw new Error(`${new URL(url).host} couldn't be reached: the registry must be up and allow cross-origin requests (CORS) from this page`, { cause: e });
  }
}

/**
 * npm downloads, kept across projects and reloads like Bun's ~/.bun/install/cache. Tarballs are stored as they come:
 * gunzip and untar are faster than reading the unpacked files back (TypeScript 5.9: 44 ms vs 87 ms; Elysia: 14 vs 96).
 * A best-effort bucket where there are Storage Buckets; elsewhere trimCache keeps it within a budget.
 */
type Bytes = Uint8Array<ArrayBuffer>;
type Store = { b: Bucket; cache: Cache };
let store: Promise<Store | undefined> | undefined;
const open = () =>
  (store ??= bucket("pkg-cache", { durability: "relaxed" })
    .then(async (b) => ({ b, cache: await b.caches.open("npm") }))
    .catch(() => undefined));

/**
 * Like Bun's manifest cache: a packument is used for 5 minutes before it's fetched again, or for as long as it's there
 * when the version asked for is in it (a published version never changes).
 */
const PACKUMENT_TTL = 5 * 60 * 1000;
const FETCHED = "x-bwc-fetched";

function save({ b, cache }: Store, key: string, body: string | Uint8Array, headers?: Record<string, string>) {
  void cache
    .put(key, cacheEntry(body, headers))
    .then(() => trimCache(b, cache))
    .catch(() => {});
}

/** Keeps a tarball fetched under another URL (a GitHub branch's) as the one of `url` (its commit's), which never changes. */
export async function cacheTarball(url: string, bytes: Bytes) {
  const s = await open();
  if (s) save(s, url, bytes);
}

/**
 * A tarball, from the cache when there: a URL's tarball never changes. `verify` (an integrity check) runs on cached
 * bytes too; a cached copy that fails it is fetched again.
 */
export async function fetchTarball(url: string, verify?: (bytes: Bytes) => Promise<boolean>): Promise<Bytes> {
  const s = authFor(npmrc, url) === undefined ? await open() : undefined;
  const hit = await s?.cache.match(url).catch(() => undefined);
  if (s && hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (!verify || (await verify(bytes))) {
      if (needsRestamp(s.b, hit)) save(s, url, bytes);
      return bytes;
    }
  }
  const res = await registryFetch(url);
  if (!res.ok) throw new Error(`tarball ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (verify && !(await verify(bytes))) throw new Error("integrity check failed");
  if (s) save(s, url, bytes);
  return bytes;
}

/** What a full packument keeps: the abbreviated one's fields, and `time` (minimumReleaseAge reads it). */
const VERSION_FIELDS = ["name", "version", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bundleDependencies", "bin", "directories", "engines", "os", "cpu", "libc", "deprecated", "hasInstallScript", "gypfile", "dist"];

function trimFull(doc: { "dist-tags"?: unknown; versions?: Record<string, Record<string, unknown>>; time?: Record<string, string> }) {
  const versions: Record<string, Record<string, unknown>> = {};
  for (const [v, m] of Object.entries(doc.versions ?? {})) {
    const kept: Record<string, unknown> = {};
    for (const f of VERSION_FIELDS) if (m[f] !== undefined) kept[f] = m[f];
    // The abbreviated document says `hasInstallScript` where the full one has the scripts.
    const scripts = (m.scripts ?? {}) as Record<string, string>;
    if (scripts.preinstall || scripts.install || scripts.postinstall) kept.hasInstallScript = true;
    versions[v] = kept;
  }
  return { name: (doc as { name?: string }).name, "dist-tags": doc["dist-tags"], versions, time: doc.time };
}

/**
 * A packument (abbreviated, as `bun install` asks for; with `full`, the whole one, which has each version's publish
 * time), cached for a few minutes, or while it has `range` when that is an exact version; the cached one when offline.
 */
export async function fetchPackument(name: string, range?: string, full = false): Promise<unknown> {
  const url = `${registryFor(npmrc, name)}/${name.replace("/", "%2f")}`;
  // Kept apart from the abbreviated one, under its own key.
  const key = full ? `${url}?full` : url;
  const s = authFor(npmrc, url) === undefined ? await open() : undefined;
  const hit = await s?.cache.match(key).catch(() => undefined);
  if (hit && Date.now() - Number(hit.headers.get(FETCHED) ?? 0) < PACKUMENT_TTL) return hit.json();
  if (hit && range !== undefined) {
    const doc = (await hit.clone().json().catch(() => undefined)) as { versions?: Record<string, unknown> } | undefined;
    if (doc?.versions && Object.hasOwn(doc.versions, range)) return doc;
  }
  let res: Response;
  try {
    res = await registryFetch(url, { accept: full ? "application/json" : "application/vnd.npm.install-v1+json" });
  } catch (e) {
    if (hit) return hit.json();
    throw e;
  }
  if (!res.ok) throw new Error(`registry ${res.status}`);
  const doc = full ? trimFull(await res.json()) : undefined;
  const text = doc ? JSON.stringify(doc) : await res.text();
  if (s) save(s, key, text, { "content-type": "application/json", [FETCHED]: String(Date.now()) });
  return doc ?? JSON.parse(text);
}

/** One version's full registry document (it has `libc`, which packuments leave out); it never changes once published. */
export async function fetchVersion(name: string, version: string): Promise<unknown> {
  const url = `${registryFor(npmrc, name)}/${name.replace("/", "%2f")}/${version}`;
  const s = authFor(npmrc, url) === undefined ? await open() : undefined;
  const hit = await s?.cache.match(url).catch(() => undefined);
  if (hit) return hit.json();
  const res = await registryFetch(url);
  if (!res.ok) throw new Error(`registry ${res.status}`);
  const text = await res.text();
  if (s) save(s, url, text, { "content-type": "application/json" });
  return JSON.parse(text);
}

/** What the cache holds: tarballs and packuments, and about how many bytes. */
export async function pkgCacheInfo(): Promise<{ tarballs: number; packuments: number; bytes: number }> {
  const s = await open();
  const info = { tarballs: 0, packuments: 0, bytes: 0 };
  for (const req of (await s?.cache.keys()) ?? []) {
    if (req.url.endsWith(".tgz")) info.tarballs++;
    else info.packuments++;
    info.bytes += cachedSize(await s!.cache.match(req));
  }
  return info;
}

export async function clearPkgCache(): Promise<void> {
  const s = await open();
  await s?.b.caches.delete("npm");
  store = undefined;
}
