// Runs the wasm64 build of `bun lint` (run_c) over a VFS holding a fixture project, and native `bun lint` in a temp
// directory with the same files; compares exit code, stdout, stderr and, for --fix, the files afterwards (node >= 24).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { VFS } from "../../packages/vfs/vfs.ts";
import { createSysImports } from "../../packages/vfs/sysHost.ts";

const wasm = readFileSync(new URL("../../target/wasm64-unknown-unknown/release/bun_lint_wasm.wasm", import.meta.url));
const module = await WebAssembly.compile(wasm);
const enc = new TextEncoder(), dec = new TextDecoder();
console.log(`${(wasm.length / 1e6).toFixed(1)} MB, bun ${execFileSync("bun", ["--version"], { encoding: "utf8" }).trim()}`);

type Wasm = { memory: WebAssembly.Memory; [fn: string]: any };
type Files = Record<string, string>;
type Result = { exit: number | null; stdout: string; stderr: string; files: Files };

/** The time a run took: "Linted 2 files [23.32ms]", "Finished in 12ms". */
const timeless = (s: string) => s.replace(/\[\d+(\.\d+)?m?s\]/g, "[TIME]").replace(/in \d+(\.\d+)?m?s\b/g, "in TIME").replace(/"(cpuTime|parseTime|fixTime|total)":[\d.]+/g, '"$1":0');

function wasmLint(files: Files, args: string[], cwd = "/", stdin = ""): Result {
  const vfs = new VFS();
  for (const [p, text] of Object.entries(files)) vfs.write(p, text);
  let w: Wasm;
  const input = enc.encode(stdin);
  // A fresh instance per run, as the playground does.
  const instance = new WebAssembly.Instance(module, createSysImports(vfs, () => w.memory, () => input) as unknown as WebAssembly.Imports);
  w = instance.exports as Wasm;
  const argv = enc.encode([cwd, ...args].join("\0"));
  const n = BigInt(argv.length), p = w.alloc(n);
  new Uint8Array(w.memory.buffer, Number(p), argv.length).set(argv);
  const out = w.run_c(p, n, 0);
  const view = new DataView(w.memory.buffer), at = (i: number) => view.getBigUint64(Number(out) + 8 * i, true);
  const text = (ptr: bigint, len: bigint) => dec.decode(new Uint8Array(w.memory.buffer, Number(ptr), Number(len)));
  const r = { exit: Number(at(0)), stdout: timeless(text(at(1), at(2))), stderr: timeless(text(at(3), at(4))), files: {} as Files };
  w.run_output_free(out);
  for (const f of vfs.list("")) r.files[f] = vfs.readText(f) ?? "";
  return r;
}

/** Native `bun lint` as a person at a terminal (no agent's report format), its output piped. */
const env = { ...process.env, AGENT: "0", NO_COLOR: "1" };
for (const name of ["CLAUDECODE", "CLAUDE_CODE", "AI_AGENT", "REPL_ID", "GEMINI_CLI", "CODEX_SANDBOX", "CODEX_THREAD_ID", "COPILOT_CLI", "OPENCODE", "JUNIE_DATA", "JUNIE_SHIM_PATH", "CURSOR_AGENT", "GITHUB_ACTIONS", "FORCE_COLOR"]) delete env[name];

function nativeLint(files: Files, args: string[], cwd = "/", stdin = ""): Result {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lint-wasm-")));
  try {
    for (const [p, text] of Object.entries(files)) mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text);
    const r = spawnSync("bun", ["lint", ...args], { cwd: join(dir, cwd), input: stdin, encoding: "utf8", env });
    // Absolute paths in messages: the directory here is the VFS root there.
    const local = (s: string) => timeless(s.replaceAll(dir + "/", "/").replaceAll(dir, "/"));
    const out: Files = {};
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else out[relative(dir, p)] = readFileSync(p, "utf8");
      }
    };
    walk(dir);
    return { exit: r.status, stdout: local(r.stdout), stderr: local(r.stderr), files: out };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const js = "const unused = 1;\nfunction f(a) {\n  debugger;\n  if (a == null) return a;\n  return a\n}\nf(1);\n";
