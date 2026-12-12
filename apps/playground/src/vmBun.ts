// "Real Bun in a VM" (beta, bwc-c1sm): native Bun (the aarch64 Linux binary) on unkernel, the Linux kernel compiled to
// wasm, in a Web Worker of this tab. It speaks the local runner's protocol (packages/connect/src/protocol.ts) in the
// page, so RemoteRunner runs projects on it as it does on `bunx @runbun/connect`: the same runs, installs, tests,
// snapshots and coverage, with real processes, bun:sqlite, worker_threads and the rest of Bun as it is.
//
//   - The kernel boots apps/playground/unkernel's image (Debian or Alpine, and Bun), read lazily with Range requests,
//     which the service worker answers from the image's parts and keeps for the next visit (sw.ts serveImage).
//   - The guest has no network but npm: plain HTTP to registry.npmjs.org is answered with a fetch() from /__npm/
//     (sw.ts serveNpm: npm over HTTPS, its tarball URLs made http://), and Bun runs with that registry.
//   - A run's files go to a host file system mounted in the guest (9p) and are copied into the project's folder there,
//     so node_modules stays in the guest; a test run's changed snapshots come back as connect's do (changedFiles).
//   - Previews: RemoteRunner's fetch to the run's `preview` comes here (LocalBun.fetch), which sends it to the program's
//     port over vsock (WorkerKernel.fetch), with connect's packed headers both ways.
//
// The guest keeps nothing: a reload boots a fresh one (node_modules is installed again). The image's parts stay in the
// service worker's cache, and the kernel in the browser's.
import {
  coverageFlag,
  FEATURE_COVERAGE,
  FEATURE_SNAPSHOTS,
  FEATURE_TESTFLAGS,
  lcovPath,
  PACKED_REQUEST,
  PACKED_RESPONSE,
  SYNC_LIMITS,
  syncPath,
  testFlag,
  type ClientMessage,
  type FileData,
  type ServerMessage,
} from "@runbun/connect/protocol";
import { BASE } from "./base";
import type { LocalBun } from "./localBun";
import { DEFAULT_VM_IMAGE } from "./vmImage";

/**
 * The guest image (unkernel/build-image.ts): DEFAULT_VM_IMAGE, or another the host serves with `?vmimage=` (alpine: musl,
 * smaller; debian: glibc, for packages that ship prebuilt binaries for glibc only). The service worker answers its
 * ranges from the image's parts (sw.ts serveImage).
 */
function imageName(): string {
  const name = new URLSearchParams(location.search).get("vmimage");
  return name && /^[a-z]{1,16}$/.test(name) ? name : DEFAULT_VM_IMAGE;
}
function image(): string {
  // `?vmdirect`: the dev server's whole image, not the service worker's parts (vite.config.ts unkernelImages).
  const direct = new URLSearchParams(location.search).has("vmdirect") ? "direct/" : "";
  return `${BASE}__unkernel/${direct}runbun-${imageName()}.erofs`;
}

/**
 * Whether this host serves the VM's image: its manifest (unkernel/build-image.ts). A self-hosted copy leaves it out
 * unless it adds it (hosting/README.md), and then the VM isn't offered.
 */
export function vmImageServed(): Promise<boolean> {
  return fetch(`${BASE}__unkernel/runbun-${imageName()}.json`, { method: "HEAD", cache: "no-cache" }).then(
    (r) => r.ok,
    () => false,
  );
}
/** sw.ts answers it with npm (serveNpm). */
export const NPM_PATH = `${BASE}__npm`;
const NPM_HOST = "registry.npmjs.org";
/** What the header and the console say runs go to. */
export const VM_WHERE = "in a Linux VM in this tab";

