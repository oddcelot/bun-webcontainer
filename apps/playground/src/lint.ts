import { BASE } from "./base";
import type { VFS } from "@runbun/vfs";
import { createSysImports } from "@runbun/vfs/sysHost";

// `bun lint` (Bun 1.5's linter: ESLint's, typescript-eslint's and oxlint's rules) compiled to wasm64; see
// crates/lint-wasm. It reads the project over the VFS like Bun reads the disk: .oxlintrc.json, .eslintrc.*, bunfig.toml's
// [lint], .gitignore, tsconfig.json for --type-aware. Configs written in JavaScript (eslint.config.js) and JavaScript
// plugins can't load here. Loaded on first use.

type Exports = {
  memory: WebAssembly.Memory;
  alloc(len: bigint): bigint;
  dealloc(ptr: bigint, len: bigint): void;
  run_c(inputPtr: bigint, inputLen: bigint, colors: number): bigint;
  run_output_free(out: bigint): void;
};

/** What `bun lint` printed: the report on stdout, the summary and errors on stderr. */
export type LintResult = { exitCode: number; stdout: string; stderr: string };

let compiled: Promise<WebAssembly.Module> | undefined;
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * The module, shipped gzipped (scripts/copy-wasm.ts): at about 30 MB it is over the 25 MiB Cloudflare Workers serve as
 * one static asset. Decompressed as it streams in, and still compiled as it arrives.
 */
async function fetchGunzipped(url: URL): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`bun lint: ${url.pathname} answered ${res.status}`);
  // A server that sends .gz files with Content-Encoding: gzip has had the browser decompress it already.
  const gzipped = !/\bgzip\b/i.test(res.headers.get("Content-Encoding") ?? "");
  const body = gzipped ? res.body.pipeThrough(new DecompressionStream("gzip")) : res.body;
  return new Response(body, { headers: { "Content-Type": "application/wasm" } });
}

/**
 * `bun lint [args]` over the project in `vfs`, in `cwd` (absolute in the VFS: `/`, `/src`). A fresh instance per run:
 * nothing it caches outlives it. `stdin`: what `--stdin` reads. `colors`: ANSI colors, as in a terminal.
 */
export async function lint(vfs: VFS, args: string[], cwd = "/", colors = true, stdin = ""): Promise<LintResult> {
  compiled ??= WebAssembly.compileStreaming(fetchGunzipped(new URL(`${BASE}bun_lint_wasm.wasm.gz`, location.href))).catch((e) => {
    compiled = undefined;
    throw e;
  });
  const module = await compiled;
  let memory: WebAssembly.Memory | undefined;
  const input = enc.encode(stdin);
  // Not `new WebAssembly.Instance`: Chrome refuses that on the main thread for a module over 8 MB.
  const instance = await WebAssembly.instantiate(module, createSysImports(vfs, () => memory!, () => input) as unknown as WebAssembly.Imports);
  const w = instance.exports as unknown as Exports;
  memory = w.memory;
  const bytes = enc.encode([cwd, ...args].join("\0"));
  const len = BigInt(bytes.length);
  const ptr = w.alloc(len);
  new Uint8Array(w.memory.buffer, Number(ptr), bytes.length).set(bytes);
  const out = w.run_c(ptr, len, colors ? 1 : 0);
  w.dealloc(ptr, len);
  const view = new DataView(w.memory.buffer);
  const at = (i: number) => view.getBigUint64(Number(out) + 8 * i, true);
  const str = (p: bigint, n: bigint) => dec.decode(new Uint8Array(w.memory.buffer, Number(p), Number(n)));
  const result = { exitCode: Number(at(0)), stdout: str(at(1), at(2)), stderr: str(at(3), at(4)) };
  w.run_output_free(out);
  return result;
}
