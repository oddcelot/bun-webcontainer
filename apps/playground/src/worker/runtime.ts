// First: the browser's async work holds the program, in what every other module takes from the globals too.
import "./browserWork";
import { BASE } from "../base";
import { loadResolver, parseData, parseDataFile, resolve } from "../resolver";
import { loadSemver } from "../semver";
import { dirname, norm, VFS, type FileData } from "@runbun/vfs";
import { readConfig } from "../projectConfig";
import { BUN_NAMES, builtinName, builtins, compressionStreams, installAsyncContext, installTimers, setBunFetch, setExit, setFs, setWatchReport, setRawStdio, setRequire, setStdio } from "./node";
import { BuildPlugins, type PluginMessage } from "./buildPlugins";
import { bundle, type BundleConfig, type BundleLog } from "./bundler";
import { checkBuild, type CheckData, type CheckLog } from "../check";
import { setHostVfs } from "./hostPackages";
import { hash } from "./hash";
import { CryptoHasher } from "./node/crypto";
import { setCryptoWasm } from "./node/cryptoWasm";
import { Glob } from "./glob";
import { FileSink } from "./fileSink";
import { FileSystemRouter } from "./fileSystemRouter";
import { plugin, pluginImportUrl, pluginRequire, setPluginHost } from "./plugins";
import { pluginModuleHost, setPluginHook, traceImport } from "./node/module";
import { installConsole, table } from "./console";
import { bunInspect, formatLog as formatValues, installWebInspect } from "./inspect";
import { trackBodies } from "./bodies";
import { keepRequestHeaders, withHeaders } from "./requestHeaders";
import { fulfilled, tracked, trackedFn } from "./promises";
import { createS3 } from "./s3";
import { currentGeneration, hold, holdUntil, quietTimeout, release, unheld, whenIdle } from "./loop";
import { installTopLevelAwait, unsettledReport, whileLoading } from "./topLevelAwait";
import { frameMapper, installStackTraces, previewSource } from "./sourceMaps";
import { installDebugger, installNoopDebugger } from "./debugger";
import { json5Stringify, tomlStringify, yamlStringify } from "./dataStringify";
import { password } from "./password";
import { Cookie, CookieMap } from "./cookie";
import { importMetaResolve, resolveSync } from "./resolve";
import { Transpiler } from "./transpiler";
import { makeJSONL } from "./jsonl";
import { makeMarkdown } from "./markdown";
import { makeXML, setProxyCheck } from "./xml";
import { HTMLRewriter } from "./htmlRewriterWasm";
import { isProxy } from "./proxies";
import { markdownWasm, xmlWasm } from "../transpiler";
import { asyncError, codeError, fsError } from "./node/errors";
import { capture, runIn } from "./node/asyncHooks";
import { tracedFetch } from "./node/undiciChannels";
import { MIME, mimeOf } from "./mime";
import { hooks, type NodeSocket } from "./node/serve";
import { acceptConnection, netAddresses, netHooks } from "./node/net";
import { flushDatabases } from "./node/sqlite";
import { gunzipAll } from "./node/zlib";
import { SQL, flushSql, sql } from "./sql";
import nodePath from "./node/path";
import process, { env } from "./node/process";
import { enableTTY, resizeTTY } from "./node/tty";
import { isDeepStrictEqual } from "./node/util";
import { failRunning, runTestFiles, setReport } from "./node/test";
import { finishCoverage, startCoverage } from "./coverage";
import { coverageOptions } from "../coverage/options";
import { splitTestArgs, testOptions, type TestOptions } from "../testArgs";
import { BUN_REVISION, BUN_VERSION } from "./bunVersion";
import * as fflate from "fflate";
import { bunZstdCompress, bunZstdCompressSync, bunZstdDecompress, bunZstdDecompressSync } from "./compress";
import { createDollar } from "../shell/dollar";
import { builtins as shellBuiltins } from "../shell/builtins";
import { nodeFs as shellFs } from "../shell/nodeFs";
import { loadShellWasm } from "../shell/load";
import { FILE_PATH } from "../shell/parse";
import { Buffer } from "./node/buffer";
import { consoleLines, installDialogs, pushStdin, setStdinPost, StdinFile, stdinStream } from "./stdin";
import { Shell as ShellInterpreter, ShellEnv, type Command as ShellCommand, type Reader } from "../shell/interp";
import { templateSource } from "../shell/parse";
import { childByPid, launchOf, onProcMessage, setKernel, setSyncVfs, signalName, SIGNALS, spawnChild, type Child } from "./processes";
import { spawn as bunSpawn, spawnSync as bunSpawnSync } from "./spawn";
import { setThread, threadEnd, threadError, type ThreadInfo } from "./node/worker_threads";
import { WebWorker } from "./webWorker";
import { explainImportFailure } from "./importFailure";
import { cliPreloads, isShellCommand, isTestFile } from "../scripts";
import { hideXhr, XHR } from "./xhr";
import { randomUUIDv7 } from "./uuid";
import { loopbackWebSocket } from "./loopbackSocket";
import { installPromiseKeyed } from "./promiseKeyed";
import { installBuiltins } from "./builtins";
import { makeFetchSession } from "./fetchSession";
import { diff as bunDiff } from "./diff";
import { makeArchive } from "./archive";
import { makeImage } from "./image";
import { setClientWebSocket } from "./node/ws";

type Handler = (req: Request, server: unknown) => Response | Promise<Response>;
type HtmlImport = { __htmlImport: string };
type RouteValue = Response | Blob | Handler | HtmlImport | Partial<Record<string, Handler | Response | Blob>>;
type Routes = Record<string, RouteValue>;
type WebSocketHandlers = {
  open?(ws: ServerWebSocket): void;
  message?(ws: ServerWebSocket, message: string | Uint8Array): void;
  close?(ws: ServerWebSocket, code: number, reason: string): void;
  drain?(ws: ServerWebSocket): void;
  error?(error: unknown, ws: ServerWebSocket): unknown;
};
type ErrorHandler = (this: unknown, err: unknown) => unknown;
type ServeOptions = {
  port?: number | string;
  hostname?: string;
  fetch?: Handler;
  routes?: Routes;
  websocket?: WebSocketHandlers;
  error?: ErrorHandler;
  development?: boolean | object;
  maxRequestBodySize?: number;
  idleTimeout?: number;
  unix?: string;
  reusePort?: boolean;
};
type WsPayload = string | ArrayBuffer | ArrayBufferView;

const g = globalThis as unknown as Record<string, unknown>;
// The worker's channel to the page, saved: in a thread, the program's own `self.postMessage` and `close` are its
// Worker's (node/worker_threads.ts ThreadScope).
const selfPost = (self as unknown as Worker).postMessage.bind(self);
const selfClose = self.close.bind(self);
const post = (msg: unknown, transfer: Transferable[] = []) => selfPost(msg, transfer);

// A page that isn't cross-origin isolated (an embed whose host isn't) has no `SharedArrayBuffer` global, which Bun
// always has and packages read when they load (webidl-conversions, under whatwg-url and jsdom). Chrome still has the
// class, as a shared wasm memory's buffer's. Elsewhere, an object with its prototype's `byteLength` (which no value
// passes), but not a function: the worker's code that blocks with one (halt, sleepSync) leaves it alone.
if (typeof SharedArrayBuffer !== "function") {
  let value: unknown;
  try {
    value = new WebAssembly.Memory({ initial: 0, maximum: 0, shared: true }).buffer.constructor;
  } catch {
    const prototype = Object.defineProperty({}, "byteLength", {
      get() {
        throw new TypeError("Receiver is not a SharedArrayBuffer");
      },
      configurable: true,
    });
    value = { prototype };
  }
  Object.defineProperty(g, "SharedArrayBuffer", { value, writable: true, configurable: true });
}

// The worker's copy of the page VFS (sent with "start"); node:fs and Bun.file read it synchronously, and
// writes are mirrored to the page.
const vfs = new VFS();
/**
 * Large installed files stay out of memory (the page's pkgStore.ts): reading one asks the page for it and blocks
 * until its bytes are in a buffer shared with the page, which keeps it too. Only where the page is cross-origin
 * isolated, the only place installs leave files out.
 */
if (typeof SharedArrayBuffer === "function" && crossOriginIsolated)
  vfs.loadSync = (path, ref) => {
    const sab = new SharedArrayBuffer(8 + ref.size);
    const state = new Int32Array(sab, 0, 1);
    post({ type: "lazy-read", path, ref, sab });
    Atomics.wait(state, 0, 0, 60_000);
    if (Atomics.load(state, 0) !== 1) throw fsError("EIO", "read", "/" + path);
    return new Uint8Array(sab, 8, ref.size);
  };
setHostVfs(vfs);
setFs(vfs, (op, ...args) => post({ type: "vfs", op, args }));
process.stdin = stdinStream;
setStdinPost(post, true);
setWatchReport((watched) => post({ type: "watching", watched }));
installDialogs(g, (text) => void process.stdout.write(text));
setStdio((level, text, partial) => post({ type: "console", level, text, partial }));
const has = (path: string) => vfs.files.has(path);
const read = (path: string) => vfs.readText(path);
const listDirs = (dir: string) => vfs.readdir(dir).flatMap((e) => (e.dir ? [e.name] : []));
setKernel(post, 1, has, read, listDirs);
g.__nodeBuiltins = builtins;
// node:crypto's ciphers and keys (crypto-wasm): fetched and compiled synchronously on the first call that needs them, as
// transpiler/index.ts does for Bun.Transpiler#transformSync. The worker's sync XHR is the only way to the bytes in a
// synchronous API.
setCryptoWasm(() => {
  const xhr = new XHR();
  xhr.open("GET", new URL(`${BASE}bun_crypto_wasm.wasm`, location.href), false);
  xhr.responseType = "arraybuffer";
  xhr.send();
  if (xhr.status !== 200) throw new Error(`failed to load the crypto module: HTTP ${xhr.status}`);
  return new WebAssembly.Module(xhr.response as ArrayBuffer);
});

/** Where the page serves modules (moduleServer.ts `vfsRoot`), from the start message. */
let VFS_ROOT = `${BASE}__vfs/`;

/**
 * `import(url)` that the host Vite leaves alone: in dev it rewrites computed imports in the playground's own code to
 * add `?import`, and the same module imported statically elsewhere would load a second time. A failed fetch somewhere
 * in the module's graph names what failed (importFailure.ts).
 */
const nativeImport = new Function("url", "options", "return import(url, options)") as (url: string, options?: ImportCallOptions) => Promise<unknown>;
const importUrl = (url: string, options?: ImportCallOptions): Promise<unknown> =>
  nativeImport(url, options).catch(async (err) => {
    throw await explainImportFailure(err, url);
  });

/**
 * `import(expr)` in served modules (see rewriteMeta): `file:` URLs and paths, as Bun takes them, load from the VFS. The
 * program waits for its modules to load as for its other work (loop.ts); once they run, as they do.
 */
g.__dynamicImport = (from: string, spec: unknown, options?: ImportCallOptions) => whileLoading(traceImport(from, spec, () => dynamicImport(from, spec, options)));
const dynamicImport = (from: string, spec: unknown, options?: ImportCallOptions) => {
  const s = String(spec);
  const builtin = builtinName(s);
  if (builtin !== undefined) return importUrl(`${VFS_ROOT}__node/${builtin}`);
  // What a runtime plugin (Bun.plugin) takes, the page asks it for (plugins.ts).
  const plugged = pluginImportUrl(from, s);
  if (plugged) return plugged.then((url) => importUrl(url, options));
  // A package resolves from the importer's directory (CommonJS the worker runs itself rewrites literal imports to this too).
  const pkg = !/^(file:|\/|\.|[a-z][a-z\d+.-]*:)/i.test(s) && from.startsWith("file:") ? resolve(s, dirname(norm(decodeURIComponent(new URL(from).pathname))), "import", "bun") : null;
  const url = pkg === null && /^(file:|\/|\.)/.test(s) ? new URL(s, from) : undefined;
  const path = pkg ?? (url && decodeURIComponent(url.pathname));
  if (!path) return importUrl(s, options);
  const file = norm(path);
  // Bun 1.5 keeps the query, as node does: `?t=1` and `?t=2` are two instances of the module (the page serves both).
  return importUrl(`${VFS_ROOT}${file.endsWith(".css") ? "__css/" : ""}${file}${url?.search ?? ""}`, options);
};
/** `import.source(expr)` in served modules (see rewriteMeta): the compiled module of a `.wasm` file (moduleServer.ts sourceModule). */
g.__importSource = (from: string, spec: unknown) => {
  const s = String(spec);
  const pkg = !/^(file:|\/|\.|[a-z][a-z\d+.-]*:)/i.test(s) && from.startsWith("file:") ? resolve(s, dirname(norm(decodeURIComponent(new URL(from).pathname))), "import", "bun") : null;
  const path = pkg ?? (/^(file:|\/|\.)/.test(s) && decodeURIComponent(new URL(s, from).pathname));
  if (!path) return Promise.reject(new TypeError(`Cannot import the source of ${JSON.stringify(s)}`));
  return importUrl(`${VFS_ROOT}__source/${norm(path)}`).then((m) => (m as { default: unknown }).default);
};
/** `import.meta.resolve` in served modules (see rewriteMeta), bound to the module's path. */
g.__importMetaResolve = importMetaResolve;
/** A served data file's value (see moduleServer.ts dataModule). */
g.__parseDataFile = parseDataFile;
g.process = process;
// `self` a program can set, as in Bun (a getter and a setter on the global object; the browser's Worker has only the
// getter): a Node-style wasm thread worker does `Object.assign(globalThis, { self: globalThis, ... })`.
let selfValue: unknown = globalThis;
Object.defineProperty(globalThis, "self", { get: () => selfValue, set: (v) => void (selfValue = v), enumerable: true, configurable: true });
// Bun's Worker, on the process kernel (the browser's own can't load the project's files).
g.Worker = WebWorker;
// lol-html (wasm, loaded on first use). A global only, not a `Bun` member, as in Bun.
g.HTMLRewriter = HTMLRewriter;
g.global ??= globalThis;
setProxyCheck(isProxy);
g.Buffer ??= (builtins.buffer as { Buffer: unknown }).Buffer;
installTimers();
installAsyncContext();
// Promise.allKeyed and Promise.allSettledKeyed, which JavaScriptCore has and browsers don't yet.
installPromiseKeyed();
// RegExp.escape, Math.sumPrecise, Map/WeakMap getOrInsert(Computed), Symbol.dispose, where the browser lacks them.
installBuiltins();
hideXhr();
Object.assign(globalThis, compressionStreams); // gzip, deflate-raw and also brotli, zstd

/** One `Bun.serve` (or `http.Server#listen`). A program may start several: devframe adds one on port 0 for its RPC socket. */
interface Instance {
  handler?: Handler;
  routes: Routes;
  websocket: WebSocketHandlers;
  port: number;
  /** Started on port 0: a helper the preview never shows. */
  ephemeral: boolean;
  topics: Map<string, Set<ServerWebSocket>>;
  /** `error`: answers for a handler that threw or rejected. */
  error?: ErrorHandler;
  /** Picks the default error page (Bun's HTML one, or "Something went wrong!") and what a failed request logs. */
  development: boolean;
  /** `maxRequestBodySize`: a larger request body gets a 413 instead of the handler. */
  maxBody: number;
  /** `unix`: the socket path `fetch(url, { unix })` reaches it on; such a server has no port and no preview. */
  unix?: string;
  server: object;
  /** The AsyncLocalStorage context `Bun.serve` was called in: its handlers run in it, as in Bun. */
  context: ReturnType<typeof capture>;
}

const servers: Instance[] = [];
/** Called when a server starts (see the "start" handler: a package's bin starting one late). */
let onServer: (() => void) | undefined;
let nextPort = 40001;
/** What the preview shows: the first server on a fixed port. */
const previewServer = () => servers.find((s) => !s.ephemeral) ?? servers[0];
/**
 * Tells the page which ports the program serves (the status bar shows them). Helpers on port 0 aren't listed, but the
 * page hears of them too, and of its plain net servers: the run's other processes reach them (`remoteFetch`, net.ts).
 */
const postPorts = () =>
  post({
    type: "ports",
    ports: servers.filter((s) => !s.ephemeral).map((s) => s.port),
    helpers: servers.filter((s) => s.ephemeral && !s.unix).map((s) => s.port),
    net: netAddresses(),
  });
netHooks.changed = postPorts;
netHooks.connect = (address, reply) => post({ type: "net-connect", address, reply }, [reply]);
const stopServer = (inst: Instance) => {
  servers.splice(servers.indexOf(inst) >>> 0, 1);
  release(inst);
  postPorts();
};

/** A node:http server's accepted WebSockets carry their `ws` connection as data (see upgradeRequests). */
const nodeSockets: WebSocketHandlers = {
  open: (ws) => (ws.data as NodeSocket).open(ws),
  message: (ws, m) => (ws.data as NodeSocket).message(m),
  close: (ws, code, reason) => (ws.data as NodeSocket).close(code, reason),
};
hooks.listen = (fetch, port) => {
  const inst = listen({ fetch, websocket: nodeSockets, port });
  // The listening `http.Server` holds the program (net.ts), so its `unref()` lets it end.
  release(inst);
  return { port: inst.port, stop: () => servers.includes(inst) && stopServer(inst) };
};

/**
 * Requests the worker made for a page's WebSocket: `server.upgrade(req)` accepts them, once, with the Set-Cookie
 * headers Bun's 101 response would carry.
 */
