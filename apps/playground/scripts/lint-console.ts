#!/usr/bin/env bun
// `bun lint` in the console (src/shell.ts lintCommand, src/lint.ts, crates/lint-wasm), end to end: commands are typed
// into the embed's console in headless Chrome, and what the console shows (colors left out) and the files afterwards
// must be what native `bun lint` prints and writes in a directory with the same files. Also `bun lint --help`, a
// "lint" script in package.json that runs instead (and one that is just `bun lint …`, which is the command), and
// `--no-script`.
//   bun scripts/lint-console.ts
// Run alone, `bun scripts/copy-wasm.ts` first (moon run playground:test-lint-console does). Chrome: CHROME=<path to the binary>, else the usual install on macOS or Linux.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import puppeteer from "puppeteer-core";
import { nativeEnv } from "./native-env";

const app = join(import.meta.dir, "..");
const PORT = 5340;
const HOST_PORT = 5341;
const EDITOR = `http://localhost:${PORT}`;

const chrome =
  process.env.CHROME ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
if (!chrome) {
  console.error("no Chrome found: set CHROME to its binary");
  process.exit(1);
}

type Files = Record<string, string>;
const INDEX = "export const hello = 1;\n";
const project: Files = {
  "src/a.js": "const unused = 1;\nfunction f(a) {\n  debugger;\n  if (a == null) return a;\n  return a\n}\nf(1);\n",
  "src/b.ts": "let x: any = 1;\nconsole.log(x)\n",
  "lib/c.js": "var y = 2\nexport { y }\n",
};
type Case = {
  name: string;
  /** Typed into the console, in the project's root; native runs it in a shell in a directory with `files`. */
  line: string;
  files: Files;
  /** The files to compare afterwards (`--fix`). */
  check?: string[];
};
const cases: Case[] = [
  { name: "bun lint", line: "bun lint", files: project },
  { name: "a folder and a file", line: "bun lint lib src/b.ts", files: project },
  { name: "in a subfolder", line: "cd src && bun lint", files: project },
  { name: ".oxlintrc.json", line: "bun lint", files: { ...project, ".oxlintrc.json": '{"rules":{"no-console":"error","eqeqeq":"warn"}}' } },
  { name: "bunfig.toml [lint]", line: "bun lint", files: { ...project, "bunfig.toml": '[lint]\nrules = { "no-var" = "error" }\n' } },
  { name: "--fix", line: "bun lint --fix", files: { ...project, ".eslintrc.json": '{"root":true,"parserOptions":{"ecmaVersion":"latest","sourceType":"module"},"rules":{"prefer-const":"error","no-var":"error"}}' }, check: ["src/b.ts", "lib/c.js"] },
  { name: "-f unix", line: "bun lint -f unix", files: project },
  { name: "--type-aware", line: "bun lint --type-aware src/b.ts", files: { ...project, "tsconfig.json": '{"compilerOptions":{"strict":true}}' } },
  { name: "unknown flag", line: "bun lint --frobnicate", files: project },
  { name: "--help", line: "bun lint --help", files: project },
  { name: "--help --all", line: "bun lint --help --all", files: project },
  { name: "a lint script runs instead", line: "bun lint lib", files: { ...project, "package.json": '{"name":"x","scripts":{"lint":"echo linting"}}' } },
  { name: "a lint script that is bun lint", line: "bun lint", files: { ...project, "package.json": '{"name":"x","scripts":{"lint":"bun lint lib"}}' } },
  { name: "--no-script", line: "bun lint --no-script lib", files: { ...project, "package.json": '{"name":"x","scripts":{"lint":"echo linting"}}' } },
  { name: "--help with a lint script", line: "bun lint --help", files: { ...project, "package.json": '{"name":"x","scripts":{"lint":"echo linting"}}' } },
];

const ansi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
/** The time a run took, and the trailing spaces a terminal leaves. */
const normalize = (s: string) => ansi(s).replace(/\r\n/g, "\n").replace(/^__DONE__\n/m, "").replace(/\[\d+(\.\d+)?m?s\]/g, "[TIME]").replace(/[ \t]+$/gm, "").trim();

