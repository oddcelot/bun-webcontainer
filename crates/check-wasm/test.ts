// Runs the wasm64 build of `bun check` over small projects in a VFS and compares with native `bun check` in a temp
// directory with the same files (node >= 24).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VFS } from "../../packages/vfs/vfs.ts";
import { createSysImports } from "../../packages/vfs/sysHost.ts";

const wasm = readFileSync(new URL("../../target/wasm64-unknown-unknown/release/bun_check_wasm.wasm", import.meta.url));
const t0 = performance.now();
let vfs = new VFS();
type Wasm = { memory: WebAssembly.Memory; [fn: string]: any };
const module = await WebAssembly.compile(wasm);
const enc = new TextEncoder(), dec = new TextDecoder();
console.log(`compile ${(performance.now() - t0).toFixed(1)} ms, ${(wasm.length / 1e6).toFixed(1)} MB, bun ${execFileSync("bun", ["--version"], { encoding: "utf8" }).trim()}`);

/**
 * A fresh instance per check, as the playground makes one per check; a fresh VFS unless `keep` (a later run of the same
 * project). `entry`: `bun --check <entry>` instead; `build`: `check_build_c` with that input.
 */
async function check(files: Record<string, string>, args: string[], entry?: string, keep = false, build?: string) {
  if (!keep) vfs = new VFS();
  for (const [path, text] of Object.entries(files)) vfs.write(path, text);
  let w!: Wasm;
  const instance = await WebAssembly.instantiate(module, createSysImports(vfs, () => w.memory, () => new Uint8Array(0)) as any);
  w = instance.exports as Wasm;
  const bytes = enc.encode(build ?? entry ?? args.join("\0")), n = BigInt(bytes.length), p = w.alloc(n);
  new Uint8Array(w.memory.buffer, Number(p), bytes.length).set(bytes);
  const t = performance.now();
  const out = build !== undefined ? w.check_build_c(p, n) : entry === undefined ? w.run_c(p, n, 0) : w.check_entry_c(p, n, 0);
  const ms = performance.now() - t;
  const view = new DataView(w.memory.buffer);
  const at = (i: number) => view.getBigUint64(Number(out) + 8 * i, true);
  const str = (ptr: bigint, len: bigint) => dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
  const result = { exitCode: Number(at(0)), stdout: str(at(1), at(2)), stderr: str(at(3), at(4)), ms };
  w.run_output_free(out);
  return result;
}

function native(files: Record<string, string>, args: string[], entry?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-wasm-")));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const r = spawnSync("bun", entry === undefined ? ["check", "--no-pretty", ...args] : ["--check", entry], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", CLAUDECODE: "", AGENT: "" } });
    return { exitCode: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The summary's timing ("[14.00ms]") differs between runs.
const norm = (s: string) => s.replace(/\s*\[[\d.]+m?s\]/g, "");

const tsconfig = JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "preserve", noEmit: true, lib: ["es2022", "dom"] } });
const cases: { name: string; files: Record<string, string>; args?: string[]; entry?: string }[] = [
  { name: "clean", files: { "tsconfig.json": tsconfig, "index.ts": "export const n: number = 1;\nconsole.log([1, 2].map((x) => x * n));\n" } },
  {
    name: "errors",
    files: {
      "tsconfig.json": tsconfig,
      "index.ts": 'import { add } from "./math";\nconst s: string = add(1, 2);\nconsole.log(s.toFixed(2), missing);\n',
      "math.ts": "export function add(a: number, b: number) {\n  return a + b;\n}\n",
    },
  },
  { name: "no tsconfig, one file", files: { "a.ts": "let x: number = 'one';\n" }, args: ["a.ts"] },
  { name: "compiler flag", files: { "a.ts": "function f(x) { return x; }\nf(1);\n" }, args: ["--noImplicitAny", "a.ts"] },
  { name: "unknown flag", files: { "a.ts": "" }, args: ["--nope"] },
  {
    name: "-p elsewhere",
    files: { "app/tsconfig.json": tsconfig, "app/main.ts": "const n: number = \"x\";\n", "other.ts": "const s: string = 1;\n" },
    args: ["-p", "app/tsconfig.json"],
  },
  // `bun --check <file>`: the entry point and its imports; errors and summary on stderr, nothing when it passes (then
  // native Bun runs the program: its stdout isn't compared).
  { name: "--check, clean", files: { "tsconfig.json": tsconfig, "index.ts": "console.log([1, 2].map((x) => x * 2));\n" }, entry: "index.ts" },
  {
    name: "--check, error in an import",
    files: {
      "tsconfig.json": tsconfig,
      "index.ts": 'import { add } from "./math";\nconsole.log(add(1, 2));\n',
      "math.ts": "export function add(a: number, b: number): string {\n  return a + b;\n}\n",
      "unrelated.ts": "const n: number = \"not imported, not checked\";\n",
    },
    entry: "index.ts",
  },
  { name: "--check, no tsconfig", files: { "a.ts": "let x: number = 'one';\nconsole.log(x);\n" }, entry: "a.ts" },
  { name: "--check, JavaScript", files: { "tsconfig.json": tsconfig, "a.js": "let n = 1;\nn = \"no checkJs, no error\";\nconsole.log(n);\n" }, entry: "a.js" },
];

