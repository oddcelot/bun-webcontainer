#!/usr/bin/env bun
// Real Bun in a VM (src/vmBun.ts, beta): opens gallery projects with `?vm`, as check-examples.ts does, and waits for
// each to settle. Each must have run on the VM's Bun (the console says so) and, for a server, have its preview answer
// through the playground's preview path. Needs the guest image: node unkernel/build-image.ts --lzma.
//   bun scripts/check-vm.ts                        a few projects: Bun's server, sqlite, Node's APIs, a framework
//   bun scripts/check-vm.ts starter-sqlite hono    only these
//   VM_URL=https://canary.runbun.dev bun scripts/check-vm.ts ...   a deployed playground (headless Chrome)
//   bun scripts/check-vm.ts --browser safari ...   in Safari (or firefox, safari-tp), opened with `open -a` (macOS):
//                                                  the page reports back (vite.config.ts pageReportDev), as no driver
//                                                  controls Safari without its permission. A window on the desktop;
//                                                  Safari's tabs are closed afterwards.
// Chrome: CHROME=<path to the binary>, else the usual install on macOS or Linux.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const app = join(import.meta.dir, "..");
const PORT = Number(process.env.EDITOR_PORT ?? 5198);
/** VM_URL=https://canary.runbun.dev: a deployed playground instead of the dev server (Chrome only). */
const ORIGIN = process.env.VM_URL?.replace(/\/$/, "") ?? `http://localhost:${PORT}`;
/** A first start downloads the kernel and reads the image; an install fetches from npm. */
const SETTLE_WITHIN = 180_000;
const STEADY_FOR = 3_000;
/** How long a running server may take to answer its preview (PREVIEW_WAIT ms; heavy dev servers start slowly in the VM). */
const PREVIEW_WAIT = Number(process.env.PREVIEW_WAIT ?? 20_000);
/** VM_IMAGE=alpine: another image (vmBun.ts `?vmimage=`); VM_QUERY=vmjit=0: more of the page's query. */
const VM_IMAGE = (process.env.VM_IMAGE ? `&vmimage=${process.env.VM_IMAGE}` : "") + (process.env.VM_QUERY ? `&${process.env.VM_QUERY}` : "");
const DEFAULT = ["elysia-demo", "hono", "starter-http", "starter-sqlite", "node-demo"];
const APPS: Record<string, string> = { safari: "Safari", "safari-tp": "Safari Technology Preview", firefox: "Firefox Developer Edition" };

const argv = process.argv.slice(2);
const at = argv.indexOf("--browser");
const browserName = at < 0 ? "chrome" : argv[at + 1]!;
if (browserName !== "chrome" && !(browserName in APPS)) {
  console.error(`--browser: chrome, ${Object.keys(APPS).join(", ")}`);
  process.exit(1);
}
const only = argv.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
const names = only.length ? only : DEFAULT;
for (const n of names)
  if (!existsSync(join(app, "examples", n, "package.json"))) {
    console.error(`no such project: ${n}`);
    process.exit(1);
  }
if (!process.env.VM_URL && !existsSync(join(app, "unkernel/dist/__unkernel"))) {
  console.error("no guest image: node unkernel/build-image.ts --lzma");
  process.exit(1);
}

/** What a page says once its run settled. */
interface Outcome {
  state: string;
  status: string;
  lines: string[];
  preview?: string;
  crashes: string[];
  ua?: string;
  /** The VM's processes and sockets while running (pageReportDev), printed with DEBUG. */
  ps?: string;
  /** The page's errors, warnings and debug lines (pageReportDev), printed with DEBUG. */
  logs?: string[];
}

