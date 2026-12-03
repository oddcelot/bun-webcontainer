#!/usr/bin/env node
// runbun-embed check: runs a project in the playground's embed in headless Chrome and prints what happened as JSON
// (install, console, exit code, the share link), for agents and scripts that build a reproduction and want to know
// what a reader will see. A folder is packed as the playground's Share packs a project (text files; node_modules,
// .git, git-ignored files and files that usually hold secrets left out); a runbun.dev link runs as it is.
//
//   bunx @runbun/embed check ./repro
//   npx @runbun/embed check "https://runbun.dev/#code=…" --timeout 180
//
// Needs Chrome, Edge or Chromium (CHROME=<binary> to pick one) and Node 22+ or Bun (the global WebSocket). Talks to
// Chrome over the DevTools protocol; no dependencies.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const USAGE = `usage: runbun-embed check <dir | link> [options]

Runs a project in the runbun.dev playground (headless Chrome) and prints JSON: the share link, the install's result,
the run's console lines, its status and exit code.

  <dir>    a project folder, packed as the playground's Share packs it
  <link>   a runbun.dev link: #code=…, ?repo=… or ?example=…

Options:
  --entry <file>     the file to run (default: what Run starts)
  --no-install       run without installing first
  --timeout <s>      give up after this long (default 120)
  --settle <s>       a program still running (a server) counts as up after this long without output (default 3)
  --origin <url>     the playground to run in (default: a link's own, else https://runbun.dev)

Exits 0 once it has a result (whatever the program's exit code: read "exitCode"), 2 if it couldn't check.`;

/** The playground's Share leaves these out (apps/playground/src/persist.ts SKIP, share.ts SECRET); home/user is the
 *  playground's home directory, where tools a run started keep their settings. */
const SKIP = /(^|\/)(node_modules|\.git|\.runbun\/pglite)(\/|$)|^home\/user(\/|$)/;
const SECRET = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.netrc|[^/]+\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa))$/;

const args = process.argv.slice(2);
if (args[0] === "check") args.shift();
if (!args.length || args.includes("--help") || args.includes("-h")) {
  console.error(USAGE);
  process.exit(args.length ? 0 : 2);
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const bool = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args.splice(i, 1), true) : false;
};
const entry = flag("--entry");
const install = !bool("--no-install");
const timeout = Number(flag("--timeout") ?? 120) * 1000;
const settle = Number(flag("--settle") ?? 3) * 1000;
const originFlag = flag("--origin");
const target = args[0];
// A link runs on the playground it points at, unless --origin says otherwise.
const origin = (originFlag ?? (/^https?:\/\//.test(target ?? "") ? new URL(target).origin : "https://runbun.dev")).replace(/\/$/, "");

const fail = (message) => {
  console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  process.exit(2);
};
if (!target || args.length > 1) fail(`expected one folder or link, got ${JSON.stringify(args)}`);

/** The project's text files and what was left out, from a folder. */
function packFolder(dir) {
  // In a git work tree, git's own ignore rules (.gitignore, .git/info/exclude, the global one) decide.
  const git = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "."], { cwd: dir, encoding: "utf8" });
  const paths =
    git.status === 0
      ? git.stdout.split("\0").filter(Boolean)
      : (function walk(d) {
          return readdirSync(d).flatMap((name) => {
            const p = join(d, name);
            if (SKIP.test(name)) return [];
            return statSync(p).isDirectory() ? walk(p) : [relative(dir, p).split(sep).join("/")];
          });
        })(dir);
  const files = {};
  const leftOut = { secrets: [], binary: [] };
  const text = new TextDecoder("utf-8", { fatal: true });
  for (const path of paths) {
    if (SKIP.test(path) || !existsSync(join(dir, path)) || !statSync(join(dir, path)).isFile()) continue;
    if (SECRET.test(path)) {
      leftOut.secrets.push(path);
      continue;
    }
    const bytes = readFileSync(join(dir, path));
    try {
      if (bytes.includes(0)) throw new Error("binary");
      files[path] = text.decode(bytes);
    } catch {
      leftOut.binary.push(path);
    }
  }
  return { files, leftOut };
}

/** What the embed gets: inline files (init), or URL parameters for a repo or an example. */
let files;
let leftOut;
let embedParams = "";
let link;
if (/^https?:\/\//.test(target)) {
  const url = new URL(target);
  const code = /^#code=(.+)$/.exec(url.hash)?.[1];
  if (code) {
    try {
      files = JSON.parse(inflateRawSync(Buffer.from(code, "base64url")).toString("utf8")).files;
    } catch (e) {
      fail(`couldn't read the link's #code: ${e.message}`);
    }
  } else if (url.searchParams.has("repo") || url.searchParams.has("example")) {
    for (const k of ["repo", "example"]) if (url.searchParams.has(k)) embedParams += `&${k}=${encodeURIComponent(url.searchParams.get(k))}`;
  } else fail("a link needs #code=…, ?repo=… or ?example=… (a short /s/ link: open it and copy the long one)");
  link = target;
} else {
  if (!existsSync(target) || !statSync(target).isDirectory()) fail(`not a folder: ${target}`);
  ({ files, leftOut } = packFolder(target));
  if (!Object.keys(files).length) fail(`no text files in ${target}`);
  link = `${origin}/#code=${deflateRawSync(JSON.stringify({ v: 1, files })).toString("base64url")}`;
}