/** Where a run's files arrive from the page (a MemoryFs), and where projects live in the guest. */
const INBOX = "/mnt/runbun";
const PROJECTS = "/home/user/projects";
/** `Bun.serve()` without a port listens on $PORT. */
const PORT = 3000;
/** The image's node:net fallback to IPv4 (unkernel/build-image.ts): the kernel has no IPv6. */
const IPV4_PRELOAD = "/usr/local/lib/runbun/ipv4-listen.js";
/** How often a running program's listening ports are looked at, until it listens. */
const PORT_POLL_MS = 250;
/** The VM's own preview URLs: LocalBun.fetch answers them (RemoteRunner.forward). */
const PREVIEW = "vm://run/";

/** Environment names the runner keeps for itself, as connect's projectEnv. */
const RUNNER_ENV = new Set(["PATH", "HOME", "TMPDIR", "PORT", "BUN_CONFIG_REGISTRY", "BUN_OPTIONS", "NO_COLOR"]);

/**
 * Whether this browser can run the VM: unkernel needs JSPI (WebAssembly.Suspending). Not cross-origin isolation:
 * without shared memory its worker takes messages instead (Safari, which ignores the playground's COEP credentialless).
 */
export function vmSupported(): boolean {
  return typeof WebAssembly === "object" && "Suspending" in WebAssembly;
}

export interface VmBun extends LocalBun {
  /** Stops the VM; `closed` resolves. */
  stop(): Promise<void>;
}

interface Run {
  id: string;
  project: string;
  killed: boolean;
  proc?: Subprocess;
  /** Where the program listens, once it does. */
  port?: number;
}

type Kernel = import("unkernel/web").WorkerKernel;
type MemFs = import("unkernel/web").MemoryFs;
type Subprocess = import("unkernel/web").Subprocess;

const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const fromBase64 = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** A project file's path as the runner writes it, or undefined if unsafe (connect's checks, and no newline). */
function relPath(path: string): string | undefined {
  const parts = path.replace(/^\.?\/+/, "").split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || p === "node_modules") || /[\n\r\0\\]/.test(path)) return undefined;
  return parts.join("/");
}

/** The image parts the service worker fetches from the network, `{ bytes }` each (sw.ts imagePart). */
const VM_DOWNLOADS = "runbun-vm-downloads";

/** "4.2 MB", "54 MB". */
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;

/**
 * What starting the VM is at, for the status: loading the kernel (its download, a first start's 13 MB), compiling it,
 * booting Linux, starting Bun, with the disk image downloaded so far (a first start reads about 54 MB of it, in 1 MB
 * parts, as the boot and Bun need them; a later one finds them cached). Call `close` once started.
 */
function startProgress(report: (detail: string) => void) {
  let stage = "loading";
  let image = 0;
  const show = () => report(image ? `${stage} · ${mb(image)} downloaded` : stage);
  const downloads = new BroadcastChannel(VM_DOWNLOADS);
  downloads.onmessage = (e: MessageEvent<{ bytes?: unknown }>) => {
    if (typeof e.data?.bytes !== "number") return;
    image += e.data.bytes;
    show();
  };
  show();
  return {
    kernel(p: import("unkernel/web").BootProgress) {
      if (p.stage === "download") stage = p.total ? `loading the kernel · ${mb(p.loaded)} of ${mb(p.total)}` : "loading the kernel";
      else if (p.stage === "compile" || p.stage === "compiled") stage = "compiling the kernel";
      else if (p.stage === "memory" || p.stage === "instantiate" || p.stage === "start") stage = "booting Linux";
      else return;
      show();
    },
    stage(next: string) {
      stage = next;
      show();
    },
    close: () => downloads.close(),
  };
}

/**
 * Boots the VM and resolves once Bun answers in it. `log` gets the host's lines (boot, the image's downloads);
 * `progress` what it is at (startProgress), for the status. Rejects if the browser can't run it or the kernel
 * doesn't boot.
 */
export async function startVmBun(log: (line: string) => void, progress: (detail: string) => void = () => {}): Promise<VmBun> {
  if (!vmSupported()) throw new Error("this browser can't run the VM (it needs WebAssembly JSPI)");
  const at = startProgress(progress);
  try {
    return await bootVm(log, at);
  } finally {
    at.close();
  }
}