const upgrades = new WeakMap<Request, (data: unknown, setCookies: string[], headers: [string, string][]) => void>();
/** Requests `server.upgrade` accepted: their handler may return nothing. */
const upgraded = new WeakSet<Request>();

const size = (m: WsPayload) => (typeof m === "string" ? new TextEncoder().encode(m).length : m.byteLength);
const bytesOf = (m: Exclude<WsPayload, string>) =>
  m instanceof ArrayBuffer ? m.slice(0) : (m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength) as ArrayBuffer);

/** What Bun sends for a message: bytes, else the value as a string (a number, an object); nothing is an error. */
const wsPayload = (m: unknown): WsPayload => {
  if (m === null || m === undefined) throw new TypeError("send requires a non-empty message");
  return typeof m === "string" || m instanceof ArrayBuffer || ArrayBuffer.isView(m) ? m : String(m);
};

/** Bun's `ServerWebSocket`, talking to the page's `WebSocket` over a MessagePort (see previewWebSocket in swPage.ts). */
class ServerWebSocket {
  readyState = 1;
  binaryType = "nodebuffer";
  remoteAddress = "127.0.0.1";
  #subs = new Set<string>();
  constructor(
    private port: MessagePort,
    private inst: Instance,
    public data: unknown,
  ) {}
  send(message: WsPayload) {
    message = wsPayload(message);
    if (this.readyState !== 1) return 0;
    const data = typeof message === "string" ? message : bytesOf(message);
    this.port.postMessage({ type: "message", data }, typeof data === "string" ? [] : [data]);
    return size(message);
  }
  sendText(message: string) {
    return this.send(message);
  }
  sendBinary(message: ArrayBuffer | ArrayBufferView) {
    return this.send(message);
  }
  publish(topic: string, message: WsPayload) {
    message = wsPayload(message);
    for (const ws of this.inst.topics.get(topic) ?? []) if (ws !== this) ws.send(message);
    return size(message);
  }
  publishText(topic: string, message: string) {
    return this.publish(topic, message);
  }
  publishBinary(topic: string, message: ArrayBuffer | ArrayBufferView) {
    return this.publish(topic, message);
  }
  subscribe(topic: string) {
    this.#subs.add(topic);
    let set = this.inst.topics.get(topic);
    if (!set) this.inst.topics.set(topic, (set = new Set()));
    set.add(this);
  }
  unsubscribe(topic: string) {
    this.#subs.delete(topic);
    this.inst.topics.get(topic)?.delete(this);
  }
  isSubscribed(topic: string) {
    return this.#subs.has(topic);
  }
  get subscriptions() {
    return [...this.#subs];
  }
  cork<T>(fn: (ws: this) => T) {
    return fn(this);
  }
  ping() {
    return 0;
  }
  pong() {
    return 0;
  }
  getBufferedAmount() {
    return 0;
  }
  #paused = false;
  /** Messages that came while paused, delivered on `resume()`. */
  #held: (string | Uint8Array)[] = [];
  /** Bun 1.5: stops reading from the socket; what the client sends waits until `resume()`. */
  pause() {
    if (this.readyState === 1) this.#paused = true;
  }
  resume() {
    if (!this.#paused) return;
    this.#paused = false;
    // Read on the next turn, as Bun's socket is: not inside the `resume()` call.
    if (this.#held.length) setTimeout(() => this.#drainHeld(), 0);
  }
  get isPaused() {
    return this.readyState === 1 && this.#paused;
  }
  #drainHeld() {
    while (this.#held.length && !this.#paused && this.readyState === 1) this.#deliver(this.#held.shift()!);
  }
  /** A message from the client: to `websocket.message`, or held while paused. */
  received(data: string | Uint8Array) {
    if (this.readyState !== 1) return;
    if (this.#paused || this.#held.length) this.#held.push(data);
    else this.#deliver(data);
  }
  #deliver(data: string | Uint8Array) {
    wsCall(this.inst, this, () => this.inst.websocket.message?.call(undefined, this, data));
  }
  close(code = 1000, reason = "") {
    if (this.readyState !== 1) return;
    this.port.postMessage({ type: "close", code, reason });
    this.closed(code, reason);
  }
  terminate() {
    this.close(1006);
  }
  /** The connection is gone, from either side. */
  closed(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const t of this.#subs) this.inst.topics.get(t)?.delete(this);
    this.#subs.clear();
    this.#held = [];
    this.port.close();
    wsCall(this.inst, this, () => this.inst.websocket.close?.call(undefined, this, code, reason));
  }
}

/**
 * Runs a `websocket` handler as Bun does (`this` is undefined in every one): what it throws goes to
 * `websocket.error(error, ws)` (Bun 1.5), or is an uncaught exception if there is none. What `error` throws is uncaught too.
 */
function wsCall(inst: Instance, ws: ServerWebSocket, run: () => unknown, onThrow?: () => void) {
  try {
    run();
  } catch (err) {
    if (err === EXIT || halted) throw err;
    onThrow?.();
    const onError = inst.websocket.error;
    if (!onError) return uncaught(err, "uncaughtException");
    try {
      onError.call(undefined, err, ws);
    } catch (e) {
      if (e === EXIT || halted) throw e;
      uncaught(e, "uncaughtException");
    }
  }
}

/**
 * The ports the other processes of this run serve (the program and its child processes, as the page last told this
 * one: runner.ts `shareTaken`), so a `Bun.serve` on one of them fails as on a real machine.
 */
let taken = new Set<number>();

/**
 * `Bun.serve`: a server on a port this program or another process of the run already serves isn't started; it throws
 * Bun's EADDRINUSE error, as native Bun does. Port 0 always gets a port of its own.
 */
function listen(opts: ServeOptions): Instance {
  // `idleTimeout` is checked as in Bun, but nothing times out here (the docs say so); `reusePort` changes nothing.
  const idle = opts.idleTimeout;
  if (idle !== undefined && idle !== null) {
    if (typeof idle !== "number" || !Number.isInteger(idle)) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "Bun.serve expects idleTimeout to be an integer");
    if (idle > 255) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "Bun.serve expects idleTimeout to be 255 or less");
  }
  if (opts.unix) {
    if (servers.some((s) => s.unix === opts.unix))
      throw Object.assign(new Error(`EADDRINUSE: address already in use, listen '${opts.unix}'`), { code: "EADDRINUSE", path: opts.unix, syscall: "listen", errno: -48, address: opts.unix });
    return createInstance(opts);
  }
  const port = Number(opts.port ?? env.PORT ?? env.BUN_PORT ?? 3000);
  if (port !== 0 && (taken.has(port) || servers.some((s) => s.port === port)))
    throw Object.assign(new Error(`Failed to start server. Is port ${port} in use?`), { code: "EADDRINUSE", syscall: "listen", errno: -48, port });
  return createInstance(opts);
}

/**
 * What `server.fetch` gives for a `Bun.file` whose file is gone, as Bun's: the Response, whose body fails to read with
 * Bun's ENOENT for the file (a request to the server gets a 404 instead, see dispatch).
 */
function unreadFile(value: unknown): unknown {
  const file = value instanceof Response ? served.get(value)?.blob : undefined;
  if (!(file instanceof BunFile) || vfs.files.has(file.name)) return value;
  const res = value as Response;
  res.body?.cancel().catch(() => {});
  const err = fsError("ENOENT", "open", BunFile.givenPath(file));
  const out = new Response(new ReadableStream({ start: (c) => c.error(err) }), { status: res.status, statusText: res.statusText, headers: res.headers });
  Object.defineProperty(out, "url", { value: res.url, configurable: true });
  // The browser's text() & co. reject a failed stream with its own "Failed to fetch": Bun's error instead.
  for (const m of ["text", "json", "arrayBuffer", "bytes", "blob", "formData"] as const) {
    const read = NativeResponse.prototype[m] as ((this: Response) => Promise<unknown>) | undefined;
    if (!read) continue;
    Object.defineProperty(out, m, {
      value: function (this: Response) {
        return read.call(this).then(
          () => Promise.reject(err),
          () => Promise.reject(err),
        );
      },
      configurable: true,
      writable: true,
    });
  }
  return out;
}

/** `maxRequestBodySize` as Bun takes it: 128 MiB unless a size is given; a negative one is no limit. */
const bodyLimit = (n: unknown) => (typeof n !== "number" || Number.isNaN(n) ? 128 * 1024 * 1024 : n < 0 ? Infinity : Math.floor(n));

type SocketAddress = { address: string; family: "IPv4" | "IPv6"; port: number };
/** Where each request a server answered came from (`server.requestIP`), set by `dispatch`. */
const peers = new WeakMap<Request, SocketAddress>();
/** A client on this machine: `127.0.0.1` reaches Bun's dual-stack socket as an IPv4-mapped address, the rest as `::1`. */
const localPeer = (hostname: string): SocketAddress => ({
  address: hostname === "127.0.0.1" || hostname === "0.0.0.0" ? "::ffff:127.0.0.1" : "::1",
  family: "IPv6",
  port: 49152 + Math.floor(Math.random() * 16384),
});

/**
 * A server without `development`, as in Bun 1.5: a development one only under `bun --hot` or `--watch`, outside
 * `bun test` and with NODE_ENV not production (ServerConfig.rs `default_development`).
 */
const defaultDevelopment = () =>
  !testing && env.NODE_ENV !== "production" && (process.execArgv as string[]).some((a) => /^--(hot|watch)(=|$)/.test(a));

function createInstance(opts: ServeOptions): Instance {
  const requested = Number(opts.port ?? env.PORT ?? env.BUN_PORT ?? 3000);
  // Port 0: the next one no process of the run serves.
  if (requested === 0) while (taken.has(nextPort)) nextPort++;
  const port = requested === 0 ? nextPort++ : requested;
  const hostname = opts.hostname ?? "localhost";
  const inst: Instance = {
    handler: opts.fetch,
    routes: opts.routes ?? {},
    websocket: opts.websocket ?? {},
    port,
    ephemeral: requested === 0,
    topics: new Map(),
    error: opts.error,
    development: opts.development === undefined ? defaultDevelopment() : !!opts.development,
    maxBody: bodyLimit(opts.maxRequestBodySize),
    unix: opts.unix || undefined,
    server: {},
    context: capture(),
  };
  if (inst.unix) inst.ephemeral = true;
  inst.server = {
    port: inst.unix ? undefined : port,
    hostname: inst.unix ? undefined : hostname,
    url: new URL(inst.unix ? `unix://${inst.unix}` : `http://${hostname}:${port}/`),
    /** Bun's for a local client: `localhost` and the preview come over IPv6 loopback; none over a unix socket. */
    requestIP: (req: Request) => peers.get(req) ?? null,
    /** Nothing times out here (see `idleTimeout`). */
    timeout(_req: Request, _seconds: number) {},
    get development() {
      return inst.development;
    },
    /** Swaps handlers in place, as Bun's does; the port and hostname stay. */
    reload(next: ServeOptions) {
      if (next.fetch) inst.handler = next.fetch;
      if (next.routes) inst.routes = next.routes;
      if (next.websocket) inst.websocket = next.websocket;
      if (next.error) inst.error = next.error;
    },
    /**
     * As in Bun, the 101 carries the Set-Cookie headers of `headers`, then those of what a route handler set or deleted
     * in `req.cookies` so far (later changes are lost).
     */
    upgrade(req: Request, o?: { data?: unknown; headers?: HeadersInit }) {
      const accept = upgrades.get(req);
      if (!accept) return false;
      upgrades.delete(req);
      upgraded.add(req);
      const given = o?.headers ? new Headers(o.headers) : undefined;
      const setCookies = [...(given?.getSetCookie() ?? []), ...(requestCookies.get(req)?.toSetCookieHeaders() ?? [])];
      accept(o?.data, setCookies, given ? [...given].filter(([k]) => k !== "set-cookie") : []);
      return true;
    },
    publish(topic: string, message: WsPayload) {
      message = wsPayload(message);
      const subs = inst.topics.get(topic);
      for (const ws of subs ?? []) ws.send(message);
      return subs?.size ? size(message) : 0;
    },
    /**
     * Bun 1.5's `server.fetch(input, init?)`: calls the `fetch` handler directly (not the routes, nor `error`) with
     * a Request for `input`; a path is joined to the server's own origin (`0.0.0.0` without a hostname).
     */
    fetch(input: unknown, init?: { method?: string; headers?: HeadersInit; body?: BodyInit | null }) {
      const handler = inst.handler;
      if (!handler) return Promise.reject(new Error("fetch() requires the server to have a fetch handler"));
      let req: Request;
      try {
        if (input instanceof Request) req = input.clone();
        else if (typeof input === "string" || (typeof input === "object" && input !== null)) {
          const text = String(input);
          if (!text) return Promise.reject(new Error("fetch() URL must not be a blank string."));
          const own = `http://${opts.hostname ?? "0.0.0.0"}:${port}`;
          const url = URL.canParse(text) ? text : own + text;
          req = new Request(URL.canParse(url) ? new URL(url).href.replace(/#.*$/, "") : url, { method: init?.method, headers: init?.headers, body: init?.body });
        } else {
          const kind = input === undefined ? "Undefined" : input === null ? "Null" : typeof input === "number" ? "Number" : typeof input === "boolean" ? "Boolean" : typeof input === "symbol" ? "Symbol" : typeof input === "bigint" ? "BigInt" : "Object";
          return Promise.reject(codeError(TypeError, "ERR_INVALID_ARG_TYPE", `fetch() expects a string, but received ${kind}`));
        }
      } catch (err) {
        return Promise.reject(err);
      }
      let value: unknown;
      try {
        value = runIn<unknown>(inst.context, handler, inst.server, [req, inst.server]);
      } catch (err) {
        return Promise.reject(err);
      }
      if (value instanceof Error) return Promise.reject(value);
      if (value === undefined || value === null) return Promise.reject(new Error("fetch() returned an empty value"));
      if (value instanceof Promise) return value.then(unreadFile);
      if (value instanceof Response) Object.defineProperty(value, "url", { value: req.url, configurable: true });
      return Promise.resolve(unreadFile(value));
    },
    subscriberCount: (topic: string) => inst.topics.get(topic)?.size ?? 0,
    get pendingWebSockets() {
      let n = 0;
      for (const s of inst.topics.values()) n += s.size;
      return n;
    },
    async stop() {
      for (const subs of inst.topics.values()) for (const ws of subs) ws.close(1001);
      stopServer(inst);
    },
    /** A listening server holds the program, as in Bun, until `unref()`. */
    ref() {
      if (servers.includes(inst)) hold(inst);
    },
    unref() {
      release(inst);
    },
  };
  servers.push(inst);
  hold(inst);
  postPorts();
  onServer?.();
  return inst;
}

/**
 * Server-side Responses. `new Response()` drops forbidden header names (Set-Cookie), which a server must send; a
 * standalone `Headers` keeps them, so responses get one built from their init, plus what Response adds itself
 * (a form's boundary). `instanceof Response` still holds for the browser's own responses (`fetch()` results).
 * Content types follow Bun: a string body has none until it is served (then `text/plain;charset=utf-8`, see
 * servedHeaders), bytes are served as `application/octet-stream`, a stream of a body or Blob with the type of that
 * body (streamTypes; `application/octet-stream` if it has none), and `Response.json()` says
 * `application/json;charset=utf-8`.
 */
const NativeResponse = Response;
/** What Bun.serve adds to a response it sends: a default content type, and the body's length where it is known. */
type Served = { type?: string; implicitType?: boolean; length?: number; bodyType?: string; blob?: Blob; ownHeaders?: boolean };
const served = new WeakMap<Response, Served>();
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const hasType = (init?: ResponseInit) => new Headers(init?.headers).has("content-type");
/** Streams whose bytes come from a body or a Blob (`response.body`, `request.body`, `blob.stream()`), as Bun's native ones. */
const bodyStreams = new WeakSet<ReadableStream>();
/** The length of such a stream where its body's is known (a Response's string, bytes or Blob): Bun sends it. */
const streamLengths = new WeakMap<ReadableStream, number>();
/**
 * The content type such a stream carries, as Bun's do: its body's own (a string's `text/plain;charset=utf-8`, a Blob's
 * type; not the headers'). A Response made from the stream without a Content-Type is served with it.
 */
const streamTypes = new WeakMap<ReadableStream, string>();
for (const [proto, key] of [[NativeResponse.prototype, "body"], [Request.prototype, "body"]] as const) {
  const get = Object.getOwnPropertyDescriptor(proto, key)?.get;
  if (get)
    Object.defineProperty(proto, key, {
      get() {
        const s = get.call(this) as ReadableStream | null;
        if (s) bodyStreams.add(s);
        const info = served.get(this as Response);
        if (s && info?.length !== undefined && !(this as Response).bodyUsed) streamLengths.set(s, info.length);
        if (s && info?.bodyType) streamTypes.set(s, info.bodyType);
        return s;
      },
      configurable: true,
      enumerable: true,
    });
}
const blobStream = Blob.prototype.stream;
Blob.prototype.stream = function stream(this: Blob) {
  const s = blobStream.call(this);
  bodyStreams.add(s);
  streamLengths.set(s, blobSize.call(this) as number);
  if (this.type) streamTypes.set(s, this.type);
  return s;
};
const blobSize = Object.getOwnPropertyDescriptor(Blob.prototype, "size")!.get!;
/** The byte length of a body Bun knows before sending it (not a stream's, nor a form's). */
function knownLength(body: BodyInit | null | undefined): number | undefined {
  if (body === null || body === undefined) return 0;
  if (typeof body === "string") return new TextEncoder().encode(body).byteLength;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return body.byteLength;
  // The Blob's own bytes (a Bun.file's are the file when it was made), not a BunFile's live size.
  if (body instanceof Blob) return blobSize.call(body) as number;
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString()).byteLength;
  if (body instanceof ReadableStream) return streamLengths.get(body);
  return undefined;
}
class ServerResponse extends NativeResponse {
  constructor(body?: BodyInit | null, init?: ResponseInit) {
    super(body, init);
    const headers = new Headers(init?.headers);
    for (const [k, v] of super.headers) if (!headers.has(k)) headers.set(k, v);
    // Made with headers of its own: Bun's then has the body's content type among them too (see fileRange).
    const info: Served = { length: knownLength(body), ownHeaders: init?.headers !== undefined };
    // The type a stream of this body carries (bodyStreams): the one Bun gives the body itself, whatever the headers say.
    if (typeof body === "string") info.bodyType = "text/plain;charset=utf-8";
    else if (body instanceof ReadableStream) info.bodyType = streamTypes.get(body);
    else if (body instanceof Blob) {
      info.bodyType = body.type || undefined;
      // A Bun.file's: sent as a 404 if the file is gone by then (see dispatch).
      info.blob = body;
    }
    else if (body instanceof URLSearchParams) info.bodyType = "application/x-www-form-urlencoded;charset=UTF-8";
    // A form's boundary, which only the browser's own header has.
    else if (body instanceof FormData && !hasType(init)) info.bodyType = super.headers.get("content-type") ?? undefined;
    if (!hasType(init)) {
      if (typeof body === "string") {
        headers.delete("content-type");
        info.type = "text/plain;charset=utf-8";
      } else if (body instanceof ReadableStream && streamTypes.has(body)) info.type = streamTypes.get(body);
      else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body) || (body instanceof ReadableStream && bodyStreams.has(body))) info.type = "application/octet-stream";
      // A Blob's type, a form's boundary: Bun sends them, but not for HEAD.
      else if (headers.has("content-type")) info.implicitType = true;
    }
    served.set(this, info);
    Object.defineProperty(this, "headers", { value: headers });
  }
  static [Symbol.hasInstance](x: unknown) {
    return x instanceof NativeResponse;
  }
  static json(data: unknown, init?: ResponseInit) {
    const text = JSON.stringify(data);
    // Bun 1.5: undefined, a function or a symbol (no JSON text) is an error, not an empty body.
    if (text === undefined) throw new TypeError("Value is not JSON serializable");
    const r = new ServerResponse(text, init);
    if (!hasType(init)) r.headers.set("content-type", "application/json;charset=utf-8");
    return r;
  }
  /**
   * Bun's: the Location is the URL as given (a browser's resolves it against the worker's own URL, the playground's),
   * and an init object's status defaults to 200.
   */
  static redirect(url: string | URL, init?: number | ResponseInit) {
    const obj = typeof init === "object" && init !== null;
    const status = typeof init === "number" ? init : obj ? (init.status ?? 200) : 302;
    if (!REDIRECT_STATUS.has(status) && !(status === 200 && obj)) throw new RangeError("Failed to execute 'redirect' on 'Response': Invalid status code");
    const r = new ServerResponse(null, { ...(obj ? init : {}), status });
    r.headers.set("location", String(url));
    return r;
  }
  clone(): Response {
    const c = super.clone();
    const info = served.get(this);
    if (info) served.set(c, info);
    return Object.defineProperty(c, "headers", { value: new Headers(this.headers) });
  }
}
Object.defineProperty(ServerResponse, "name", { value: "Response" });
self.Response = ServerResponse as typeof Response;
self.Request = keepRequestHeaders(Request);