const chrome =
  process.env.CHROME ??
  [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].find((p) => existsSync(p));
if (!chrome) fail("no Chrome, Edge or Chromium found: set CHROME to its binary");
if (typeof WebSocket !== "function") fail("needs Node 22+ or Bun (the global WebSocket)");

// The page that embeds the playground, on its own origin as a real host is, cross-origin isolated as runbun.dev is.
// It drives the run over the embed's protocol (packages/embed/src/protocol.ts) and leaves the outcome in window.result.
const hostPage = () => `<!doctype html><meta charset="utf-8"><body>
<iframe id="f" style="width:1000px;height:700px" src="${origin}/embed?init=1&mode=console${embedParams}" allow="cross-origin-isolated"></iframe>
<script>
const files = ${JSON.stringify(files ?? null).replace(/</g, "\\u003c")};
const entry = ${JSON.stringify(entry ?? null)}, install = ${install}, settle = ${settle};
const ANSI = /\\x1b\\[[0-9;?]*[ -\\/]*[@-~]/g;
const lines = [], statuses = [];
// Where the console was last cleared (console.clear() writes ESC[2J ESC[3J ESC[H): the lines before it are gone from
// the screen, so they're gone from the result too.
let partial = "", lastOutput = Date.now(), bun, id = 0, clearedAt = 0;
const CLEAR = /\\x1b\\[[23]J(?:\\x1b\\[[23]J)*(?:\\x1b\\[H)?/g;
const pending = new Map();
const rpc = (method, params) => new Promise((resolve, reject) => {
  const i = ++id;
  pending.set(i, { resolve, reject });
  f.contentWindow.postMessage({ bunPlayground: 1, id: i, method, params }, ${JSON.stringify(origin)});
});
const done = (r) => { if (!window.result) window.result = r; };
addEventListener("message", (e) => {
  const d = e.data;
  if (e.source !== f.contentWindow || d?.bunPlayground !== 1) return;
  if (typeof d.id === "number" && !d.event) {
    const p = pending.get(d.id);
    pending.delete(d.id);
    if (p) d.error !== undefined ? p.reject(new Error(d.error)) : p.resolve(d.result);
    return;
  }
  if (d.event === "boot") rpc("init", files ? { files, options: { autorun: false } } : { options: { autorun: false } });
  if (d.event === "unsupported") done({ ok: false, error: "the playground says this browser can't run code", checks: d.data.checks });
  if (d.event === "ready") { bun = d.data.bun; main().catch((err) => done({ ok: false, error: String(err) })); }
  if (d.event === "status") statuses.push(d.data);
  if (d.event === "console") {
    lastOutput = Date.now();
    let raw = d.data.text;
    const clears = [...raw.matchAll(CLEAR)];
    if (clears.length) {
      const last = clears.at(-1);
      raw = raw.slice(last.index + last[0].length);
      partial = "";
      clearedAt = lines.length;
    }
    const text = partial + raw.replace(ANSI, "");
    if (!text && d.data.partial) return;
    const parts = text.split("\\n");
    partial = d.data.partial ? parts.pop() : "";
    for (const t of parts) lines.push({ level: d.data.level, text: t });
  }
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  let installed = null;
  if (install) {
    const mark = lines.length;
    const error = await rpc("install").then(() => undefined, (e) => e.message);
    const out = lines.slice(mark);
    installed = { ok: !error && !out.some((l) => l.level === "error"), ...(error && { error }), console: out.filter((l) => !/^[+-] \\S/.test(l.text)).map((l) => (l.level === "error" || l.level === "warn" ? l.level + ": " : "") + l.text) };
  }
  const mark = lines.length, marks = statuses.length;
  await rpc("run", entry ? { entry } : undefined);
  // Settled: the program exited, failed to start, or still runs (a server) with no output for \`settle\` ms.
  for (;;) {
    const s = statuses.slice(marks).at(-1);
    if (s && s.state !== "busy" && s.state !== "running") break;
    if (s?.state === "running" && Date.now() - lastOutput > settle) break;
    await sleep(200);
  }
  if (partial) lines.push({ level: "log", text: partial });
  const s = statuses.at(-1);
  const m = /^Exited(?: with code (\\d+))?/.exec(s.text);
  done({
    ok: true,
    bun,
    install: installed,
    status: s.text,
    state: s.state,
    exitCode: m ? Number(m[1] ?? 0) : null,
    console: lines.slice(Math.max(mark, clearedAt)).filter((l) => !/^\\[(run|exited with code \\d+)\\]/.test(l.text) || l.level !== "sys").map((l) => (l.level === "error" || l.level === "warn" ? l.level + ": " : "") + l.text),
  });
}
</script>`;

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless", "cache-control": "no-store" });
  res.end(hostPage());
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const hostUrl = `http://127.0.0.1:${server.address().port}/`;