async function bootVm(log: (line: string) => void, at: ReturnType<typeof startProgress>): Promise<VmBun> {
  const { createKernel, MemoryFs } = await import("unkernel/web");
  const inbox: MemFs = new MemoryFs();
  const vm = (await createKernel({
    // `?vmworker=0`: the kernel on the page's thread (unkernel's inline mode), to tell a problem of its worker apart.
    worker: new URLSearchParams(location.search).get("vmworker") !== "0",
    distro: new URL(image(), location.href).href,
    // No Wisp server: a URL `new WebSocket()` refuses at once, so a connection to anything but npm is refused at
    // once too. With no URL at all unkernel waits out its 10 s handshake timeout, and a program that checks the
    // network as it starts (Vite's dev server) waits with it.
    net: { kind: "net", backend: { kind: "wisp", servers: ["none:"], routes: { [NPM_HOST]: new URL(NPM_PATH, location.href).href } } },
    mounts: { [INBOX]: inbox },
    // `?vmjit=0`: unkernel interprets every guest instruction (its JIT tier off), to tell a JIT problem apart.
    jit: new URLSearchParams(location.search).get("vmjit") !== "0",
    log: (msg: string) => log(`[vm] ${msg}`),
    onProgress: (p) => at.kernel(p),
  })) as unknown as Kernel;

  // For scripts and the devtools console on the dev server (scripts/check-vm.ts DEBUG): its stats, exec().
  if (import.meta.env.DEV) Object.assign(globalThis, { __vm: vm });
  const baseEnv = { BUN_CONFIG_REGISTRY: `http://${NPM_HOST}/`, NO_COLOR: "1" };
  at.stage("starting Bun");
  const version = await vm.exec("bun", ["--version"], { env: baseEnv, timeout: 120_000 });
  if (version.exitCode !== 0) {
    void vm.stop();
    throw new Error(`Bun didn't start in the VM: ${(version.stdout + version.stderr).trim() || `exit ${version.exitCode}`}`);
  }

  const listeners = new Set<(m: ServerMessage) => void>();
  const emit = (m: ServerMessage) => {
    for (const fn of listeners) fn(m);
  };
  const runs = new Map<string, Run>();
  /** Each project's files as last sent, to delete what a later run no longer has. */
  const manifests = new Map<string, Set<string>>();
  const busy = new Set<string>();

  let closed!: () => void;
  const closedP = new Promise<void>((r) => (closed = r));
  void vm.exited.then(
    () => closed(),
    () => closed(),
  );

  /** A shell line in the guest, as the image's user; rejects on a non-zero exit with its output. */
  async function guest(script: string, input?: string): Promise<string> {
    const r = await vm.exec("sh", ["-c", script], { input, env: baseEnv, timeout: 300_000 });
    if (r.exitCode !== 0) throw new Error((r.stderr || r.stdout).trim() || `exit ${r.exitCode}`);
    return r.stdout;
  }

  /** The TCP ports something in the guest listens on (LISTEN rows of /proc/net/tcp and tcp6). */
  async function listening(): Promise<number[]> {
    const out = await guest("cat /proc/net/tcp /proc/net/tcp6 2>/dev/null; true"); // no IPv6 in the kernel: no tcp6
    const ports = new Set<number>();
    for (const line of out.split("\n")) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] === "0A") ports.add(parseInt(cols[1]!.split(":")[1]!, 16));
    }
    return [...ports];
  }

  /** Writes a run's files into the project's folder; deletes those of its previous run it no longer has. */
  async function syncFiles(project: string, files: Record<string, FileData>): Promise<Set<string>> {
    const paths = new Set<string>();
    for (const path of Object.keys(files)) {
      const rel = relPath(path);
      if (!rel) throw new Error(`bad path ${path}`);
      paths.add(rel);
    }
    const gone = [...(manifests.get(project) ?? [])].filter((p) => !paths.has(p));
    // The inbox holds this run's files only: the guest copies them over the project's, then they are dropped.
    for (const name of inbox.list("/")) inbox.rm(`/${name}`, { recursive: true, force: true });
    for (const [path, data] of Object.entries(files)) inbox.writeFile(`/${relPath(path)}`, typeof data === "string" ? data : fromBase64(data.b64));
    const dir = `${PROJECTS}/${project}`;
    // One line per path: `rm` ones go, the rest are copied in. A link the program planted on the way is replaced, not
    // followed: the guest is the sandbox, and nothing in it is the reader's.
    const list = [...gone.map((p) => `rm ${p}`), ...[...paths].map((p) => `cp ${p}`)].join("\n");
    await guest(
      `set -e; mkdir -p ${sh(dir)}; cd ${sh(dir)}
while IFS= read -r line; do
  op=\${line%% *}; p=\${line#* }
  if [ "$op" = rm ]; then rm -rf -- "$p"; else mkdir -p -- "$(dirname -- "$p")"; rm -f -- "$p"; cp -- ${INBOX}/"$p" "$p"; fi
done`,
      list + "\n",
    );
    manifests.set(project, paths);
    return paths;
  }

  /** `bun <args>` in the project's folder, its output streamed; resolves with how it ended. */
  async function spawnBun(run: Run, args: string[], env: Record<string, string>): Promise<{ code: number | null; signal: string | null }> {
    // A program (not `bun install`) and every Bun it starts preload the image's IPv4 fallback for node:net.
    const preload: Record<string, string> = args[0] === "install" ? {} : { BUN_OPTIONS: `--preload=${IPV4_PRELOAD}` };
    const proc = (await vm.spawn("bun", args, {
      pty: false,
      cwd: `${PROJECTS}/${run.project}`,
      env: { ...env, ...baseEnv, ...preload, PORT: String(PORT) },
    })) as Subprocess;
    run.proc = proc;
    const pump = async (stream: ReadableStream<Uint8Array>, fd: 1 | 2) => {
      const d = new TextDecoder();
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        emit({ t: "out", id: run.id, fd, data: d.decode(value, { stream: true }) });
      }
    };
    const [, , end] = await Promise.all([pump(proc.stdout, 1), pump(proc.stderr, 2), proc.ended]);
    run.proc = undefined;
    // Whatever the program started goes with it (its session), as connect's killTree.
    await guest(`pkill -KILL -s ${proc.pid} 2>/dev/null; true`).catch(() => {});
    if (end.type === "exit") return { code: end.code, signal: null };
    if (end.type === "signal") return { code: null, signal: `SIG${end.signal}` };
    return { code: null, signal: "SIGHUP" };
  }

  /**
   * A test run's changed files for the page (connect's changedFiles): `__snapshots__/*.snap` files that are new or
   * differ from what the page sent, and the run's test files whose text changed. Through syncPath and SYNC_LIMITS.
   */
  async function changedFiles(dir: string, sent: Map<string, string>, tests: Set<string>) {
    const snaps = (await guest(`cd ${sh(dir)} && find . -name node_modules -prune -o -path '*/__snapshots__/*.snap' -type f -print`))
      .split("\n")
      .map((p) => p.replace(/^\.\//, ""))
      .filter(Boolean);
    const files: { path: string; text: string }[] = [];
    const skipped: string[] = [];
    let total = 0;
    for (const rel of [...new Set([...[...tests].sort(), ...snaps.sort()])]) {
      if (!syncPath(rel, tests)) continue;
      const r = await vm.exec("sh", ["-c", `[ -f ${sh(rel)} ] && [ ! -L ${sh(rel)} ] && cat ${sh(rel)}`], { cwd: dir, encoding: "buffer" });
      if (r.exitCode !== 0) continue;
      const bytes = r.stdout as Uint8Array;
      if (bytes.length > SYNC_LIMITS.file) {
        skipped.push(`${rel} (over ${SYNC_LIMITS.file / 1024} KiB)`);
        continue;
      }
      if (files.length >= SYNC_LIMITS.count || total + bytes.length > SYNC_LIMITS.total) {
        skipped.push(`${rel} (too many or too large in all)`);
        continue;
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        skipped.push(`${rel} (not text)`);
        continue;
      }
      if (sent.get(rel) === text) continue;
      total += bytes.length;
      files.push({ path: rel, text });
    }
    return { files, skipped };
  }

  async function startRun(msg: Extract<ClientMessage, { t: "run" }>) {
    const bad = (message: string) => emit({ t: "error", id: msg.id, message });
    const project = msg.project ?? msg.id;
    if (!/^[\w-]{1,64}$/.test(msg.id) || runs.has(msg.id)) return bad("bad run id");
    if (!/^[\w-]{1,64}$/.test(project)) return bad("bad project id");
    if (busy.has(project)) return bad("this project is already running; stop it first");
    const coverage: string[] = [];
    for (const f of msg.test ? (msg.coverage ?? []) : []) {
      const ok = coverageFlag(f);
      if (!ok) return bad(`bad coverage flag ${String(f)}`);
      coverage.push(ok);
    }
    const testFlags: string[] = [];
    for (const f of msg.test ? (msg.testFlags ?? []) : []) {
      const ok = testFlag(f);
      if (!ok) return bad(`bad test flag ${String(f)}`);
      testFlags.push(ok);
    }
    const lcov = msg.test && msg.lcov !== undefined ? lcovPath(msg.lcov) : undefined;
    if (msg.test && msg.lcov !== undefined && !lcov) return bad(`bad lcov path ${String(msg.lcov)}`);

    const run: Run = { id: msg.id, project, killed: false };
    runs.set(msg.id, run);
    busy.add(project);
    let result: { code: number | null; signal: string | null } = { code: 0, signal: null };
    try {
      let paths: Set<string>;
      try {
        paths = await syncFiles(project, msg.files);
      } catch (e) {
        return bad(`couldn't copy the project into the VM: ${e instanceof Error ? e.message : e}`), (result = { code: 1, signal: null });
      }
      const dir = `${PROJECTS}/${project}`;
      if (lcov && !paths.has(lcov)) await guest(`rm -f ${sh(`${dir}/${lcov}`)}`).catch(() => {});
      if (msg.install ?? paths.has("package.json")) {
        emit({ t: "phase", id: msg.id, phase: "install" });
        result = await spawnBun(run, ["install"], {});
      }
      if (result.code === 0 && !run.killed && (msg.entry || msg.test)) {
        emit({ t: "phase", id: msg.id, phase: "run" });
        emit({ t: "started", id: msg.id, preview: `${PREVIEW}${msg.id}/` });
        const args = msg.test
          ? ["test", ...(msg.updateSnapshots === true ? ["--update-snapshots"] : []), ...coverage, ...testFlags, ...msg.test]
          : ["run", msg.entry, ...(msg.args ?? [])];
        const env: Record<string, string> = {};
        const refused: string[] = [];
        for (const [k, v] of Object.entries(msg.env ?? {})) {
          if (typeof v !== "string") continue;
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) || RUNNER_ENV.has(k) || /^(LD_|DYLD_)/.test(k) || v.length > 32_768) refused.push(k);
          else env[k] = v;
        }
        if (refused.length) emit({ t: "out", id: msg.id, fd: 2, data: `[vm] env left out: ${refused.join(", ")}\n` });
        let exited = false;
        const before = msg.test ? [] : await listening().catch(() => []);
        const done = spawnBun(run, args, env).finally(() => (exited = true));
        // Tell the page once the program listens, on $PORT or wherever it chose (Elysia's `.listen(3000)`).
        if (!msg.test)
          void (async () => {
            while (!exited && !run.killed) {
              const ports = (await listening().catch(() => [])).filter((p) => !before.includes(p));
              if (ports.length) {
                run.port = ports.includes(PORT) ? PORT : Math.min(...ports);
                return emit({ t: "listening", id: msg.id });
              }
              await new Promise((r) => setTimeout(r, PORT_POLL_MS));
            }
          })();
        result = await done;
        if (msg.test && (typeof msg.updateSnapshots === "boolean" || lcov) && !run.killed) {
          try {
            const sent = new Map<string, string>();
            for (const [path, data] of Object.entries(msg.files)) if (typeof data === "string") sent.set(relPath(path)!, data);
            const tests = new Set<string>();
            if (typeof msg.updateSnapshots === "boolean")
              for (const t of msg.test) {
                const rel = relPath(t);
                if (rel && sent.has(rel)) tests.add(rel);
              }
            if (lcov) tests.add(lcov);
            const { files, skipped } = await changedFiles(dir, sent, tests);
            if (skipped.length) emit({ t: "out", id: msg.id, fd: 2, data: `[vm] not copied back: ${skipped.join(", ")}\n` });
            if (files.length) emit({ t: "files", id: msg.id, files });
          } catch (e) {
            emit({ t: "out", id: msg.id, fd: 2, data: `[vm] snapshots not copied back: ${e}\n` });
          }
        }
      }
    } catch (e) {
      emit({ t: "out", id: msg.id, fd: 2, data: `[vm] ${e instanceof Error ? e.message : e}\n` });
      result = { code: 1, signal: null };
    } finally {
      emit({ t: "exit", id: msg.id, ...result });
      runs.delete(msg.id);
      busy.delete(project);
    }
  }

  function kill(id: string) {
    const run = runs.get(id);
    if (!run) return;
    run.killed = true;
    if (run.proc) void guest(`pkill -KILL -s ${run.proc.pid} 2>/dev/null; true`).catch(() => {});
  }

  async function stdin(id: string, data: string) {
    const w = runs.get(id)?.proc?.stdin.getWriter();
    if (!w) return;
    try {
      await w.write(data);
    } catch {
      // The program is gone, or closed its stdin.
    } finally {
      w.releaseLock();
    }
  }

  /**
   * A preview request (RemoteRunner.forward): `vm://run/<id>/<path>` to the run's port over vsock, the request's
   * headers packed in PACKED_REQUEST, the response's head in PACKED_RESPONSE, as connect's preview proxy.
   */
  async function previewFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(PREVIEW)) return fetch(input, init);
    const rest = url.slice(PREVIEW.length);
    const slash = rest.indexOf("/");
    const run = runs.get(slash < 0 ? rest : rest.slice(0, slash));
    if (!run?.port) return new Response("the program isn't listening (yet)", { status: 502 });
    const reqHeaders = new Headers(init?.headers);
    const packed = reqHeaders.get(PACKED_REQUEST);
    const headers = new Headers(packed ? (JSON.parse(packed) as [string, string][]) : reqHeaders);
    headers.set("host", `localhost:${run.port}`);
    let res: Response;
    try {
      res = await vm.fetch(`http://localhost:${run.port}${slash < 0 ? "/" : rest.slice(slash)}`, {
        method: init?.method,
        headers,
        body: init?.body,
        redirect: "manual",
        signal: init?.signal,
      });
    } catch (e) {
      return new Response(`the program didn't answer: ${e instanceof Error ? e.message : e}`, { status: 502 });
    }
    const list: [string, string][] = [...res.headers].filter(([k]) => !/^(set-cookie|content-encoding|content-length)$/.test(k));
    for (const c of res.headers.getSetCookie()) list.push(["set-cookie", c]);
    return new Response(res.body, { headers: { [PACKED_RESPONSE]: JSON.stringify({ status: res.status, statusText: res.statusText, headers: list }) } });
  }

  return {
    bun: version.stdout.trim(),
    sandbox: "unkernel",
    where: VM_WHERE,
    vm: true,
    features: [FEATURE_SNAPSHOTS, FEATURE_COVERAGE, FEATURE_TESTFLAGS],
    send(m) {
      if (m.t === "run") void startRun(m);
      else if (m.t === "kill") kill(m.id);
      else if (m.t === "stdin") void stdin(m.id, m.data);
    },
    on(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    fetch: previewFetch,
    closed: closedP,
    async stop() {
      for (const id of runs.keys()) kill(id);
      await vm.stop();
      closed();
    },
  };
}

