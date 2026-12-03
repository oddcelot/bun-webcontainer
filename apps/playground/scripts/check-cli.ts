#!/usr/bin/env bun
// `runbun-embed check` (packages/embed/bin/check.mjs) against this playground's dev server: a folder with a secret and
// a binary file (left out), a missing import (named in the console), and a link that runs as it is. Then the full page:
// a link waits for Run, which installs first, and the run's state and console are readable from the page (runState.ts).
//   bun scripts/check-cli.ts
// Chrome: CHROME=<path to the binary>, else the usual install on macOS or Linux (check.mjs finds it).
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { existsSync } from "node:fs";
import puppeteer from "puppeteer-core";

const app = join(import.meta.dir, "..");
const chrome =
  process.env.CHROME ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
if (!chrome) {
  console.error("no Chrome found: set CHROME to its binary");
  process.exit(1);
}
const cli = join(app, "../../packages/embed/bin/cli.mjs");
const PORT = 5396;
const ORIGIN = `http://localhost:${PORT}`;

let bad = 0;
const report = (name: string, pass: boolean, detail: string) => {
  if (!pass) bad++;
  console.log(`${pass ? "✓" : "✗"} ${name}: ${detail}`);
};

type Result = { ok: boolean; exitCode: number | null; state: string; console: string[]; install: { ok: boolean } | null; link: string; leftOut?: { secrets: string[]; binary: string[] }; error?: string };
const check = (...args: string[]): Result => {
  const r = Bun.spawnSync(["node", cli, "check", ...args, "--origin", ORIGIN, "--timeout", "120"]);
  try {
    return JSON.parse(r.stdout.toString());
  } catch {
    throw new Error(`not JSON (exit ${r.exitCode}): ${r.stdout}${r.stderr}`);
  }
};