if (process.env.VM_URL && browserName !== "chrome") {
  console.error("VM_URL: Chrome only (the other browsers report through the dev server)");
  process.exit(1);
}
const vite = Bun.spawn(process.env.VM_URL ? ["true"] : ["bunx", "vite", "--port", String(PORT), "--strictPort"], {
  cwd: app,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...process.env,
    VITE_CACHE_DIR: join(app, `node_modules/.vite-vm-${browserName}`),
    ...(browserName !== "chrome" && { RUNBUN_PAGE_REPORT: "1" }),
  },
});
/** The pages' reports (pageReportDev), by run id (`&run=` in their URL). */
const reports = new Map<string, Outcome & { at: number }>();
void (async () => {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of vite.stdout) {
    buf += decoder.decode(chunk);
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.startsWith("__page_report__ ")) continue;
      try {
        const r = JSON.parse(line.slice(16));
        const run = new URL(r.href).searchParams.get("run");
        if (run) reports.set(run, { state: r.state ?? "", status: r.status ?? "", lines: r.lines ?? [], preview: r.preview, crashes: [], ua: r.ua, ps: r.ps, logs: r.logs, at: Date.now() });
      } catch {}
    }
  }
})();

const profile = mkdtempSync(join(tmpdir(), "check-vm-"));
let failed = 0;
try {
  for (let i = 0; !(await fetch(`${ORIGIN}/`).then((r) => r.ok, () => false)); i++) {
    if (i > 150) throw new Error("the dev server didn't come up");
    await Bun.sleep(200);
  }
  const check = browserName === "chrome" ? await inChrome() : inApp(APPS[browserName]!);
  try {
    for (const name of names) {
      const started = Date.now();
      const o = await check.run(name);
      const ms = Date.now() - started;
      const text = o?.lines.join("\n") ?? "";
      const onVm = text.includes("[vm] running on Bun");
      const servedOk = o?.state !== "running" || (!!o.preview && !/^\d{3}\b/.test(o.preview));
      const bad = !o || o.state === "error" || o.crashes.length > 0 || !onVm || !servedOk;
      if (bad) failed++;
      console.log(
        `${bad ? "✗" : "✓"} ${name}: ${o ? o.status : "didn't settle"} (${(ms / 1000).toFixed(1)} s)${o?.preview ? ` · preview: ${o.preview.slice(0, 60).replace(/\s+/g, " ")}` : ""}`,
      );
      if (bad || process.env.VERBOSE) {
        if (o && !onVm) console.log("    didn't run on the VM");
        for (const c of o?.crashes ?? []) console.log(`    ${c}`);
        console.log(`    console: …${text.slice(-600)}`);
      }
    }
    if (check.ua) console.log(`\n${check.ua()}`);
  } finally {
    await check.close();
  }
} finally {
  vite.kill();
  await vite.exited;
  rmSync(profile, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} of ${names.length} failed` : `\n${names.length} projects run on real Bun in the VM`);
process.exit(failed ? 1 : 0);

/** Headless Chrome under puppeteer: the page is read directly. */
async function inChrome() {
  const chrome =
    process.env.CHROME ??
    ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => existsSync(p));
  if (!chrome) throw new Error("no Chrome found: set CHROME to its binary");
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: profile });
  return {
    async run(name: string): Promise<Outcome | null> {
      const page = await browser.newPage();
      const crashes: string[] = [];
      page.on("pageerror", (e) => crashes.push(e instanceof Error ? e.message : String(e)));
      if (process.env.DEBUG) page.on("console", (m) => console.error("  console:", m.text()));
      try {
        await page.goto(`${ORIGIN}/?vm&example=${name}${VM_IMAGE}`, { waitUntil: "domcontentloaded" });
        const read = () =>
          page.evaluate(() => {
            const html = document.documentElement;
            return {
              state: html.dataset.runState ?? "",
              status: html.dataset.runStatus ?? "",
              // Every console line (runState.ts #console-lines), not only the terminal's visible rows.
              lines: [...(document.getElementById("console-lines")?.children ?? [])].map((d) => d.textContent ?? ""),
            };
          });
        const s = await settle(() => read().catch(() => null));
        if (!s) return null;
        const preview = s.state === "running" ? await previewText(page) : undefined;
        if (process.env.DEBUG)
          console.log(
            "    vm:",
            await page.evaluate(async () => {
              const vm = (globalThis as any).__vm;
              if (!vm) return "none";
              const ps = await vm.exec("sh", ["-c", "ps -o pid,ppid,stat,time,args | grep -v '\\[k'; dmesg | tail -25; free -m"]).catch((e: unknown) => ({ stdout: String(e) }));
              const st = vm.stats();
              return `memoryMiB=${vm.memoryMiB} cpus=${st.cpus} jit=${JSON.stringify({ compiled: st.jit?.compiled, failed: st.jit?.failed })}\n${ps.stdout}`;
            }),
          );
        return { ...s, preview, crashes };
      } finally {
        await page.close();
      }
    },
    close: () => browser.close(),
  };
}

/** Another browser, opened with `open -a`: the page reports back every 2 s (pageReportDev). */
function inApp(appName: string) {
  let ua = "";
  return {
    async run(name: string): Promise<Outcome | null> {
      const run = crypto.randomUUID().slice(0, 8);
      Bun.spawnSync(["open", "-a", appName, `${ORIGIN}/?vm&example=${name}${VM_IMAGE}&run=${run}`]);
      const read = async () => {
        const r = reports.get(run);
        return r && Date.now() - r.at < 5_000 ? r : null;
      };
      // The preview is fetched by the page only while running: wait for a report that has it.
      const s = await settle(read);
      // A status alone (502: not listening yet) is asked again in the next report.
      const answered = () => /^(?!\d{3}\b)./s.test(reports.get(run)?.preview ?? "");
      if (s?.state === "running") for (const end = Date.now() + PREVIEW_WAIT; Date.now() < end && !answered(); ) await Bun.sleep(1_000);
      const r = reports.get(run);
      if (process.env.DEBUG && r?.ps) console.log(`    vm:\n${r.ps}`);
      if (process.env.DEBUG && r?.logs?.length) console.log(`    page console:\n      ${r.logs.join("\n      ")}`);
      ua = r?.ua ?? ua;
      if (appName.startsWith("Safari"))
        Bun.spawnSync(["osascript", "-e", `tell application "${appName}" to close (every tab of every window whose URL contains "run=${run}")`]);
      return s && r ? { ...r, crashes: [] } : null;
    },
    ua: () => ua,
    close: async () => {},
  };
}

/** The state once it has stopped changing and isn't busy; null if that takes longer than SETTLE_WITHIN. */
async function settle<T extends { state: string; status: string }>(read: () => Promise<T | null>): Promise<T | null> {
  const end = Date.now() + SETTLE_WITHIN;
  let last = "";
  let since = Date.now();
  while (Date.now() < end) {
    const s = await read();
    const key = s ? `${s.state}|${s.status}` : "";
    if (key !== last) [last, since] = [key, Date.now()];
    else if (s && s.state && s.state !== "busy" && Date.now() - since >= STEADY_FOR) return s;
    await Bun.sleep(250);
  }
  return null;
}

/**
 * The project's page through the preview's path (the service worker, the page, RemoteRunner, the VM): fetched in the
 * preview's own frame from `/__preview/@<id>/`, waiting up to 20 s for a 200 with text.
 */
async function previewText(page: import("puppeteer-core").Page): Promise<string | undefined> {
  const end = Date.now() + PREVIEW_WAIT;
  while (Date.now() < end) {
    // From the frame that has the preview's base: on a content origin (canary, runbun.dev) the editor page can't fetch it.
    const frame = page.frames().find((f) => /\/__preview\/@[^/]+\//.test(f.url()));
    const base = frame && /^(.*\/__preview\/@[^/]+\/)/.exec(frame.url())?.[1];
    if (frame && base) {
      const got = await frame
        .evaluate(async (url) => {
          const res = await fetch(url);
          return { status: res.status, text: await res.text() };
        }, base)
        .catch((e) => ({ status: 0, text: String(e) }));
      if (got.status === 200 && got.text.trim()) return got.text.trim();
      if (process.env.VERBOSE) console.log(`    preview ${base}: ${got.status} ${(/const error = ([^\n]*)/.exec(got.text)?.[1] ?? got.text).slice(0, 700)}`);
    }
    await Bun.sleep(500);
  }
  return undefined;
}
