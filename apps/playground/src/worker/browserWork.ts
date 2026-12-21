// The browser's own async work a program can wait on, held as Bun's pending work is (loop.ts): until it settles, the
// program hasn't run out of work. Without it, a program waiting at a top-level `await` on it (a WebAssembly compile,
// an RSA key, a response body) would count as stuck (runtime.ts `drained`), and one that only has that work left would
// end before it settles. Imported first by runtime.ts, so what other modules take from the globals is already wrapped.
//
// Fetch, timers, files, sockets, servers, processes, threads, stdin, Bun.password and Bun.sql hold the program where
// they are made (promises.ts `tracked`, loop.ts `hold`); this covers what the browser itself does:
// - WebAssembly.compile, instantiate, compileStreaming, instantiateStreaming (the playground's own lazily loaded
//   modules too: the transpiler, bundler, resolver, shell, sqlite, crypto);
// - crypto.subtle's methods;
// - reading a body: Blob's, and a Response's or Request's unless the program made it from a stream of its own (which
//   may never end, and doesn't hold Bun either);
// - Atomics.waitAsync with a timeout (without one, Bun doesn't wait for it either);
// - BroadcastChannel, from its construction until close() or unref(), as in Bun;
// - and what Bun doesn't have but the browser's worker does, which a package may use when it finds it: navigator.locks,
//   navigator.storage, the Cache API, IndexedDB requests, createImageBitmap and OffscreenCanvas#convertToBlob.
import { bodyOf } from "./bodies";
import { hold, holdUntil, release } from "./loop";

type Fn = (this: unknown, ...args: unknown[]) => unknown;

/** `target[name]` (where it is a method) holding the program until the promise it returns settles. */
function holdResult(target: object | undefined, names: string[], when: (self: unknown, args: unknown[]) => boolean = () => true) {
  if (!target) return;
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(target, name);
    if (!d || typeof d.value !== "function" || !d.configurable) continue;
    const fn = d.value as Fn;
    const wrapped = {
      [name](this: unknown, ...args: unknown[]) {
        const r = fn.apply(this, args);
        return r instanceof Promise && when(this, args) ? holdUntil(r) : r;
      },
    }[name];
    Object.defineProperty(wrapped, "length", { value: fn.length });
    Object.defineProperty(target, name, { ...d, value: wrapped });
  }
}

const g = globalThis as Record<string, unknown> & typeof globalThis;
const proto = (name: string) => (g[name] as { prototype?: object } | undefined)?.prototype;

if (typeof WebAssembly === "object") holdResult(WebAssembly, ["compile", "instantiate", "compileStreaming", "instantiateStreaming"]);
holdResult(proto("SubtleCrypto"), ["encrypt", "decrypt", "sign", "verify", "digest", "generateKey", "deriveKey", "deriveBits", "importKey", "exportKey", "wrapKey", "unwrapKey"]);

const BODY = ["arrayBuffer", "blob", "bytes", "formData", "json", "text"];
holdResult(proto("Blob"), BODY);
for (const name of ["Response", "Request"]) holdResult(proto(name), BODY, (self) => bodyOf(self as object)?.kind !== "stream");

// A timeout settles it; without one only another thread can, and that thread holds the program itself.
const atomics = Atomics as typeof Atomics & { waitAsync?: (...args: unknown[]) => { async: boolean; value: unknown } };
if (typeof atomics.waitAsync === "function") {
  const waitAsync = atomics.waitAsync;
  Object.defineProperty(Atomics, "waitAsync", {
    value: function waitAsync_(...args: unknown[]) {
      const r = waitAsync.apply(Atomics, args);
      const timeout = args[3] === undefined ? Infinity : Number(args[3]);
      if (r.async && Number.isFinite(timeout)) void holdUntil(r.value as Promise<unknown>);
      return r;
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(atomics.waitAsync, "name", { value: "waitAsync" });
}

if (typeof g.BroadcastChannel === "function") {
  const Native: typeof globalThis.BroadcastChannel = g.BroadcastChannel;
  /** Bun's: it keeps the program running until it is closed or unref'd. */
  const Held = class BroadcastChannel extends Native {
    #closed = false;
    constructor(name: string) {
      super(name);
      hold(this);
    }
    close() {
      this.#closed = true;
      release(this);
      super.close();
    }
    ref() {
      if (!this.#closed) hold(this);
      return this;
    }
    unref() {
      release(this);
      return this;
    }
  };
  Object.defineProperty(g, "BroadcastChannel", { value: Held, writable: true, configurable: true });
}

// Not in Bun; in the browser's worker a package may use them.
const nav = g.navigator as { locks?: object; storage?: object } | undefined;
holdResult(nav?.locks && Object.getPrototypeOf(nav.locks), ["request", "query"]);
holdResult(nav?.storage && Object.getPrototypeOf(nav.storage), ["estimate", "persist", "persisted", "getDirectory"]);
holdResult(proto("CacheStorage"), ["open", "has", "delete", "keys", "match"]);
holdResult(proto("Cache"), ["add", "addAll", "delete", "keys", "match", "matchAll", "put"]);
holdResult(proto("OffscreenCanvas"), ["convertToBlob"]);
if (typeof g.createImageBitmap === "function") holdResult(g, ["createImageBitmap"]);

/** An IndexedDB request holds the program until its first outcome. */
function holdRequest(req: unknown) {
  const r = req as EventTarget | null;
  if (!r || typeof r.addEventListener !== "function") return req;
  hold(r);
  const done = () => release(r);
  r.addEventListener("success", done, { once: true });
  r.addEventListener("error", done, { once: true });
  return req;
}
function holdRequests(target: object | undefined, names: string[], request: (self: unknown, result: unknown) => unknown = (_, r) => r) {
  if (!target) return;
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(target, name);
    if (!d || typeof d.value !== "function" || !d.configurable) continue;
    const fn = d.value as Fn;
    const wrapped = {
      [name](this: unknown, ...args: unknown[]) {
        const r = fn.apply(this, args);
        holdRequest(request(this, r));
        return r;
      },
    }[name];
    Object.defineProperty(wrapped, "length", { value: fn.length });
    Object.defineProperty(target, name, { ...d, value: wrapped });
  }
}
holdRequests(proto("IDBFactory"), ["open", "deleteDatabase"]);
const STORE = ["add", "clear", "count", "delete", "get", "getAll", "getAllKeys", "getKey", "openCursor", "openKeyCursor", "put"];
holdRequests(proto("IDBObjectStore"), STORE);
holdRequests(proto("IDBIndex"), STORE);
// A cursor's request fires again for each step.
holdRequests(proto("IDBCursor"), ["advance", "continue", "continuePrimaryKey"], (self) => (self as { request?: unknown }).request);