function native(c: Case): { out: string; files: Files } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lint-console-")));
  try {
    // The embed's project has the entry file it was started with.
    for (const [p, text] of Object.entries({ "index.ts": INDEX, ...c.files })) mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text);
    // stderr after stdout, as the console shows them: the report, then the summary.
    const r = Bun.spawnSync(["sh", "-c", `{ ${c.line}; } 2>${join(dir, ".stderr")}; cat ${join(dir, ".stderr")}`], { cwd: dir, env: nativeEnv({ AGENT: "0", NO_COLOR: "1", FORCE_COLOR: undefined }), stdout: "pipe" });
    const files: Files = {};
    for (const p of c.check ?? []) files[p] = readFileSync(join(dir, p), "utf8");
    return { out: r.stdout.toString().split(dir).join(""), files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let bad = 0;
const report = (name: string, got: string, want: string) => {
  const same = got === want;
  if (!same) bad++;
  console.log(`${same ? "✓" : "✗"} ${name}`);
  if (!same) console.log(`--- console\n${got}\n--- native bun\n${want}\n---`);
  if (!same && process.env.DIFF_DIR) {
    const base = join(process.env.DIFF_DIR, name.replace(/\W+/g, "_"));
    writeFileSync(`${base}.console.txt`, got), writeFileSync(`${base}.native.txt`, want);
  }
};

const vite = Bun.spawn(["bunx", "vite", "--port", String(PORT), "--strictPort"], {
  cwd: app,
  stdout: "pipe",
  stderr: "pipe",
  env: { ...process.env, VITE_CACHE_DIR: join(app, "node_modules/.vite-lint-console") },
});
const host = Bun.serve({
  port: HOST_PORT,
  fetch: () =>
    new Response(
      `<!doctype html><body><iframe id="f" style="width:1000px;height:700px" src="${EDITOR}/embed?init=1&mode=console&autorun=false"></iframe>
<script>
  window.out = ""; window.events = [];
  let id = 0; const pending = new Map();
  window.rpc = (method, params) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, { resolve, reject });
    f.contentWindow.postMessage({ bunPlayground: 1, id: i, method, params }, "${EDITOR}");
  });
  addEventListener("message", (e) => {
    const d = e.data;
    if (d?.bunPlayground !== 1) return;
    if (typeof d.id === "number" && !d.event) { const p = pending.get(d.id); pending.delete(d.id); d.error !== undefined ? p.reject(new Error(d.error)) : p.resolve(d.result); return; }
    window.events.push(d.event);
    if (d.event === "boot") window.rpc("init", { files: { "index.ts": ${JSON.stringify(INDEX)} } });
    if (d.event === "console" && d.data.level !== "sys") window.out += d.data.text + (d.data.partial ? "" : "\\n");
  });
</script>`,
      { headers: { "content-type": "text/html" } },
    ),
});
const profile = mkdtempSync(join(tmpdir(), "lint-console-chrome-"));
try {
  for (let i = 0; ; i++) {
    if (await fetch(`http://localhost:${PORT}/`).then((r) => r.ok, () => false)) break;
    if (i > 150) throw new Error(`the dev server didn't come up:\n${await new Response(vite.stderr).text()}`);
    await Bun.sleep(200);
  }
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile });
  try {
    const page = await browser.newPage();
    const crashes: string[] = [];
    page.on("pageerror", (e) => crashes.push(e instanceof Error ? e.message : String(e)));
    if (process.env.DEBUG) page.on("console", (m) => console.error("console", m.text()));
    await page.goto(`http://localhost:${HOST_PORT}/`);
    await page.waitForFunction(() => (window as any).events.includes("ready"), { timeout: 60_000 });
    const frame = () => page.frames().find((f) => f !== page.mainFrame())!;
    const rpc = (method: string, params?: unknown) => page.evaluate((m: string, p: unknown) => (window as any).rpc(m, p), method, params);
    let previous: string[] = [];
    for (const c of cases) {
      // The project's files: this case's, and none of the last one's.
      for (const p of previous) if (!(p in c.files)) await rpc("removeFile", { path: p });
      for (const [path, text] of Object.entries(c.files)) await rpc("writeFile", { path, text });
      previous = Object.keys(c.files);
      await page.evaluate(() => ((window as any).out = ""));
      await frame().focus(".xterm-helper-textarea");
      // Back to the root first; the marker says the line is done.
      await page.keyboard.type(`cd / ; ${c.line} ; echo __DONE__\n`);
      await page.waitForFunction(() => ((window as any).out as string).includes("__DONE__"), { timeout: 120_000 }).catch(() => {});
      // A package.json script runs in a child process, which can print after the line's `echo`.
      if (c.files["package.json"]) await Bun.sleep(1500);
      const got = normalize(((await page.evaluate(() => (window as any).out)) as string).replace(/__DONE__\s*$/, ""));
      const want = native(c);
      // The console shows a script's `$ <line>` at the "sys" level, which `out` leaves out.
      report(c.name, got, normalize(want.out.replace(/^\$ .*\n/gm, "")));
      for (const p of c.check ?? []) report(`${c.name}: ${p}`, (await rpc("readFile", { path: p })) as string, want.files[p]!);
    }
    for (const c of crashes) (bad++, console.error(`✗ page error: ${c}`));
  } finally {
    await browser.close();
  }
} finally {
  host.stop(true);
  vite.kill();
  await vite.exited;
  rmSync(profile, { recursive: true, force: true });
}
console.log(bad ? `${bad} differ` : "bun lint in the console: all as in Bun");
process.exit(bad ? 1 : 0);
