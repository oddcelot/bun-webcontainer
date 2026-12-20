// transpile_resolve_c: import specifiers come from Bun's import records and are rewritten via `env.resolve_specifier`.
// `import.meta.glob` (IMPORT_META_GLOB) walks a VFS through the `bun_sys` imports; its keys and errors are compared with
// native Bun's at run time.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { VFS } from "../../packages/vfs/vfs.ts";
import { createSysImports } from "../../packages/vfs/sysHost.ts";

const wasm = readFileSync(new URL("../../target/wasm64-unknown-unknown/release/bun_transpile_wasm.wasm", import.meta.url));
let resolver: (spec: string, kind: number) => string | null = () => null;
const calls: [string, number][] = [];
type Wasm = { memory: WebAssembly.Memory; [fn: string]: any };
let w: Wasm;
const enc = new TextEncoder(), dec = new TextDecoder();
const { instance } = await WebAssembly.instantiate(wasm, {
  env: {
    resolve_specifier(ptr: bigint, len: bigint, kind: number) {
      const spec = dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
      calls.push([spec, kind]);
      const r = resolver(spec, kind);
      if (r == null) return 0n;
      const b = enc.encode(r), p = w.alloc(BigInt(8 + b.length));
      new DataView(w.memory.buffer).setBigUint64(Number(p), BigInt(b.length), true);
      new Uint8Array(w.memory.buffer, Number(p) + 8, b.length).set(b);
      return p;
    },
  },
  // Each glob test sets `sys` to a VFS's; ENOSYS without one.
  bun_sys: new Proxy({}, { get: (_, name: string) => (...args: unknown[]) => (sys ? sys[name](...args) : -38n) }),
});
let sys: Record<string, (...args: unknown[]) => bigint> | undefined;
w = instance.exports as Wasm;
const LOADERS: Record<string, number> = { js: 0, jsx: 1, ts: 2, tsx: 3 };
const IMPORT_META_GLOB = 262144;
const COMMONJS = 2097152;

function run(path: string, source: string, fn: typeof resolver, flags = 0) {
  resolver = fn; calls.length = 0;
  const put = (s: string): [bigint, bigint] => { const b = enc.encode(s), p = w.alloc(BigInt(b.length)); new Uint8Array(w.memory.buffer, Number(p), b.length).set(b); return [p, BigInt(b.length)]; };
  const [pp, pl] = put(path), [sp, sl] = put(source);
  const out = w.transpile_resolve_c(pp, pl, sp, sl, LOADERS[path.split(".").pop()!], flags);
  const v = new DataView(w.memory.buffer);
  const status = v.getBigUint64(Number(out), true), ptr = v.getBigUint64(Number(out) + 8, true), len = v.getBigUint64(Number(out) + 16, true);
  const text = dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
  w.output_free(out); w.dealloc(pp, pl); w.dealloc(sp, sl);
  assert.equal(status, 0n, text);
  return text;
}
const pre = (s: string) => (s === "keep" ? null : `/v/${s}`);

// static import, side-effect import, export-from, dynamic import with a literal
let out = run("a.js", `import a from "x"; import "y"; export { b } from 'z'; export * from "w"; const m = import("d"); use(a, b, m);`, pre);
for (const s of ["x", "y", "z", "w", "d"]) assert.ok(out.includes(`"/v/${s}"`), `${s} not rewritten: ${out}`);
assert.deepEqual(calls.map((c) => c[1]).sort(), [2, 2, 2, 2, 4]);

// text that only looks like an import (string, template, comment, regex) is untouched and never asked about (the printer drops comments)
out = run("b.js", "const s = \"import x from 'y'\";\nconst t = `import z from 'q'; ${1}`;\n// import c from 'cmt'\n/* import('blk') */\nconst r = /import\\s*\\(\"re\"\\)/;\nimport real from 'ok';\nconsole.log(s, t, r, real);", pre);
assert.deepEqual(calls.map((c) => c[0]), ["ok"]);
assert.ok(out.includes(`"import x from 'y'"`) && out.includes("import z from 'q'"), out);

// computed dynamic import and require() are not rewritten
out = run("c.js", `const v = "m"; import(v); import("lit" + v); const r = require("req");`, pre);
assert.ok(!calls.some(([s]) => s === "req" || s === "m"), JSON.stringify(calls));
assert.ok(out.includes('require("req")') && out.includes("import(v)"), out);