// Bun 1.5's flags: `--no-follow-imports` reports only the named files (an `@file` list too), `-f`/`--force` ignores
// what an incremental check saved.
const imports = {
  "tsconfig.json": tsconfig,
  "index.ts": 'import { add } from "./math";\nconst s: string = add(1, 2);\nconsole.log(s);\n',
  "math.ts": 'export function add(a: number, b: number) {\n  return a + b;\n}\nconst bad: number = "x";\n',
  "list.txt": "index.ts\n",
};
cases.push(
  { name: "--no-follow-imports", files: imports, args: ["--no-follow-imports", "index.ts"] },
  { name: "--no-follow-imports @list", files: imports, args: ["--no-follow-imports", "@list.txt"] },
  { name: "--no-follow-imports, no files", files: imports, args: ["--no-follow-imports"] },
  { name: "--no-follow-imports -b", files: imports, args: ["--no-follow-imports", "-b"] },
  { name: "--force", files: imports, args: ["--force"] },
  { name: "-f", files: imports, args: ["-f"] },
);

let failed = 0;
// `-i`: the first run saves tsconfig.bun-check.tsbuildinfo, the next reuses it (`--timing` says how many files are up
// to date), an edit rechecks, `--force` ignores it. The timings, query counts and slowest files differ between runs.
const timing = (s: string) =>
  norm(s)
    .replace(/[\d.]+ms/g, "#ms")
    .replace(/\d+ queries, \d+ KB/g, "# queries, # KB")
    .replace(/\n {2}slowest files:\n( {4}.*\n?)*/g, "\n")
    .trim();
{
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-wasm-")));
  const steps: { name: string; args: string[]; edit?: Record<string, string> }[] = [
    { name: "-i, first run", args: ["-i", "--timing"] },
    { name: "-i, nothing changed", args: ["-i", "--timing"] },
    { name: "--incremental, an edit", args: ["--incremental", "--timing"], edit: { "math.ts": "export function add(a: number, b: number) {\n  return a + b;\n}\n" } },
    { name: "-i --force", args: ["-i", "--force", "--timing"] },
    { name: "without -i", args: ["--timing"] },
  ];
  try {
    for (const [path, text] of Object.entries(imports)) writeFileSync(join(dir, path), text);
    let first = true;
    for (const step of steps) {
      for (const [path, text] of Object.entries(step.edit ?? {})) writeFileSync(join(dir, path), text);
      const got = await check(first ? imports : (step.edit ?? {}), ["--no-pretty", ...step.args], undefined, !first);
      first = false;
      const r = spawnSync("bun", ["check", "--no-pretty", ...step.args], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", CLAUDECODE: "", AGENT: "" } });
      const want = { exitCode: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
      const saved = vfs.files.has("tsconfig.bun-check.tsbuildinfo");
      const same = got.exitCode === want.exitCode && norm(got.stdout) === norm(want.stdout) && timing(got.stderr) === timing(want.stderr) && saved;
      console.log(`${same ? "ok  " : "FAIL"} ${step.name} (${got.ms.toFixed(0)} ms, exit ${got.exitCode})`);
      if (!same) {
        failed++;
        console.log("  wasm:", JSON.stringify({ ...got, stderr: timing(got.stderr), saved }), "\n  bun: ", JSON.stringify({ ...want, stderr: timing(want.stderr) }));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// `Bun.build({ check: true })`: check_build_c's JSON against the logs of native Bun.build (throw: false).
const buildCases: { name: string; files: Record<string, string>; entrypoints: string[]; tsconfig?: string }[] = [
  { name: "Bun.build check, errors", files: imports, entrypoints: ["index.ts"] },
  { name: "Bun.build check, clean", files: { "tsconfig.json": tsconfig, "a.ts": "export const n: number = 1;\n" }, entrypoints: ["a.ts"] },
  {
    name: "Bun.build check, related information",
    files: { "tsconfig.json": tsconfig, "a.ts": "function f(a: number) {\n  return a;\n}\nf();\n" },
    entrypoints: ["a.ts"],
  },
  { name: "Bun.build check, a stylesheet", files: { "a.css": "a { color: red }\n" }, entrypoints: ["a.css"] },
  {
    name: "Bun.build check, tsconfig option",
    files: { "cfg/strict.json": JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }), "a.ts": "function f(x) {\n  return x;\n}\nf(1);\n" },
    entrypoints: ["a.ts"],
    tsconfig: "cfg/strict.json",
  },
];
type Log = { level: string; message: string; position: Record<string, unknown> | null; notes: unknown[] };
for (const c of buildCases) {
  const got = await check(c.files, [], undefined, false, [c.tsconfig ?? "", "", ...c.entrypoints.map((e) => `/${e}`)].join("\0"));
  const parsed = JSON.parse(got.stdout) as { ok: boolean; logs: { level: string; data: Record<string, any>; notes: Record<string, any>[] }[] };
  const position = (d: Record<string, any>) =>
    d.file === undefined ? null : { lineText: d.lineText ?? "", file: d.file, namespace: "file", line: d.line, column: d.column, length: d.length, offset: d.offset };
  const wasm = {
    success: parsed.ok,
    logs: parsed.logs.map((l): Log => ({ level: l.level === "warning" ? "warn" : l.level, message: l.data.text, position: position(l.data), notes: l.notes.map((n) => ({ message: n.text, position: position(n) })) })),
  };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-wasm-")));
  let bun: unknown;
  try {
    for (const [path, text] of Object.entries(c.files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const script = `const r = await Bun.build({ entrypoints: ${JSON.stringify(c.entrypoints.map((e) => `./${e}`))}, check: true, throw: false${c.tsconfig ? `, tsconfig: ${JSON.stringify(c.tsconfig)}` : ""} });
const position = (p) => p && { lineText: p.lineText, file: p.file.slice(${dir.length}), namespace: p.namespace, line: p.line, column: p.column, length: p.length, offset: p.offset };
console.log(JSON.stringify({ success: r.success, logs: r.logs.map((l) => ({ level: l.level, message: l.message, position: position(l.position), notes: l.notes.map((n) => ({ message: n.message, position: position(n.position) })) })) }));`;
    writeFileSync(join(dir, "__build.ts"), script);
    const r = spawnSync("bun", ["__build.ts"], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    bun = r.stdout.trim() ? JSON.parse(r.stdout) : { stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // A clean check builds; native's logs then hold only the bundle's own (none here).
  const same = JSON.stringify(wasm) === JSON.stringify(bun) && (got.exitCode === 0) === wasm.success;
  console.log(`${same ? "ok  " : "FAIL"} ${c.name} (${got.ms.toFixed(0)} ms, exit ${got.exitCode})`);
  if (!same) {
    failed++;
    console.log("  wasm:", JSON.stringify(wasm), "\n  bun: ", JSON.stringify(bun));
  }
}

for (const c of cases) {
  const args = ["--no-pretty", ...(c.args ?? [])];
  const got = await check(c.files, args, c.entry);
  const want = native(c.files, c.args ?? [], c.entry);
  const same = got.exitCode === want.exitCode && (c.entry !== undefined || norm(got.stdout) === norm(want.stdout)) && norm(got.stderr).trim() === norm(want.stderr).trim();
  console.log(`${same ? "ok  " : "FAIL"} ${c.name} (${got.ms.toFixed(0)} ms, exit ${got.exitCode})`);
  if (!same) {
    failed++;
    console.log("  wasm:", JSON.stringify(got), "\n  bun: ", JSON.stringify(want));
  }
}
if (failed) {
  console.log(`${failed} of ${cases.length} differ`);
  process.exit(1);
}
