import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { cpSync, createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import solid from "@solidjs/vite-plugin";
import UnoCSS from "unocss/vite";
import { rolldown, type OutputBundle } from "rolldown";
import { defaultClientConditions, defineConfig, runnerImport, type Plugin } from "vite";
import { BUN_VERSION } from "./src/worker/bunVersion";
import { DEFAULT_VM_IMAGE } from "./src/vmImage";
import type { AuthEnv } from "./worker/auth";
import { configure, runtimeHosting } from "./hosting/configure";
import { loadHosting, type Hosting } from "./hosting/load";
import { npmNotice, npmPackageDir, postgresNotice, render, rustNotices, sqliteNotice } from "./scripts/licenses";

const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

/**
 * Where this server or build is hosted (hosting/load.ts: the `HOSTING` file, e.g. hosting/runbun.dev.json), for the
 * dev and preview servers' headers and the dev service worker. Builds don't compile it in: configureDist() writes it.
 */
const hosting: Hosting = loadHosting("development");

/**
 * With a content origin (src/contentOrigin.ts), this server also answers as the content origin, whose documents
 * (host.html, previews) the editor frames under its COEP: they need CORP cross-origin to be embeddable.
 */
const contentOrigin = !!hosting.contentOrigin;
const served = contentOrigin ? { ...isolation, "Cross-Origin-Resource-Policy": "cross-origin" } : isolation;

/**
 * With a content origin: each origin is its own agent cluster (Origin-Agent-Cluster), and the content origin, which hosts
 * other people's pages, stays out of search indexes. The dev server answers as both, told apart by the Host header.
 * Production sets the same in public/_headers.
 */
function originHeaders(): Plugin {
  const host = contentOrigin ? new URL(hosting.contentOrigin!).host : "";
  const set = (req: { url?: string; headers: { host?: string } }, res: { setHeader(k: string, v: string): void }, next: () => void) => {
    res.setHeader("Origin-Agent-Cluster", "?1");
    if (req.headers.host === host) res.setHeader("X-Robots-Tag", "noindex");
    // Any page may frame the host page (an embedder frames /embed, which frames this): who may drive it is host.html's own check
    // of its parent against the configured editor origins. Production's _headers says the same for /host.html.
    if (req.headers.host === host && /^\/(?:[^?#]*\/)?host\.html(?:[?#]|$)/.test(req.url ?? "")) res.setHeader("Content-Security-Policy", "frame-ancestors *");
    next();
  };
  return {
    name: "origin-headers",
    apply: () => contentOrigin,
    configureServer: (server) => {
      server.middlewares.use(set);
      // A preview or module path its service worker didn't answer (opened on its own): worker/stranded.ts, as on Cloudflare.
      server.middlewares.use(async (req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        if (req.headers.host !== host || !/^\/__(preview|vfs)\//.test(path)) return next();
        const { stranded } = (await server.ssrLoadModule("/worker/stranded.ts")) as typeof import("./worker/stranded");
        const editor = hosting.editorOrigins[0];
        const r = stranded(path, editor)!;
        res.statusCode = r.status;
        r.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(await r.text());
      });
    },
    configurePreviewServer: (server) => void server.middlewares.use(set),
  };
}

const require = createRequire(import.meta.url);
const browserDist = require.resolve("@rolldown/browser/package.json").replace(/package\.json$/, "dist/");

/** Host packages (see src/worker/hostPackages.ts): export names per specifier, taken from the native rolldown (same API as @rolldown/browser) so the page never instantiates the wasm binding. */
function hostPackageNames(): Plugin {
  const id = "virtual:host-package-names";
  return {
    name: "host-package-names",
    resolveId: (s) => (s === id ? "\0" + id : undefined),
    async load(s) {
      if (s !== "\0" + id) return;
      const names: Record<string, string[]> = {};
      for (const sub of ["", "/experimental", "/filter", "/parseAst", "/plugins", "/utils"]) {
        const m = await import(/* @vite-ignore */ "rolldown" + sub);
        names["rolldown" + sub] = Object.keys(m).filter((k) => k !== "default");
        if ("default" in m) names["rolldown" + sub].push("default");
      }
      const version = require("rolldown/package.json").version;
      return `export default ${JSON.stringify(names)}; export const version = ${JSON.stringify(version)};`;
    },
  };
}

/** emnapi picks its Node code paths (`worker.once`, ...) when `process.versions.node` is a string, and the worker's `process` shim says so. */
function emnapiNotNode(): Plugin {
  return {
    name: "emnapi-not-node",
    enforce: "pre",
    transform(code, id) {
      if (/@emnapi\/(core|wasi-threads)\/dist\/[^/]+\.js/.test(id)) return code.replace(/typeof process === 'object' && process !== null &&/g, "false &&");
    },
  };
}

/**
 * PGlite (Bun.sql's Postgres, worker/sql.ts) takes its environment for Node when `process.versions.node` is a string, which
 * the worker's `process` shim says: it would then `require("node:fs")` and read the data files from disk. Its three tests are
 * patched to false here. The package is pinned; an upgrade that moves them fails the build instead of the first query.
 */
function pgliteNotNode(): Plugin {
  const patches: [string, string][] = [
    ['ENVIRONMENT_IS_NODE=globalThis.process?.versions?.node&&globalThis.process?.type!="renderer"', "ENVIRONMENT_IS_NODE=false"],
    ['var r=globalThis.process&&globalThis.process.versions&&globalThis.process.versions.node&&globalThis.process.type!="renderer"', "var r=false"],
    ['s=typeof process=="object"&&typeof process.versions=="object"&&typeof process.versions.node=="string"&&!m()', "s=false"],
  ];
  const hit = new Set<number>();
  let seen = false;
  let building = false;
  return {
    name: "pglite-not-node",
    enforce: "pre",
    configResolved: (config) => void (building = config.command === "build"),
    transform(code, id) {
      if (!/@electric-sql\/pglite\/dist\/chunk-[^/]+\.js/.test(id)) return;
      seen = true;
      patches.forEach(([from, to], i) => {
        if (!code.includes(from)) return;
        hit.add(i);
        code = code.replaceAll(from, to);
      });
      return code;
    },
    buildEnd() {
      if (building && seen && hit.size < patches.length) throw new Error(`pglite-not-node: PGlite's Node checks moved (patched ${[...hit]} of 0..${patches.length - 1}): update vite.config.ts`);
    },
  };
}

/**
 * Where the playground is hosted, for src/hosting.ts (`#hosting`; package.json maps it to defaults outside Vite). Dev: the `HOSTING` file's values,
 * inline. Builds: a static import of `hosting.js` next to index.html, which configureDist() writes and a deploy of a
 * prebuilt copy rewrites (hosting/configure.ts). Every chunk is in assets/, so it is "../hosting.js" from any of them;
 * the import stays external. Static, not `await import()`: a worker whose modules wait on a top-level await sets its
 * message handler late, and the page's first messages to it are lost.
 */
function hostingModule(): Plugin {
  const id = "\0runbun-hosting";
  let serve = true;
  let base = "/";
  return {
    name: "runbun-hosting",
    // Before Vite's resolver, which would follow package.json's `imports` to src/hostingDefaults.ts.
    enforce: "pre",
    configResolved(config) {
      serve = config.command === "serve";
      base = config.base;
    },
    resolveId(source) {
      if (source === "#hosting") return id;
      if (source === "../hosting.js" && !serve) return { id: source, external: true };
    },
    load(source) {
      if (source !== id) return;
      if (serve) return `export default ${JSON.stringify(runtimeHosting(loadHosting("development"), base))};`;
      return 'import hosting from "../hosting.js";\nexport default hosting;';
    },
  };
}

/**
 * Builds end by pointing the output at the `HOSTING` file's host (hosting/configure.ts): hosting.js, sw.js's first
 * lines, the HTML's docs links and _headers. The same step a prebuilt copy runs on its own host. Last, after Vite has
 * copied public/ (_headers) and written sw.js.
 */
function configureDist(): Plugin {
  let dist = "";
  let base = "/";
  return {
    name: "configure-dist",
    apply: "build",
    configResolved(config) {
      dist = resolve(config.root, config.build.outDir);
      base = config.base;
    },
    closeBundle: {
      order: "post",
      handler() {
        // The example folders this build bundles (src/examples.ts), so configure can tell a misspelled `gallery` or
        // `defaultProject` from a real one, here and on a prebuilt copy.
        const examples = fileURLToPath(new URL("examples", import.meta.url));
        const folders = readdirSync(examples, { withFileTypes: true })
          .filter((e) => e.isDirectory() && (existsSync(join(examples, e.name, "example.json")) || existsSync(join(examples, e.name, "runbun.json"))))
          .map((e) => e.name)
          .sort();
        writeFileSync(join(dist, "examples.json"), JSON.stringify(folders) + "\n");
        configure(dist, loadHosting("production"), base);
      },
    },
  };
}

/**
 * The docs site the playground links to in dev: the hosting file's docsUrl (or `DOCS_URL`), else the local docs dev
 * server (`astro dev`). Builds are written with docs.runbun.dev; configureDist() sets the hosting file's.
 */
const docsUrl = (mode: string): string => (mode === "development" ? loadHosting(mode).docsUrl : "https://docs.runbun.dev/");

/**
 * Dev's share of what hosting/configure.ts writes into a build's HTML, for index.html's head script: no landing page
 * (`landing`), and a brand's name and icon (`brand`).
 */
function hostingHtmlDev(): Plugin {
  return {
    name: "hosting-html-dev",
    apply: "serve",
    transformIndexHtml(html) {
      const attrs = (hosting.landing ? "" : ' data-landing="off"') + (hosting.brand ? ` data-brand="${hosting.name}"` : "");
      html = html.replace(/<html([^>]*)>/, (_, a) => `<html${a}${attrs}>`);
      if (hosting.brand) html = html.replaceAll('<link rel="icon" ', '<link rel="built-icon" ').replace("</head>", `  <link rel="icon" href="${hosting.brand.logo}" />\n  </head>`);
      return html;
    },
  };
}

/** index.html's static parts (for crawlers and no-JS visitors) link the same docs as the app, and name the Bun release. */
function docsLink(url: string): Plugin {
  return {
    name: "docs-link",
    transformIndexHtml: (html) => html.replaceAll('href="https://docs.runbun.dev/', `href="${url}`).replaceAll("%BUN_VERSION%", BUN_VERSION),
  };
}

/**
 * The embed (embed.html, src/embed/) at `/embed`, its configurator (configure.html) at `/configure`, and the
 * <bun-playground> element at `/embed.js`: in dev and preview these paths are rewritten (Cloudflare serves /embed from
 * embed.html itself); builds emit the element as dist/embed.js. `/about` is index.html, which shows its landing page
 * there (worker/index.ts serves it on Cloudflare).
 */
function embedRoutes(): Plugin {
  const rewrite = (req: { url?: string }) => {
    const [path, rest = ""] = (req.url ?? "").split(/(?=[?#])/);
    if (path.endsWith("/embed") || path.endsWith("/configure")) req.url = path + ".html" + rest;
    else if (path.endsWith("/embed.js")) req.url = path.replace(/embed\.js$/, "embed-element/index.ts") + rest;
    else if (path.endsWith("/about")) req.url = path.replace(/about$/, "") + rest;
  };
  return {
    name: "embed-routes",
    configureServer: (server) =>
      void server.middlewares.use((req, res, next) => {
        // As public/_headers: an isolated embedder (COEP) can frame the embed.
        if (/\/embed(?:$|[?#])/.test(req.url ?? "")) res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        rewrite(req);
        next();
      }),
    configurePreviewServer: (server) => void server.middlewares.use((req, _res, next) => (req.url = (req.url ?? "").replace(/\/(embed|configure)(?=$|[?#])/, "/$1.html").replace(/\/about(?=$|[?#])/, "/"), next())),
  };
}

/**
 * What sw.ts reads at build time: the bridge protocol's version. Its editor origins come from `__HOSTING__`, a line
 * in front of it (hosting/configure.ts in builds, the dev middleware below).
 */
function swDefines(): Record<string, string> {
  const version = /PROTOCOL_VERSION = (\d+)/.exec(readFileSync(fileURLToPath(new URL("src/contentProtocol.ts", import.meta.url)), "utf8"))![1];
  return { __PROTOCOL_VERSION__: version };
}

/**
 * The service worker (src/sw.ts) at `<base>sw.js`, the URL boot.ts registers: one classic script (an IIFE, no imports,
 * no hash in the name), so installs from before it was TypeScript update in place. Bundled by rolldown on its own,
 * apart from the app's graph: `vite build` emits it into the output dir (dist/sw.js), and the dev server answers
 * `/sw.js` with a fresh bundle per request (the browser re-checks the worker script on every page load). It finds
 * its base from its own URL, so any `--base` works.
 *
 * Builds put the shell manifest in front of it: every file the build ships (public/ included), path → SHA-256, which
 * sw.ts caches by. Each deploy changes sw.js, so browsers install the new worker; dev has no manifest.
 * hosting/configure.ts rehashes it after writing hosting.js and the HTML.
 */
function serviceWorker(): Plugin {
  let publicDir = "";
  const entry = fileURLToPath(new URL("src/sw.ts", import.meta.url));
  const page = fileURLToPath(new URL("src/swPage.ts", import.meta.url));
  async function bundle(): Promise<string> {
    const build = await rolldown({ input: entry, platform: "browser", resolve: { alias: { "#sw-page": page } }, transform: { define: swDefines() }, logLevel: "warn" });
    try {
      const { output } = await build.generate({ format: "iife", minify: false });
      return output[0].code;
    } finally {
      await build.close();
    }
  }
  const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex").slice(0, 16);
  // Not part of the app: Cloudflare's header rules, and source maps.
  const skip = (path: string) => path === "_headers" || path.endsWith(".map");
  return {
    name: "service-worker",
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle: {
      // After the HTML and every other output is in the bundle.
      order: "post",
      async handler(_, out) {
        const shell: Record<string, string> = {};
        if (publicDir)
          for (const e of readdirSync(publicDir, { recursive: true, withFileTypes: true })) {
            if (!e.isFile()) continue;
            const path = relative(publicDir, join(e.parentPath, e.name)).split("\\").join("/");
            if (!skip(path)) shell[path] = hash(readFileSync(join(e.parentPath, e.name)));
          }
        for (const [path, f] of Object.entries(out)) if (!skip(path)) shell[path] = hash(f.type === "chunk" ? f.code : f.source);
        const manifest = `var __SHELL__ = ${JSON.stringify(shell)};\n`;
        this.emitFile({ type: "asset", fileName: "sw.js", source: manifest + (await bundle()) });
      },
    },
    configureServer(server) {
      const url = `${server.config.base}sw.js`;
      server.middlewares.use(async (req, res, next) => {
        const path = req.url?.split("?")[0];
        if (path !== url && path !== "/sw.js") return next();
        try {
          const code = await bundle();
          for (const [k, v] of Object.entries(served)) res.setHeader(k, v);
          res.setHeader("content-type", "text/javascript; charset=utf-8");
          res.setHeader("cache-control", "no-cache");
          res.end(`var __HOSTING__ = ${JSON.stringify({ editorOrigins: hosting.editorOrigins })};\n` + code);
        } catch (e) {
          next(e);
        }
      });
    },
  };
}

/**
 * The Worker's git proxy and sign-in (worker/gitProxy.ts, worker/auth.ts) in the dev and preview servers, as the Worker
 * answers them on runbun.dev. The secrets come from apps/playground/.dev.vars (gitignored); without it, sign-in answers
 * 503 and the proxy works for public repositories.
 *
 * The modules are loaded per request through Vite (dev: ssrLoadModule, which picks up edits), not imported here: a
 * module this config imports restarts the dev server when it changes.
 */
type WorkerRoutes = typeof import("./worker/gitProxy") & typeof import("./worker/auth");
function workerRoutesDev(): Plugin {
  const vars: AuthEnv = {};
  const file = fileURLToPath(new URL("./.dev.vars", import.meta.url));
  if (existsSync(file))
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) (vars as Record<string, string>)[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
    }
  // One auth per origin, made again when worker/auth.ts changed (a new module).
  const auths = new WeakMap<object, Map<string, ReturnType<WorkerRoutes["createAuth"]>>>();
  const authFor = (m: WorkerRoutes, origin: string) => {
    const made = auths.get(m.createAuth) ?? new Map();
    auths.set(m.createAuth, made);
    if (!made.has(origin)) made.set(origin, m.createAuth(vars, origin));
    return made.get(origin)!;
  };
  const handle = (base: string, load: () => Promise<WorkerRoutes>) => async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const path = (req.url ?? "").split("?")[0];
    const root = base.replace(/\/$/, "");
    const proxy = root + "/git-proxy/"; // GIT_PROXY
    const isAuth = path.startsWith(`${root}/api/auth/`);
    const isRepos = path === `${root}/api/github/repos`;
    if (!path.startsWith(proxy) && !isAuth && !isRepos) return next();
    const m = await load();
    const origin = `http://${req.headers.host ?? "localhost"}`;
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const request = new Request(new URL((req.url ?? "/").slice(root.length) || "/", origin), {
      method: req.method,
      headers,
      body: req.method === "POST" ? Buffer.concat(body) : undefined,
    });
    const auth = authFor(m, origin);
    let out: Response;
    if (isAuth) out = auth ? await auth.handler(request) : new Response(JSON.stringify({ error: "sign-in isn't set up: add apps/playground/.dev.vars" }), { status: 503 });
    else if (isRepos) out = await m.githubRepos(auth, request);
    else {
      const signedIn = await m.githubToken(auth, request);
      out = m.withCookies(await m.gitProxy(request, path.slice(proxy.length), signedIn?.token), signedIn?.cookies ?? []);
    }
    res.statusCode = out.status;
    out.headers.forEach((v, k) => k !== "set-cookie" && res.setHeader(k, v));
    const cookies = out.headers.getSetCookie();
    if (cookies.length) res.setHeader("set-cookie", cookies);
    // Streamed, as the Worker answers: a pack arrives (and its progress shows) while it downloads.
    if (!out.body) return void res.end();
    const reader = out.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  };
  return {
    name: "worker-routes",
    configureServer: (server) => {
      const load = async () => ({ ...(await server.ssrLoadModule("/worker/gitProxy.ts")), ...(await server.ssrLoadModule("/worker/auth.ts")) }) as WorkerRoutes;
      server.middlewares.use(handle(server.config.base, load));
    },
    configurePreviewServer: (server) => {
      let loaded: Promise<WorkerRoutes> | undefined;
      const load = () =>
        (loaded ??= Promise.all([runnerImport<WorkerRoutes>("./worker/gitProxy.ts", { configFile: false }), runnerImport<WorkerRoutes>("./worker/auth.ts", { configFile: false })]).then(([a, b]) => ({ ...a.module, ...b.module })));
      server.middlewares.use(handle(server.config.base, load));
    },
  };
}

/**
 * The gallery's projects come from the examples submodule (src/examples.ts). In a checkout without it the glob finds
 * nothing and the build would ship an empty gallery: stop with the command that fetches it.
 */
function examplesSubmodule(): Plugin {
  return {
    name: "examples-submodule",
    buildStart() {
      if (!existsSync(fileURLToPath(new URL("./examples/demo/package.json", import.meta.url))))
        this.error("apps/playground/examples is empty: run `git submodule update --init apps/playground/examples` (or clone with --recurse-submodules)");
    },
  };
}

/** The npm packages the build's bundles took modules from: the app's, and its workers' (bundled first, as the app's imports). */
const bundledPackages = new Set<string>();

/** Notes the packages behind every module that made it into a chunk. */
function notePackages(out: OutputBundle) {
  for (const f of Object.values(out))
    if (f.type === "chunk")
      for (const id of f.moduleIds) {
        const dir = npmPackageDir(id);
        if (dir) bundledPackages.add(dir);
      }
}

/** In each worker's build. */
function workerPackages(): Plugin {
  return { name: "worker-packages", apply: "build", generateBundle: (_, out) => notePackages(out) };
}

/**
 * /third-party-licenses.txt (scripts/licenses.ts, linked from index.html's footer): the bundled npm packages and the crates
 * in the wasm files, with their license texts. Emitted before serviceWorker's shell manifest lists the build's files.
 */
function thirdPartyLicenses(): Plugin {
  return {
    name: "third-party-licenses",
    apply: "build",
    generateBundle(_, out) {
      notePackages(out);
      const npm = [...bundledPackages].flatMap((dir) => npmNotice(dir) ?? []);
      // Postgres itself is inside PGlite's wasm: shipped whenever the package is.
      const postgres = [...bundledPackages].some((dir) => dir.endsWith(join("@electric-sql", "pglite"))) ? [postgresNotice()] : [];
      // So is SQLite, inside @sqlite.org/sqlite-wasm's.
      const sqlite = [...bundledPackages].some((dir) => dir.endsWith(join("@sqlite.org", "sqlite-wasm"))) ? [sqliteNotice()] : [];
      this.emitFile({ type: "asset", fileName: "third-party-licenses.txt", source: render([...npm, ...postgres, ...sqlite, ...rustNotices(BUN_VERSION)]) });
    },
  };
}

/**
 * runbun.json's schema (src/schema/runbun.json, which the editor bundles) at /schema/runbun.json, the `$schema` URL a
 * project's file names: served in dev, emitted in builds. Code can't import from public/, hence not kept there.
 */
function configSchema(): Plugin {
  const file = fileURLToPath(new URL("./src/schema/runbun.json", import.meta.url));
  return {
    name: "config-schema",
    configureServer(server) {
      const served = `${server.config.base.replace(/\/?$/, "/")}schema/runbun.json`;
      server.middlewares.use((req, res, next) => {
        if (req.url?.split("?")[0] !== served) return next();
        res.setHeader("Content-Type", "application/schema+json");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "schema/runbun.json", source: readFileSync(file, "utf8") });
    },
  };
}

/**
 * The VM's guest images (src/vmBun.ts, built by `node unkernel/build-image.ts`): unkernel/dist/__unkernel/, each a
 * manifest (runbun-<distro>.json) and 1 MiB parts (parts/<id>/<n>), which the service worker puts the VM's Range
 * requests together from (sw.ts serveImage). Served as they are in dev; builds copy DEFAULT_VM_IMAGE's (or
 * RUNBUN_VM_IMAGES', comma-separated) into dist/__unkernel/, if it was built (the VM can't start without it).
 */
function unkernelImages(): Plugin {
  const dir = fileURLToPath(new URL("./unkernel/dist/__unkernel/", import.meta.url));
  const names = (process.env.RUNBUN_VM_IMAGES ?? DEFAULT_VM_IMAGE).split(",").filter(Boolean);
  let outDir = "";
  return {
    name: "unkernel-images",
    configureServer(server) {
      const prefix = `${server.config.base.replace(/\/?$/, "/")}__unkernel/`;
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        if (!path.startsWith(prefix)) return next();
        const rel = path.slice(prefix.length);
        // `direct/runbun-<distro>.erofs`: the whole image with Range requests, not through the service worker's parts
        // (vmBun.ts `?vmdirect`, to tell a problem of the parts apart).
        const direct = /^direct\/(runbun-[a-z]+\.erofs)$/.exec(rel);
        if (direct) {
          const file = fileURLToPath(new URL(`./unkernel/dist/${direct[1]}`, import.meta.url));
          if (!existsSync(file)) return void ((res.statusCode = 404), res.end());
          const size = statSync(file).size;
          const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
          const start = m ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
          res.statusCode = m ? 206 : 200;
          res.setHeader("Accept-Ranges", "bytes");
          res.setHeader("ETag", `"${size}"`);
          res.setHeader("Content-Length", String(end - start + 1));
          if (m) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
          return void createReadStream(file, { start, end }).pipe(res);
        }
        const file = join(dir, rel);
        if (!/^(runbun-[a-z]+\.json|parts\/[0-9a-f]+\/\d+)$/.test(rel) || !existsSync(file)) {
          res.statusCode = 404;
          return res.end(`no ${rel}: build the image with node unkernel/build-image.ts --distro <name> --lzma`);
        }
        res.setHeader("Content-Type", rel.endsWith(".json") ? "application/json" : "application/octet-stream");
        res.setHeader("Cache-Control", rel.endsWith(".json") ? "no-cache" : "public, max-age=31536000, immutable");
        createReadStream(file).pipe(res);
      });
    },
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      for (const name of names) {
        const manifest = join(dir, `runbun-${name}.json`);
        if (!existsSync(manifest)) {
          this.warn(`no VM image ${name} (unkernel/dist/__unkernel/runbun-${name}.json): "Real Bun in a VM" can't start from this build. node unkernel/build-image.ts --distro ${name} --lzma`);
          continue;
        }
        const { id } = JSON.parse(readFileSync(manifest, "utf8")) as { id: string };
        cpSync(manifest, join(outDir, "__unkernel", `runbun-${name}.json`));
        cpSync(join(dir, "parts", id), join(outDir, "__unkernel", "parts", id), { recursive: true });
      }
    },
  };
}

/**
 * For scripts that drive a browser no driver controls (scripts/check-vm.ts in Safari): with RUNBUN_PAGE_REPORT=1 the
 * dev server adds a script to the pages that POSTs, every 2 s, the run's state and console (runState.ts) and the
 * preview's page, and prints each as one `__page_report__ {json}` line. Off otherwise; never in builds.
 */
function pageReportDev(): Plugin {
  const on = process.env.RUNBUN_PAGE_REPORT === "1";
  const script = `
// The page's errors and console warnings and debug lines, for the report.
const logs = [];
const keep = (kind, args) => typeof args[0] === "string" && args[0].startsWith("[vite]") ? 0 : (logs.length >= 300 && logs.shift(), logs.push(kind + " " + args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 500)));
for (const kind of ["error", "warn", "debug"]) { const f = console[kind]; console[kind] = (...a) => (keep(kind, a), f.apply(console, a)); }
addEventListener("error", (e) => keep("onerror", [e.message]));
addEventListener("unhandledrejection", (e) => keep("rejection", [e.reason]));
const report = async () => {
  const html = document.documentElement;
  const lines = [...(document.getElementById("console-lines")?.children ?? [])].map((d) => d.textContent);
  const base = [...document.querySelectorAll("iframe")].map((f) => /^(.*\\/__preview\\/@[^/]+\\/)/.exec(f.src)?.[1]).find(Boolean);
  let preview;
  if (base && html.dataset.runState === "running") preview = await fetch(base).then(async (r) => (r.ok ? r.text() : \`\${r.status} \${await r.text()}\`), (e) => String(e));
  // The VM's processes and listening sockets (vmBun.ts exposes it in dev), while a run is going.
  const vm = globalThis.__vm;
  const ps = vm && html.dataset.runState === "running" ? await vm.exec("sh", ["-c", "ps -o pid,stat,time,args | grep -v ' \\\\['; for p in $(pgrep -f 'bun run'); do for t in /proc/$p/task/*; do echo \\"$(cat $t/comm) $(cut -d' ' -f3,14,15 $t/stat) sys=$(cut -d' ' -f1 $t/syscall)\\"; done; done"]).then((r) => r.stdout + r.stderr, (e) => String(e)) : undefined;
  await fetch("/__page_report", { method: "POST", body: JSON.stringify({ href: location.href, ua: navigator.userAgent, state: html.dataset.runState, status: html.dataset.runStatus, lines, preview, ps, logs }) }).catch(() => {});
};
setInterval(report, 2000);`;
  return {
    name: "page-report-dev",
    apply: () => on,
    transformIndexHtml: () => [{ tag: "script", attrs: { type: "module" }, children: script, injectTo: "body" }],
    configureServer(server) {
      server.middlewares.use("/__page_report", (req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          process.stdout.write(`__page_report__ ${body.replaceAll("\n", " ")}\n`);
          res.end("ok");
        });
      });
    },
  };
}

export default defineConfig(({ mode }) => ({
  define: {
    // @babel/types (under @solidjs/babel-plugin, the fast path's Solid 2 JSX) reads this as it loads; a page has no `process`.
    "process.env.BABEL_TYPES_8_BREAKING": "false",
  },
  plugins: [examplesSubmodule(), configSchema(), UnoCSS(), solid({ exclude: ["examples/**", "fixtures/**"] }), hostPackageNames(), emnapiNotNode(), pgliteNotNode(), hostingModule(), docsLink(docsUrl(mode)), hostingHtmlDev(), embedRoutes(), originHeaders(), serviceWorker(), configureDist(), workerRoutesDev(), unkernelImages(), pageReportDev(), thirdPartyLicenses()],
  build: {
    target: "esnext",
    rollupOptions: {
      input: { index: "index.html", embed: "embed.html", configure: "configure.html", host: "host.html", element: "embed-element/index.ts" },
      // The element has a stable URL that host pages load (it imports nothing, so it's a single file).
      output: { entryFileNames: (chunk) => (chunk.name === "element" ? "embed.js" : "assets/[name]-[hash].js") },
    },
  },
  // In builds, worker bundles (the runtime and rolldown's wasi worker) only get worker.plugins.
  worker: { format: "es", plugins: () => [emnapiNotNode(), pgliteNotNode(), workerPackages(), hostingModule()] },
  // Vite's default `localhost` bind may be ::1 only. As a content origin (src/contentOrigin.ts: run.runbun.localhost next to
  // the editor at runbun.localhost) the server listens on 127.0.0.1, which every *.localhost name reaches (browsers resolve
  // them to loopback and try IPv4); Vite's Host check is told to accept those names.
  server: { headers: served, ...(contentOrigin && { host: "127.0.0.1", allowedHosts: ["localhost", ".localhost"] }) },
  preview: { headers: served, ...(contentOrigin && { host: "127.0.0.1", allowedHosts: ["localhost", ".localhost"] }) },
  // A second dev server beside yours (scripts/check-examples.ts) gets its own: two servers optimizing into one cache
  // folder invalidate each other's files (504 "Outdated Optimize Dep" on every load).
  cacheDir: process.env.VITE_CACHE_DIR || undefined,
  optimizeDeps: {
    exclude: ["@rolldown/browser", "@napi-rs/wasm-runtime", "@emnapi/core", "@emnapi/runtime", "@emnapi/wasi-threads", "@electric-sql/pglite"],
    // Imported on first use (a .json file opened, src/jsonLanguage.ts): found then, its optimizing would reload the page.
    include: ["vscode-json-languageservice"],
  },
  resolve: {
    // @runbun/embed publishes built files; `runbun-source` (no other package uses it) resolves its sources here.
    conditions: ["runbun-source", ...defaultClientConditions],
    alias: [
      { find: /^@rolldown\/browser\/utils$/, replacement: browserDist + "utils-index.browser.mjs" },
      { find: /^(\.\.?\/)rolldown-binding\.wasi\.cjs$/, replacement: browserDist + "rolldown-binding.wasi-browser.js" },
      // No client code imports Node's assert; @babel/helper-module-imports (the fast path's Solid 2 JSX) does.
      { find: /^assert$/, replacement: fileURLToPath(new URL("src/vendor-shims/assert.cjs", import.meta.url)) },
    ],
  },
}));