/**
 * Bun's `Headers#toJSON`: a plain object of lower-cased names, values joined with ", " except Set-Cookie (an array).
 * Elysia 2 reads WebSocket upgrade headers with it when `typeof Bun` is defined.
 */
Object.defineProperty(Headers.prototype, "toJSON", {
  value: function toJSON(this: Headers) {
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of this) out[k] = k === "set-cookie" ? this.getSetCookie() : v;
    return out;
  },
  writable: true,
  enumerable: true,
  configurable: true,
});

// For console.log: what Responses/Requests were made with, promise states, URL's inspect.custom (as in Bun).
trackBodies(self);
installWebInspect(self);

/**
 * The headers Bun.serve sends for `res`, then the Set-Cookie headers of the request's `req.cookies` changes: a default
 * content type (none for HEAD, as Bun leaves out what it would derive from the body) and the content length when the
 * body's is known (a stream's isn't), as Bun adds them.
 */
function servedHeaders(res: Response, setCookies: string[], head = false): [string, string][] {
  const info = served.get(res);
  const length = info?.length !== undefined && !(res.status < 200 || res.status === 204 || res.status === 304) ? info.length : undefined;
  const headers = [...res.headers].filter(([k]) => !(k === "content-length" && length !== undefined) && !(k === "content-type" && head && info?.implicitType));
  if (info?.type && !head && !res.headers.has("content-type")) headers.push(["content-type", info.type]);
  if (length !== undefined) headers.push(["content-length", String(length)]);
  for (const c of setCookies) headers.push(["set-cookie", c]);
  return headers;
}

/**
 * A server-side Request; it keeps forbidden header names (Cookie, Origin, Upgrade, Sec-*), see requestHeaders.ts. A
 * request with a body gets the Origin and Content-Length the browser sends with it: it adds them after the service
 * worker, which relays the request without them, and servers rely on both (`@solidjs/web`'s same-origin check, a
 * Node request's body read only when its length or chunking is announced).
 */
function serverRequest(path: string, init: { method?: string; body?: ArrayBuffer | null }, headers: [string, string][]) {
  headers = headers.map(([k, v]) => [k, k === "origin" || k === "referer" ? asPageOrigin(v) : v]);
  if (init.method && init.method !== "GET" && init.method !== "HEAD") {
    const has = (name: string) => headers.some(([k]) => k.toLowerCase() === name);
    const origin = pageOrigin();
    if (origin && !has("origin")) headers.push(["origin", origin]);
    if (!has("content-length") && !has("transfer-encoding")) headers.push(["content-length", String(init.body?.byteLength ?? 0)]);
  }
  return new Request(self.location.origin + path, { ...init, headers });
}

/** The origin a preview page has as the app at its server's URL (`http://localhost:3000`), if a server is up. */
function pageOrigin(): string | undefined {
  const inst = previewServer();
  if (!inst) return;
  const { hostname, port } = inst.server as { hostname: string; port: number };
  return `http://${hostname === "0.0.0.0" || hostname === "::" ? "localhost" : hostname}:${port}`;
}

/**
 * Preview pages are the app at its server's URL (`http://localhost:3000`), so their Origin and Referer say so,
 * not the playground's origin: servers that admit only loopback origins (devframe's RPC socket) accept them on a
 * deployed playground too, as they would locally.
 */
function asPageOrigin(value: string): string {
  const page = pageOrigin();
  const own = self.location.origin;
  if (!page || !value.startsWith(own)) return value;
  const rest = value.slice(own.length);
  // `/__preview` or `/__preview/@<client id>` (preview.ts PREFIX) is where the page sits, not part of its path.
  const prefix = new RegExp(`^${BASE}__preview(?:/@[^/]+)?`).exec(rest)?.[0];
  return page + (prefix ? rest.slice(prefix.length) || "/" : rest);
}

/**
 * A page's WebSocket: a GET with `upgrade: websocket` through the server's handler, which may accept it. With `url`,
 * the program's own WebSocket (loopbackSocket.ts) to that URL: its cookies are its own, not the preview's.
 */
async function openSocket(inst: Instance, port: MessagePort, path: string, headers: [string, string][], url?: string) {
  const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const all: [string, string][] = [...headers, ["upgrade", "websocket"], ["connection", "Upgrade"], ["sec-websocket-version", "13"], ["sec-websocket-key", key]];
  const req = url ? new Request(url.replace(/^ws/, "http"), { headers: all }) : serverRequest(path, {}, all);
  const toJar = (setCookies: string[]) => !url && setCookies.length && post({ type: "cookies", path, setCookies });
  let ws: ServerWebSocket | undefined;
  /** The 101's own headers (`server.upgrade`'s), its Set-Cookie headers first. */
  let upgradeHeaders: [string, string][] = [];
  /** Not upgraded: the response, which the program's own client (`ws`'s 'unexpected-response') can read. */
  let refused: { status?: number; statusText?: string; headers?: [string, string][]; body?: ArrayBuffer } = {};
  upgrades.set(req, (data, setCookies, extra) => {
    ws = new ServerWebSocket(port, inst, data);
    // The page's WebSocket never sees the 101's headers: its cookies go to the preview's cookie jar (runner.ts),
    // before the socket opens, so the page's next request carries them.
    toJar(setCookies);
    upgradeHeaders = [...setCookies.map((c): [string, string] => ["set-cookie", c]), ...extra];
  });
  try {
    const { res, setCookies } = await dispatch(inst, req);
    // Not upgraded: as in Bun, the handler's Response goes back with its Set-Cookie headers, then those of what it
    // set or deleted in `req.cookies`. The page's socket only fails; the cookies go to the jar all the same.
    if (!ws) toJar([...(res instanceof Response ? res.headers.getSetCookie() : []), ...setCookies]);
    if (!ws && res instanceof Response) {
      refused.status = res.status;
      // A body of a known length (not a stream, which might never end) goes along.
      if (url) {
        refused = { status: res.status, statusText: res.statusText, headers: [...servedHeaders(res, setCookies), ["date", new Date().toUTCString()]] };
        if (served.get(res)?.length !== undefined) refused.body = await res.arrayBuffer().catch(() => undefined);
      }
    }
  } catch (err) {
    console.error(err);
  }
  upgrades.delete(req);
  if (!ws) {
    port.postMessage({ type: "close", code: 1006, reason: "", ...refused }, refused.body ? [refused.body] : []);
    return port.close();
  }
  const socket = ws;
  port.onmessage = (e) => {
    const m = e.data;
    if (m.type === "close") {
      if (socket.readyState !== 1) return;
      port.postMessage({ type: "close", code: m.code, reason: m.reason });
      socket.closed(m.code, m.reason);
    } else if (m.type === "message" && socket.readyState === 1) {
      const data = typeof m.data === "string" ? m.data : (builtins.buffer as { Buffer: { from(b: ArrayBuffer): Uint8Array } }).Buffer.from(m.data);
      socket.received(data);
    }
  };
  const protocol = headers.find(([k]) => k === "sec-websocket-protocol")?.[1].split(",")[0].trim();
  // The program's own client gets the 101's headers, as Bun sends them (`ws`'s 'upgrade' event).
  const head: [string, string][] | undefined = url
    ? [
        ...upgradeHeaders,
        ["upgrade", "websocket"],
        ["connection", "Upgrade"],
        ["sec-websocket-accept", new CryptoHasher("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64") as string],
        ...(protocol ? [["sec-websocket-protocol", protocol] as [string, string]] : []),
        ["date", new Date().toUTCString()],
      ]
    : undefined;
  port.postMessage({ type: "open", protocol, headers: head });
  // An `open` that throws drops the connection (1006, `close` runs first), then `error` gets it, as in Bun.
  wsCall(inst, socket, () => inst.websocket.open?.call(undefined, socket), () => socket.close(1006));
}

const isHtmlImport = (v: unknown): v is HtmlImport => typeof v === "object" && v !== null && "__htmlImport" in v;

/** `Bun.serve` route patterns: exact paths, `:param` segments, trailing `*`. */
function matchRoute(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/");
  const u = path.split("/");
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "*") return params;
    if (i >= u.length) return null;
    if (p[i].startsWith(":")) params[p[i].slice(1)] = decodeURIComponent(u[i]);
    else if (p[i] !== u[i]) return null;
  }
  return p.length === u.length ? params : null;
}

/**
 * An HTML import served the way Bun's dev server serves it, minus bundling: local `<script src>` and
 * `<link href>` point at the module server, which transpiles them and resolves their imports.
 */