const vite = Bun.spawn(["bunx", "vite", "--port", String(PORT), "--strictPort"], {
  cwd: app,
  stdout: "ignore",
  stderr: "pipe",
  env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: "true", VITE_CACHE_DIR: join(app, "node_modules/.vite-check-cli") },
});
const dir = mkdtempSync(join(tmpdir(), "check-cli-"));
try {
  for (let i = 0; ; i++) {
    if (await fetch(ORIGIN).then((r) => r.ok, () => false)) break;
    if (i === 60) throw new Error("the playground's dev server didn't start");
    await Bun.sleep(1000);
  }
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", type: "module", module: "index.ts" }));
  writeFileSync(join(dir, "index.ts"), `import { a } from "./src/a.ts";\nconsole.log("a is", a);\n`);
  writeFileSync(join(dir, "src/a.ts"), `export const a = 1;\nconsole.error("from a");\n`);
  writeFileSync(join(dir, ".env"), "TOKEN=secret\n");
  writeFileSync(join(dir, "logo.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  const ran = check(dir);
  // src/a.ts runs first; stderr lines carry their level.
  report("folder", ran.ok && ran.exitCode === 0 && JSON.stringify(ran.console) === JSON.stringify(["error: from a", "a is 1"]), JSON.stringify(ran.console));
  report("left out", JSON.stringify(ran.leftOut) === JSON.stringify({ secrets: [".env"], binary: ["logo.png"] }) && !ran.link.includes("TOKEN"), JSON.stringify(ran.leftOut));

  writeFileSync(join(dir, "src/a.ts"), `import x from "no-such-package";\nexport const a = x;\n`);
  const missing = check(dir);
  report("missing import", missing.ok && missing.exitCode === 1 && missing.console.some((l) => l.includes(`cannot resolve "no-such-package", imported by src/a.ts`)), JSON.stringify(missing.console));

  const link = `${ORIGIN}/#code=${deflateRawSync(JSON.stringify({ v: 1, files: { "index.ts": "process.exitCode = 3; console.log(Bun.version.endsWith('-browser'))" } })).toString("base64url")}`;
  const linked = check(link, "--no-install");
  report("link", linked.ok && linked.exitCode === 3 && linked.install === null && linked.console.join() === "true", `${linked.exitCode} ${JSON.stringify(linked.console)}`);

  // console.clear(): what the run printed before it is gone, as from a terminal.
  const clearLink = `${ORIGIN}/#code=${deflateRawSync(JSON.stringify({ v: 1, files: { "index.ts": `console.log("before");\nconsole.clear();\nconsole.log("after");` } })).toString("base64url")}`;
  const cleared = check(clearLink, "--no-install");
  report("console.clear", cleared.ok && JSON.stringify(cleared.console) === JSON.stringify(["after"]), JSON.stringify(cleared.console));

  // The full page, as an agent's browser tool opens a link: it waits for Run, which installs first (a devDependency
  // too), and the run's state and console are on the page for scripts (src/runState.ts).
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: join(dir, "profile") });
  try {
    const page = await browser.newPage();
    const code = deflateRawSync(
      JSON.stringify({
        v: 1,
        files: {
          "package.json": JSON.stringify({ type: "module", module: "index.ts", devDependencies: { kleur: "4.1.5" } }),
          "index.ts": `import kleur from "kleur";\nprocess.stdout.write("part");\nconsole.log("ial", typeof kleur.red);\nconsole.log(kleur.red("red"));\nprocess.exit(4);\n`,
        },
      }),
    ).toString("base64url");
    await page.goto(`${ORIGIN}/#code=${code}`);
    await page.waitForFunction(() => document.documentElement.dataset.runStatus?.startsWith("Opened from a link"), { timeout: 60_000 });
    await page.evaluate(() => {
      (window as any).seen = [];
      addEventListener("runbun:status", (e) => (window as any).seen.push((e as CustomEvent).detail));
    });
    await page.click("#run");
    await page.waitForFunction(() => document.documentElement.dataset.exitCode !== undefined, { timeout: 90_000 });
    const state = await page.evaluate(() => ({
      ...document.documentElement.dataset,
      lines: [...document.querySelectorAll("#console-lines > div")].map((d) => `${(d as HTMLElement).dataset.level}:${d.textContent}`),
      last: (window as any).seen.at(-1),
    }));
    const run = state.lines.slice(state.lines.findIndex((l) => l.startsWith("sys:[run]")));
    report(
      "page: Run installs, state attributes",
      state.exitCode === "4" && state.runState === "error" && state.runStatus === "Exited with code 4" && state.last?.exitCode === 4 && state.lines.some((l) => l.startsWith("sys:[bun install]")),
      JSON.stringify({ exitCode: state.exitCode, runState: state.runState, runStatus: state.runStatus, last: state.last }),
    );
    report("page: console lines", JSON.stringify(run) === JSON.stringify(["sys:[run] index.ts", "log:partial function", "log:red", "sys:[exited with code 4]"]), JSON.stringify(run));

    // A tool that keeps its settings in ~ (Storybook's ~/.storybook) and clears the console: the home directory stays
    // in the project but out of the tree and Share (src/homeDir.ts), and the console holds what came after the clear.
    const home = deflateRawSync(
      JSON.stringify({
        v: 1,
        files: {
          "index.ts": `import { mkdirSync, writeFileSync } from "node:fs";\nimport { homedir } from "node:os";\nmkdirSync(homedir() + "/.tool", { recursive: true });\nwriteFileSync(homedir() + "/.tool/settings.json", "{}");\nconsole.log("before");\nconsole.clear();\nconsole.log("after", homedir());\n`,
        },
      }),
    ).toString("base64url");
    await page.goto("about:blank");
    await page.goto(`${ORIGIN}/#code=${home}`);
    await page.waitForFunction(() => document.documentElement.dataset.runStatus?.startsWith("Opened from a link"), { timeout: 60_000 });
    await page.click("#run");
    await page.waitForFunction(() => document.documentElement.dataset.exitCode !== undefined, { timeout: 90_000 });
    const after = await page.evaluate(async () => {
      const vfs = (window as any).vfs;
      // The dev server serves the playground's modules: Share's own packing.
      const { shareLink } = await import(/* @vite-ignore */ "/src/share.ts" as string);
      const link = await shareLink(vfs);
      return {
        lines: [...document.querySelectorAll("#console-lines > div")].map((d) => `${(d as HTMLElement).dataset.level}:${d.textContent}`),
        inProject: vfs.files.has("home/user/.tool/settings.json"),
        hash: new URL(link.url).hash,
        notice: document.querySelector(".tree-hidden")?.textContent?.trim(),
      };
    });
    report("page: console.clear", JSON.stringify(after.lines) === JSON.stringify(["log:after /home/user", "sys:[exited with code 0]"]), JSON.stringify(after.lines));
    const shared = Object.keys(JSON.parse(inflateRawSync(Buffer.from(after.hash.slice("#code=".length), "base64url")).toString()).files);
    report("page: home directory", after.inProject && JSON.stringify(shared) === JSON.stringify(["index.ts"]) && after.notice === "Show 1 hidden", JSON.stringify({ inProject: after.inProject, shared, notice: after.notice }));
  } finally {
    await browser.close();
  }
} catch (e) {
  bad++;
  console.log(`✗ ${e instanceof Error ? e.message : e}`);
} finally {
  vite.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(bad ? `${bad} failed` : "all checks passed");
process.exit(bad ? 1 : 0);
