import EventEmitter from "events";
import { BUN_VERSION, NODE_ABI_VERSION, NODE_V8_VERSION, NODE_VERSION } from "../bunVersion";
import { onTTYResize, WriteStream } from "./tty";

/** `partial`: text that ends mid-line (no trailing newline), which the console keeps on its row for what comes next. */
type Sink = (level: "log" | "error", text: string, partial?: boolean) => void;

let sink: Sink = (level, text) => console[level](text);
/** The worker routes stdout/stderr to its console pane. */
export function setStdio(fn: Sink) {
  sink = fn;
}

/** A child process's stdout and stderr: bytes as written, to its parent (runtime.ts), instead of console lines. */
let raw: ((fd: 1 | 2, data: Uint8Array) => void) | undefined;
export function setRawStdio(fn: (fd: 1 | 2, data: Uint8Array) => void) {
  raw = fn;
}

/** Ends the program with an exit code (runtime.ts); never returns. */
let exitHook: (code: number) => never = (code) => {
  throw new Error(`process.exit(${code}) is not supported here`);
};
export function setExit(fn: (code: number) => never) {
  exitHook = fn;
}

const dec = new TextDecoder();
const enc = new TextEncoder();

/** stdout and stderr, a `tty.WriteStream`: isTTY, columns, rows and colors come from tty.ts (a pipe's, in a child process). */
function stdio(fd: number, level: "log" | "error") {
  const stream = Object.assign(new WriteStream(), {
    fd,
    writable: true,
    write(chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) {
      // A copy (a Buffer's slice is a view), which goes to the page as is.
      if (raw) raw(fd as 1 | 2, typeof chunk === "string" ? enc.encode(chunk) : Uint8Array.prototype.slice.call(chunk));
      else {
        const text = typeof chunk === "string" ? chunk : dec.decode(chunk);
        if (!text) return true;
        if (text.endsWith("\n")) sink(level, text.slice(0, -1));
        else sink(level, text, true);
      }
      if (typeof encoding === "function") queueMicrotask(encoding as () => void);
      else if (typeof cb === "function") queueMicrotask(cb as () => void);
      return true;
    },
    end() {},
    cork() {},
    uncork() {},
    setEncoding() {},
    ref() {},
    unref() {},
  });
  onTTYResize(() => void stream.emit("resize"));
  return stream;
}

const stdin = Object.assign(new EventEmitter(), {
  fd: 0,
  isTTY: false,
  readable: true,
  setRawMode() {},
  setEncoding() {},
  resume() {},
  pause() {},
  ref() {},
  unref() {},
});

/** Bun.env and process.env are the same object in Bun. */
export const env: Record<string, string> = { NODE_ENV: "development" };

let cwd = "/";

const hrtime = Object.assign(
  (prev?: [number, number]): [number, number] => {
    const t = performance.now();
    let s = Math.floor(t / 1000);
    let n = Math.floor((t % 1000) * 1e6);
    if (prev) {
      s -= prev[0];
      n -= prev[1];
      if (n < 0) (s--, (n += 1e9));
    }
    return [s, n];
  },
  { bigint: () => BigInt(Math.round(performance.now() * 1e6)) },
);

const memory = () => {
  const m = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
  return { rss: m?.totalJSHeapSize ?? 0, heapTotal: m?.totalJSHeapSize ?? 0, heapUsed: m?.usedJSHeapSize ?? 0, external: 0, arrayBuffers: 0 };
};

const process: Record<string, any> = Object.assign(new EventEmitter(), {
  env,
  argv: ["bun"],
  execArgv: [] as string[],
  execPath: "/usr/local/bin/bun",
  title: "bun",
  pid: 1,
  ppid: 0,
  platform: "linux",
  arch: "x64",
  version: `v${NODE_VERSION}`,
  versions: { node: NODE_VERSION, bun: `${BUN_VERSION}-browser`, v8: NODE_V8_VERSION, uv: "1.48.0", modules: NODE_ABI_VERSION },
  release: { name: "node", lts: "Krypton" },
  // As on glibc Linux. A native package's loader (napi-rs) reads the libc here, and runs `ldd --version` when it can't.
  report: {
    excludeNetwork: false,
    getReport: () => ({ header: { platform: "linux", arch: "x64", nodejsVersion: `v${NODE_VERSION}`, glibcVersionRuntime: "2.39", glibcVersionCompiler: "2.39" }, sharedObjects: [] as string[] }),
  },
  features: {},
  config: { variables: {} },
  exitCode: undefined as number | undefined,
  stdin,
  stdout: stdio(1, "log"),
  stderr: stdio(2, "error"),
  cwd: () => cwd,
  chdir(dir: string) {
    cwd = dir.startsWith("/") ? dir : `${cwd === "/" ? "" : cwd}/${dir}`;
  },
  hrtime,
  uptime: () => performance.now() / 1000,
  memoryUsage: Object.assign(memory, { rss: () => memory().rss }),
  cpuUsage: () => ({ user: 0, system: 0 }),
  umask: () => 0o22,
  getuid: () => 1000,
  geteuid: () => 1000,
  getgid: () => 1000,
  getegid: () => 1000,
  emitWarning(warning: string | Error) {
    process.stderr.write(`(bun) ${typeof warning === "string" ? "Warning: " + warning : `${warning.name}: ${warning.message}`}\n`);
  },
  nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
  binding() {
    throw new Error("process.binding is not supported in the playground");
  },
  kill() {
    throw new Error("process.kill is not supported in the playground");
  },
  /** Ends the program as Bun's does: `exit` listeners run with the code (`process.exitCode` when none is given), nothing after it. */
  exit(code?: number | string) {
    if (code !== undefined && code !== null) process.exitCode = code;
    exitHook(Number(process.exitCode ?? 0) | 0);
  },
});
// `Object.prototype.toString.call(process)` is "[object process]", which axios and others test to detect Node.
Object.defineProperty(process, Symbol.toStringTag, { value: "process", configurable: true });

export default process;