const profile = mkdtempSync(join(tmpdir(), "runbun-check-"));
const browser = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const started = Date.now();
let finished = false;

function cleanup() {
  server.close();
  browser.kill();
  // Chrome may still hold its profile for a moment.
  setTimeout(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }), 300).unref?.();
}

try {
  const wsUrl = await new Promise((resolve, reject) => {
    let err = "";
    const t = setTimeout(() => reject(new Error(`Chrome didn't start: ${err.slice(-500)}`)), 30_000);
    browser.stderr.on("data", (d) => {
      err += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
      if (m) clearTimeout(t), resolve(m[1]);
    });
    browser.on("exit", (code) => reject(new Error(`Chrome exited (${code}): ${err.slice(-500)}`)));
  });
  // The DevTools protocol, flat sessions: { id, method, params, sessionId } out, { id, result | error } back.
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = () => j(new Error("couldn't connect to Chrome")))));
  let seq = 0;
  const calls = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const c = m.id && calls.get(m.id);
    if (!c) return;
    calls.delete(m.id);
    m.error ? c.reject(new Error(m.error.message)) : c.resolve(m.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      calls.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  const { targetId } = await send("Target.createTarget", { url: hostUrl });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  let result;
  while (!result) {
    if (Date.now() - started > timeout) {
      const partial = await send("Runtime.evaluate", { expression: "JSON.stringify({ lines, statuses })", returnByValue: true }, sessionId).catch(() => undefined);
      const seen = partial?.result?.value ? JSON.parse(partial.result.value) : {};
      result = { ok: false, error: `timed out after ${timeout / 1000}s`, status: seen.statuses?.at(-1)?.text, console: seen.lines?.map((l) => l.text) };
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
    const r = await send("Runtime.evaluate", { expression: "window.result ? JSON.stringify(window.result) : ''", returnByValue: true }, sessionId).catch(() => undefined);
    if (r?.result?.value) result = JSON.parse(r.result.value);
  }
  ws.close();
  finished = true;
  console.log(JSON.stringify({ ...result, link, ...(leftOut && (leftOut.secrets.length || leftOut.binary.length) && { leftOut }), seconds: Math.round((Date.now() - started) / 100) / 10 }, null, 2));
} catch (e) {
  if (!finished) console.log(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e), link }, null, 2));
  cleanup();
  process.exit(2);
}
cleanup();
process.exit(0);
