import { bucket, cachedSize, cacheEntry, needsRestamp, trimCache, type Bucket } from "./storage";
import { jsxKey, transpile, transpilerId, type Resolver, type TsconfigFlags } from "./transpiler";
import type { VFS } from "@runbun/vfs";

/** Below this, transpiling (~15 ms/MB) is about as fast as hashing and a cache lookup. */
const MIN_SIZE = 256 * 1024;

/**
 * Transpiled code with a token where each import specifier goes. Where a specifier resolves depends on the rest of
 * the project (what's installed, the target), so the tokens are filled in on every use and only the transpiling,
 * which depends on the file alone, is cached.
 */
type Entry = { code: string; specs: string[]; nonce: string };

const memory = new Map<string, Entry>();
let store: Promise<{ b: Bucket; cache: Cache } | undefined> | undefined;
// Its own best-effort bucket where there are Storage Buckets: the browser can drop it without touching projects.
// Elsewhere it shares the origin's storage, and trimCache keeps it within a budget.
const openStore = () =>
  (store ??= bucket("build-cache", { durability: "relaxed" })
    .then(async (b) => ({ b, cache: await b.caches.open("transpile") }))
    .catch(() => undefined));

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

function save({ b, cache }: { b: Bucket; cache: Cache }, url: string, e: Entry) {
  const put = cache.put(url, cacheEntry(JSON.stringify(e), { "content-type": "application/json" }));
  void put.then(() => trimCache(b, cache)).catch(() => {});
}

/**
 * `transpile`, cached in memory and in Cache Storage (so a reload doesn't transpile node_modules again), keyed by the
 * transpiler build, path, tsconfig options (decorators, JSX) and source. With `glob` (`transpile`'s), never cached: what
 * `import.meta.glob` finds depends on the other files.
 */
export async function transpileCached(source: string, path: string, tsconfig: TsconfigFlags, resolve: Resolver, metaRequire = false, sourceMap = false, debug = false, keepDeadCode = false, test = 0, glob?: VFS): Promise<string> {
  // A debug run's instrumented files and a coverage run's are the project's own, and not worth keeping; test files too,
  // and files whose import.meta.glob depends on what else is in the project.
  if (source.length < MIN_SIZE || debug || keepDeadCode || test || glob) return transpile(source, path, tsconfig, resolve, metaRequire, sourceMap, debug, keepDeadCode, test, glob);
  const flags = `${tsconfig.experimentalDecorators ? 1 : 0}${tsconfig.emitDecoratorMetadata ? 1 : 0}${metaRequire ? 1 : 0}${sourceMap ? 1 : 0}\0${jsxKey(tsconfig)}`;
  const key = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${await transpilerId()}\0${path}\0${flags}\0${source}`)));
  const url = new URL(`__transpile/${key}`, location.href).href;
  let e = memory.get(key);
  if (!e) {
    const s = await openStore();
    const hit = await s?.cache.match(url).catch(() => undefined);
    e = hit ? ((await hit.json()) as Entry) : undefined;
    if (hit && e && s && needsRestamp(s.b, hit)) save(s, url, e);
    if (!e) {
      const nonce = crypto.randomUUID().slice(0, 8);
      const specs: string[] = [];
      // A source phase import's specifier is kept with a NUL before it.
      const code = await transpile(source, path, tsconfig, (spec, _, phase) => `__bwc${nonce}_${specs.push(phase ? `\0${spec}` : spec) - 1}__`, metaRequire, sourceMap);
      e = { code, specs, nonce };
      if (s) save(s, url, e);
    }
    memory.set(key, e);
  }
  const { specs } = e;
  return e.code.replace(new RegExp(`__bwc${e.nonce}_(\\d+)__`, "g"), (_, i: string) => {
    const phase = specs[+i].startsWith("\0");
    const spec = phase ? specs[+i].slice(1) : specs[+i];
    return JSON.stringify(resolve(spec, "stmt", phase) ?? spec).slice(1, -1);
  });
}

/** What the cache holds: entries and about how many bytes. */
export async function transpileCacheInfo(): Promise<{ entries: number; bytes: number }> {
  const s = await openStore();
  const info = { entries: 0, bytes: 0 };
  for (const req of (await s?.cache.keys()) ?? []) {
    info.entries++;
    info.bytes += cachedSize(await s!.cache.match(req));
  }
  return info;
}

export async function clearTranspileCache(): Promise<void> {
  const s = await openStore();
  await s?.b.caches.delete("transpile");
  memory.clear();
  store = undefined;
}
