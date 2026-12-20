import { BASE } from "../base";
import type { VFS } from "@runbun/vfs";
import { createSysImports } from "@runbun/vfs/sysHost";
import { jspi, type BuildPlugins } from "./buildPlugins";
import { WORKER_HREF } from "./workerLocation";

/** What `bundle_c` takes (see crates/bundle-wasm/src/lib.rs); `write` is left out: outputs always come back in memory. */
export interface BundleConfig {
  cwd?: string;
  entryPoints: string[];
  target?: "browser" | "bun" | "node";
  format?: "esm" | "cjs" | "iife";
  minify?: boolean | { whitespace?: boolean; syntax?: boolean; identifiers?: boolean };
  splitting?: boolean;
  outdir?: string;
  external?: string[];
  define?: Record<string, string>;
  conditions?: string[];
  sourcemap?: "none" | "inline" | "external" | "linked";
  naming?: { entry?: string; chunk?: string; asset?: string };
  publicPath?: string;
  banner?: string;
  footer?: string;
  /** File extension (with the dot) to loader name. */
  loader?: Record<string, string>;
  packages?: "bundle" | "external";
  drop?: string[];
  rootDir?: string;
  /** `"inline"`, `"disable"` or a `"PREFIX*"`; unset reads and inlines nothing. */
  env?: string;
  /** The variables `env` may inline (the wasm has no process environment of its own). */
  envVars?: Record<string, string>;
  /** Set by `bundle` when it is given plugins: the bundler then asks the `bun_plugin` imports. */
  plugins?: boolean;
  /** Unset builds for production unless `define` sets NODE_ENV (Bun 1.5). */
  development?: boolean;
  /** `/* @__PURE__ *\/` annotations; unset: unless whitespace is minified. */
  emitDCEAnnotations?: boolean;
  ignoreDCEAnnotations?: boolean;
  /** Both default to true. */
  splitRequire?: boolean;
  modulePreload?: boolean;
  inputSourcemaps?: boolean;
  lineLimit?: number;
  legalComments?: "none" | "inline" | "eof" | "linked" | "external";
  dropLabels?: string[];
  features?: string[];
  /** Browser targets (`"chrome80"`, `"safari16.4"`, `"es2020"`, `"esnext"`); a bad one makes the result `invalid`. */
  cssTarget?: string[];
  /** JSON text. */
  tsconfigRaw?: string;
  /** An absolute path. */
  tsconfig?: string;
  /** `runtime` is normalized: `react` is `classic`, `react-jsx`/`react-jsxdev` are `automatic`. */
  jsx?: { runtime?: "classic" | "automatic" | "preserve"; factory?: string; fragment?: string; importSource?: string; development?: boolean; sideEffects?: boolean };
}

export interface BundleLog {
  level: "error" | "warning" | "note" | "debug" | "verbose";
  message: string;
  file?: string;
  line?: number;
  column?: number;
}

export interface BundleOutput {
  path: string;
  kind: string;
  /** The output's own loader (`"js"`, `"css"`, `"file"`, `"html"`, …). */
  loader: string;
  /** What `BuildArtifact.loader` reports: the loader of the entry point a chunk comes from (`"file"` for assets). */
  inputLoader: string;
  hash: string;
  /** Text, or the raw bytes for outputs that aren't UTF-8 (images, wasm). */
  contents: string | Uint8Array<ArrayBuffer>;
}

export interface BundleResult {
  success: boolean;
  outputs: BundleOutput[];
  logs: BundleLog[];
  /** An option `Bun.build` throws a TypeError for (its message); nothing was built. */
  invalid?: string;
}

type Exports = {
  memory: WebAssembly.Memory;
  alloc(len: bigint): bigint;
  dealloc(ptr: bigint, len: bigint): void;
  bundle_c(ptr: bigint, len: bigint): bigint;
  output_free(out: bigint): void;
  panic_message_c(): bigint;
};

let compiled: Promise<WebAssembly.Module> | undefined;

