#!/usr/bin/env bun
// Runs the probe page (main.ts) in a browser against the Vite dev server and prints its steps, the image bytes it
// fetched (Range requests to the .erofs) and the kernel's stats. The page POSTs them back (vite.config.ts), so any
// browser works: Chrome runs headless under puppeteer; the others open with `open -a` (macOS), a window on the desktop.
//   bun unkernel/run-browser.ts [chrome|firefox|safari|safari-tp] [query, e.g. mem=1024]     (from apps/playground)
// Chrome: CHROME=<path to the binary>, else the usual install on macOS or Linux.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const app = join(import.meta.dir, "..");
const PORT = 5181;
const APPS: Record<string, string> = {
  firefox: "Firefox Developer Edition",
  safari: "Safari",
  "safari-tp": "Safari Technology Preview",
};
const args = process.argv.slice(2);
const browserName = args.find((a) => a === "chrome" || a in APPS) ?? "chrome";
const query = args.find((a) => a !== browserName) ?? "";
const run = crypto.randomUUID().slice(0, 8);
const url = `http://localhost:${PORT}/?run=${run}${query ? "&" + query : ""}`;

type Step = { name: string; ms: number; ok: boolean; out: string };
type Report = {
  steps: Step[];
  error: string;
  stats?: any;
  userAgent: string;
  pageMs: number;
  image: { requests: number; bytes: number };
};

const vite = Bun.spawn(["bunx", "vite", "--config", "unkernel/vite.config.ts"], {
  cwd: app,
  stdout: "pipe",
  stderr: "inherit",
  env: { ...process.env, PROBE_RUN: run },
});
/** The page's report: the dev server prints it as one `__probe__ {json}` line. */
const report = (async (): Promise<Report> => {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of vite.stdout) {
    buf += decoder.decode(chunk);
    const line = buf.split("\n").find((l) => l.startsWith("__probe__ "));
    if (line) return JSON.parse(line.slice("__probe__ ".length));
  }
  throw new Error("the dev server exited before the page reported");
})();

const profile = mkdtempSync(join(tmpdir(), "unkernel-browser-"));
let failed = true;
let close = async () => {};
try {
  for (let i = 0; !(await fetch(`http://localhost:${PORT}/`).then((r) => r.ok, () => false)); i++) {
    if (i > 150) throw new Error("the dev server didn't come up");
    await Bun.sleep(200);
  }
  if (browserName === "chrome") {
    const chrome =
      process.env.CHROME ??
      ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(
        (p) => existsSync(p),
      );
    if (!chrome) throw new Error("no Chrome found: set CHROME to its binary");
    const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile });
    close = () => browser.close();
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error("pageerror", e instanceof Error ? e.message : e));
    page.on("console", (m) => process.env.DEBUG && console.error("console", m.text()));
    await page.goto(url);
  } else {
    Bun.spawnSync(["open", "-a", APPS[browserName]!, url]);
  }
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no report in 15 min")), 900_000));
  const r = await Promise.race([report, timeout]);

  console.log(`${r.userAgent}\npage to done: ${(r.pageMs / 1000).toFixed(1)} s`);
  for (const s of r.steps) {
    console.log(`${s.ok ? "✓" : "✗"} ${s.name}: ${s.ms} ms`);
    if (s.out) console.log("    " + s.out.replaceAll("\n", "\n    "));
  }
  console.log(`image: ${r.image.requests} range requests, ${(r.image.bytes / 1048576).toFixed(1)} MiB`);
  if (r.stats) {
    const { jit, block, uptimeMs, cpus } = r.stats;
    console.log(
      `stats: cpus=${cpus} uptime=${Math.round(uptimeMs)} ms jit=${JSON.stringify({ enabled: jit?.enabled, compiled: jit?.compiled, failed: jit?.failed, refused: jit?.refused, compileMs: Math.round(jit?.compileMs ?? 0) })} block=${JSON.stringify({ reads: block?.reads, MiB: +((block?.bytesRead ?? 0) / 1048576).toFixed(1) })}`,
    );
  }
  if (process.env.VERBOSE) console.log("image:", JSON.stringify(r.image));
  if (r.error) console.log(`error: ${r.error}`);
  failed = !!r.error || r.steps.some((s) => !s.ok) || !r.steps.some((s) => s.name === "GET /user/7");
} finally {
  await close().catch(() => {});
  vite.kill();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