const ts = "export async function g(): Promise<number> { return 1 }\ng();\nlet x: any = 1;\nconsole.log(x)\n";
const project = { "src/a.js": js, "src/b.ts": ts };
const SCENARIOS: Record<string, [Files, string[], string?, string?]> = {
  "no config": [project, []],
  "a file and a folder": [{ ...project, "lib/c.js": "debugger;\n" }, ["lib", "src/a.js"]],
  "nothing to lint": [{ "README.md": "# hi\n" }, []],
  "no such file": [project, ["missing.js"]],
  ".oxlintrc.json": [{ ...project, ".oxlintrc.json": '{"rules":{"no-console":"error","eqeqeq":"warn"}}' }, []],
  ".oxlintrc.json, categories and plugins": [{ ...project, ".oxlintrc.json": '{"plugins":["unicorn","typescript"],"categories":{"suspicious":"warn"},"rules":{"no-debugger":"off"}}' }, []],
  ".eslintrc.json": [{ ...project, ".eslintrc.json": '{"root":true,"rules":{"no-debugger":"warn","eqeqeq":"error","semi":["error","always"]}}' }, []],
  "bunfig.toml [lint]": [{ ...project, "bunfig.toml": '[lint]\nrules = { "no-console" = "error", "no-debugger" = "off" }\n' }, []],
  "bunfig.toml [lint], invalid": [{ ...project, "bunfig.toml": '[lint]\nrules = 3\n' }, []],
  "bunfig.toml, invalid TOML": [{ ...project, "bunfig.toml": '[lint\n' }, []],
  "--rule": [project, ["--rule", "no-console: error", "src"]],
  "--fix": [{ ...project, ".eslintrc.json": '{"root":true,"parserOptions":{"ecmaVersion":"latest","sourceType":"module"},"rules":{"prefer-const":"error","eqeqeq":["error","always"],"semi":"error","no-var":"error"}}', "lib/c.js": "var y = 2\nexport { y }\n" }, ["--fix"]],
  "--fix-dry-run": [project, ["--fix-dry-run", "-f", "json"]],
  "--fix-suggestions": [project, ["--fix-suggestions", "src/b.ts"]],
  "--quiet": [project, ["--quiet"]],
  "--max-warnings 0": [{ "a.js": "const unused = 1;\n" }, ["--max-warnings", "0"]],
  "-f json": [project, ["-f", "json"]],
  "-f compact": [project, ["-f", "compact"]],
  "-f unix": [project, ["-f", "unix"]],
  "-f github": [project, ["-f", "github"]],
  "-f checkstyle": [project, ["-f", "checkstyle"]],
  "-f junit": [project, ["-f", "junit"]],
  "-f stylish": [project, ["-f", "stylish"]],
  "-f nope": [project, ["-f", "nope"]],
  "--type-aware": [{ ...project, "tsconfig.json": '{"compilerOptions":{"strict":true,"lib":["es2022"]}}' }, ["--type-aware"]],
  "--stdin": [{}, ["--stdin", "--stdin-filename", "x.ts"], "/", "let y: any = 2;\ndebugger;\n"],
  "unknown flag": [project, ["--frobnicate"]],
  "in a subdirectory": [project, [], "/src"],
  "--cwd": [project, ["--cwd", "src"]],
  "syntax error": [{ "bad.ts": "const = 1;\n" }, []],
  "eslint.config.js": [{ ...project, "eslint.config.js": "export default [{ rules: { 'no-console': 'error' } }];\n" }, []],
  "JavaScript plugin": [{ ...project, ".oxlintrc.json": '{"jsPlugins":["./plugin.js"],"rules":{"my/rule":"error"}}', "plugin.js": "export default { meta: { name: 'my' }, rules: { rule: { create: (context) => ({ DebuggerStatement: (node) => context.report({ node, message: 'no' }) }) } } };\n" }, []],
  "--help": [project, ["--help"]],
  "-h --all": [project, ["-h", "--all"]],
  "--help, with a lint script": [{ ...project, "package.json": '{"scripts":{"lint":"eslint ."}}' }, ["--help"]],
  "--rules": [{}, ["--rules"]],
  "--explain": [{}, ["--explain", "eqeqeq"]],
  "--rules -f json": [{}, ["--rules", "-f", "json"]],
  "--init": [{ "a.js": "debugger;\n" }, ["--init"]],
  "json, markdown": [{ "a.json": '{"a":1,"a":2}\n', "doc.md": "# T\n\n```js\ndebugger;\n```\n" }, []],
};

// What differs from Bun on purpose: no JavaScript runs here, so a config written in JavaScript and a JavaScript plugin
// fail to load, as a config that throws does in Bun (exit 2). Compared with this output instead of native's.
const NO_JAVASCRIPT = "JavaScript configs and plugins can't run here; configs in .oxlintrc.json, .eslintrc.json or bunfig.toml's [lint] work.";
const EXPECTED: Record<string, Omit<Result, "files">> = {
  "eslint.config.js": { exit: 2, stdout: "", stderr: `error: Cannot load the configuration file /eslint.config.js:\n${NO_JAVASCRIPT}\n` },
  // The rules' documentation isn't built into the wasm (bun's codegen output); see src/lib.rs.
  "--explain": { exit: 2, stdout: "", stderr: "error: bun lint --explain isn't available here: the rules' documentation isn't built in. See https://bun.com/docs/lint\nnote: run 'bun lint --help' for more information\n" },
  "--rules -f json": { exit: 2, stdout: "", stderr: "error: bun lint --rules -f json isn't available here: the rules' documentation isn't built in. See https://bun.com/docs/lint\nnote: run 'bun lint --help' for more information\n" },
  // oxlint's own message for a plugin that fails to load, and its exit code.
  "JavaScript plugin": { exit: 1, stdout: `error: Cannot use the configuration file /.oxlintrc.json:\nFailed to load JS plugin: ./plugin.js\n  ${NO_JAVASCRIPT}\n`, stderr: "" },
};

let failed = 0;
for (const [name, [files, args, cwd, stdin]] of Object.entries(SCENARIOS)) {
  const t = performance.now();
  let got: Result;
  try {
    got = wasmLint(files, args, cwd, stdin);
  } catch (e) {
    // A trap (a panic in the wasm) fails this scenario; the others still run.
    got = { exit: null, stdout: "", stderr: String((e as Error).stack ?? e).split("\n").slice(0, 12).join("\n"), files: {} };
  }
  const ms = performance.now() - t;
  const want = EXPECTED[name] ? { ...EXPECTED[name], files: got.files } : nativeLint(files, args, cwd, stdin);
  const same = got.exit === want.exit && got.stdout === want.stdout && got.stderr === want.stderr && JSON.stringify(got.files) === JSON.stringify(want.files);
  if (!same) failed++;
  console.log(`${same ? "same" : "DIFF"}  ${name} (exit ${got.exit}, ${ms.toFixed(0)} ms)`);
  if (!same) console.log({ wasm: got, native: want });
}
console.log(failed ? `${failed} of ${Object.keys(SCENARIOS).length} scenarios differ` : `all ${Object.keys(SCENARIOS).length} scenarios match bun lint`);
process.exit(failed ? 1 : 0);