// null keeps the specifier; TS type-only imports are dropped, not resolved
out = run("d.ts", `import type { T } from "types-only"; import { v } from "keep"; import { u } from "other"; export const x: T = v + u;`, pre);
assert.ok(out.includes('"keep"') && out.includes('"/v/other"') && !out.includes("types-only"), out);
assert.ok(!calls.some(([s]) => s === "types-only"), JSON.stringify(calls));

// the printer escapes whatever the host returns
out = run("e.js", `import x from "a";use(x)`, () => `/v/it's é`);
assert.ok(out.includes(`"/v/it's é"`) || out.includes("it's \\u00E9"), out);

// source phase imports: plain imports a browser can parse, the host told which they are (kind + 256)
out = run("f.ts", `import source m from "./a.wasm"; const n = await import.source("./b.wasm"); use(m, n);`, pre);
assert.deepEqual(calls, [["./a.wasm", 258], ["./b.wasm", 260]]);
assert.ok(out.includes(`import m from "/v/./a.wasm"`) && out.includes(`await import("/v/./b.wasm").then((m) => m.default)`), out);

// import.meta.glob: the files it finds (keys only, which need no imports) and its errors, as native Bun's runtime has them.
const files: Record<string, string> = {
  "src/pages/about.ts": `export const title = "about";`,
  "src/pages/home.ts": `export const title = "home";`,
  "src/pages/sub/deep.ts": `export const title = "deep";`,
  "src/pages/.hidden.ts": "",
  "src/pages/data.json": "{}",
  "src/pages/node_modules/x.ts": "",
  "src/other/a.ts": "",
  "public/logo.svg": "<svg/>",
};
const keys = `
const show = (f) => { try { console.log(JSON.stringify(f())); } catch (e) { console.log(e.name + ": " + e.message); } };
show(() => Object.keys(import.meta.glob("./pages/*.ts")));
show(() => Object.keys(import.meta.glob("./pages/**/*.ts")));
show(() => Object.keys(import.meta.glob("./pages/**/*.ts", { exhaustive: true })));
show(() => Object.keys(import.meta.glob(["./pages/*", "!./pages/*.json"])));
show(() => Object.keys(import.meta.glob("./*.ts")));
show(() => Object.keys(import.meta.glob("/public/*")));
show(() => Object.keys(import.meta.glob("**/a.ts")));
show(() => Object.keys(import.meta.glob("../src/other/*.ts")));
show(() => Object.keys(import.meta.glob("./*.ts", { base: "./pages" })));
show(() => Object.keys(import.meta.glob("./pages/{about,home}.ts", { query: { raw: true, n: 1 } })));
show(() => Object.keys(import.meta.glob("./nope/*.ts")));
show(() => import.meta.glob("pages/*.ts"));
show(() => { const p = "./pages/*.ts"; return import.meta.glob(p); });
show(() => import.meta.glob("./pages/*.ts", { foo: 1 }));
show(() => import.meta.glob("./pages/*.ts", { eager: "yes" }));
show(() => import.meta.glob());
show(() => typeof import.meta.glob);
`;
const dir = mkdtempSync(join(tmpdir(), "glob-"));
try {
  for (const [p, c] of Object.entries({ ...files, "src/main.ts": keys })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const native = spawnSync("bun", ["src/main.ts"], { cwd: dir, encoding: "utf8" });
  assert.equal(native.status, 0, native.stderr);
  const vfs = new VFS();
  for (const [p, c] of Object.entries(files)) vfs.write(p, c);
  sys = createSysImports(vfs, () => w.memory).bun_sys as unknown as typeof sys;
  const js = run("src/main.ts", keys, () => null, IMPORT_META_GLOB);
  const ours = spawnSync(process.execPath, ["--input-type=module", "-e", js], { encoding: "utf8" });
  assert.equal(ours.stderr, "");
  assert.equal(ours.stdout, native.stdout);

  // What the keys stand for: lazy imports (an export picked with `import`), or eager import statements, each specifier
  // through the host's resolver.
  out = run("src/main.ts", `export const lazy = import.meta.glob("./pages/*.ts", { import: "title" }); export const eager = import.meta.glob("./pages/*.ts", { eager: true });`, pre, IMPORT_META_GLOB);
  assert.match(out, /"\.\/pages\/about\.ts": \(\) => import\("\/v\/\.\/pages\/about\.ts"\)\.then\(\((\w+)\) => \1\.title\)/, out);
  assert.match(out, /^import \* as ([\w$]+) from "\/v\/\.\/pages\/about\.ts";[^]*"\.\/pages\/about\.ts": \1,/m, out);
  // Unchanged without the flag, as `bun build --no-bundle` leaves it.
  assert.ok(run("src/main.ts", `import.meta.glob("./pages/*.ts");`, pre).includes(`import.meta.glob("./pages/*.ts")`));

  // A path alias: the parser asks the host (kind 512, `dir\0pattern` both ways), which answers here as the playground's
  // resolver does for tsconfig `paths` `{"@/*": ["./src/*"]}`; keys from the root, as in native Bun.
  const aliased = `
const show = (f) => { try { console.log(JSON.stringify(f())); } catch (e) { console.log(e.name + ": " + e.message); } };
show(() => Object.keys(import.meta.glob("@/pages/*.ts")));
show(() => Object.keys(import.meta.glob(["@/pages/**/*.ts", "!@/pages/sub/*"])));
show(() => Object.keys(import.meta.glob("~/pages/*.ts")));
`;
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  writeFileSync(join(dir, "src/aliased.ts"), aliased);
  const nativeAliased = spawnSync("bun", ["src/aliased.ts"], { cwd: dir, encoding: "utf8" });
  assert.equal(nativeAliased.status, 0, nativeAliased.stderr);
  const asked: string[] = [];
  const alias = (spec: string, kind: number) => {
    if (kind !== 512) return null;
    asked.push(spec);
    const [from, glob] = spec.split("\0");
    return from === "/src" && glob.startsWith("@/") ? `/src\0${glob.slice(2)}` : null;
  };
  const aliasedJs = run("src/aliased.ts", aliased, alias, IMPORT_META_GLOB);
  assert.deepEqual(asked, ["/src\0@/pages/*.ts", "/src\0@/pages/**/*.ts", "/src\0@/pages/sub/*", "/src\0~/pages/*.ts"]);
  const oursAliased = spawnSync(process.execPath, ["--input-type=module", "-e", aliasedJs], { encoding: "utf8" });
  assert.equal(oursAliased.stderr, "");
  assert.equal(oursAliased.stdout, nativeAliased.stdout);

  // CommonJS (COMMONJS: the body of the host's function): a lazy glob expands, an eager one throws Bun's error (it
  // needs import statements), `import.meta` stays for the host to give.
  const cjs = `
const show = (f) => { try { console.log(JSON.stringify(f())); } catch (e) { console.log(e.name + ": " + e.message); } };
show(() => Object.keys(import.meta.glob("./pages/*.ts")));
show(() => typeof import.meta.glob("./pages/*.ts")["./pages/home.ts"]);
show(() => Object.keys(import.meta.glob("./pages/*.ts", { eager: true })));
show(() => typeof import.meta.glob("./pages/*.ts", { eager: true }));
show(() => this === exports);
module.exports = 1;
`;
  writeFileSync(join(dir, "src/main.cjs"), cjs);
  const nativeCjs = spawnSync("bun", ["src/main.cjs"], { cwd: dir, encoding: "utf8" });
  assert.equal(nativeCjs.status, 0, nativeCjs.stderr);
  const cjsJs = run("src/main.cjs", cjs, () => null, IMPORT_META_GLOB | COMMONJS);
  assert.ok(!/^import /m.test(cjsJs) && cjsJs.includes("import.meta.glob = "), cjsJs);
  const body = `(function (exports, require, module, __filename, __dirname, $meta) {${cjsJs.replace(/import\.meta(?!\.glob" option)/g, "$$meta")}}).call(exports, exports, require, module, "", "", {})`;
  const oursCjs = spawnSync(process.execPath, ["-e", body], { encoding: "utf8" });
  assert.equal(oursCjs.stderr, "");
  assert.equal(oursCjs.stdout, nativeCjs.stdout);
} finally {
  sys = undefined;
  rmSync(dir, { recursive: true, force: true });
}
console.log("resolve-test: ok");
