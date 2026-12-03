#!/usr/bin/env bun
// A napi-rs wasm32-wasi binding with threads end to end: fixtures/napi-wasm (oxc-parser) is installed from npm and run
// in the embed in headless Chrome, on the editor's origin and on a content origin, and must print what native Bun
// prints for it. Its async parse runs on the binding's worker pool, which needs the browser entry's
// `new URL("<package>/wasi-worker-browser.mjs", import.meta.url)` resolved and emnapi on its browser code paths
// (moduleServer.ts resolveUrlSpecifiers, patchEmnapi).
//   bun scripts/napi-wasm.ts [--content-origin]
// Chrome: CHROME=<path to the binary>, else the usual install on macOS or Linux.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const app = join(import.meta.dir, "..");
const PORT = 5392;
const HOST_PORT = 5393;
const EDITOR = `http://localhost:${PORT}`;
const CONTENT = process.argv.includes("--content-origin");
// Native Bun prints the same, from oxc-parser's native binding.
const WANT = ["sync 2", "async 1"];

const fixture = join(app, "fixtures/napi-wasm");
const files: Record<string, string> = Object.fromEntries(readdirSync(fixture).map((f) => [f, readFileSync(join(fixture, f), "utf8")]));

const chrome =
  process.env.CHROME ??
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
if (!chrome) {
  console.error("no Chrome found: set CHROME to its binary");
  process.exit(1);
}

let bad = 0;
const report = (name: string, pass: boolean, detail: string) => {
  if (!pass) bad++;
  console.log(`${pass ? "✓" : "✗"} ${name}: ${detail}`);
};

const vite = Bun.spawn(["bunx", "vite", "--port", String(PORT), "--strictPort"], {
  cwd: app,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...process.env,
    VITE_CONFIG_NATIVE_IGNORE_WARNING: "true",
    VITE_CACHE_DIR: join(app, "node_modules/.vite-napi-wasm"),
    ...(CONTENT && { VITE_CONTENT_ORIGIN: `http://run.runbun.localhost:${PORT}`, VITE_EDITOR_ORIGINS: EDITOR }),
  },
});
// The embedding page, on another origin as a real host is.
const host = Bun.serve({
  port: HOST_PORT,
  fetch: () =>
    new Response(
      `<!doctype html><body><iframe id="f" style="width:900px;height:600px" src="${EDITOR}/embed?init=1&mode=console" allow="cross-origin-isolated"></iframe>
<script>
  window.lines = []; window.statuses = [];
  const files = ${JSON.stringify(files).replace(/</g, "\\u003c")};
  let id = 0; const pending = new Map();
  window.rpc = (method, params) => new Promise((resolve, reject) => {
    const i = ++id; pending.set(i, { resolve, reject });
    f.contentWindow.postMessage({ bunPlayground: 1, id: i, method, params }, "${EDITOR}");
  });
  addEventListener("message", (e) => {
    const d = e.data;
    if (d?.bunPlayground !== 1) return;
    if (typeof d.id === "number" && !d.event) { const p = pending.get(d.id); pending.delete(d.id); d.error !== undefined ? p.reject(new Error(d.error)) : p.resolve(d.result); return; }
    if (d.event === "boot") window.rpc("init", { files });
    if (d.event === "ready") window.ready = true;
    if (d.event === "status") window.statuses.push(d.data.text);
    if (d.event === "console") window.lines.push(...d.data.text.split("\\n"));
  });
</script>`,
      { headers: { "content-type": "text/html; charset=utf-8", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" } },
    ),
});

const profile = mkdtempSync(join(tmpdir(), "napi-wasm-"));
try {
  for (let i = 0; ; i++) {
    if (await fetch(EDITOR).then((r) => r.ok, () => false)) break;
    if (i === 60) throw new Error("the playground's dev server didn't start");
    await Bun.sleep(1000);
  }
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile });
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${HOST_PORT}/`);
    await page.waitForFunction(() => (window as any).ready, { timeout: 60_000 });
    const install = await page.evaluate(() => (window as any).rpc("install").then(() => "ok", (e: Error) => e.message));
    report("install", install === "ok", install);
    await page.evaluate(() => (window as any).rpc("stop"));
    await page.evaluate(() => ((window as any).statuses.length = 0));
    await page.evaluate(() => (window as any).rpc("run", { entry: "index.ts" }));
    await page.waitForFunction(() => (window as any).statuses.some((s: string) => /^Exited/.test(s)), { timeout: 120_000 }).catch(() => {});
    const all = (await page.evaluate(() => (window as any).lines)) as string[];
    // This run's lines: after its `[run]` (a console embed runs the entry once on its own, which may still be printing).
    const lines = all.slice(all.lastIndexOf("[run] index.ts") + 1).filter((l) => l && !l.startsWith("[exited"));
    const status = ((await page.evaluate(() => (window as any).statuses)) as string[]).at(-1) ?? "";
    report(`oxc-parser${CONTENT ? " (content origin)" : ""}`, JSON.stringify(lines) === JSON.stringify(WANT) && status === "Exited", `${JSON.stringify(lines)} (want ${JSON.stringify(WANT)}), ${status}`);
  } finally {
    await browser.close();
  }
} catch (e) {
  bad++;
  console.log(`✗ ${e instanceof Error ? e.message : e}`);
} finally {
  host.stop(true);
  vite.kill();
  rmSync(profile, { recursive: true, force: true });
}
console.log(bad ? `${bad} failed` : "all checks passed");
process.exit(bad ? 1 : 0);