async function serveHtml(imp: HtmlImport): Promise<Response> {
  const dir = dirname(imp.__htmlImport);
  const html = vfs.readText(imp.__htmlImport) ?? "";
  const out = html.replace(/(<(?:script|link)\b[^>]*?\b(?:src|href)=)(["'])([^"']+)\2/gi, (m, pre: string, q: string, ref: string) =>
    /^(https?:|data:|\/\/|#)/.test(ref) ? m : `${pre}${q}${BASE}__vfs/${norm(ref.startsWith("/") ? ref : `${dir}/${ref}`)}${q}`,
  );
  return new Response(out, { headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Where bundled HTML imports serve their chunks and assets from (Bun's dev server uses the same prefix). */
const ASSET_PREFIX = "/_bun/";
type Asset = { body: string | Uint8Array<ArrayBuffer>; type: string };
type HtmlBundle = { html: string; assets: Map<string, Asset> } | null;
/** Bundles per HTML file; any VFS change drops them all, so the next request bundles again. */
const htmlBundles = new Map<string, Promise<HtmlBundle>>();
/** Served files of the current bundles, by URL path. */
const bundledAssets = new Map<string, Asset>();
vfs.onChange(() => {
  htmlBundles.clear();
  bundledAssets.clear();
});

/**
 * bunfig.toml's `[serve.static] plugins` (in the working directory), loaded: the plugins Bun's dev server and
 * `Bun.serve`'s HTML imports bundle with. Their `setup` runs for each bundle, as `Bun.build`'s plugins' do.
 */
async function staticPlugins(): Promise<unknown[] | undefined> {
  const dir = norm(process.cwd());
  const text = vfs.readText(dir ? `${dir}/bunfig.toml` : "bunfig.toml");
  if (text === undefined) return;
  const list = ((parseData(text, "toml") as { serve?: { static?: { plugins?: unknown } } } | null)?.serve?.static?.plugins ?? []) as unknown;
  const specs = typeof list === "string" ? [list] : Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  const out: unknown[] = [];
  for (const spec of specs) out.push(((await importUrl(`${VFS_ROOT}${resolvePreload(spec)}`)) as { default?: unknown }).default);
  return out;
}

/**
 * Bundles an HTML import with Bun's bundler (browser target, scripts and stylesheets become hashed chunks under
 * ASSET_PREFIX). Null when bundling fails; the errors go to the console.
 */
function bundleHtml(imp: HtmlImport): Promise<HtmlBundle> {
  let p = htmlBundles.get(imp.__htmlImport);
  if (p) return p;
  p = (async (): Promise<HtmlBundle> => {
    const plugins = await BuildPlugins.setup(await staticPlugins(), { entrypoints: [imp.__htmlImport], target: "browser" });
    const res = await bundle(vfs, { cwd: "/", entryPoints: ["/" + norm(imp.__htmlImport)], target: "browser", format: "esm", outdir: "/__bundle", publicPath: ASSET_PREFIX, sourcemap: "inline", minify: false, development: true }, plugins);
    for (const l of res.logs) if (l.level === "error" || l.level === "warning") console[l.level === "error" ? "error" : "warn"](`[bundler] ${formatLog(l)}`);
    const page = res.outputs.find((o) => o.loader === "html");
    await plugins?.end({ success: res.success, outputs: [], logs: [] });
    if (!res.success || !page) return null;
    const assets = new Map<string, Asset>();
    for (const o of res.outputs) {
      if (o === page) continue;
      const rel = o.path.replace(/^\.\//, "");
      assets.set(ASSET_PREFIX + rel, { body: o.contents, type: mimeOf(rel) });
    }
    return { html: page.contents as string, assets };
  })().catch((e) => {
    console.error("[bundler]", e);
    return null;
  });
  htmlBundles.set(imp.__htmlImport, p);
  p.then((b) => {
    // Only while this bundle is still the current one (an edit may have cleared the cache meanwhile).
    if (b && htmlBundles.get(imp.__htmlImport) === p) for (const [k, v] of b.assets) bundledAssets.set(k, v);
  });
  return p;
}

async function serveBundledHtml(imp: HtmlImport): Promise<Response> {
  const b = await bundleHtml(imp);
  if (!b) return serveHtml(imp);
  return new Response(b.html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

/**
 * A preview response goes back as it's produced (SSE, streamed HTML): `head`, then a `chunk` per piece of the body,
 * then `end`, or `error` if the body fails. A `cancel` from the other end (the page went away) cancels the body.
 */
async function sendResponse(port: MessagePort, res: Response, setCookies: string[] = [], head = false) {
  const sendHead = () => port.postMessage({ type: "head", status: res.status, statusText: res.statusText, headers: servedHeaders(res, setCookies, head) });
  if (!res.body) return sendHead(), port.postMessage({ type: "end" });
  const reader = res.body.getReader();
  port.onmessage = (e) => {
    if (e.data?.type === "cancel") reader.cancel().catch(() => {});
  };
  try {
    // As in Bun 1.5, the head goes out once the handler's microtasks have run, before the first chunk if that takes
    // longer; a stream that failed by then gets an error and no head (the service worker drops the connection).
    let { ready, done, pending } = await readyChunks(reader);
    sendHead();
    const send = (value: Uint8Array) => {
      const data = value.slice().buffer;
      port.postMessage({ type: "chunk", data }, [data]);
    };
    ready.forEach(send);
    while (!done) {
      const r = await (pending ?? reader.read());
      pending = undefined;
      if (r.done) done = true;
      else send(r.value);
    }
    port.postMessage({ type: "end" });
  } catch (err) {
    port.postMessage({ type: "error", message: fmt(err) });
  }
  port.onmessage = null;
}

const sendText = (port: MessagePort, status: number, text: string) => sendResponse(port, new Response(text, { status, headers: { "content-type": "text/plain" } }));

/** The `req.cookies` of a request a route handler got, once it has read them. */
const requestCookies = new WeakMap<Request, CookieMap>();

/**
 * A route handler's request (Bun's BunRequest): `params`, and `cookies`, a CookieMap over its Cookie header made on
 * first use. A `fetch` handler's request has neither, as in Bun.
 */
function routeRequest(req: Request, params: Record<string, string>) {
  Object.defineProperties(req, {
    params: { value: params, writable: true, enumerable: true, configurable: true },
    cookies: {
      get() {
        let map = requestCookies.get(req);
        if (!map) requestCookies.set(req, (map = new CookieMap(req.headers.get("cookie") ?? "")));
        return map;
      },
      enumerable: true,
      configurable: true,
    },
  });
  return req;
}

/**
 * Answers `req`, with the Set-Cookie headers for what a route handler set or deleted in `req.cookies` by the time it
 * returned (Bun sends them after the response's own, and leaves the Response object itself alone).
 */
async function dispatch(inst: Instance, req: Request, bodySize?: number): Promise<{ res: Response; setCookies: string[] }> {
  if (!inst.unix && !peers.has(req)) peers.set(req, localPeer(new URL(req.url).hostname));
  let res: unknown;
  // A method Bun's server doesn't know gets its 501. Lower case passes too: Bun's own client sends `patch` as `PATCH`,
  // the browser's fetch as written.
  if (!SERVER_METHODS.has(req.method.toUpperCase()) || (req.method !== req.method.toUpperCase() && req.method !== req.method.toLowerCase()))
    res = new Response(null, { status: 501, headers: { connection: "close" } });
  // A body over `maxRequestBodySize` (its size known: the preview's, a loopback fetch's) never reaches the handler.
  else if (bodySize !== undefined && bodySize > inst.maxBody) res = new Response(null, { status: 413, headers: { connection: "close" } });
  else
    try {
      res = await route(inst, req);
    } catch (err) {
      res = await failed(inst, req, err);
    }
  if (!(res instanceof Response)) res = notAResponse(inst, req, res);
  // Bun 1.5: a Bun.file whose file doesn't exist is a 404 with no body and none of the response's headers.
  const blob = served.get(res as Response)?.blob;
  if (blob instanceof BunFile && !vfs.files.has(blob.name)) {
    (res as Response).body?.cancel().catch(() => {});
    res = new Response(null, { status: 404 });
  } else if (blob instanceof BunFile) {
    const part = fileRange(req, res as Response, blob);
    if (part) {
      (res as Response).body?.cancel().catch(() => {});
      res = part;
    }
  }
  return { res: res as Response, setCookies: requestCookies.get(req)?.toSetCookieHeaders() ?? [] };
}

/** The methods Bun's server takes (http_types/Method.rs); any other gets a 501. */
const SERVER_METHODS = new Set(
  "ACL BIND CHECKOUT CONNECT COPY DELETE GET HEAD LINK LOCK M-SEARCH MERGE MKACTIVITY MKADDRESSBOOK MKCALENDAR MKCOL MOVE NOTIFY OPTIONS PATCH POST PROPFIND PROPPATCH PURGE PUT QUERY REBIND REPORT SEARCH SOURCE SUBSCRIBE TRACE UNBIND UNLINK UNLOCK UNSUBSCRIBE".split(" "),
);

/**
 * A GET or HEAD of a file (a `Bun.file` Response, a file route) with one byte range, as Bun 1.5 answers it: a 206 with
 * that part, or a 416 for a range past the end (with the Response's headers, which have its content type only if it
 * was made with headers). Several ranges,
 * another unit, an end before the start, an If-Range that isn't the response's strong ETag or its Last-Modified, or a
 * Content-Range of the response's own: the whole file (undefined).
 */
function fileRange(req: Request, res: Response, file: Blob): Response | undefined {
  const range = req.headers.get("range");
  if (!range || (req.method !== "GET" && req.method !== "HEAD") || res.status !== 200 || res.headers.has("content-range")) return;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(range);
  if (!m || (!m[1] && !m[2])) return;
  const ifRange = req.headers.get("if-range")?.trim();
  if (ifRange) {
    const etag = res.headers.get("etag")?.trim();
    const modified = Date.parse(res.headers.get("last-modified") ?? "");
    const holds = ifRange.startsWith('"') ? etag === ifRange : !ifRange.startsWith("W/") && !Number.isNaN(modified) && Date.parse(ifRange) === modified;
    if (!holds) return;
  }
  const size = blobSize.call(file) as number;
  let start: number;
  let end = size - 1;
  if (!m[1]) start = Number(m[2]) === 0 ? size : Math.max(0, size - Number(m[2]));
  else {
    start = Number(m[1]);
    if (m[2]) {
      if (Number(m[2]) < start) return;
      end = Math.min(Number(m[2]), end);
    }
  }
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.set("accept-ranges", "bytes");
  if (start >= size) {
    const info = served.get(res);
    if (info?.implicitType && !info.ownHeaders) headers.delete("content-type");
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  return new Response(Blob.prototype.slice.call(file, start, end + 1), { status: 206, headers });
}

/**
 * A handler threw or rejected: Bun's `error` handler answers, as `this` the server. If there is none, it throws, or
 * it returns something other than a Response, the error (its own, if it threw) is logged and Bun's default answers:
 * in development, an HTML error page, after `GET - /path failed`; otherwise "Something went wrong!".
 */
async function failed(inst: Instance, req: Request, err: unknown): Promise<Response> {
  if (err === EXIT || halted) throw err;
  let logged = err;
  if (inst.error)
    try {
      const res = await runIn<unknown>(inst.context, inst.error, inst.server, [err]);
      if (res instanceof Response) return res;
    } catch (e) {
      if (e === EXIT || halted) throw e;
      logged = e;
    }
  if (!inst.development) {
    printError(logged);
    return new Response("Something went wrong!", { status: 500, headers: { "content-type": "text/plain" } });
  }
  post({ type: "console", level: "error", text: `${uncaughtText(logged)}${req.method} - ${new URL(req.url).pathname} failed` });
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return new Response(
    `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n    <title>Internal Server Error</title>\n  </head>\n  <body>\n    <pre>${esc(fmt(logged))}</pre>\n  </body>\n</html>\n`,
    { status: 500, headers: { "content-type": "text/html;charset=utf-8" } },
  );
}

/** A handler returned something other than a Response (and didn't upgrade): Bun logs it, then answers anyway. */
function notAResponse(inst: Instance, req: Request, value: unknown): Response {
  if (upgraded.has(req)) return new Response(null);
  const shown = typeof value === "string" ? JSON.stringify(value) : bunInspect(value);
  post({ type: "console", level: "error", text: `error: Expected a Response object, but received '${shown}'` });
  return inst.development ? new Response("Welcome to Bun! To get started, return a Response object.") : new Response(null, { status: 204 });
}

async function route(inst: Instance, req: Request): Promise<Response> {
  const { routes, handler, server, context } = inst;
  const call = (fn: (...a: any[]) => Response | Promise<Response>, ...args: unknown[]) => runIn<Response | Promise<Response>>(context, fn, undefined, args);
  const path = new URL(req.url).pathname;
  const asset = bundledAssets.get(path);
  if (asset && (req.method === "GET" || req.method === "HEAD")) return new Response(asset.body, { headers: { "content-type": asset.type } });
  for (const [pattern, value] of Object.entries(routes)) {
    const params = matchRoute(pattern, path);
    if (!params) continue;
    if (value instanceof Response || value instanceof Blob) {
      const res = await staticRoute(req, value);
      if (res) return res;
      continue;
    }
    if (isHtmlImport(value)) return serveBundledHtml(value);
    if (typeof value === "function") return call(value, routeRequest(req, params), server);
    // A HEAD to a route with only GET gets GET's response, without its body (as Bun answers it).
    const byMethod = value[req.method] ?? (req.method === "HEAD" ? value.GET : undefined);
    if (byMethod instanceof Response || byMethod instanceof Blob) {
      const res = await staticRoute(req, byMethod);
      if (res) return res;
      continue;
    }
    if (byMethod) return call(byMethod, routeRequest(req, params), server);
  }
  // `this` is the server, as in Bun.
  if (handler) return runIn<Response | Promise<Response>>(context, handler, server, [req, server]);
  return new Response("Not Found", { status: 404 });
}

/** A static route's ETag, as Bun makes it: its bytes' xxHash64 as 16 hex digits, quoted; none without bytes. */
const routeEtags = new WeakMap<Response | Blob, Promise<string | undefined>>();
function etagOf(value: Response | Blob) {
  let p = routeEtags.get(value);
  if (!p) {
    const bytes = value instanceof Response ? value.clone().arrayBuffer() : value.arrayBuffer();
    p = bytes.then((b) => (b.byteLength ? `"${hash.xxHash64(new Uint8Array(b)).toString(16).padStart(16, "0")}"` : undefined));
    routeEtags.set(value, p);
  }
  return p;
}

/**
 * A route whose value is a `Response`, a Blob (with an ETag) or a `Bun.file()` (read when asked, with its
 * Last-Modified; a missing file isn't served: the request goes on to the next route or `fetch`). Any method gets it,
 * and conditional GETs and HEADs get Bun's 304 or 412 (FileRoute.rs `status_for_preconditions`); a file's, a byte
 * range (fileRange). A static Response or Blob ignores Range, as in Bun.
 */
async function staticRoute(req: Request, value: Response | Blob): Promise<Response | undefined> {
  let res: Response;
  let etag: string | undefined;
  let lastModified: number | undefined;
  // A `new Response(Bun.file(...))` is a file route too: its headers, the file's Last-Modified, no ETag.
  const given = value instanceof Response ? served.get(value)?.blob : undefined;
  const file = value instanceof BunFile ? value : given instanceof BunFile ? given : undefined;
  let bytes: Uint8Array<ArrayBuffer> | undefined;
  if (file) {
    if (!vfs.files.has(file.name)) return;
    lastModified = file.lastModified;
    const headers = value instanceof Response ? new Headers(value.headers) : new Headers({ "content-type": file.type });
    if (!headers.has("last-modified")) headers.set("last-modified", new Date(lastModified).toUTCString());
    bytes = (await file.bytes()) as Uint8Array<ArrayBuffer>;
    res = new Response(bytes, { status: value instanceof Response ? value.status : 200, headers });
  } else {
    res = value instanceof Response ? value.clone() : new Response(value, { headers: value.type ? { "content-type": value.type } : {} });
    etag = res.headers.get("etag") ?? (await etagOf(value));
    if (etag && !res.headers.has("etag")) res.headers.set("etag", etag);
  }
  const status = precondition(req, res.status, etag, lastModified);
  if (status === res.status) {
    const part = bytes && fileRange(req, res, new Blob([bytes]));
    if (part) res.body?.cancel().catch(() => {});
    return part || res;
  }
  res.body?.cancel().catch(() => {});
  return new Response(null, { status, headers: servedHeaders(res, []).filter(([k]) => k !== "content-length") });
}

/** An entity tag of an If-Match or If-None-Match list: its opaque tag and whether it is weak (ETag.rs `parse`). */
function entityTag(text: string) {
  let t = text.trim();
  const weak = t.startsWith("W/");
  if (weak) t = t.slice(2).trimStart();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) t = t.slice(1, -1);
  return { tag: t, weak };
}
/** The entity tags of a list: a comma inside quotes is part of its tag. */
const entityTags = (list: string) => (list.match(/(?:[^,"]|"[^"]*"?)+/g) ?? []).map(entityTag);

/** RFC 9110's preconditions as Bun checks them for a static or file route: the status to answer with. */
function precondition(req: Request, status: number, etag: string | undefined, lastModified: number | undefined): number {
  if ((req.method !== "GET" && req.method !== "HEAD") || status !== 200) return status;
  const header = (name: string) => req.headers.get(name) || undefined;
  const date = (name: string) => {
    const t = Date.parse(header(name) ?? "");
    return Number.isNaN(t) ? undefined : t;
  };
  const seconds = (ms: number) => Math.floor(ms / 1000);
  const ifMatch = header("if-match");
  if (ifMatch !== undefined) {
    const ours = etag === undefined ? undefined : entityTag(etag);
    const holds = ifMatch.trim() === "*" || (!!ours && !ours.weak && entityTags(ifMatch).some((t) => !t.weak && t.tag === ours.tag));
    if (!holds) return 412;
  } else {
    const since = date("if-unmodified-since");
    if (since !== undefined && lastModified !== undefined && seconds(lastModified) > seconds(since)) return 412;
  }
  const ifNoneMatch = header("if-none-match");
  if (ifNoneMatch !== undefined) {
    const star = ifNoneMatch.trim() === "*";
    if (star || (etag !== undefined && entityTags(ifNoneMatch).some((t) => t.tag === entityTag(etag).tag))) return 304;
  } else {
    const since = date("if-modified-since");
    if (since !== undefined && lastModified !== undefined && seconds(lastModified) <= seconds(since)) return 304;
  }
  return status;
}
const fmt = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v instanceof Error) return v.stack ?? String(v);
  try {
    return JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    return String(v);
  }
};

// A served module's URL in a stack frame reads as its project path, and its line and column the file's, as in Bun.
installConsole(
  (level, text, partial) => post({ type: "console", level, text, ...(partial && { partial: true }) }),
  frameMapper(() => new URL(VFS_ROOT, location.href).href),
  previewSource((path) => vfs.readText(path)),
);
// Bun's console is an AsyncIterable of stdin's lines.
Object.defineProperty(console, Symbol.asyncIterator, { value: consoleLines, configurable: true, writable: true });
// error.stack itself, as Bun's reads (V8 only).
installStackTraces(() => new URL(VFS_ROOT, location.href).href, (path) => vfs.readText(path));
// Instrumented modules served to a process that isn't the debug run (a child process during one) find a __dbg too.
installNoopDebugger();

/** How Bun reports an uncaught error or rejection: its error printer for errors, `error: value` and the value otherwise. */
function uncaughtText(v: unknown): string {
  if (v instanceof Error || (Error as { isError?: (v: unknown) => boolean }).isError?.(v)) return formatValues([v], "error");
  const primitive = v === null || (typeof v !== "object" && typeof v !== "function");
  let head = "error";
  if (primitive)
    try {
      head = `error: ${String(v)}`;
    } catch {}
  return `${head}\n${formatValues([v], "error")}\n`;
}

const PLATFORMS: Record<string, string> = { linux: "Linux", darwin: "macOS", win32: "Windows" };
const versionLine = () => `Bun v${(g.Bun as { version: string }).version} (${PLATFORMS[process.platform] ?? process.platform} ${process.arch})`;
/** An uncaught error as Bun prints it when it isn't ending the program (`bun test`): the error, then Bun's version line. */
const reportUncaught = (v: unknown) => post({ type: "console", level: "error", text: `${uncaughtText(v)}\n${versionLine()}` });

/** True while `bun test` runs: an uncaught error fails the test running now (or is reported), and the run goes on. */
let testing = false;
/** The `exit` listeners ran; the worker is waiting to be terminated. */
let exitEmitted = false;
let halted = false;

const printError = (err: unknown) => post({ type: "console", level: "error", text: uncaughtText(err).replace(/\n$/, "") });

/** Runs the `exit` listeners, once, with `code` (as `process.exitCode` too, unless `setCode` is false). */
function emitExit(code: number, setCode = true) {
  if (exitEmitted) return;
  exitEmitted = true;
  if (setCode) process.exitCode = code;
  try {
    process.emit("exit", code);
  } catch (err) {
    printError(err);
  }
}

/** `process.exit(code)`: the `exit` listeners, then the end of the program. */
function exit(code: number): never {
  emitExit(code);
  return halt(code);
}

/**
 * Ends the program: open databases are written back and the page terminates the worker (runner.ts). Nothing runs
 * after it, as nothing runs after Bun's `process.exit`: the worker blocks until then.
 */
function halt(code: number, signal?: string): never {
  if (!halted) {
    halted = true;
    try {
      flushDatabases();
      flushSql();
    } catch (err) {
      post({ type: "console", level: "error", text: fmt(err) });
    }
    threadEnd();
    post({ type: "exit", code, signal });
  }
  if (typeof SharedArrayBuffer === "function") for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  // Without shared memory (a page that isn't cross-origin isolated): no further task runs, and the throw ends this one.
  selfClose();
  throw EXIT;
}
/**
 * `bun test` as a child process (processes.ts launchOf): the test files under `cwd` (or the ones `filters` name: a path,
 * or part of one), run as the console's `bun test` runs them, with the report as Bun writes it to a pipe: the version
 * line on stdout, the rest on stderr, without colors. It exits with 1 when a test failed.
 */
async function runChildTests(filters: string[], flags: string[], cwd: string) {
  const enc = new TextEncoder();
  const write = (fd: 1 | 2, text: string) => {
    const data = enc.encode(text);
    post({ type: "stdio", fd, data }, [data.buffer]);
  };
  // The flags as the console's `bun test` takes them (processes.ts passes on a command line it rejects, for this).
  const split = splitTestArgs([...flags, ...filters]);
  let options: TestOptions;
  try {
    if (split.error !== undefined) throw new Error(split.error.replace(/^error: /, ""));
    ({ filters, flags } = split);
    options = testOptions(flags);
  } catch (err) {
    write(2, `error: ${err instanceof Error ? err.message : String(err)}\n`);
    return exit(1);
  }
  const GLYPHS: Record<string, string> = { "✓": "(pass)", "✗": "(fail)", "»": "(skip)", "✎": "(todo)" };
  // eslint-disable-next-line no-control-regex
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/^([✓✗»✎]) (.*?)( \[todo\])?$/gm, (_, g: string, rest: string) => `${GLYPHS[g]} ${rest}`);
  setReport({
    log: (text) => write(/^bun test v/.test(text) ? 1 : 2, `${plain(text)}\n`),
    error: (text) => write(2, `${plain(text)}\n`),
  });
  const root = cwd.replace(/^\/+|\/+$/g, "");
  const project = (p: string) => (p.startsWith("/") ? p : `${cwd}/${p}`).split("/").reduce<string[]>((out, s) => (s === ".." ? out.slice(0, -1) : s && s !== "." ? [...out, s] : out), []).join("/");
  const all = [...vfs.files.keys()].filter((f) => (!root || f.startsWith(`${root}/`)) && isTestFile(f));
  const files = new Set<string>();
  for (const f of filters) {
    const exact = project(f);
    if (/^\.{0,2}\//.test(f) && vfs.files.has(exact)) files.add(exact);
    else for (const t of all) if (t.includes(f)) files.add(t);
  }
  if (!filters.length) for (const t of all) files.add(t);
  if (!files.size) {
    write(2, `error: No tests found${filters.length ? ` matching ${filters.join(", ")}` : ""}!\n`);
    return exit(1);
  }
  // `--coverage` (bunfig.toml's too): the page serves the project's files with counters while this process runs
  // (runner.ts spawn); the table goes to stderr.
  let finish: (() => boolean) | undefined;
  try {
    finish = await testCoverage(flags, (table) => write(2, `${plain(table)}\n`));
  } catch (err) {
    write(2, `error: ${err instanceof Error ? err.message : String(err)}\n`);
    return exit(1);
  }
  testing = true;
  const { failed, coverageFailed } = await runTestFiles([...files].sort(), (f) => importUrl(`${VFS_ROOT}${f}`), (g.Bun as { version: string }).version, {
    ...options,
    preload: () => bunfigPreloads(true),
    globals: bunfigTestGlobals,
    bunfigEnvironment: bunfigTestEnvironment,
    coverage: finish,
    // Named as Bun does for a child: relative to its working directory.
    label: (f) => (root && f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f),
  }).catch((err) => (write(2, `${fmt(err)}\n`), { failed: 1, coverageFailed: undefined }));
  testing = false;
  exit(failed || coverageFailed ? 1 : 0);
}

/** What `halt` throws where it can't block; the error handlers ignore it. */
const EXIT = Symbol("exit");

/**
 * An uncaught error or unhandled rejection. `process.on("uncaughtException")`/`("unhandledRejection")` listeners get
 * it, with `detail` (the origin, or the rejected promise), if there are any; one that throws ends the program with
 * code 7, as in Bun. Otherwise it ends the program with code 1, printed as Bun prints it: the error, what `exit`
 * listeners print, a blank line and Bun's version line.
 */
function uncaught(v: unknown, kind: "uncaughtException" | "unhandledRejection", detail: unknown = kind) {
  if (v === EXIT || halted) return;
  if (testing) return void (failRunning(v) || reportUncaught(v));
  if (process.listenerCount(kind) > 0) {
    try {
      process.emit(kind, v, detail);
      return;
    } catch (err) {
      if (err === EXIT) return;
      printError(err);
      exit(7);
    }
  }
  // In a thread it is the Worker's "error" event instead, not printed.
  if (threadError(v)) {
    emitExit(1);
    halt(1);
  }
  printError(v);
  // Bun's `exit` listeners get 1 for an uncaught error, but `process.exitCode` (0 when unset) for a rejection.
  if (kind === "unhandledRejection") emitExit(Number(process.exitCode ?? 0) | 0, false);
  else emitExit(1);
  post({ type: "console", level: "error", text: `\n${versionLine()}` });
  halt(1);
}

/**
 * The program ran out of work (loop.ts): `beforeExit` listeners run with `process.exitCode`, and the program goes on if
 * they started something (it comes back here once that's done). Otherwise it ends as with `process.exit()`.
 */
function drained() {
  if (halted) return;
  if (entryPending) return void quiet(end);
  end();
}

/**
 * The browser's async work holds the program (browserWork.ts), but work it doesn't know of could still be under way, and
 * ending a program that would have gone on is worse than waiting. So one whose entry waits at a top-level await counts
 * as stuck only after UNSETTLED_AFTER more in which nothing held it, nothing started (the generation stayed), no module
 * moved on and no task kept the thread busy (each QUIET_TICK came on time). Anything else starts it over; a hold
 * schedules the next check itself when it lets go (loop.ts).
 */
function quiet(then: () => void) {
  const seen = currentGeneration();
  const until = performance.now() + UNSETTLED_AFTER;
  const tick = (due: number) =>
    quietTimeout(() => {
      if (halted || !entryPending || !unheld()) return;
      const now = performance.now();
      if (currentGeneration() !== seen || now - due > QUIET_LATE) return quiet(then);
      if (now >= until) return then();
      tick(now + QUIET_TICK);
    }, QUIET_TICK);
  tick(performance.now() + QUIET_TICK);
}
const UNSETTLED_AFTER = 1000;
const QUIET_TICK = 50;
/** A tick this late means a task ran meanwhile. */
const QUIET_LATE = 40;

/** `drained`, once the program is out of work. */
function end() {
  const before = currentGeneration();
  try {
    process.emit("beforeExit", Number(process.exitCode ?? 0) | 0);
  } catch (err) {
    uncaught(err, "uncaughtException");
  }
  if (halted || currentGeneration() !== before) return;
  if (!entryPending) return exit(Number(process.exitCode ?? 0) | 0);
  // A listener can have settled what the entry waits for: it goes on once the microtasks have run (and then ends here
  // again, or as usual). Otherwise it never settles, and nothing is left that could settle it: as in Bun 1.5 (and
  // Node), the warning (none in a thread, or with --no-warnings) and code 13, unless the program chose another code.
  quietTimeout(() => {
    if (halted || !entryPending || currentGeneration() !== before || !unheld()) return;
    const code = Number(process.exitCode ?? 0) | 0;
    if (code === 0 && !inThread && !(process.execArgv as string[]).includes("--no-warnings")) process.stderr.write(unsettledReport(new URL(VFS_ROOT, location.href).href, (g.Bun as { main: string }).main, (path) => vfs.readText(path)));
    exit(code || 13);
  }, 0);
}

/**
 * The entry (with its preloads) hasn't settled yet. From the first top-level `await` of one of its modules on, the
 * program can run out of work before it does (`drained`). Not under `bun --watch` or `--hot`, which keep waiting.
 */
let entryPending = false;
let inThread = false;
let watchedEarly = false;
installTopLevelAwait(
  () => {
    if (!entryPending || watchedEarly || testing || (process.execArgv as string[]).some((a) => /^--(hot|watch)(=|$)/.test(a))) return;
    watchedEarly = true;
    whenIdle(drained);
  },
  () => new URL(VFS_ROOT, location.href).href,
);


/**
 * `Bun.file`: a Blob over a project file. Reads go to the VFS each time, as Bun's are lazy; the Blob's own bytes
 * are the file when it was created, which is what `new Response(file)` and other native consumers send.
 */
class BunFile extends Blob {
  readonly name: string;
  /** Its path, for Bun.$ (`> ${Bun.file("out.txt")}` writes the file). */
  get [FILE_PATH]() {
    return "/" + this.name;
  }
  readonly #start: number;
  readonly #end: number | undefined;
  /** The path as given, which Bun's errors name. */
  readonly #given: string;
  /** The path as given (a `file:` URL's path), which Bun names the file by in a FormData. */
  static givenPath(f: BunFile) {
    return f.#given;
  }
  constructor(path: string, type?: string, start = 0, end?: number) {
    const name = norm(nodePath.resolve(path));
    const data = vfs.readBytes(name);
    super(data ? [data.slice(start, end)] : [], { type: type ?? (mimeOf(name) || "application/octet-stream") });
    this.name = name;
    this.#start = start;
    this.#end = end;
    this.#given = path;
  }
  get size() {
    const d = vfs.readBytes(this.name);
    return d ? Math.max(0, Math.min(this.#end ?? d.length, d.length) - this.#start) : 0;
  }
  get lastModified() {
    return vfs.mtimes.get(this.name) ?? Date.now();
  }
  // Bun's reads settle a tick later (exists() before it returns): their promises show their state in console.log.
  exists() {
    return fulfilled(vfs.files.has(this.name));
  }
  #read() {
    const d = vfs.readBytes(this.name);
    if (d === undefined) throw asyncError(fsError("ENOENT", "open", this.#given));
    return d.slice(this.#start, this.#end);
  }
  bytes() {
    return tracked((async () => this.#read())());
  }
  arrayBuffer() {
    return tracked((async () => this.#read().buffer as ArrayBuffer)());
  }
  text() {
    return tracked((async () => new TextDecoder().decode(this.#read()))());
  }
  json() {
    return tracked((async () => JSON.parse(new TextDecoder().decode(this.#read())))());
  }
  stream() {
    try {
      return new Blob([this.#read()]).stream();
    } catch (err) {
      return new ReadableStream<Uint8Array<ArrayBuffer>>({ start: (c) => c.error(err) });
    }
  }
  slice(start?: number | string, end?: number | string, type?: string): BunFile {
    if (typeof start === "string") [start, type] = [undefined, start];
    if (typeof end === "string") [end, type] = [undefined, end];
    const size = this.size;
    const at = (i: number | undefined, dflt: number) => (i === undefined ? dflt : i < 0 ? Math.max(size + i, 0) : Math.min(i, size));
    const from = at(start, 0);
    const to = Math.max(at(end, size), from);
    // A file's slice keeps its type, as in Bun (a plain Blob's doesn't).
    return new BunFile("/" + this.name, type ?? this.type, this.#start + from, this.#start + to);
  }
  write(data: unknown) {
    return tracked(writeFile(this, data));
  }
  delete() {
    return tracked((async () => (builtins.fs as { rmSync(p: string): void }).rmSync("/" + this.name))());
  }
  async unlink() {
    return this.delete();
  }
  /** `FileSink`: buffers writes and saves them on `flush`/`end`, replacing the file. */
  writer() {
    // Bun.stdout and Bun.stderr: onto the console, flushed as Bun does (fileSink.ts).
    if (this === stdout || this === stderr) return new FileSink((b) => void (this === stdout ? process.stdout : process.stderr).write(b));
    const parts: Uint8Array[] = [];
    let written = 0;
    const flush = async () => {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let o = 0;
      for (const p of parts) all.set(p, (o += p.byteLength) - p.byteLength);
      await writeFile(this, all);
      return all.byteLength;
    };
    return {
      write(chunk: string | ArrayBuffer | ArrayBufferView) {
        const b = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice();
        parts.push(b);
        written += b.byteLength;
        return b.byteLength;
      },
      flush,
      end: flush,
      ref() {},
      unref() {},
      start() {},
      get written() {
        return written;
      },
    };
  }
}

// A Bun.file in a FormData is a File named by its path, as in Bun (a browser names a Blob "blob").
for (const key of ["append", "set"] as const) {
  const method = FormData.prototype[key] as (this: FormData, name: string, value: string | Blob, filename?: string) => void;
  FormData.prototype[key] = function (this: FormData, name: string, value: string | Blob, filename?: string) {
    if (filename === undefined && value instanceof BunFile) filename = BunFile.givenPath(value);
    // Two arguments for a string: a third, even undefined, makes it the Blob overload.
    return arguments.length < 3 && filename === undefined ? method.call(this, name, value) : method.call(this, name, value, filename);
  } as never;
}

/**
 * A file part's type in a parsed multipart body, as Bun gives it: from its file name's extension (Bun's table), not
 * from the part's Content-Type (`a.txt` is `text/plain;charset=utf-8`); "" when there is none.
 */
const partType = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot > name.lastIndexOf("/") ? (MIME[name.slice(dot + 1).toLowerCase()] ?? "") : "";
};
for (const proto of [NativeResponse.prototype, Request.prototype]) {
  const parse = proto.formData as (this: Body) => Promise<FormData>;
  proto.formData = async function formData(this: Body) {
    const parsed = await parse.call(this);
    const out = new FormData();
    for (const [k, v] of parsed) out.append(k, typeof v === "string" ? v : new File([v], v.name, { type: partType(v.name), lastModified: v.lastModified }));
    return out;
  };
}

/** `Bun.S3Client`, `Bun.s3` and `s3://` URLs (s3.ts), on the worker's env and its (tracked) fetch. */
const s3 = createS3({ env: () => env, fetch: () => globalThis.fetch, track: tracked });
type S3File = InstanceType<typeof s3.S3File>;

/** `Bun.stdout`/`Bun.stderr`: write targets that go to the console pane. */
const stdout = new BunFile("/dev/stdout");
const stderr = new BunFile("/dev/stderr");

/** What `Bun.write` writes without reading first: a string, or the bytes of a buffer or view (else undefined). */
function directData(data: unknown): string | Uint8Array | undefined {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}

async function writeFile(dest: string | URL | BunFile, data: unknown): Promise<number> {
  let out = directData(data);
  if (out === undefined) {
    const archiveBytes = archive.archiveBytes(data);
    if (archiveBytes) out = await archiveBytes;
    else if (data instanceof BunFile) out = await data.bytes();
    else if (data instanceof Blob || data instanceof Response) out = new Uint8Array(await data.arrayBuffer());
    else out = String(data);
  }
  return writeOut(dest, out);
}

function writeOut(dest: string | URL | BunFile, out: string | Uint8Array): number {
  const size = typeof out === "string" ? new TextEncoder().encode(out).length : out.byteLength;
  if (dest === stdout || dest === stderr) {
    (dest === stdout ? process.stdout : process.stderr).write(out);
    return size;
  }
  const path = dest instanceof BunFile ? dest.name : dest instanceof URL ? decodeURIComponent(dest.pathname) : dest;
  const file = "/" + norm(nodePath.resolve(path));
  const fs = builtins.fs as { mkdirSync(p: string, o: object): void; writeFileSync(p: string, d: string | Uint8Array): void };
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  fs.writeFileSync(file, out);
  return size;
}

type BuildArtifact = Blob & { path: string; kind: "entry-point" | "chunk" | "asset" | "sourcemap"; loader: string; hash: string | null; sourcemap: BuildArtifact | null };
/** Bun's Blobs have `json()` and `bytes()`; the browser's may not. */
class ArtifactBlob extends Blob {
  async json() {
    return JSON.parse(await this.text());
  }
  async bytes() {
    return new Uint8Array(await this.arrayBuffer());
  }
}
type BuildOptions = {
  entrypoints: string[];
  outdir?: string;
  target?: "browser" | "bun" | "node";
  format?: "esm" | "cjs" | "iife";
  minify?: boolean | { whitespace?: boolean; syntax?: boolean; identifiers?: boolean };
  splitting?: boolean;
  sourcemap?: boolean | "none" | "inline" | "external" | "linked";
  naming?: string | { entry?: string; chunk?: string; asset?: string };
  publicPath?: string;
  external?: string[];
  define?: Record<string, string>;
  conditions?: string[] | string;
  banner?: string;
  footer?: string;
  /** File extension (with the dot) to loader: `{ ".txt": "text" }`. */
  loader?: Record<string, string>;
  /** `true`/`"inline"` inlines every variable, `"PUBLIC_*"` those with the prefix, `false`/`"disable"` none. */
  env?: boolean | number | null | "inline" | "disable" | `${string}*`;
  packages?: "bundle" | "external";
  drop?: string[];
  root?: string;
  plugins?: unknown[];
  throw?: boolean;
  /** A development build (NODE_ENV, the JSX dev runtime, the `development` condition); unset is production (Bun 1.5). */
  development?: boolean;
  emitDCEAnnotations?: boolean;
  ignoreDCEAnnotations?: boolean;
  splitRequire?: boolean;
  modulePreload?: boolean;
  inputSourcemaps?: boolean;
  lineLimit?: number;
  legalComments?: "none" | "inline" | "eof" | "linked" | "external";
  dropLabels?: string[];
  features?: string[];
  cssTarget?: string | string[];
  jsx?: { runtime?: string; factory?: string; fragment?: string; importSource?: string; development?: boolean; sideEffects?: boolean };
  tsconfig?: string;
  tsconfigRaw?: string | object;
  dts?: boolean;
  check?: boolean | { runExternalCode?: boolean };
};

/**
 * Bun 1.5's newer `Bun.build` options as the bundler takes them, checked with `Config::from_js`'s messages (JSBundler.rs).
 * `dts` needs declaration output from Bun's type checker, which crates/check-wasm doesn't give: it throws, as `Bun.build`
 * in an executable built without the checker does, instead of building without declarations. `check` is `buildCheck`.
 */
function buildOptions(o: BuildOptions): Partial<BundleConfig> {
  const invalid = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", message);
  if (o.dts) throw invalid("dts: the playground's Bun.build can't write declaration files. Run `bun check` (or `bun --check <file>`) in the console to type check");
  const loose = (v: unknown) => (v === undefined || v === null ? undefined : !!v);
  const strings = (name: "dropLabels" | "features") => {
    const v = o[name];
    if (v === undefined || v === null) return undefined;
    if (!Array.isArray(v)) throw invalid(`${name} must be an array`);
    return v.map(String);
  };
  let lineLimit: number | undefined;
  if (o.lineLimit !== undefined && o.lineLimit !== null) {
    const n = o.lineLimit as unknown;
    if (typeof n !== "number") throw invalid(`The "lineLimit" property must be of type number. Received ${typeof n}`);
    if (!Number.isInteger(n)) throw invalid('The "lineLimit" property must be of type integer. Received number');
    if (n < 0 || n > 4294967295) throw codeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "lineLimit" is out of range. It must be >= 0 and <= 4294967295. Received ${n}`);
    lineLimit = n;
  }
  const legal = o.legalComments as unknown;
  if (legal !== undefined && legal !== null) {
    if (typeof legal !== "string") throw invalid("legalComments must be a string");
    if (!["none", "inline", "eof", "linked", "external"].includes(legal)) throw invalid('legalComments must be one of "none", "inline", "eof", "linked", "external"');
  }
  let cssTarget: string[] | undefined;
  if (o.cssTarget !== undefined) {
    const list = Array.isArray(o.cssTarget) ? o.cssTarget : [o.cssTarget];
    if (Array.isArray(o.cssTarget) && list.length === 0) throw invalid("Expected cssTarget to have at least one target");
    if (list.some((t) => typeof t !== "string")) throw invalid("Expected cssTarget to be a string or an array of strings");
    cssTarget = list;
  }
  let jsx: BundleConfig["jsx"];
  if (o.jsx) {
    if (typeof o.jsx !== "object") throw invalid("jsx must be an object");
    const j = o.jsx;
    const text = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
    const runtime = text(j.runtime);
    const name = runtime?.toLowerCase();
    jsx = {
      runtime:
        name === undefined ? undefined : name === "classic" || name === "react" ? "classic" : name === "automatic" || name === "react-jsx" || name === "react-jsxdev" ? "automatic" : name === "preserve" ? "preserve" : undefined,
      factory: text(j.factory),
      fragment: text(j.fragment),
      importSource: text(j.importSource),
      development: loose(j.development),
      sideEffects: loose(j.sideEffects),
    };
    if (runtime !== undefined && !jsx.runtime)
      throw invalid(`Invalid jsx.runtime: '${runtime}'. Must be one of: 'classic', 'automatic', 'preserve', 'react', 'react-jsx', or 'react-jsxdev'`);
  }
  let tsconfigRaw: string | undefined;
  if (o.tsconfigRaw) {
    if (o.tsconfig !== undefined) throw invalid("Cannot use both tsconfigRaw and tsconfig");
    const raw = o.tsconfigRaw;
    if (typeof raw === "string") tsconfigRaw = raw;
    else if (typeof raw === "object" && !Array.isArray(raw)) tsconfigRaw = JSON.stringify(raw);
    else throw invalid("tsconfigRaw must be a string or an object");
  }
  return {
    ignoreDCEAnnotations: loose(o.ignoreDCEAnnotations),
    splitRequire: loose(o.splitRequire),
    modulePreload: loose(o.modulePreload),
    inputSourcemaps: loose(o.inputSourcemaps),
    lineLimit,
    legalComments: legal as BundleConfig["legalComments"],
    dropLabels: strings("dropLabels"),
    features: strings("features"),
    cssTarget,
    jsx,
    tsconfigRaw,
    tsconfig: o.tsconfig === undefined ? undefined : "/" + norm(nodePath.resolve(String(o.tsconfig))),
  };
}

// `level` as Bun's (`bun_ast::Kind::string`): a warning is "warn".
const buildLog = (l: BundleLog) =>
  Object.assign(new Error(l.message), { name: "BuildMessage", level: l.level === "warning" ? "warn" : l.level, message: l.message, position: l.file ? { file: l.file, line: l.line, column: l.column } : null });
/** What plugin hooks returned in `errors` / `warnings`, as `Bun.build`'s logs (bundler_plugin.rs `to_build_messages`). */
const pluginLogs = (messages: PluginMessage[]) =>
  messages.map((m) =>
    buildLog({ level: m.error ? "error" : "warning", message: m.text, ...(m.location?.file !== undefined && { file: m.location.file, line: m.location.line ?? 0, column: (m.location.column ?? 0) + 1 }) }),
  );
const formatLog = (l: BundleLog) => `${l.level}: ${l.message}${l.file ? `\n    at ${l.file}:${l.line}:${l.column}` : ""}`;

/** `Bun.build`'s `env` as the bundler takes it, with the worker's `process.env` as the variables it reads. */
function buildEnv(e: BuildOptions["env"]): Pick<BundleConfig, "env" | "envVars"> {
  if (e === undefined || e === null || e === false || e === 0 || e === "disable") return {};
  if (e === true || e === 1 || e === "inline") return { env: "inline", envVars: env };
  if (typeof e === "string" && e.includes("*")) return { env: e, envVars: env };
  throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", "env must be 'inline', 'disable', or a string with a '*' character");
}

/**
 * `Bun.build`'s naming as `JSBundler.Config` reads it: chunks are `chunk-[hash]` (the CLI's, the bundler's default
 * here, are `[name]-[hash]`) and given templates get a leading `./` (it goes into the outputs' hashes).
 */
function buildNaming(naming: BuildOptions["naming"]): BundleConfig["naming"] {
  const dot = (t: string | undefined) => (t === undefined || t.startsWith("./") ? t : `./${t}`);
  const n = typeof naming === "string" ? { entry: naming } : (naming ?? {});
  return { entry: dot(n.entry), chunk: dot(n.chunk) ?? "./chunk-[hash].[ext]", asset: dot(n.asset) };
}

/**
 * `Bun.build` through Bun's own bundler (compiled to wasm, see bundler.ts). Outputs are Blobs in memory; with
 * `outdir` they are also written to the VFS through `write`, so the page sees them. Failures throw an
 * AggregateError of the logs, as in Bun, unless `throw: false`.
 */
async function build(opts: BuildOptions) {
  // As Bun's `Config::from_js`: the plugins' `setup` runs first and may change the options it reads after.
  const plugins = await BuildPlugins.setup(opts.plugins, opts as Record<string, unknown>, pluginLogs);
  let newer: Partial<BundleConfig>;
  try {
    for (const ext of Object.keys(opts.loader ?? {}))
      if (ext.length < 2 || !ext.startsWith(".")) throw new TypeError("loader property names must be file extensions, such as '.txt'");
    newer = buildOptions(opts);
  } catch (e) {
    // A build that fails before it starts still disposes its plugins (bundler_plugin.rs `dispose`).
    plugins?.dispose();
    throw e;
  }
  const entryPoints = (opts.entrypoints ?? []).map((e) => "/" + norm(nodePath.resolve(e.startsWith("file:") ? new URL(e).pathname : e)));
  const sm = opts.sourcemap;
  const config: BundleConfig = {
    cwd: "/",
    entryPoints,
    target: opts.target,
    format: opts.format,
    minify: opts.minify,
    splitting: opts.splitting,
    external: opts.external,
    define: opts.define,
    conditions: typeof opts.conditions === "string" ? [opts.conditions] : opts.conditions,
    sourcemap: sm === true ? "linked" : sm === false ? "none" : sm,
    naming: buildNaming(opts.naming),
    publicPath: opts.publicPath,
    banner: opts.banner,
    footer: opts.footer,
    loader: opts.loader,
    packages: opts.packages,
    drop: opts.drop,
    rootDir: opts.root === undefined ? undefined : "/" + norm(nodePath.resolve(opts.root)),
    ...buildEnv(opts.env),
    development: opts.development === undefined ? undefined : !!opts.development,
    emitDCEAnnotations: opts.emitDCEAnnotations === undefined ? undefined : !!opts.emitDCEAnnotations,
    ...newer,
  };
  const outdir = opts.outdir ? "/" + norm(nodePath.resolve(opts.outdir)) : undefined;
  if (outdir) config.outdir = outdir;
  const res = await bundle(vfs, config, plugins);
  if (res.invalid !== undefined) {
    plugins?.dispose();
    throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", res.invalid);
  }
  const logs = res.logs.map(buildLog);
  if (res.success && opts.check) {
    const checked = await buildCheck(config);
    logs.push(...checked.logs);
    res.success = checked.ok;
  }
  if (!res.success) {
    const result = { success: false, outputs: [] as BuildArtifact[], logs };
    await plugins?.end(result, pluginLogs);
    if (opts.throw === false) return result;
    throw Object.assign(new AggregateError(logs, "Bundle failed"), { name: "AggregateError" });
  }
  const outputs: BuildArtifact[] = [];
  for (const o of res.outputs) {
    const rel = o.path.replace(/^\.\//, "");
    const blob = new ArtifactBlob([o.contents], { type: mimeOf(rel) });
    const path = outdir ? nodePath.join(outdir, rel) : `./${rel}`;
    outputs.push(Object.assign(blob, { path, kind: o.kind as BuildArtifact["kind"], loader: o.inputLoader, hash: o.hash && o.hash !== "0" ? o.hash : null, sourcemap: null as BuildArtifact | null }));
  }
  for (const o of outputs) o.sourcemap = outputs.find((m) => m.kind === "sourcemap" && m.path === `${o.path}.map`) ?? null;
  if (outdir) for (const o of outputs) await writeFile(o.path, o);
  const result = { success: true, outputs, logs };
  // `runOnEndCallbacks`: an onEnd that returns errors fails the build, which then throws unless `throw: false`.
  const ended = await plugins?.end(result, pluginLogs);
  if (ended?.newErrors && opts.throw !== false) throw Object.assign(new AggregateError(logs, "Bundle failed"), { name: "AggregateError" });
  return result;
}

/** A BuildMessage of the type checker, as check_command.rs `log_data_of` fills it: position with the line's text, notes. */
const checkPosition = (d: CheckData) =>
  d.file === undefined ? null : { lineText: d.lineText ?? "", file: d.file, namespace: "file", line: d.line, column: d.column, length: d.length, offset: d.offset };
const checkLog = (l: CheckLog) =>
  Object.assign(new Error(l.data.text), {
    name: "BuildMessage",
    level: l.level === "warning" ? "warn" : l.level,
    message: l.data.text,
    position: checkPosition(l.data),
    notes: l.notes.map((n) => ({ message: n.text, position: checkPosition(n) })),
  });
/**
 * `Bun.build({ check: true })` (bundle_v2.rs `type_check`): once the bundler has read every file, crates/check-wasm checks
 * the entry points and what they import with the build's `tsconfig` and conditions; its errors fail the build. The
 * checker reads the files from the VFS, not from the bundle (a plugin's contents aren't checked as such).
 */
async function buildCheck(config: BundleConfig) {
  // Glob entry points as the bundler expands them (check_command.rs `pages_of`: files only).
  const entryPoints = config.entryPoints.flatMap((e) =>
    /[*?{[]/.test(e) ? [...new Glob(e.slice(1)).scanSync({ cwd: "/", onlyFiles: true })].sort().map((p) => "/" + norm(p)) : [e],
  );
  const checked = await checkBuild(vfs, entryPoints, config.tsconfig, config.conditions);
  return { ok: checked.ok, logs: checked.logs.map(checkLog) };
}

/**
 * Bun's fetch reads `file:` URLs from disk; here, from the VFS (napi-rs wasm bindings fetch their .wasm this way).
 * A relative URL is invalid, as in Bun: the worker's own URL would make it a request to the playground.
 */
const networkFetch = globalThis.fetch;
const loopbackNames = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);
/** A host name that reaches this machine: as of Bun 1.5 also any `*.localhost` (RFC 6761). */
const loopback = { has: (hostname: string) => loopbackNames.has(hostname) || hostname.endsWith(".localhost") };
const fileFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!URL.canParse(url)) throw Object.assign(new TypeError("fetch() URL is invalid"), { code: "ERR_INVALID_URL" });
  if (url.startsWith("s3:")) return s3.fetchUrl(url, init);
  // Bun's `unix` option: the request goes to the server on that socket path, whatever the URL's host.
  const unix = (init as { unix?: string } | undefined)?.unix;
  if (unix) {
    const inst = servers.find((s) => s.unix === unix);
    if (!inst) throw codeError(TypeError, "ENOENT", "ENOENT: Was there a typo in the url or port?");
    return loopbackFetch(inst, new Request(input, init));
  }
  if (!url.startsWith("file:")) {
    // A server this program started (Bun.serve, http.createServer) is answered in-process, as on a machine where
    // localhost reaches it; the browser's network can't. Another process's (a thread's, a child's) answers through the page.
    const inst = ownServer(url);
    if (inst) return loopbackFetch(inst, new Request(input, init));
    const u = new URL(url);
    // Asked of the run's other processes first, not only the ports `taken` lists: a port can reach a thread (by
    // postMessage) before the page's word of who serves it does. Served by none, it goes out as before.
    if (loopback.has(u.hostname) && u.protocol === "http:") {
      const req = new Request(input, init);
      const res = await remoteFetch(req.clone()).catch((e) => (e === NOBODY ? undefined : Promise.reject(e)));
      if (res) return res;
    }
    return networkFetch(input, withHeaders(input, init));
  }
  const path = norm(decodeURIComponent(new URL(url).pathname));
  const data = vfs.readBytes(path);
  if (data === undefined) {
    // Bun 1.5's error: a TypeError with the system error's fields (node-fetch takes it as a FetchError).
    const [code, errno, syscall, what] = vfs.isDir(path) ? ["EISDIR", -21, "read", "illegal operation on a directory"] : ["ENOENT", -2, "stat", "no such file or directory"];
    const shown = `/${path}${vfs.isDir(path) && url.endsWith("/") && path ? "/" : ""}`;
    throw Object.assign(new TypeError(`${code}: ${what}, ${syscall} '${shown}'`), { code, path: shown, syscall, errno });
  }
  return new Response(data.slice());
};

/** The server of this program that `url` reaches on localhost, if any. */
function ownServer(url: string | URL): Instance | undefined {
  const u = new URL(url);
  return loopback.has(u.hostname) && u.protocol === "http:" ? servers.find((s) => s.port === Number(u.port || 80)) : undefined;
}

/**
 * A request to a server of another process of the run (Nitro's dev server in a worker_threads thread, on port 0): the
 * page hands it to that process (runner.ts `common`, "loopback"), which answers as it answers the preview, streamed
 * (`head`, `chunk`…, `end` or `error`; see sendResponse). Redirects are followed as `loopbackFetch` follows them.
 */
/** `remoteFetch`'s rejection when no process of the run serves the port. */
const NOBODY = Symbol("no process of the run serves the port");

async function remoteFetch(req: Request, hops = 0): Promise<Response> {
  const body = req.body ? await req.arrayBuffer() : null;
  const { port1, port2 } = new MessageChannel();
  const res = await new Promise<Response>((resolve, reject) => {
    let ctrl: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => void (ctrl = c),
      cancel: () => (port1.postMessage({ type: "cancel" }), port1.close()),
    });
    let head = false;
    port1.onmessage = ({ data }) => {
      if (data.type === "head") {
        head = true;
        const res = new Response(req.method === "HEAD" || [101, 204, 205, 304].includes(data.status) ? null : stream, { status: data.status, statusText: data.statusText, headers: data.headers });
        resolve(Object.defineProperties(res, { url: { value: req.url }, redirected: { value: hops > 0 } }));
      } else if (data.type === "chunk") ctrl.enqueue(new Uint8Array(data.data));
      else {
        port1.close();
        if (data.type === "end") ctrl.close();
        else if (head) ctrl.error(connectionReset());
        else reject(data.message === "ECONNREFUSED" ? NOBODY : connectionReset());
      }
    };
    req.signal.addEventListener("abort", () => port1.postMessage({ type: "cancel" }));
    const port = Number(new URL(req.url).port || 80);
    post({ type: "loopback", port, url: req.url, method: req.method, headers: [...req.headers], body, reply: port2 }, [port2, ...(body ? [body] : [])]);
  });
  const location = res.headers.get("location");
  if (req.redirect === "manual" || !REDIRECT_STATUS.has(res.status) || location === null) return res;
  res.body?.cancel().catch(() => {});
  if (req.redirect === "error") throw fetchError("UnexpectedRedirect", `UnexpectedRedirect fetching "${req.url}"`);
  if (hops === MAX_REDIRECTS) throw fetchError("TooManyRedirects", "TooManyRedirects: The response redirected too many times");
  const asGet = (res.status === 303 && req.method !== "GET" && req.method !== "HEAD") || ((res.status === 301 || res.status === 302) && req.method === "POST");
  const next = new Request(new URL(location, req.url), { method: asGet ? "GET" : req.method, headers: req.headers, body: asGet ? null : body, redirect: req.redirect, signal: req.signal });
  const u = new URL(next.url);
  if (!loopback.has(u.hostname) || u.protocol !== "http:") return networkFetch(next);
  const inst = ownServer(next.url);
  if (inst) return loopbackFetch(inst, next);
  return remoteFetch(next.clone(), hops + 1).catch((e) => (e === NOBODY ? networkFetch(next) : Promise.reject(e)));
}

/** Bun follows 126 redirects; the 127th fails. */
const MAX_REDIRECTS = 126;
const fetchError = (code: string, message: string) => Object.assign(new TypeError(`${message}. For more information, pass \`verbose: true\` in the second argument to fetch()`), { code });

const macrotask = () =>
  new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => (ch.port1.close(), resolve());
    ch.port2.postMessage(0);
  });
const connectionReset = () => fetchError("ECONNRESET", "ECONNRESET: The socket connection was closed unexpectedly");

/**
 * What a response body has ready once the handler's microtasks have run, as Bun 1.5 looks before it sends the head:
 * the chunks, whether the stream ended, and the read still waiting if not. Throws if the stream failed by then (Bun
 * drops the connection); a stream that fails later fails after the head.
 */
async function readyChunks(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const ready: Uint8Array[] = [];
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  let done = false;
  for (;;) {
    const next = reader.read();
    const settled = await Promise.race([next, macrotask()]);
    if (!settled) {
      pending = next;
      // Read later; until then a failure is this one's to report.
      next.catch(() => {});
      break;
    }
    if (settled.done) {
      done = true;
      break;
    }
    ready.push(settled.value);
  }
  return { ready, done, pending };
}

/**
 * A response body as a client of Bun.serve gets it. Bun sends the head with what the stream has ready (readyChunks),
 * without waiting for more: a stream that failed before then drops the connection (fetch rejects), one that fails
 * later ends the body with the same error. A stream that ended by then has its length sent too, as Bun does.
 */
async function eagerBody(stream: ReadableStream<Uint8Array>): Promise<{ body: ReadableStream<Uint8Array>; length?: number }> {
  const reader = stream.getReader();
  let ready: Uint8Array[], done: boolean, pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  try {
    ({ ready, done, pending } = await readyChunks(reader));
  } catch {
    throw connectionReset();
  }
  const length = done ? ready.reduce((n, c) => n + c.byteLength, 0) : undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      if (ready.length) return c.enqueue(ready.shift()!);
      if (done) return c.close();
      try {
        const r = await (pending ?? reader.read());
        pending = undefined;
        if (r.done) c.close();
        else c.enqueue(r.value);
      } catch {
        c.error(connectionReset());
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { body, length };
}

/**
 * A request to a server of this program, answered in-process. Redirects are followed as Bun's fetch follows them
 * (`redirect: "follow"`, the default): a 303, and a 301 or 302 to a POST, go on as a GET without the body; the others
 * keep method and body; another origin doesn't get the Authorization and Cookie headers. A hop that leaves the
 * program's servers goes to the network. `"manual"` returns the redirect, `"error"` fails on it.
 */
async function loopbackFetch(inst: Instance, req: Request): Promise<Response> {
  const mode = req.redirect;
  // A 307 or 308 sends the body again: kept from the start, as it is read only once.
  const body = mode === "follow" && req.body ? await req.clone().arrayBuffer() : null;
  for (let hops = 0; ; hops++) {
    const { res, setCookies } = await dispatch(inst, req, req.body ? body?.byteLength : undefined);
    const location = res.headers.get("location");
    if (mode === "manual" || !REDIRECT_STATUS.has(res.status) || location === null) {
      // What a client of Bun.serve gets: its headers (the implicit content-type, Set-Cookie), no body for HEAD.
      const eager = req.method !== "HEAD" && res.body ? await eagerBody(res.body) : undefined;
      const headers = servedHeaders(res, setCookies, req.method === "HEAD");
      if (eager?.length !== undefined && !headers.some(([k]) => k === "content-length")) headers.push(["content-length", String(eager.length)]);
      const out = new Response(eager?.body ?? null, { status: res.status, statusText: res.statusText, headers });
      return Object.defineProperties(out, { url: { value: req.url }, redirected: { value: hops > 0 } });
    }
    res.body?.cancel().catch(() => {});
    if (mode === "error") throw fetchError("UnexpectedRedirect", `UnexpectedRedirect fetching "${req.url}"`);
    if (hops === MAX_REDIRECTS) throw fetchError("TooManyRedirects", "TooManyRedirects: The response redirected too many times");
    const next = new URL(location, req.url);
    const asGet = (res.status === 303 && req.method !== "GET" && req.method !== "HEAD") || ((res.status === 301 || res.status === 302) && req.method === "POST");
    const headers = new Headers(req.headers);
    if (asGet) for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(h);
    if (next.origin !== new URL(req.url).origin) for (const h of ["authorization", "proxy-authorization", "cookie"]) headers.delete(h);
    const nextInit: RequestInit = { method: asGet ? "GET" : req.method, headers, body: asGet || req.method === "GET" || req.method === "HEAD" ? null : body, redirect: mode, signal: req.signal };
    const nextInst = ownServer(next);
    if (!nextInst) {
      const out = await networkFetch(next, nextInit);
      return Object.defineProperty(out, "redirected", { value: true });
    }
    inst = nextInst;
    req = new Request(next, nextInit);
  }
}
// What it publishes to node:diagnostics_channel's undici:* channels, as Bun's does.
const undiciFetch = tracedFetch(fileFetch, BUN_VERSION);
globalThis.fetch = trackedFn(function fetch(input: RequestInfo | URL, init?: RequestInit) {
  const badSession = fetchSession.checkSession(init);
  if (badSession) return Promise.reject(badSession);
  return undiciFetch(input, init);
}) as typeof fetch;
// undici, node-fetch & co. (node/bunPackages.ts) keep this one even after a program replaces the global.
setBunFetch(globalThis.fetch);
// Bun.FetchSession: checks its options, then hands requests to this fetch (the browser owns the connections).
const fetchSession = makeFetchSession(globalThis.fetch);
// Bun.Archive over the project's files; Bun.write takes one too (writeFile).
const archive = makeArchive({ fs: () => builtins.fs as never, isBunFile: (v): v is BunFile => v instanceof BunFile });

// Bun.Image over the browser's codecs, and Blob#image() (Bun.file(…).image() too).
const image = makeImage({
  readPath: (path) => (builtins.fs as { readFileSync(p: string): Uint8Array }).readFileSync(path),
  isLazyBlob: (v) => v instanceof BunFile || s3.isS3File(v),
  write: (dest, data) => (globalThis as unknown as { Bun: { write(d: unknown, b: Uint8Array): Promise<number> } }).Bun.write(dest, data),
});
Object.defineProperty(Blob.prototype, "image", { value: image.image, writable: true, enumerable: true, configurable: true });

/** The browser's WebSocket client, holding the program while it is connecting or open (loop.ts), as Bun's does. */
if (typeof globalThis.WebSocket === "function") {
  const BrowserWebSocket = class WebSocket extends globalThis.WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      hold(this);
      this.addEventListener("close", () => release(this));
    }
  };
  // `ws://localhost:<port>` to a server of this program connects in-process, as `fetch` does over http.
  globalThis.WebSocket = loopbackWebSocket(BrowserWebSocket, (url) => {
    const inst = ownServer(url.href.replace(/^ws/, "http"));
    return inst && ((headers, port) => void openSocket(inst, port, url.pathname + url.search, headers, url.href));
  });
  // `ws`'s client wraps this one, even after a program replaces the global.
  setClientWebSocket(globalThis.WebSocket);
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };
/** `Bun.escapeHTML`: like Bun's, non-strings are stringified first. */
const escapeHTML = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

type Compressible = string | ArrayBuffer | ArrayBufferView;
const compressible = (d: Compressible) =>
  typeof d === "string" ? new TextEncoder().encode(d) : d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
const level = (o?: { level?: number }) => ({ level: (o?.level === undefined || o.level < 0 ? 6 : Math.min(o.level, 9)) as fflate.DeflateOptions["level"] });

/**
 * `Bun.sleepSync`: blocks the worker. `Atomics.wait` on shared memory where the page is cross-origin isolated (as the
 * playground serves it), else a busy loop.
 */
function sleepSync(ms: unknown) {
  if (typeof ms !== "number") throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "milliseconds must be a number");
  if (ms < 0) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `argument to sleepSync must not be negative, got ${ms}`);
  if (!(ms > 0)) return;
  if (typeof SharedArrayBuffer === "function") return void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const end = performance.now() + ms;
  while (performance.now() < end);
}

/**
 * The text `Bun.YAML.parse`/`Bun.TOML.parse`/`Bun.JSON5.parse` read: a string, buffer or Blob (read synchronously, as
 * Bun does). YAML takes anything else as its `String()`; TOML and JSON5 only a non-nullish value.
 */
function dataText(v: unknown, format: "yaml" | "toml" | "json5"): string {
  if (typeof v === "string") return v;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return new TextDecoder().decode(v);
  if (v instanceof Blob) return new (globalThis as unknown as { FileReaderSync: new () => { readAsText(b: Blob): string } }).FileReaderSync().readAsText(v);
  if (format !== "yaml" && v == null) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "input must be a string, ArrayBuffer, ArrayBufferView or Blob");
  return String(v);
}

/** `Bun.JSONC.parse`: like `JSON.parse`, anything but a string (a buffer too) is read as its `String()`, and "" throws. */
function jsoncParse(input: unknown): unknown {
  if (input == null) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", "input must be a string");
  const text = String(input);
  if (!text) throw new SyntaxError("JSONC Parse error: Unexpected end of input");
  return parseData(text, "jsonc");
}

/** `Bun.markdown.ansi`'s default background (ansi_renderer.rs `colorfgbg_light`): `COLORFGBG`'s last field is 7 or 15. */
function colorfgbgLight(v: string | undefined): boolean {
  const last = v?.split(";").pop();
  return last === "7" || last === "15";
}

/** Bun's shell over the project's files, as Bun.$ and a shell process (`sh -c`, a package.json script) run it. */
const shellHost = (wasm: Awaited<ReturnType<typeof loadShellWasm>>) => ({
  // Through node:fs, whose writes reach the page's copy of the project (and its file tree).
  fs: shellFs(builtins.fs as never),
  wasm,
  builtins: shellBuiltins,
  external: externalCommand,
});

/**
 * A command that isn't a builtin, as a child process (processes.ts) with the command's stdin, stdout and stderr
 * joined to it; undefined for one that isn't there (`command not found`).
 */
function externalCommand(name: string, cwd: string, PATH?: string): ShellCommand | undefined {
  const launch = launchOf([name], cwd, has, read, PATH, listDirs);
  if ("error" in launch && launch.enoent) return;
  return async (ctx) => {
    let child: Child;
    try {
      child = spawnChild(ctx.argv, { cwd: ctx.shell.cwd, env: ctx.env });
    } catch (err) {
      const e = err as Error & { code?: string };
      await ctx.stderr.write(e.code === "ENOENT" ? `bun: command not found: ${ctx.argv[0]}\n` : `bun: ${e.message}\n`);
      return 1;
    }
    // In order, each after the last: the writers are async.
    let written: Promise<unknown> = Promise.resolve();
    child.onData = (fd, data) => void (written = written.then(() => (fd === 1 ? ctx.stdout : ctx.stderr).write(data)));
    const abort = () => child.kill("SIGKILL");
    ctx.signal.addEventListener("abort", abort, { once: true });
    void (async () => {
      for (let chunk; (chunk = await ctx.stdin.read()) && !child.status; ) child.write(chunk);
      child.end();
    })();
    const status = await child.exited;
    ctx.signal.removeEventListener("abort", abort);
    await written;
    return status.code;
  };
}

/** A signal sent to this program (a parent's kill, process.kill): its listeners get it, else it ends the program. */
function signal(name: string) {
  if (halted) return;
  if (process.listenerCount(name) > 0) {
    try {
      process.emit(name, name);
    } catch (err) {
      uncaught(err, "uncaughtException");
    }
    return;
  }
  // Ended by a signal, `exit` listeners don't run (as in Bun); a shell sees 128 + its number.
  halt(128 + (SIGNALS[name] ?? 15), name);
}

process.kill = (pid: number, sig: string | number = "SIGTERM") => {
  const name = signalName(sig);
  if (!name) throw Object.assign(new TypeError(`Unknown signal: ${sig}`), { code: "ERR_UNKNOWN_SIGNAL" });
  const target = Number(pid);
  if (target === process.pid || target === 0) {
    if (name !== "0") setTimeout(() => signal(name));
    return true;
  }
  const child = childByPid(target);
  if (!child) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH", errno: -3, syscall: "kill" });
  child.kill(name);
  return true;
};

async function main() {
  // Bun's resolver, for `require` and `require.resolve` with a computed specifier (node/module.ts); the page has its own instance.
  // The shell's parser too: `$` parses as it's called, as Bun's does (a syntax error throws there).
  const [semver, shellWasm] = await Promise.all([loadSemver(), loadShellWasm(), loadResolver(vfs)]);
  setRequire(vfs, (spec, dir) => resolve(spec, dir, "require", "bun"), (spec, dir) => resolve(spec, dir, "import", "bun"), () => VFS_ROOT);
  setPluginHost({ vfsRoot: () => VFS_ROOT, resolve: (spec, dir, kind) => resolve(spec, dir, kind, "bun"), cwd: () => process.cwd(), parseData, post: (msg) => post(msg), ...pluginModuleHost() });
  setPluginHook(pluginRequire);
  const bun: Record<(typeof BUN_NAMES)[number], unknown> = {
    version: `${BUN_VERSION}-browser`,
    env,
    gc: () => {},
    main: "",
    argv: process.argv,
    stdout,
    stderr,
    stdin: new StdinFile(),
    inspect: Object.assign(bunInspect, {
      // `Bun.inspect.table(data, properties?, options?)`: console.table's box as a string, nested values collapsed.
      table: (data: unknown, properties?: unknown) => (typeof data === "object" && data !== null ? table(data, Array.isArray(properties) ? properties.map(String) : undefined, 5) + "\n" : ""),
    }),
    deepEquals: (a: unknown, b: unknown, strict = false) => isDeepStrictEqual(a, b, strict),
    escapeHTML,
    which: () => null,
    spawn: bunSpawn,
    spawnSync: bunSpawnSync,
    sleep: trackedFn(function sleep(ms: number) {
      return new Promise<void>((r) => setTimeout(r, ms));
    }),
    sleepSync,
    revision: BUN_REVISION,
    nanoseconds: () => Math.round(performance.now() * 1e6),
    semver: {
      order: semver.order,
      satisfies: semver.satisfies,
    },
    file: (path: string | URL, opts?: { type?: string }) => (typeof path === "string" && path.startsWith("s3://") ? s3.fromUrl(path, opts) : new BunFile(path instanceof URL ? decodeURIComponent(path.pathname) : path, opts?.type)),
    // A string or bytes to a file is written before Bun.write returns, its promise already resolved (as in Bun);
    // anything to read first (a Blob, a Response, another file) settles later, as do errors.
    write(dest: string | URL | BunFile | S3File, data: unknown, options?: unknown) {
      // An S3 file, or an s3:// URL with the options of S3Client#file.
      if (s3.isS3File(dest)) return dest.write(data, options);
      if (typeof dest === "string" && dest.startsWith("s3://")) return s3.fromUrl(dest, options).write(data);
      const out = directData(data);
      if (out !== undefined && dest !== stdout && dest !== stderr)
        try {
          return fulfilled(writeOut(dest, out));
        } catch (e) {
          return tracked(Promise.reject(asyncError(e)));
        }
      return tracked(writeFile(dest, data));
    },
    serve: (opts: ServeOptions) => listen(opts).server,
    build,
    CryptoHasher,
    hash,
    // Bun's deflate is raw (no zlib header), like its inflate.
    gzipSync: (d: Compressible, o?: { level?: number }) => fflate.gzipSync(compressible(d), level(o)),
    gunzipSync: (d: Compressible) => gunzipAll(compressible(d)),
    deflateSync: (d: Compressible, o?: { level?: number }) => fflate.deflateSync(compressible(d), level(o)),
    inflateSync: (d: Compressible) => fflate.inflateSync(compressible(d)),
    // zstd runs in compress-wasm, instantiated on first use.
    zstdCompressSync: bunZstdCompressSync,
    zstdDecompressSync: bunZstdDecompressSync,
    zstdCompress: trackedFn(bunZstdCompress),
    zstdDecompress: trackedFn(bunZstdDecompress),
    Transpiler,
    resolveSync,
    resolve: async (specifier: string, from: string | URL) => resolveSync(specifier, from),
    Glob,
    FileSystemRouter,
    plugin,
    diff: bunDiff,
    Archive: archive.Archive,
    Image: image.Image,
    FetchSession: fetchSession.FetchSession,
    S3Client: s3.S3Client,
    s3: s3.s3,
    sql,
    SQL,
    // Wrapped so the functions are named `parse`/`stringify`, with Bun's lengths.
    YAML: { parse: (input: unknown) => parseData(dataText(input, "yaml"), "yaml"), stringify: (value: unknown, replacer?: unknown, space?: unknown) => yamlStringify(value, replacer, space) },
    TOML: { parse: (input: unknown) => parseData(dataText(input, "toml"), "toml"), stringify: (value: unknown, replacer?: unknown, _space?: unknown) => tomlStringify(value, replacer) },
    JSONC: { parse: (input: unknown) => jsoncParse(input) },
    JSON5: { parse: (input: unknown) => parseData(dataText(input, "json5"), "json5"), stringify: (value: unknown, replacer?: unknown, space?: unknown) => json5Stringify(value, replacer, space) },
    // Bun's parsers and renderers in transpile-wasm, loaded on first use as Bun.Transpiler's.
    JSONL: makeJSONL(),
    XML: makeXML(() => xmlWasm),
    markdown: makeMarkdown(() => markdownWasm, () => colorfgbgLight(env.COLORFGBG)),
    password,
    Cookie,
    CookieMap,
    randomUUIDv7,
    // Bun's shell with its builtins over the project's files; other commands run as child processes.
    $: createDollar({
      ...shellHost(shellWasm),
      stdout: { write: async (c) => (process.stdout.write(c), true) },
      stderr: { write: async (c) => (process.stderr.write(c), true) },
      cwd: () => process.cwd(),
      env: () => env,
      buffer: (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength),
      home: env.HOME ?? "/",
    }),
  };
  g.Bun = Object.assign(builtins.bun, bun);

  setExit(exit);
  self.addEventListener("unhandledrejection", (e) => {
    e.preventDefault();
    uncaught(e.reason, "unhandledRejection", e.promise);
  });
  // An exception out of a timer or event callback (the page's worker.onerror would only get its message).
  self.addEventListener("error", (e) => {
    e.preventDefault();
    uncaught(e.error, "uncaughtException");
  });

  self.addEventListener("message", async (e: MessageEvent) => {
    const m = e.data;
    if (m.type === "request") {
      const port = e.ports[0];
      let out: { res: Response; setCookies: string[] };
      const r = m.req;
      try {
        // The page names the port when the server it routes to isn't this program's first (runner.ts route).
        const inst = (m.port !== undefined && servers.find((s) => s.port === m.port)) || previewServer();
        if (!inst) return sendText(port, 503, "No Bun.serve handler registered");
        // A response being made holds the program, even after an unref'd or stopped server.
        out = await holdUntil(dispatch(inst, serverRequest(r.path, { method: r.method, body: r.body }, r.headers), r.body?.byteLength));
      } catch (err) {
        if (halted) return;
        // Bun's development server (`development` is true here) reports it as uncaught, then which request failed.
        post({ type: "console", level: "error", text: `${uncaughtText(err)}${r.method} - ${new URL(r.path, "http://localhost/").pathname} failed` });
        return sendText(port, 500, fmt(err));
      }
      await sendResponse(port, out.res, out.setCookies, r.method === "HEAD");
    } else if (m.type === "net-connect") acceptConnection(m.address, m.reply);
    else if (m.type === "loopback") {
      // Another process of the run's request to one of this one's servers (remoteFetch there).
      const port = m.reply as MessagePort;
      const inst = servers.find((s) => s.port === m.port && !s.unix);
      if (!inst) return port.postMessage({ type: "error", message: "ECONNREFUSED" });
      try {
        const req = new Request(m.url, { method: m.method, headers: m.headers, body: m.body });
        const out = await holdUntil(dispatch(inst, req, m.body?.byteLength));
        await sendResponse(port, out.res, out.setCookies, m.method === "HEAD");
      } catch (err) {
        port.postMessage({ type: "error", message: fmt(err) });
      }
    } else if (m.type === "ws") {
      const port = e.ports[0];
      const inst = m.port === undefined ? previewServer() : servers.find((s) => s.port === m.port);
      if (!inst) {
        port.postMessage({ type: "close", code: 1006, reason: "" });
        return port.close();
      }
      openSocket(inst, port, m.path, m.headers);
    }
  });

  post({ type: "booted" });
}

const booted = main();
booted.catch(() => {}); // reported to the page once "start" arrives

// The page is about to terminate this worker (Run, Stop, bun test): write open databases back first. Their bytes go
// to the page as "vfs" messages, which arrive before "flushed".
self.addEventListener("message", (e: MessageEvent) => {
  if (e.data?.type !== "flush") return;
  try {
    flushDatabases();
    flushSql();
  } catch (err) {
    post({ type: "console", level: "error", text: fmt(err) });
  }
  post({ type: "flushed" });
});

// Page-side edits made after "start" (editor, file tree, installs). Applied straight to the VFS: only node:fs and
// Bun.write mirror back to the page, so this isn't echoed.
// The same changes made while this program waited on a synchronous child come through its channel instead.
const applyVfs = (m: { op: string; path: string; data?: unknown }) => {
  if (m.op === "write") vfs.write(m.path, m.data as FileData);
  else if (m.op === "mkdir") vfs.mkdir(m.path);
  else if (m.op === "remove") vfs.remove(m.path);
};
setSyncVfs(applyVfs);
self.addEventListener("message", (e: MessageEvent) => {
  if (e.data.type === "vfs") applyVfs(e.data);
});

// The page's reports about this program's children, and what its parent sends it as a child itself. The stdin a
// parent writes (or the console, for the main program) can arrive before "start" is through (it waits for the wasm): it waits in the stream.
self.addEventListener("message", (e: MessageEvent) => {
  const m = e.data;
  if (m.type === "proc") onProcMessage(m);
  else if (m.type === "stdin") pushStdin(m.data);
  else if (m.type === "tty") resizeTTY(m.cols, m.rows);
  else if (m.type === "signal") signal(m.signal);
  else if (m.type === "taken") taken = new Set(m.ports);
});

/** A thread's `eval: true` code: a CommonJS script, as Node runs it, with `require` from the working directory. */
function evalThread(code: string): unknown {
  const filename = nodePath.join(process.cwd(), "[worker eval]");
  const require = (builtins.module as { createRequire(p: string): unknown }).createRequire(filename);
  const module = { exports: {} as unknown };
  new Function("exports", "require", "module", "__filename", "__dirname", code)(module.exports, require, module, filename, process.cwd());
  return module.exports;
}

/** A shell process (`sh -c <line>`, a package.json script): the line in Bun's shell, then its exit code. */
async function runScript(script: string, args: string[], child: boolean) {
  const wasm = await loadShellWasm();
  const source = templateSource([script], []);
  const vars = new Map(Object.entries(env).filter((kv): kv is [string, string] => kv[1] !== undefined));
  // Run from the console (not a child), it has no stdin.
  const iter = child ? stdinStream[Symbol.asyncIterator]() : undefined;
  const stdin: Reader = { read: async () => ((await iter?.next())?.value as Uint8Array | undefined) ?? null, close: () => void iter?.return?.() };
  const out = (w: { write(c: Uint8Array | string): unknown }) => ({ write: async (c: Uint8Array | string) => (w.write(c), true) });
  try {
    const code = await new ShellInterpreter(shellHost(wasm)).run(wasm.parse(source), { stdin, stdout: out(process.stdout), stderr: out(process.stderr) }, new ShellEnv(process.cwd(), new Map(), vars, ["sh", ...args]), source.objs);
    exit(code);
  } catch (err) {
    if (err === EXIT) return;
    process.stderr.write(`bun: ${err instanceof Error ? err.message : String(err)}\n`);
    exit(1);
  }
}

/**
 * The modules bunfig.toml (in the working directory, as Bun reads it) preloads: `preload` for a run, `[test] preload`
 * for `bun test`, a path or a list, each resolved from that directory (a bare name is a package). Their VFS paths;
 * throws Bun's error for one that doesn't resolve.
 */
function bunfigPreloads(test: boolean): string[] {
  return bunfigPreloadSpecs(test).map(resolvePreload);
}

/** What bunfig.toml (in the working directory) lists to preload, as written. */
function bunfigPreloadSpecs(test: boolean): string[] {
  const dir = norm(process.cwd());
  const text = vfs.readText(dir ? `${dir}/bunfig.toml` : "bunfig.toml");
  if (text === undefined) return [];
  const config = parseData(text, "toml") as { preload?: unknown; test?: { preload?: unknown } } | null;
  const list = test ? config?.test?.preload : config?.preload;
  return typeof list === "string" ? [list] : Array.isArray(list) ? list.filter((s): s is string => typeof s === "string") : [];
}

/** bunfig.toml's `[test] globals` (in the working directory): `"vitest"` gives test files Vitest's globals. */
function bunfigTestGlobals(): string | undefined {
  const dir = norm(process.cwd());
  const text = vfs.readText(dir ? `${dir}/bunfig.toml` : "bunfig.toml");
  if (text === undefined) return undefined;
  const globals = (parseData(text, "toml") as { test?: { globals?: unknown } } | null)?.test?.globals;
  return typeof globals === "string" ? globals : undefined;
}

/** bunfig.toml's `[test] environment` (in the working directory): the DOM of test files without a comment naming one. */
function bunfigTestEnvironment(): string | undefined {
  const dir = norm(process.cwd());
  const text = vfs.readText(dir ? `${dir}/bunfig.toml` : "bunfig.toml");
  if (text === undefined) return undefined;
  const environment = (parseData(text, "toml") as { test?: { environment?: unknown } } | null)?.test?.environment;
  if (environment === undefined) return undefined;
  if (typeof environment !== "string") throw new Error(`expected string but received ${typeof environment}`);
  if (!["node", "jsdom", "happy-dom"].includes(environment)) throw new Error(`expected "environment" to be "node", "jsdom" or "happy-dom" but received ${JSON.stringify(environment)}`);
  return environment;
}

/**
 * `bun test --coverage` (the flags, bunfig.toml's `[test]`): the files that load from now on count, and what reports
 * them once the tests are done (whether that fails the run). Undefined without coverage; throws Bun's error for an
 * option it rejects.
 */
async function testCoverage(flags: string[], print: (table: string) => void = (table) => console.error(table)): Promise<(() => boolean) | undefined> {
  const dir = norm(process.cwd());
  const text = vfs.readText(dir ? `${dir}/bunfig.toml` : "bunfig.toml");
  const config = text === undefined ? undefined : (parseData(text, "toml") as { test?: Record<string, unknown> } | null);
  const opts = coverageOptions(flags, config?.test);
  if (!opts.enabled) return undefined;
  await startCoverage(opts);
  const { default: fs } = await import("./node/fs");
  const ignore = opts.ignorePatterns.map((p) => new Glob(p));
  return () =>
    finishCoverage(
      opts,
      dir,
      (path) => ignore.some((p) => p.match(path)),
      print,
      (path, lcov) => {
        fs.mkdirSync(`/${path}`.replace(/\/[^/]*$/, "") || "/", { recursive: true });
        fs.writeFileSync(`/${path}`, lcov);
      },
    );
}

/** A preload's VFS path, resolved from the working directory (a bare name is a package); throws Bun's error if none. */
function resolvePreload(spec: string): string {
  const path = resolve(spec, norm(process.cwd()), "import", "bun");
  if (path === null) throw new Error(`preload not found: "${spec}"`);
  return path;
}

/** `bun ./index.html [--port n]`: serves the page (and what it imports) at every path, as Bun's HTML dev server. */
function serveHtmlEntry(entry: string, args: string[]): Record<string, never> {
  const started = performance.now();
  const at = args.findIndex((a) => a === "--port" || a.startsWith("--port="));
  const given = at < 0 ? undefined : args[at]!.includes("=") ? args[at]!.split("=")[1] : args[at + 1];
  const server = listen({ ...(given !== undefined && { port: Number(given) }), development: true, routes: { "/*": { __htmlImport: norm(entry) } } }).server as { url: URL };
  post({ type: "console", level: "log", text: `Bun v${BUN_VERSION} dev server ready in ${(performance.now() - started).toFixed(2)} ms\n\nurl: ${server.url}` });
  return {};
}

self.addEventListener("message", async (e: MessageEvent) => {
  if (e.data.type !== "start") return;
  if (e.data.vfsRoot) VFS_ROOT = e.data.vfsRoot;
  vfs.load(e.data.files, e.data.dirs);
  // A debug run (debugSession.ts): its project files call __dbg before each statement.
  if (e.data.debug) installDebugger(e.data.debug.sab, e.data.debug.breakpoints, post, () => new URL(VFS_ROOT, location.href).href);
  // A worker that can't boot (its wasm out of memory: too many processes at once) ends with code 1, so a parent
  // waiting on it as a child hears an exit and a run doesn't wait for "ready" until it times out.
  const boot = await booted.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (boot !== undefined) {
    const msg = boot instanceof Error ? boot.message : String(boot);
    const hint = /Out of memory/i.test(msg) ? " (too many processes at once: a browser tab has room for about 60 Wasm memories, and each running process holds some)" : "";
    post({ type: "console", level: "error", text: `bun: failed to start: ${msg}${hint}` });
    post({ type: "exit", code: 1, signal: null });
    return;
  }
  const proc = e.data.proc as { pid: number; ppid: number; cwd: string; env: Record<string, string> } | undefined;
  if (proc) {
    // A child process: its parent's env, cwd and ids, its stdout and stderr as bytes to the parent, its stdin from it.
    process.pid = proc.pid;
    process.ppid = proc.ppid;
    for (const k of Object.keys(env)) delete env[k];
    Object.assign(env, proc.env);
    process.chdir(proc.cwd);
    setKernel(post, proc.pid, has, read, listDirs);
    setRawStdio((fd, data) => post({ type: "stdio", fd, data }, [data.buffer]));
    setStdinPost(post, false);
    // Only the program itself tells the page what it watches: Watch asks about the one answering previews.
    setWatchReport(() => {});
    const thread = e.data.thread as ThreadInfo | undefined;
    if (thread) {
      // A worker_threads thread: the process's ids, not a child's of its own.
      process.pid = thread.pid;
      process.ppid = thread.ppid;
      setThread(e.data.port, thread);
    }
    if (e.data.script !== undefined) {
      post({ type: "ready" });
      return runScript(e.data.script, e.data.args ?? [], true);
    }
    if (e.data.childTest) {
      post({ type: "ready" });
      return runChildTests(e.data.childTest, e.data.args ?? [], proc.cwd);
    }
  }
  // runbun.json's `env`, over the defaults: runs, restarts on save and tests (the page logs what's wrong with the file).
  else {
    Object.assign(env, readConfig((path) => vfs.readText(path)).env);
    // The console is this program's terminal (a test run's output is not a terminal's).
    if (!e.data.tests) enableTTY(e.data.tty?.cols, e.data.tty?.rows);
  }
  if (e.data.tests) {
    testing = true;
    // `bun test`: load and run each file instead of an entry.
    const args = (e.data.args as string[] | undefined) ?? [];
    let finish: (() => boolean) | undefined;
    let options: TestOptions;
    try {
      options = testOptions(args);
      finish = await testCoverage(args);
    } catch (err) {
      post({ type: "console", level: "error", text: `error: ${err instanceof Error ? err.message : String(err)}` });
      post({ type: "ready", failed: 1 });
      return;
    }
    const { failed, results, coverageFailed } = await runTestFiles(e.data.tests, (f) => importUrl(`${VFS_ROOT}${f}`), (g.Bun as { version: string }).version, { ...options, preload: () => bunfigPreloads(true), globals: bunfigTestGlobals, bunfigEnvironment: bunfigTestEnvironment, coverage: finish }).catch((err) => (post({ type: "console", level: "error", text: fmt(err) }), { failed: 1, results: undefined, coverageFailed: undefined }));
    post({ type: "ready", failed, results, coverageFailed });
    return;
  }
  // A package.json script's line (scripts.ts shellCommand), unless the project has a file named `sh`.
  if (!proc && isShellCommand(e.data.entry, e.data.args ?? []) && !vfs.files.has(e.data.entry)) {
    post({ type: "ready" });
    return runScript(e.data.args[1], e.data.args.slice(2), false);
  }
  (g.Bun as { main: string }).main = process.argv[1] = `/${e.data.entry}`;
  // A package's bin run from a script (`"dev": "vite --port 3000"`) reads its arguments here.
  process.argv.splice(2, Infinity, ...((e.data.args as string[] | undefined) ?? []));
  inThread = !!e.data.thread;
  entryPending = true;
  try {
    const code = (e.data.thread as ThreadInfo | undefined)?.eval;
    // bunfig.toml's `preload`, then the command line's (`bun -r ./p.ts main.ts`; with `bun run`, bunfig.toml's
    // replace them, as in Bun 1.4), each resolved as it comes, before the entry (their runtime plugins apply to the
    // entry's imports). Not in a worker_threads thread, which is no new `bun` process.
    if (!e.data.thread) {
      const execArgv = (e.data.execArgv as string[] | undefined) ?? [];
      process.execArgv = execArgv;
      let specs: string[] = [];
      try {
        const bunfig = bunfigPreloadSpecs(false);
        specs = e.data.run && bunfig.length ? bunfig : [...bunfig, ...cliPreloads(execArgv)];
      } catch (err) {
        // A bunfig.toml that doesn't parse.
        post({ type: "console", level: "error", text: `error: ${err instanceof Error ? err.message : String(err)}` });
        halt(1);
      }
      for (const spec of specs) {
        let path: string;
        try {
          path = resolvePreload(spec);
        } catch (err) {
          post({ type: "console", level: "error", text: `error: ${err instanceof Error ? err.message : String(err)}` });
          return halt(1);
        }
        await importUrl(`${VFS_ROOT}${path}`);
      }
    }
    // A .cjs/.mjs program by moduleServer.ts's ENTRY_PREFIX: served as its extension makes it, as Bun runs one.
    const entryUrl = `${VFS_ROOT}${/\.[cm][jt]s$/.test(e.data.entry) ? "__entry/" : ""}${e.data.entry}`;
    // `bun ./index.html`: Bun's dev server, which bundles the page like an HTML import and serves it.
    const htmlEntry = code === undefined && /\.html?$/.test(e.data.entry);
    // A program that a preloaded plugin's onLoad takes is loaded through it, as Bun loads its entry (plugins.ts).
    const plugged = htmlEntry || code !== undefined ? undefined : await pluginImportUrl(`/${e.data.entry}`, `/${e.data.entry}`);
    const mod = (htmlEntry ? serveHtmlEntry(e.data.entry, process.argv.slice(2)) : code !== undefined ? evalThread(code) : await importUrl(plugged ?? entryUrl)) as { default?: ServeOptions };
    entryPending = false;
    // Bun serves an entry whose default export has a fetch handler (Hono's `export default app`), unless that
    // port is already served (Elysia's `export default app.listen(3000)`).
    const def = mod.default;
    const port = Number(def?.port ?? env.PORT ?? env.BUN_PORT ?? 3000);
    if (typeof def?.fetch === "function" && !servers.some((s) => s.server === def || s.port === port)) listen(def);
  } catch (err) {
    entryPending = false;
    // Ends the program (the "exit" message ends the start too), unless an uncaughtException listener takes it; Bun
    // passes it as the entry's rejection.
    uncaught(err, "uncaughtException", "unhandledRejection");
  }
  // A package's bin often starts its server after its entry has run (Vite's `import("../dist/node/cli.js")`): a moment
  // for it, so the preview doesn't load before there is a server.
  if (e.data.entry.startsWith("node_modules/") && !servers.length) await new Promise<void>((r) => ((onServer = r), setTimeout(r, 10000)));
  onServer = undefined;
  post({ type: "ready" });
  // From now on the program ends once it runs out of work.
  whenIdle(drained);
});