/** Fetched and compiled on first use (about 7.5 MB), then kept: each bundle instantiates it afresh. */
function loadModule() {
  compiled ??= fetch(new URL(`${BASE}bun_bundle_wasm.wasm`, WORKER_HREF))
    .then((r) => {
      if (!r.ok) throw new Error(`bun_bundle_wasm.wasm: HTTP ${r.status}`);
      return r.arrayBuffer();
    })
    .then((b) => WebAssembly.compile(b))
    .catch((e) => {
      compiled = undefined;
      throw e;
    });
  return compiled;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
/** The `bun_plugin` imports of a bundle without plugins: the bundler never calls them. */
const noPlugins = { any_matches: () => 0, resolve: () => 0n, load: () => 0n, take: () => {} };
const failure = (message: string): BundleResult => ({ success: false, outputs: [], logs: [{ level: "error", message }] });

/**
 * The class names of the CSS module at `path` (absolute), in its order, as Bun 1.5's runtime gives them to code that
 * imports it: `Bun.build`'s, hashed from the path relative to the root, `composes` included (crates/bundle-wasm
 * css_modules.rs). Throws what the bundler reports (a file it can't read).
 */
export async function cssModuleClasses(vfs: VFS, path: string): Promise<[string, string][]> {
  const mod = await loadModule();
  let memory!: WebAssembly.Memory;
  // Asynchronously: the service worker that serves modules may not instantiate a module over 8 MB synchronously.
  const instance = await WebAssembly.instantiate(mod, { ...createSysImports(vfs, () => memory), bun_plugin: noPlugins } as WebAssembly.Imports);
  const w = instance.exports as unknown as Exports & { css_module_c(ptr: bigint, len: bigint): bigint };
  memory = w.memory;
  const input = enc.encode(JSON.stringify({ cwd: "/", path }));
  const len = BigInt(input.length);
  const p = w.alloc(len);
  new Uint8Array(memory.buffer, Number(p), input.length).set(input);
  const out = w.css_module_c(p, len);
  w.dealloc(p, len);
  const [, ptr, n] = new BigUint64Array(memory.buffer, Number(out), 3);
  const text = dec.decode(new Uint8Array(memory.buffer, Number(ptr), Number(n)));
  w.output_free(out);
  const res = JSON.parse(text) as { exports?: [string, string][]; error?: string };
  if (!res.exports) throw new Error(res.error ?? text);
  return res.exports;
}

/**
 * Bundles `config.entryPoints` from `vfs` with Bun's bundler. A panic aborts the wasm instance, so every call gets
 * a fresh one; a trap comes back as a failed result carrying the panic message. With `plugins`, the bundler calls
 * their hooks (buildPlugins.ts); with JSPI `bundle_c` runs through `WebAssembly.promising` so async hooks can suspend it.
 */
export async function bundle(vfs: VFS, config: BundleConfig, plugins?: BuildPlugins): Promise<BundleResult> {
  const mod = await loadModule();
  let memory!: WebAssembly.Memory;
  const imports = { ...createSysImports(vfs, () => memory), bun_plugin: plugins?.imports(() => memory) ?? noPlugins } as WebAssembly.Imports;
  const w = new WebAssembly.Instance(mod, imports).exports as unknown as Exports;
  memory = w.memory;
  const run =
    plugins && jspi
      ? ((WebAssembly as unknown as { promising: (f: unknown) => (p: bigint, l: bigint) => Promise<bigint> }).promising(w.bundle_c))
      : w.bundle_c;
  const input = enc.encode(JSON.stringify({ cwd: "/", ...config, plugins: !!plugins, write: false }));
  const len = BigInt(input.length);
  const p = w.alloc(len);
  new Uint8Array(memory.buffer, Number(p), input.length).set(input);
  let out: bigint;
  try {
    out = await run(p, len);
  } catch (e) {
    let msg = (e as Error).message;
    try {
      const [, mp, ml] = new BigUint64Array(memory.buffer, Number(w.panic_message_c()), 3);
      msg = `${dec.decode(new Uint8Array(memory.buffer, Number(mp), Number(ml)))} (${msg})`;
    } catch {}
    return failure(`bundler panicked: ${msg}`);
  }
  w.dealloc(p, len);
  const [status, ptr, n] = new BigUint64Array(memory.buffer, Number(out), 3);
  const text = dec.decode(new Uint8Array(memory.buffer, Number(ptr), Number(n)));
  w.output_free(out);
  if (status !== 0n) return failure(text);
  const res = JSON.parse(text) as BundleResult;
  for (const o of res.outputs as (BundleOutput & { encoding?: "base64" })[]) {
    if (o.encoding === "base64") o.contents = Uint8Array.from(atob(o.contents as string), (c) => c.charCodeAt(0));
    delete o.encoding;
  }
  return res;
}
