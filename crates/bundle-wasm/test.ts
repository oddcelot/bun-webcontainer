// Runs the bundle-wasm module against a playground-VFS fixture through the `bun_sys` host imports and,
// if `bun` is on PATH, compares the output with native `bun build` over the same fixture on disk.
// Run with node >= 24 (Memory64 + native .ts type stripping; bun lacks Memory64):  node test.ts
import { readFileSync, readdirSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import assert from "node:assert/strict";
import { VFS } from "../../packages/vfs/vfs.ts";
import { createSysImports } from "../../packages/vfs/sysHost.ts";

// No plugins here: `Bun.build`'s plugins are tested in the playground (apps/playground/scripts/build-plugins.ts).
const noPlugins = { any_matches: () => 0, resolve: () => 0n, load: () => 0n, take: () => {} };
const here = (p: string) => new URL(p, import.meta.url);
const mod = new WebAssembly.Module(readFileSync(here("../../target/wasm64-unknown-unknown/release/bun_bundle_wasm.wasm")));

const files = {
  "package.json": JSON.stringify({ name: "app" }),
  "src/index.ts": `import { greet, type Greeting } from "./greet";
import { sum } from "mathlib";
import def, { named } from "mathlib/extra";
const g: Greeting = greet("world");
console.log(g, sum(1, 2), def(3), named);
export const lazy = () => import("./lazy");
`,
  "src/greet.ts": `export interface Greeting { text: string }
export function greet(name: string): Greeting { return { text: "hello " + name }; }
export const unused = 42;
`,
  "src/lazy.ts": `import { greet } from "./greet";
export default greet("lazy").text;
`,
  "src/other.ts": `import { greet } from "./greet";
console.log("other", greet("o"));
`,
  "src/styles.css": "@import './base.css';\n.a { color: red; & .b { margin: 0 } }\n",
  "src/base.css": ".base { background: url(./pixel.png) }\n",
  "src/pixel.png": "PNGDATA",
  "src/data.json": '{"x":1,"y":[1,2]}',
  "src/note.txt": "hello",
  "src/assets.ts": "import d from './data.json'; import './styles.css'; import txt from './note.txt' with { type: 'text' }; console.log(d, txt);",
  "src/index.html": '<html><head><link rel="stylesheet" href="./styles.css"></head><body><script type="module" src="./greet-main.ts"></script></body></html>',
  "src/greet-main.ts": "import { greet } from './greet'; console.log(greet('html'));",
  ".env": "FROM_DOTENV=dot\n",
  "src/env.ts": "console.log(process.env.PUBLIC_A, process.env.PUBLIC_B, process.env.SECRET_C, process.env.MISSING, process.env.FROM_DOTENV);\n",
  "src/drop.ts": "debugger;\nconsole.log('a');\nconsole.error('b');\nconst r = console.warn('c');\nfunction f() { debugger; return Math.random(); }\nexport { r, f };\nassert.strictEqual(1, 1);\n",
  "src/loader.ts": "import a from './note.custom'; import b from './data.weird'; import c from './pic.bin'; import d from './more.cfg';\nconsole.log(a, b, c, d);\n",
  "src/note.custom": "hello custom\n",
  "src/data.weird": '{"a": [1, 2]}',
  "src/pic.bin": "BINARY",
  "src/more.cfg": 'k = "v"\n',
  "src/pkgs.ts": "import { sum } from 'mathlib';\nimport { greet } from './greet';\nconsole.log(sum(1, 2), greet('p'));\n",
  "src/a/x.ts": "import { greet } from '../greet';\nconsole.log('x', greet('x'));\n",
  "src/b/y.ts": "console.log('y');\n",
  "node_modules/mathlib/package.json": JSON.stringify({
    name: "mathlib",
    version: "1.0.0",
    exports: { ".": { browser: "./browser.js", import: "./esm.js", default: "./cjs.js" }, "./extra": "./extra.js" },
  }),
  "node_modules/mathlib/browser.js": `export function sum(a, b) { return a + b; }\nexport function unusedExport() { return "dead"; }\n`,
  "node_modules/mathlib/esm.js": `export function sum() { return "wrong: esm"; }\n`,
  "node_modules/mathlib/cjs.js": `exports.sum = () => "wrong: cjs";\n`,
  "node_modules/mathlib/extra.js": `export default function twice(x) { return x * 2; }\nexport const named = "n";\n`,
  // A build's mode (Bun 1.5: production unless `development: true`): NODE_ENV, the JSX runtime, the condition.
  "src/mode.tsx": `import mode from "modepkg";\nexport const env = process.env.NODE_ENV;\nexport const el = <div id="x" />;\nexport { mode };\n`,
  "node_modules/modepkg/package.json": JSON.stringify({ name: "modepkg", exports: { ".": { development: "./dev.js", default: "./prod.js" } } }),
  "node_modules/modepkg/dev.js": `export default "dev condition";\n`,
  "node_modules/modepkg/prod.js": `export default "default condition";\n`,
  "node_modules/react/package.json": JSON.stringify({ name: "react", exports: { "./jsx-runtime": "./jsx-runtime.js", "./jsx-dev-runtime": "./jsx-dev-runtime.js" } }),
  "node_modules/react/jsx-runtime.js": `export function jsx() { return "jsx-runtime"; }\nexport function jsxs() {}\nexport const Fragment = "F";\n`,
  "node_modules/react/jsx-dev-runtime.js": `export function jsxDEV() { return "jsx-dev-runtime"; }\nexport const Fragment = "F";\n`,
  // Bun 1.5's `Bun.build` options (each compared with native `Bun.build` below).
  "src/opts.tsx": `/*! @license MIT keep me */
import "./opts.css";
import { feature } from "bun:bundle";
DEV: console.log("dev only");
if (feature("PREMIUM")) console.log("premium");
function namedFn() { return 1; }
class Kls {}
export const el = <div id="x">hi</div>;
export const frag = <><b /></>;
export const r = [namedFn, Kls, /* @__PURE__ */ Math.max(1, 2)];
export const long = "aaaaaaaaaa" + "bbbbbbbbbbbbbb" + "ccccccccccccccc" + "dddddddddddddd" + "eeeeeeeeeeeeeeeeeeee";
`,
  "src/opts.css": ".a { color: oklch(70% 0.1 200); inset: 0; }\n",
  "node_modules/preact/package.json": JSON.stringify({ name: "preact", exports: { "./jsx-runtime": "./jsx-runtime.js", "./jsx-dev-runtime": "./jsx-runtime.js" } }),
  "node_modules/preact/jsx-runtime.js": `export function jsx() { return "preact"; }\nexport function jsxs() {}\nexport function jsxDEV() {}\nexport const Fragment = "F";\n`,
  "src/glob/one.ts": "console.log('one');\n",
  "src/glob/two.ts": "console.log('two');\n",
  "src/glob/skip.js": "console.log('skip');\n",
  // Code splitting: `main` loads `lazy` with import(), which imports `shared` (`modulePreload`); `req` require()s an ESM file (`splitRequire`).
  "src/split/main.ts": "import { s } from './shared'; console.log(s); export const lazy = () => import('./lazy');\n",
  "src/split/lazy.ts": "import { s } from './shared'; export default s;\n",
  "src/split/shared.ts": "export const s = 'shared';\n",
  "src/split/req.ts": "const g = require('./shared'); console.log(g.s);\n",
  // A file with its own source map (`inputSourcemaps` follows it back to orig.ts).
  "src/mapped.js": "console.log('m');\n//# sourceMappingURL=data:application/json;base64," +
    Buffer.from(JSON.stringify({ version: 3, sources: ["orig.ts"], sourcesContent: ["console.log('m' as string);\n"], mappings: "AAAA,QAAQ,IAAI", names: [] })).toString("base64") + "\n",
};
const vfs = new VFS();
for (const [p, c] of Object.entries(files)) vfs.write(p, c);

// A panic aborts (the instance is unusable afterwards), so every bundle gets a fresh instance.
type Wasm = { memory: WebAssembly.Memory; [fn: string]: any };
let w: Wasm;
function fresh() {
  let memory: WebAssembly.Memory;
  w = new WebAssembly.Instance(mod, { ...createSysImports(vfs, () => memory), bun_plugin: noPlugins }).exports as Wasm;
  memory = w.memory;
}
const enc = new TextEncoder();
const dec = new TextDecoder();

function wasmBundle(config: Record<string, unknown>) {
  fresh();
  const b = enc.encode(JSON.stringify({ cwd: "/", ...config }));
  const p = w.alloc(BigInt(b.length));
  new Uint8Array(w.memory.buffer, Number(p), b.length).set(b);
  let out;
  try {
    out = w.bundle_c(p, BigInt(b.length));
  } catch (e) {
    const m = w.panic_message_c();
    const [, mp, ml] = new BigUint64Array(w.memory.buffer, Number(m), 3);
    throw new Error(`bundle_c trapped (${(e as Error).message}): ${dec.decode(new Uint8Array(w.memory.buffer, Number(mp), Number(ml)))}`, { cause: e });
  }
  w.dealloc(p, BigInt(b.length));
  const [status, ptr, len] = new BigUint64Array(w.memory.buffer, Number(out), 3);
  const text = dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
  w.output_free(out);
  assert.equal(status, 0n, text);
  return JSON.parse(text);
}

let failed = 0;
const test = (name: string, fn: () => void) => {
  try { fn(); console.log("ok  ", name); } catch (e) { failed++; console.log("FAIL", name, "\n", (e as Error).stack ?? e); }
};

// --- native comparison -------------------------------------------------------------------------
const hasBun = spawnSync("bun", ["--version"]).status === 0;
let disk = "";
if (hasBun) {
  disk = mkdtempSync(join(tmpdir(), "bundle-wasm-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(disk, p)), { recursive: true });
    writeFileSync(join(disk, p), c);
  }
}
function native(args: string[]) {
  const r = spawnSync("bun", ["build", ...args], { cwd: disk, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const norm = (s: string) => s.replace(/\r\n/g, "\n").trimEnd();

test("single entry, esm, browser: output runs through wasm bundler", () => {
  const r = wasmBundle({ entryPoints: ["src/index.ts"], target: "browser", format: "esm" });
  assert.ok(r.success, JSON.stringify(r.logs));
  assert.equal(r.outputs.length, 1);
  const out = r.outputs[0].contents;
  assert.match(out, /hello /);
  assert.match(out, /function sum\(/);
  assert.doesNotMatch(out, /wrong/); // package.json "exports" browser condition picked
  assert.doesNotMatch(out, /dead/); // tree-shaken
  assert.doesNotMatch(out, /interface Greeting/);
});

if (hasBun) {
  for (const [name, config, flags] of [
    ["esm browser", {}, []],
    ["minify", { minify: true }, ["--minify"]],
    ["minify whitespace only", { minify: { whitespace: true } }, ["--minify-whitespace"]],
    ["iife", { format: "iife" }, ["--format=iife"]],
    ["cjs", { format: "cjs" }, ["--format=cjs"]],
    ["external", { external: ["mathlib"] }, ["--external=mathlib"]],
  ] as [string, Record<string, unknown>, string[]][]) {
    test(`vs native bun build: ${name}`, () => {
      const r = wasmBundle({ entryPoints: ["src/index.ts"], target: "browser", format: "esm", ...config });
      assert.ok(r.success, JSON.stringify(r.logs));
      const n = native(["src/index.ts", "--target=browser", ...(flags.some((f) => f.startsWith("--format")) ? [] : ["--format=esm"]), ...flags]);
      assert.equal(norm(r.outputs[0].contents), norm(n));
    });
  }
  // The mode: production by default since Bun 1.5, development with `development: true` / `--development`.
  for (const [name, config, flags, expect] of [
    ["mode: production by default", {}, [], ["production", "jsx-runtime", "default condition"]],
    ["mode: development", { development: true }, ["--development"], ["development", "jsx-dev-runtime", "dev condition"]],
    ["mode: a define of NODE_ENV", { define: { "process.env.NODE_ENV": '"development"' } }, ['--define=process.env.NODE_ENV="development"'], ["development", "jsx-dev-runtime", "dev condition"]],
  ] as [string, Record<string, unknown>, string[], string[]][]) {
    test(`vs native bun build: ${name}`, () => {
      const r = wasmBundle({ entryPoints: ["src/mode.tsx"], target: "browser", format: "esm", ...config });
      assert.ok(r.success, JSON.stringify(r.logs));
      const out = norm(r.outputs[0].contents);
      for (const e of expect) assert.ok(out.includes(e), `${name}: no "${e}" in\n${out}`);
      assert.equal(out, norm(native(["src/mode.tsx", "--target=browser", "--format=esm", ...flags])));
    });
  }
}

test("multiple entry points + code splitting", () => {
  const r = wasmBundle({ entryPoints: ["src/index.ts", "src/other.ts"], outdir: "out", splitting: true, format: "esm" });
  assert.ok(r.success, JSON.stringify(r.logs));
  const paths = r.outputs.map((o: { path: string }) => o.path).sort();
  console.log("     outputs:", paths.join(" "));
  assert.ok(r.outputs.length >= 3, "entries + shared chunk(s)");
  if (hasBun) {
    const outdir = join(disk, "out");
    const n = spawnSync("bun", ["build", "src/index.ts", "src/other.ts", "--outdir=out", "--splitting", "--target=browser", "--format=esm"], { cwd: disk, encoding: "utf8" });
    assert.equal(n.status, 0, n.stderr);
    for (const o of r.outputs) {
      const native = readFileSync(join(outdir, o.path), "utf8");
      assert.equal(norm(o.contents), norm(native), o.path);
    }
  }
});

// Same bundle through native `bun build --outdir`, compared file by file (hashes in names are content hashes).
function compareOutdir(name: string, entries: string[], config: Record<string, unknown>, flags: string[] = []) {
  test(`${name}: wasm == native bun build`, () => {
    const r = wasmBundle({ entryPoints: entries, outdir: "out", format: "esm", target: "browser", ...config });
    assert.ok(r.success, JSON.stringify(r.logs));
    if (!hasBun) return;
    rmSync(join(disk, "out"), { recursive: true, force: true });
    const n = spawnSync("bun", ["build", ...entries, "--outdir=out", "--target=browser", "--format=esm", ...flags], { cwd: disk, encoding: "utf8" });
    assert.equal(n.status, 0, n.stderr);
    for (const o of r.outputs) assert.equal(norm(o.contents), norm(readFileSync(join(disk, "out", o.path), "utf8")), o.path);
    console.log("     outputs:", r.outputs.map((o: { path: string }) => o.path).join(" "));
  });
}
compareOutdir("css entry", ["src/styles.css"], {});
compareOutdir("json/text/css imports from ts", ["src/assets.ts"], {});
compareOutdir("html entry", ["src/index.html"], {});
compareOutdir("html entry, minified", ["src/index.html"], { minify: true }, ["--minify"]);

// Options beyond the basics: each against native `bun build` over the same files (env: native sees the same variables).
const ENV = { PUBLIC_A: "pa", PUBLIC_B: "p\"b'\\", SECRET_C: "shh" };
function compareOptions(name: string, entries: string[], config: Record<string, unknown>, flags: string[], env: Record<string, string> = {}) {
  test(`${name}: wasm == native bun build`, () => {
    const r = wasmBundle({ entryPoints: entries, outdir: "out", format: "esm", target: "browser", envVars: env, ...config });
    assert.ok(r.success, JSON.stringify(r.logs));
    if (!hasBun) return;
    rmSync(join(disk, "out"), { recursive: true, force: true });
    const n = spawnSync("bun", ["build", ...entries, "--outdir=out", "--target=browser", "--format=esm", ...flags], { cwd: disk, encoding: "utf8", env: { PATH: process.env.PATH!, ...env } });
    assert.equal(n.status, 0, n.stderr);
    assert.equal(r.outputs.length, readdirSync(join(disk, "out"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length, "output count");
    for (const o of r.outputs) assert.equal(norm(o.contents), norm(readFileSync(join(disk, "out", o.path), "utf8")), o.path);
  });
}
compareOptions("env unset (nothing inlined)", ["src/env.ts"], {}, [], ENV);
compareOptions("env inline", ["src/env.ts"], { env: "inline" }, ["--env=inline"], ENV);
compareOptions("env PUBLIC_*", ["src/env.ts"], { env: "PUBLIC_*" }, ["--env=PUBLIC_*"], ENV);
compareOptions("env disable (CLI: loaded, not inlined)", ["src/env.ts"], { env: "load-only" }, ["--env=disable"], ENV);
compareOptions("drop console + debugger", ["src/drop.ts"], { drop: ["console", "debugger"] }, ["--drop=console", "--drop=debugger"]);
compareOptions("drop console, minified", ["src/drop.ts"], { drop: ["console"], minify: true }, ["--drop=console", "--minify"]);
compareOptions("drop assert", ["src/drop.ts"], { drop: ["assert"] }, ["--drop=assert"]);
compareOptions("loader", ["src/loader.ts"], { loader: { ".custom": "text", ".weird": "json", ".bin": "file", ".cfg": "toml" } }, ["--loader=.custom:text", "--loader=.weird:json", "--loader=.bin:file", "--loader=.cfg:toml"]);
compareOptions("loader: dataurl and base64", ["src/loader.ts"], { loader: { ".custom": "dataurl", ".weird": "text", ".bin": "base64", ".cfg": "text" } }, ["--loader=.custom:dataurl", "--loader=.weird:text", "--loader=.bin:base64", "--loader=.cfg:text"]);
compareOptions("packages: bundle (default)", ["src/pkgs.ts"], {}, []);
compareOptions("packages: external", ["src/pkgs.ts"], { packages: "external" }, ["--packages=external"]);
compareOptions("root: default (common dir)", ["src/a/x.ts", "src/b/y.ts"], {}, []);
compareOptions("root: src", ["src/a/x.ts", "src/b/y.ts"], { rootDir: "/src" }, ["--root=src"]);
compareOptions("root: project root", ["src/a/x.ts", "src/b/y.ts"], { rootDir: "/" }, ["--root=."]);

// Options the CLI has no flag for (or spells differently): against native `Bun.build` with the same options, both in
// memory (no outdir), as the playground builds. `config` is what the playground's runtime.ts sends the wasm; `native`
// what a program passes to `Bun.build`.
function nativeBuild(entries: string[], options: Record<string, unknown>): { path: string; hash: string | null; text: string }[] {
  const script = `const r = await Bun.build({ entrypoints: ${JSON.stringify(entries.map((e) => "./" + e))}, target: "browser", ...${JSON.stringify(options)}, throw: false });
if (!r.success) { console.error(r.logs.map(String).join("\\n")); process.exit(1); }
const dir = ${JSON.stringify(options.outdir ?? "")} && require("path").resolve(${JSON.stringify(options.outdir ?? "")});
// With outdir the paths are absolute: as the playground reports them, relative to it.
const rel = (p) => (dir ? "./" + require("path").relative(dir, p) : p);
console.log(JSON.stringify(await Promise.all(r.outputs.map(async (o) => ({ path: rel(o.path), hash: o.hash, text: await o.text() })))));`;
  const n = spawnSync("bun", ["-e", script], { cwd: disk, encoding: "utf8" });
  assert.equal(n.status, 0, n.stderr);
  return JSON.parse(n.stdout);
}
function compareBuild(name: string, entries: string[], config: Record<string, unknown>, native: Record<string, unknown> = config, expect: RegExp[] = [], hashes = false) {
  test(`${name}: wasm == native Bun.build`, () => {
    const r = wasmBundle({ entryPoints: entries, target: "browser", ...config });
    assert.ok(r.success, JSON.stringify(r.logs));
    const all = r.outputs.map((o: { contents: string }) => o.contents).join("\n");
    for (const e of expect) assert.match(all, e);
    if (!hasBun) return;
    const n = nativeBuild(entries, native);
    assert.deepEqual(r.outputs.map((o: { path: string }) => o.path), n.map((o) => o.path), "outputs");
    for (const [i, o] of r.outputs.entries()) assert.equal(norm(o.contents), norm(n[i].text), o.path);
  });
}
const opts = ["src/opts.tsx"];
// `Bun.build`'s chunk names (runtime.ts `buildNaming`).
const CHUNKS = { chunk: "./chunk-[hash].[ext]" };
compareBuild("defaults (jsx, legal comments, DCE annotations)", opts, {}, {}, [/jsx-runtime/, /@license MIT keep me/, /\/\* @__PURE__ \*\/ Math\.max/, /DEV:/, /oklch/]);
compareBuild("cssTarget", opts, { cssTarget: ["chrome80"] }, { cssTarget: "chrome80" }, [/lab\(/]);
compareBuild("cssTarget, several", opts, { cssTarget: ["safari12", "firefox60"] }, { cssTarget: ["safari12", "firefox60"] });
compareBuild("minify.keepNames", opts, { minify: { identifiers: true, keepNames: true } }, undefined, [/"namedFn"/, /"Kls"/]);
compareBuild("minify.restructure", opts, { minify: { restructure: true } });
compareBuild("dropLabels", opts, { dropLabels: ["DEV"] }, undefined, []);
compareBuild("features", opts, { features: ["PREMIUM"] }, undefined, [/premium/]);
compareBuild("jsx classic", opts, { jsx: { runtime: "classic", factory: "h", fragment: "Frag" } }, { jsx: { runtime: "classic", factory: "h", fragment: "Frag" } }, [/h\("div"/, /Frag/]);
compareBuild("jsx preserve", opts, { jsx: { runtime: "preserve" } }, { jsx: { runtime: "preserve" } }, [/<div id="x">/]);
compareBuild("jsx importSource", opts, { jsx: { importSource: "preact" } }, undefined, [/"preact"/]);
compareBuild("jsx development in a production build", opts, { jsx: { development: true } }, undefined);
compareBuild("jsx development: false in a development build", opts, { development: true, jsx: { development: false } }, undefined, [/jsx-runtime/]);
compareBuild("tsconfigRaw", opts, { tsconfigRaw: JSON.stringify({ compilerOptions: { jsx: "react", jsxFactory: "hh" } }) }, { tsconfigRaw: { compilerOptions: { jsx: "react", jsxFactory: "hh" } } }, [/hh\("div"/]);
compareBuild("legalComments: none", opts, { legalComments: "none" });
compareBuild("legalComments: eof", opts, { legalComments: "eof" });
compareBuild("legalComments: external", opts, { legalComments: "external" });
compareBuild("lineLimit", opts, { lineLimit: 40 });
compareBuild("ignoreDCEAnnotations", opts, { ignoreDCEAnnotations: true, minify: { syntax: true } }, undefined, []);
compareBuild("emitDCEAnnotations: false", opts, { emitDCEAnnotations: false });
compareBuild("glob entry points", ["src/glob/*.ts"], {}, undefined, [/'one'|"one"/, /'two'|"two"/]);
compareBuild("glob entry points, globstar", ["src/glob/**"], {});
compareBuild("inputSourcemaps", ["src/mapped.js"], { inputSourcemaps: true, sourcemap: "external" }, undefined, [/orig\.ts/]);
compareBuild("no inputSourcemaps", ["src/mapped.js"], { sourcemap: "external" });
compareBuild("modulePreload (default)", ["src/split/main.ts"], { splitting: true, naming: CHUNKS }, { splitting: true }, [/__preload/]);
compareBuild("modulePreload: false", ["src/split/main.ts"], { modulePreload: false, splitting: true, naming: CHUNKS }, { modulePreload: false, splitting: true });
compareBuild("splitRequire (default)", ["src/split/req.ts"], { splitting: true, target: "bun", naming: CHUNKS }, { splitting: true, target: "bun" });
compareBuild("splitRequire: false", ["src/split/req.ts"], { splitRequire: false, splitting: true, target: "bun", naming: CHUNKS }, { splitRequire: false, splitting: true, target: "bun" });
// With `outdir` a map's `sources` are relative to it (`../src/greet.ts`), in memory as when written (bwc-43az).
for (const sourcemap of ["external", "linked", "inline"]) {
  for (const outdir of ["out", "dist/assets"]) {
    compareBuild(`sourcemap ${sourcemap}, outdir ${outdir}`, ["src/split/main.ts"], { sourcemap, outdir, splitting: true, naming: CHUNKS }, { sourcemap, outdir, splitting: true }, sourcemap === "inline" ? [] : [/"\.\.\/(\.\.\/)*src\/split\/shared\.ts"/], true);
    // A stylesheet's hash covers its map (`generate_isolated_hash`): as native's, which writes the map without its contents.
    compareBuild(`sourcemap ${sourcemap}, outdir ${outdir}, css`, ["src/assets.ts"], { sourcemap, outdir }, { sourcemap, outdir }, [], true);
  }
}
test("modulePreload: false and splitRequire: false change the output", () => {
  const preload = (c: object) => wasmBundle({ entryPoints: ["src/split/main.ts"], splitting: true, naming: CHUNKS, ...c }).outputs.map((o: { contents: string }) => o.contents).join("");
  assert.match(preload({}), /__preload/);
  assert.doesNotMatch(preload({ modulePreload: false }), /__preload/);
  const outputs = (c: object) => wasmBundle({ entryPoints: ["src/split/req.ts"], splitting: true, target: "bun", naming: CHUNKS, ...c }).outputs.length;
  assert.ok(outputs({}) > 1);
  assert.equal(outputs({ splitRequire: false }), 1);
});

test("cssTarget: a bad target is Bun.build's TypeError message", () => {
  const r = wasmBundle({ entryPoints: opts, cssTarget: ["chrome80", "netscape4"] });
  assert.equal(r.success, false);
  assert.equal(r.invalid, 'Invalid cssTarget "netscape4". Expected a browser and version like "chrome120" or "safari16.4", "es2015" to "es2023", or "esnext"');
});

// The playground's entry points are absolute; their common folder is the root, as native's (`bun build src/a src/b`).
test("root: default for absolute entries in one folder", () => {
  const r = wasmBundle({ entryPoints: ["/src/greet.ts", "/src/other.ts"], outdir: "out" });
  assert.ok(r.success, JSON.stringify(r.logs));
  assert.deepEqual(r.outputs.map((o: { path: string }) => o.path), ["./greet.js", "./other.js"]);
});

test("write: true writes into the VFS and returns no contents", () => {
  const r = wasmBundle({ entryPoints: ["src/greet.ts"], outdir: "/wrote", write: true });
  assert.ok(r.success, JSON.stringify(r.logs));
  assert.equal(r.outputs[0].value, "saved");
  assert.match(vfs.readText("wrote/greet.js")!, /hello /);
});

test("missing import reports a log error", () => {
  vfs.write("src/bad.ts", `import "./nope";\n`);
  const r = wasmBundle({ entryPoints: ["src/bad.ts"] });
  assert.equal(r.success, false);
  assert.ok(r.logs.some((l: { level: string; message: string }) => l.level === "error" && /nope/.test(l.message)), JSON.stringify(r.logs));
});

test("inline sourcemap", () => {
  const r = wasmBundle({ entryPoints: ["src/greet.ts"], sourcemap: "inline" });
  assert.ok(r.success, JSON.stringify(r.logs));
  assert.match(r.outputs[0].contents, /sourceMappingURL=data:application\/json;base64,/);
});

// `Bun.build` without `outdir`: every output comes back in memory, as with one (native's BuildArtifact.loader is
// `inputLoader`: the entry's loader, on its CSS too).
test("in-memory build returns the CSS and asset outputs too", () => {
  const out = (r: { outputs: { path: string; kind: string; loader: string; inputLoader: string; hash: string; contents: string }[] }) =>
    r.outputs.map(({ path, kind, loader, inputLoader, hash, contents }) => ({ path, kind, loader, inputLoader, hash, contents }));
  const mem = wasmBundle({ entryPoints: ["src/assets.ts"] });
  assert.ok(mem.success, JSON.stringify(mem.logs));
  const dir = wasmBundle({ entryPoints: ["src/assets.ts"], outdir: "out" });
  assert.deepEqual(out(mem), out(dir));
  assert.deepEqual(out(mem).map((o) => [o.path, o.kind, o.loader, o.inputLoader]), [
    ["./assets.js", "entry-point", "js", "ts"],
    ["./assets.css", "asset", "css", "ts"],
  ]);
});

test("binary assets come back as base64 bytes", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
  vfs.write("src/logo.png", png);
  vfs.write("src/img.ts", `import logo from "./logo.png";\nconsole.log(logo);\n`);
  const r = wasmBundle({ entryPoints: ["src/img.ts"], outdir: "/out" });
  assert.ok(r.success, JSON.stringify(r.logs));
  const asset = r.outputs.find((o: { path: string }) => o.path.endsWith(".png"));
  assert.ok(asset, JSON.stringify(r.outputs.map((o: { path: string }) => o.path)));
  assert.equal(asset.encoding, "base64");
  assert.deepEqual(new Uint8Array(Buffer.from(asset.contents, "base64")), png);
  assert.equal(r.outputs.find((o: { path: string }) => o.path.endsWith(".js")).encoding, undefined);
});

// A CSS module imported at run time (target bun): Bun 1.5's class-name map, hashed from the path relative to the
// working directory, `composes` from another file, from `global`, and from the same file included.
function wasmCssModule(path: string) {
  fresh();
  const b = enc.encode(JSON.stringify({ cwd: "/", path }));
  const p = w.alloc(BigInt(b.length));
  new Uint8Array(w.memory.buffer, Number(p), b.length).set(b);
  const out = w.css_module_c(p, BigInt(b.length));
  w.dealloc(p, BigInt(b.length));
  const [status, ptr, len] = new BigUint64Array(w.memory.buffer, Number(out), 3);
  const text = dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
  w.output_free(out);
  assert.equal(status, 0n, text);
  return JSON.parse(text);
}
const CSS_MODULES = {
  "src/ui/button.module.css": `.button { color: red; composes: base from "./base.module.css"; }
.primary { composes: button; composes: global-x from global; background: blue; }
.my-dash { x: 1 }
#ident { y: 2 }
@keyframes spin { from { opacity: 0 } }
:global(.g) { z: 3 }
`,
  "src/ui/base.module.css": ".base { margin: 0 }\n",
  "src/ui/empty.module.css": "",
  "src/ui/broken.module.css": ".a { color: red",
  "src/ui/missing.module.css": '.a { composes: nope from "./nope.module.css"; }\n',
};
for (const [p, c] of Object.entries(CSS_MODULES)) {
  vfs.write(p, c);
  if (!disk) continue;
  mkdirSync(dirname(join(disk, p)), { recursive: true });
  writeFileSync(join(disk, p), c);
}
for (const path of Object.keys(CSS_MODULES).filter((p) => p !== "src/ui/base.module.css")) {
  test(`runtime CSS module ${path}: wasm == native import`, () => {
    const r = wasmCssModule("/" + path);
    assert.ok(r.exports, JSON.stringify(r));
    const map = Object.fromEntries(r.exports);
    if (path.endsWith("button.module.css")) assert.match(map.button, /^base_\S+ button_\S+$/);
    if (!hasBun) return;
    const n = spawnSync("bun", ["-e", `console.log(JSON.stringify((await import(${JSON.stringify("./" + path)})).default))`], { cwd: disk, encoding: "utf8" });
    assert.equal(n.status, 0, n.stderr);
    assert.equal(JSON.stringify(map), n.stdout.trim());
  });
}
test("runtime CSS module: a missing file is an error", () => {
  assert.match(wasmCssModule("/src/ui/none.module.css").error, /Could not read/);
});

if (disk) rmSync(disk, { recursive: true, force: true });
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log("all passed");
