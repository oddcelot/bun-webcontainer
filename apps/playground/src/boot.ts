import { createEffect, createRoot, createSignal } from "solid-js";
import { BASE } from "./base";
import { mirrorWorkspaces, vfsWorkspaces } from "./workspaces";
import { createConsole } from "./console";
import { CHECKED, diagnose } from "./diagnostics";
import { attachStore, reportStoreProblems } from "./pkgStore";
import { bunInstall, type InstallFlags } from "./install";
import type { ScriptRunner } from "./lifecycle";
import { Runner, type TestResults } from "./runner";
import { RemoteRunner } from "./remoteRunner";
import { connectLocalBun, type LocalBun } from "./localBun";
import { startVmBun, vmImageServed, vmSupported, type VmBun } from "./vmBun";
import { fastPathOn, leaveFast, qualifies, runFast } from "./fastPath";
import { setVfsOwner } from "./moduleServer";
import { setPreviewOwner } from "./preview";
import { CONTENT_ORIGIN } from "./contentOrigin";
import { connectHost, onHost, whenLost } from "./contentHost";
import { loadSemver, type Semver } from "./semver";
import { createShell } from "./shell";
import { commandOf, entryOf, isShellCommand, type Command } from "./scripts";
import { checkSupport } from "./support";
import { createPreviews } from "./ui/previews";
import { createSession, type Status } from "./ui/session";
import { createGit } from "./git/store";
import { createWorkspace } from "./ui/workspace";
import { VFS } from "@runbun/vfs";
import { clientOnly } from "./watchScope";
import { afterScreenClear, clearLines, recordExit, recordLine, recordStatus } from "./runState";

/**
 * The engine both pages share (index.html's full playground and embed.html): the VFS, the console, the session the UI
 * reads, and Run, Install, Test and Stop. Loading a project is the page's job; `start` then brings up the service
 * worker and the runner. `watch` says whether a save restarts the program (default: the workspace's Restart on save).
 */
/** A console path as the VFS keys it: `/index.ts` and `./index.ts` are `index.ts`. */
const bare = (path: string) => path.replace(/^\.?\//, "");

/** The runner on this machine: none for this page, being connected to, connected, or gone (stopped, or refused). */
export type LocalState = "none" | "connecting" | "connected" | "lost";
/** Where the reader last chose to run: "browser" keeps runs in the browser even with a runner connected. */
const RUNTIME_KEY = "runbun:runtime";
/** "1": runs go to real Bun in a Linux VM in this tab (vmBun.ts, beta); `?vm` in the URL turns it on, `?vm=false` off. */
const VM_KEY = "runbun:vm";
/** Whether the reader turned the VM on (the URL first, then the stored choice). */
function vmWanted(): boolean {
  const url = new URLSearchParams(location.search).get("vm");
  if (url !== null) return url !== "false" && url !== "0";
  return localStorage.getItem(VM_KEY) === "1";
}
/** SHA-256 of the sw.js the controlling worker was installed from, as this page last saw it (see `setupServiceWorker`). */
const SW_KEY = "runbun:sw";

/** The current sw.js's SHA-256 (hex), fetched past the HTTP cache (a revalidation); undefined if it can't be read. */
async function swScriptHash(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) return;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await res.arrayBuffer()));
    return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return;
  }
}

/** How long startup waits for the runner before running in the browser (see `start`). */
const LOCAL_WAIT_MS = 1500;

export function createPlayground({ watch, localUrl, git }: { watch?: () => boolean; localUrl?: string; git?: () => boolean } = {}) {
  const support = checkSupport();
  /** True when this browser can run the program itself (the in-browser runtime). */
  const browserOk = support.every((c) => c.ok);
  /**
   * False when a requirement is missing: the interface still loads, but nothing that runs code starts. With native
   * Bun on this machine (`localUrl`, see localBun.ts) the program runs there, so the browser needs no WebAssembly.
   */
  /** Real Bun in a VM in this tab (vmBun.ts): asked for, and possible here; never next to a runner on this machine. */
  const vmOn = !localUrl && vmWanted() && vmSupported();
  const canRun = support.every((c) => c.ok || ((!!localUrl || vmOn) && c.name.startsWith("WebAssembly")));
  const logListeners = new Set<(level: string, text: string, partial: boolean) => void>();
  // The shell (see `start`) needs the runner, which comes later.
  let exec: ReturnType<typeof createShell> | undefined;
  /** The console's size once it is open: a runner made later starts with it. */
  let size: { cols: number; rows: number } | undefined;
  const terminal = createConsole({
    onCommand: async (line) => exec?.(line),
    // Ctrl+C: the shell line that's running, and the program (like a shell's SIGINT).
    onInterrupt: () => {
      exec?.interrupt();
      stop();
    },
    cwd: () => exec?.cwd() ?? "/",
    // What is typed while the program reads its stdin (see `Runner.onStdinWait`); null is end of input (Ctrl+D).
    onInput: (data) => runner?.stdin(data),
    onResize: (cols, rows) => {
      if (runner instanceof Runner) runner.resize(cols, rows);
      size = { cols, rows };
    },
    onClear: () => clearConsole(),
    isFile: (path) => vfs.files.has(bare(path)),
    onLocation: (path, line, column) => workspace.openAt(bare(path), line, column),
  });
  const [session, workspace, previews] = createRoot(() => {
    const session = createSession(canRun);
    return [session, createWorkspace(), createPreviews(() => session.settled().state === "running", (path) => vfs.readBytes(path))] as const;
  });
  // Where runs go: "local" (native Bun, via the runner) or "browser". `localState`: is there a runner to switch to.
  const [runtime, setRuntime] = createSignal<"local" | "browser">("browser");
  const [localState, setLocalState] = createSignal<LocalState>(localUrl || vmOn ? "connecting" : "none");
  const [localInfo, setLocalInfo] = createSignal<{ bun: string; sandbox: string; where: string }>();
  /** Whether runs may go to the VM (Settings, `?vm`); the VM itself is `local` once it booted. */
  const [vmEnabled, setVmEnabled] = createSignal(vmOn);
  /** Whether the host serves the VM's image (a self-hosted copy may not): until it says, assume so. */
  const [vmImage, setVmImage] = createSignal(true);
  if (vmSupported() && !localUrl) void vmImageServed().then(setVmImage);
  /** Whether the last run in the browser with the fast path on used it (undefined: it was off, or ran elsewhere). */
  const [fastUsed, setFastUsed] = createSignal<boolean>();
  const vfs = new VFS();
  mirrorWorkspaces(vfs);
  attachStore(vfs);
  // The Git panel's state; git.wasm loads when it first has something to read (git/store.ts).
  const gitStore = createRoot(() => createGit(vfs, { enabled: git ?? (() => true), log: (level, text) => log(level, text), beforeRun: () => workspace.saveAll() }));
  let runner: Runner | RemoteRunner | undefined;
  /** Both runners, once used: switching between them keeps each (its cookies, the runner's node_modules). */
  let browserRunner: Runner | undefined;
  let remoteRunner: RemoteRunner | undefined;
  let local: LocalBun | undefined;
  let semver: Semver | undefined;

  function log(level: string, text: string, partial = false) {
    terminal.log(level, text, partial);
    recordLine(level, text, partial);
    // A cleared screen starts the counts again (the console cleared itself, console.ts log).
    if (afterScreenClear(text) !== undefined) session.resetCounts();
    // A partial line counts once it has ended.
    if (!partial || text.includes("\n")) session.countLine(level);
    for (const fn of logListeners) fn(level, text, partial);
  }
  reportStoreProblems((message) => log("warn", `[store] ${message}`));
  const cantRun = () => log("error", "this browser can't run code. See the banner above the editor.");

  async function setupServiceWorker() {
    const sw = navigator.serviceWorker;
    const returning = !!sw.controller;
    // Listening from the start: a first visit's worker claims this page as it activates, which can come before ready
    // resolves; a listener added after that waited out the timeout below (3 s) on some cold starts.
    const controlled = new Promise<void>((r) => sw.addEventListener("controllerchange", () => r(), { once: true }));
    const script = `${BASE}sw.js`;
    const reg = await sw.register(script, { scope: BASE });
    // A worker from an earlier visit may be an older deploy's, whose cache would serve this page the old wasm under the
    // same names: a newer one has to take over first. reg.update() finds out, but early in a browser session it waits
    // behind the browser's own check (2-3 s, every visit). sw.js read directly is a revalidation: when it is what this
    // worker was installed from, there is nothing to wait for. A first visit has just fetched the current one.
    const hash = returning ? await swScriptHash(script) : undefined;
    if (returning && (!hash || hash !== localStorage.getItem(SW_KEY))) await reg.update().catch(() => {});
    const updating = reg.installing ?? reg.waiting;
    await sw.ready;
    if (!sw.controller || updating) await Promise.race([controlled, new Promise((r) => setTimeout(r, 3000))]);
    // The worker in control is the current sw.js's (none newer waiting): later visits may skip the update check.
    if (sw.controller && !reg.installing && !reg.waiting) void (hash ? Promise.resolve(hash) : swScriptHash(script)).then((h) => h && localStorage.setItem(SW_KEY, h));
    if (!navigator.serviceWorker.controller) return log("error", "reload the page normally to start the service worker");
    // Which client this page is to the worker: module URLs carry it, so the worker asks this page for its files.
    const ch = new MessageChannel();
    const answer = new Promise<string>((r) => (ch.port1.onmessage = (e) => r(e.data)));
    navigator.serviceWorker.controller.postMessage({ type: "whoami" }, [ch.port2]);
    const id = await Promise.race([answer, new Promise<undefined>((r) => setTimeout(r, 3000))]);
    if (CONTENT_ORIGIN) {
      // Project code runs on the content origin: its module and preview URLs name the host frame, which answers there.
      // A host frame made later (after the first was lost) has another id.
      onHost((host) => {
        setVfsOwner(host.id);
        setPreviewOwner(host.id);
      });
      whenLost((reason) => {
        log("error", `the runtime host stopped: ${reason}. Run starts it again.`);
        session.setStatus({ state: "error", text: "Runtime host stopped · Run to restart" });
      });
      try {
        await connectHost();
      } catch (err) {
        log("error", `couldn't start the runtime host: ${err instanceof Error ? err.message : err}. Run to retry.`);
      }
    } else if (id) {
      setVfsOwner(id);
      setPreviewOwner(id);
    }
    // What loaded before the worker took over (a first visit) goes into its cache too, for the next visit and offline.
    const urls = [location.href, ...performance.getEntriesByType("resource").map((e) => e.name)];
    navigator.serviceWorker.controller.postMessage({ type: "adopt-shell", urls });
  }

  /** The file to open first (see `entryOf`). */
  function entryFile(): string {
    return entryOf((path) => vfs.files.has(path), (path) => vfs.readText(path));
  }

  /** What Run starts (see `commandOf`). */
  function command(): Command {
    return commandOf((path) => vfs.files.has(path), (path) => vfs.readText(path));
  }

  /**
   * What Run starts on a runner (RemoteRunner: native Bun on this machine or in the VM). A package's bin (`nuxt dev`)
   * is found through node_modules/.bin, which is on the runner's side, not in the editor's files, and a script line is
   * one the runner refuses: either way native Bun runs the package.json script itself, `bun run dev` (or `start`).
   */
  function runnerCommand(c: Command): Command {
    if (!(runner instanceof RemoteRunner) || (!isShellCommand(c.entry, c.args) && vfs.files.has(c.entry))) return c;
    try {
      const scripts = (JSON.parse(vfs.readText("package.json") ?? "{}") as { scripts?: Record<string, string> }).scripts ?? {};
      const script = ["dev", "start"].find((s) => typeof scripts[s] === "string");
      return script ? { entry: script, args: [] } : c;
    } catch {
      return c;
    }
  }

  /** Files edited since the program last started (not the program's own writes): see clientOnly in watchScope.ts. */
  const changed = new Set<string>();

  /** What the last Run started, to start it again after `bun test` (which replaces the server) or a save. */
  let lastEntry: string | undefined;
  let lastArgs: string[] = [];

  // The fast path built the page (startRun): its run settles idle, as no program runs, but Restart on save builds the
  // page again (restart).
  let fastBuilt = false;
  /**
   * Runs `entry` (default: what Run starts). `swap` (a save under watch): the program keeps serving while the new one
   * starts in the browser, and keeps going if that fails (Runner.swap); native Bun restarts it as a Run does.
   */
  async function startRun(entry?: string, args: string[] = [], swap = false) {
    if (entry === undefined) ({ entry, args } = runnerCommand(command()));
    if (!runner) return cantRun();
    if (runner instanceof RemoteRunner && !(await mayRunNative())) return;
    workspace.saveAll();
    changed.clear();
    await session.task("run", swap ? "Restarting…" : "Starting…", async (): Promise<Status | void> => {
      recordExit(undefined);
      log("sys", `[run] ${[entry, ...args].join(" ")}`);
      lastEntry = entry;
      lastArgs = args;
      try {
        // `?fast`: a browser-only project runs through an import map, with no worker (fastPath.ts).
        const frame = previews.frames.get(previews.state.active);
        const fastOn = fastPathOn(vfs) && !(runner instanceof RemoteRunner);
        if (fastOn) {
          const text = await runFast(vfs, frame, log);
          setFastUsed(!!text);
          if (text) {
            fastBuilt = true;
            // The preview didn't need node_modules, the editor's types do: install after it, in the background.
            if (missingDeps()) {
              log("sys", "[fast] installing packages in the background, for the editor's types");
              void install({ afterFast: true });
            }
            return { state: "idle", text };
          }
        }
        if (!fastOn) setFastUsed(undefined);
        fastBuilt = false;
        leaveFast(frame);
        if (swap && !(runner instanceof RemoteRunner)) {
          const result = await runner!.swap(entry!, args);
          if (result.kind === "superseded") return; // what came after it sets the status
          if (result.kind === "failed") {
            if (!runner!.running) return exited(runner!.exitCode ?? 1);
            log("error", `[watch] restart failed: ${result.reason}. The previous run is still going.`);
            return { state: "running", text: `Running ${entry} · last save failed to start` };
          }
        } else await runner!.start(entry!, undefined, args);
        if (runner!.exitCode !== undefined) return exited(runner!.exitCode);
        // Still running, but it never said it was up: not shown as running until it does (onLateStart).
        if (runner!.startTimedOut) return { state: "error", text: `${entry} didn't start` };
        previews.reload();
        return { state: "running", text: `Running ${entry}` };
      } catch (e) {
        log("error", String(e));
        return { state: "error", text: "Failed to start" };
      }
    });
  }

  /** `afterFast`: the install a fast-path run starts for the editor's types, which the skip below mustn't catch. */
  async function startInstall({ afterFast, ...options }: InstallFlags & { afterFast?: boolean } = {}) {
    if (runner instanceof RemoteRunner) {
      // `bun install` runs packages' install scripts: someone else's code too.
      if (!(await mayRunNative())) return;
      workspace.saveAll();
      const remote = runner;
      await session.task("install", "Installing…", async () => {
        log("sys", "[bun install]");
        await remote.install();
      });
      return;
    }
    if (!semver) return cantRun();
    workspace.saveAll();
    // Nothing to install before a project the fast path runs: its run installs afterwards, for the types.
    if (!afterFast && fastPathOn(vfs) && qualifies(vfs)) return void log("sys", "[bun install] skipped: the fast path serves packages from esm.sh");
    // A running server keeps running through an install, so the status goes back to what it was.
    await session.task("install", "Installing…", async () => {
      log("sys", "[bun install]");
      try {
        // Lifecycle scripts run in workers of their own, next to a program that may be running.
        const local = runner;
        const run: ScriptRunner | undefined = local ? (script, cwd, env, out, timeout) => local.exec(script, cwd, env, out, timeout) : undefined;
        const n = await bunInstall(vfs, semver!, log, { ...options, run });
        log("sys", `[bun install] ${n} packages installed`);
      } catch (e) {
        log("error", String(e));
      }
    });
  }

  /** True while `bun test` runs, so Stop ends it; `stoppedTest` once Stop (or clearing the project) did. */
  let testing = false;
  let stoppedTest = false;

  /** `bun test`: a fresh worker runs the files; a server that was running is started again afterwards, unless stopped. */
  async function runTests(files: string[], args: string[] = []): Promise<TestResults> {
    if (!runner) return cantRun(), { failed: 0 };
    if (runner instanceof RemoteRunner && !(await mayRunNative())) return { failed: 0 };
    workspace.saveAll();
    const wasRunning = session.settled().state === "running";
    // Previews sent meanwhile wait for the server to be back, not just for the test to end.
    const testRunner = runner;
    let restored = () => {};
    if (wasRunning) testRunner.restoring = new Promise<void>((r) => (restored = r));
    let tested: TestResults = { failed: 0 };
    testing = true;
    stoppedTest = false;
    try {
      try {
        await session.task("run", "Testing…", async (): Promise<Status> => {
          tested = await runner!.runTests(files, args);
          const { failed } = tested;
          if (stoppedTest) return { state: "idle", text: "Stopped" };
          if (failed) return { state: "error", text: `${failed} test${failed === 1 ? "" : "s"} failed` };
          return tested.coverageFailed ? { state: "error", text: "Coverage below threshold" } : { state: "idle", text: "Tests passed" };
        });
      } finally {
        testing = false;
      }
      if (wasRunning && !stoppedTest) await startRun(lastEntry, lastArgs);
    } finally {
      testRunner.restoring = undefined;
      restored();
    }
    return tested;
  }

  /**
   * Runs and tests take turns. Each starts a worker in place of the last, and one started while another was under way
   * terminated that one's worker before it answered: the first never settled, and Run stayed busy.
   */
  let turn: Promise<unknown> = Promise.resolve();
  function inTurn<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
    return (...args: A): Promise<R> => {
      const done = turn.then(() => fn(...args));
      turn = done.catch(() => {});
      return done;
    };
  }
  // Run installs first when a dependency is missing (a project from a link waits for Run, so it isn't installed yet).
  const queuedRun = inTurn(async (entry?: string, args: string[] = []) => {
    if (runner && !(runner instanceof RemoteRunner) && missingDeps()) await startInstall();
    return startRun(entry, args);
  });
  /** A save under watch still waiting its turn gives way to a newer one: only the latest edit restarts the program. */
  let saves = 0;
  const restartForSave = inTurn((save: number, entry?: string, args: string[] = []) => (save === saves ? startRun(entry, args, true) : Promise.resolve()));
  const run = (entry?: string, args: string[] = [], swap = false) => (swap ? restartForSave(++saves, entry, args) : queuedRun(entry, args));
  const test = inTurn(runTests);
  // In turn too, so a run or test asked for during an install (startup's, say) sees the installed packages.
  const install = inTurn(startInstall);

  /** The program ended itself (process.exit, an uncaught error): the console and status say with which code. */
  function exited(code: number): Status {
    recordExit(code);
    log("sys", `[exited with code ${code}]`);
    if (!code) return { state: "idle", text: "Exited" };
    // A crash doesn't end watching (see below): the status says a save is enough.
    return { state: "error", text: watching && watchOn() ? `Exited with code ${code} · reruns on save` : `Exited with code ${code}` };
  }

  function stop() {
    // A program whose start timed out shows an error but runs on (startTimedOut): Stop ends it too.
    if (session.settled().state !== "running" && !testing && !runner?.startTimedOut) return;
    stoppedTest = testing;
    void runner?.stop();
    log("sys", "[stopped]");
    session.setStatus({ state: "idle", text: "Stopped" });
  }

  /** Shows the server on `port` in the preview, one of several the program and its child processes serve. */
  function choosePort(port: number) {
    if (!runner || runner instanceof RemoteRunner) return;
    runner.choosePort(port);
    previews.reload();
  }

  function clearConsole() {
    terminal.clear();
    clearLines();
    session.resetCounts();
  }

  /** Clears the project (after stopping the program) to load another into the VFS. */
  async function clearProject() {
    await session.started;
    // Finished before the clear: a database flushed afterwards would land in the next project.
    stoppedTest = testing;
    await runner?.stop();
    workspace.closeAll();
    vfs.clear();
  }

  async function newFile(path: string) {
    await session.started;
    vfs.write(path, "");
    workspace.open(path);
  }

  /**
   * Moves a file, or a folder with everything in it, as the file tree's rename does. Unsaved edits are saved first and
   * go with it; open tabs follow it. Counts as a save the reader made, so Watch restarts the program. Returns the undo:
   * the move back, unless something has taken the old path since.
   */
  async function renamePath(from: string, to: string): Promise<() => Promise<void>> {
    await session.started;
    workspace.saveAll();
    // Before the move: its events close the tabs of paths that no longer exist.
    workspace.rename(from, to);
    vfs.rename(from, to);
    workspace.markSaved();
    return async () => {
      if (vfs.exists(from)) return log("warn", `[files] can't undo the rename: ${from} exists again`);
      await renamePath(to, from);
    };
  }

  /**
   * Deletes a file, or a folder with everything in it (their tabs close); like a save for Watch. Returns the undo: the
   * files back as they were (but those written again since), their tabs open again.
   */
  async function removePath(path: string): Promise<() => Promise<void>> {
    await session.started;
    workspace.saveAll();
    const p = path.replace(/\/$/, "");
    const gone = [...vfs.files].filter(([k]) => k === p || k.startsWith(`${p}/`));
    const paths = new Set(gone.map(([k]) => k));
    const tabs = workspace.state.open.filter((t) => paths.has(t));
    const active = workspace.state.active;
    vfs.remove(p);
    workspace.markSaved();
    return async () => {
      await session.started;
      for (const [k, data] of gone) if (!vfs.files.has(k)) vfs.write(k, data);
      for (const t of tabs) workspace.open(t);
      if (active && tabs.includes(active)) workspace.activate(active);
      workspace.markSaved();
    };
  }

  /** Like StackBlitz: install on load when a dependency (a dev one too, which Bun installs) is missing from node_modules. */
  function missingDeps(): boolean {
    try {
      const pkg = JSON.parse(vfs.readText("package.json") ?? "{}") as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: string[] };
      const manifests = [pkg, ...vfsWorkspaces(vfs, pkg).map((w) => w.manifest)];
      return manifests.some((m) => Object.keys({ ...m.dependencies, ...m.devDependencies }).some((n) => !vfs.files.has(`node_modules/${n}/package.json`)));
    } catch {
      return false;
    }
  }

  vfs.onChange(({ path, removed, unchanged }) => {
    if (removed) workspace.close(path);
    if (!unchanged && !runner?.applying) changed.add(path);
  });

  // --- Restart on save, like `bun --watch`
  // A save the reader made while the program is watched starts it again. Only the editor's saves count (not the
  // program's own writes, an install or Run's save first); a burst is one restart, and one that lands while a run,
  // test or install is under way waits for it. Running arms it; a crash keeps it (the next save runs the program
  // again), Stop and a clean exit end it. A save that leaves an open file unparsable (half-typed, as auto-save
  // saves) keeps the program as it is and waits for one that parses. Each restart clears the console, as Bun does.
  const watchOn = watch ?? (() => workspace.watch());
  const WATCH_DELAY = 300;
  let watchTimer: ReturnType<typeof setTimeout> | undefined;
  let watching = false;
  let waitingFor: string | undefined;
  createRoot(() => {
    createEffect(
      () => session.settled().state,
      (state) => {
        if (state === "running") watching = true;
        else if (state === "idle") watching = false;
      },
    );
    // For scripts driving the page (runState.ts).
    createEffect(
      () => session.status(),
      (s) => recordStatus(s),
    );
    // Any run that starts (Run, the API, a restart) saves first, so a restart still pending would only run it twice.
    createEffect(
      () => !!session.busy.run,
      (busy) => {
        if (busy) clearTimeout(watchTimer);
      },
    );
  });
  /** The first open file that doesn't parse, as `path:line:column`, and its first error. */
  async function unparsable(): Promise<[at: string, message: string] | undefined> {
    for (const path of workspace.state.open) {
      const text = CHECKED.test(path) ? vfs.readText(path) : undefined;
      if (text === undefined) continue;
      const error = (await diagnose(vfs, path, text, false)).find((d) => d.severity === "error");
      if (error) return [`${path}:${error.line}:${error.column}`, error.message];
    }
  }
  async function restart() {
    if (!watchOn() || !(watching || fastBuilt)) return;
    if (session.busy.run || session.busy.install) return void (watchTimer = setTimeout(restart, WATCH_DELAY));
    const broken = await unparsable();
    if (broken) {
      const [at, message] = broken;
      if (at !== waitingFor) log("sys", `[watch] syntax error in ${at}: ${message}`);
      waitingFor = at;
      session.setStatus({ state: session.settled().state, text: `Syntax error in ${at} · fix it to restart` });
      return;
    }
    waitingFor = undefined;
    if (lastEntry !== undefined && runner && !(runner instanceof RemoteRunner) && runner.running && clientOnly(vfs, lastEntry, changed)) {
      // A dev server that watches these files (Vite's hot replacement, a live reload of its own) updates the page itself.
      const own = runner.watches(changed);
      changed.clear();
      if (own) return;
      log("sys", "[watch] only the page changed: reloading the preview");
      previews.reload();
      return;
    }
    clearConsole();
    log("sys", "[watch] restarting");
    void run(lastEntry, lastArgs, true);
  }
  workspace.onSaved(() => {
    clearTimeout(watchTimer);
    watchTimer = setTimeout(restart, WATCH_DELAY);
  });


  /** Connects to the runner on this machine; says so in the console when it takes long or fails. */
  async function connectLocal(url: string) {
    const fallback = browserOk ? "Runs stay in the browser." : "Nothing can run here until it connects.";
    const meanwhile = browserOk ? " Runs start in the browser meanwhile." : "";
    local = await connectLocalBun(url, () =>
      log("sys", `[local] connecting to the local runner.${meanwhile} Allow local network access if the browser asks.`),
    );
    if (!local) {
      setLocalState("lost");
      return log("error", `[local] can't reach the local runner. Start it with bunx @runbun/connect and allow access. ${fallback}`);
    }
    setLocalInfo({ bun: local.bun, sandbox: local.sandbox, where: "on this machine" });
    setLocalState("connected");
    void local.closed.then(async () => {
      setLocalState("lost");
      const reload = "Restart it (bunx @runbun/connect) and reload";
      if (runtime() !== "local") return log("sys", `[local] the local runner disconnected. ${reload} to use it.`);
      if (!browserOk) return log("error", `[local] the local runner disconnected. ${reload} to run code.`);
      log("error", "[local] the local runner disconnected");
      await useRuntime("browser");
    });
  }

  /** Boots real Bun in a Linux VM in this tab (vmBun.ts) as the runner to switch to; says so in the console. */
  async function connectVm() {
    setLocalState("connecting");
    log("sys", "[vm] starting real Bun in a Linux VM in this tab (beta). The first start downloads about 70 MB.");
    const started = performance.now();
    let vm: VmBun;
    try {
      vm = await startVmBun((line) => console.debug(line));
    } catch (e) {
      setLocalState("lost");
      const fallback = browserOk ? " Runs stay in the browser." : "";
      return log("error", `[vm] couldn't start: ${e instanceof Error ? e.message : e}.${fallback}`);
    }
    local = vm;
    setLocalInfo({ bun: vm.bun, sandbox: vm.sandbox, where: vm.where! });
    setLocalState("connected");
    log("sys", `[vm] Bun ${vm.bun} is up (${((performance.now() - started) / 1000).toFixed(1)} s)`);
    void vm.closed.then(async () => {
      if (local !== vm) return;
      setLocalState("lost");
      if (runtime() !== "local") return;
      log("error", "[vm] the VM stopped. Reload the page to start it again.");
      if (browserOk) await useRuntime("browser");
    });
  }

  /**
   * Settings' switch: runs go to real Bun in the VM, or back to the browser. Where the browser can't run code itself
   * the page reloads, as what can run is decided at startup.
   */
  async function setVm(on: boolean) {
    localStorage.setItem(VM_KEY, on ? "1" : "0");
    if (localUrl || on === vmEnabled()) return;
    if (!browserOk || (on && !vmSupported())) return location.reload();
    setVmEnabled(on);
    await session.started;
    if (on) {
      if (!local) await connectVm();
      if (local) await switchRuntime("local");
      return;
    }
    const vm = local as VmBun | undefined;
    await switchRuntime("browser");
    local = undefined;
    setLocalState("none");
    setLocalInfo(undefined);
    remoteRunner = undefined;
    await vm?.stop();
  }

  /**
   * Makes `kind` the runner Run, Install and Test use; a program still running on the other one is stopped. The
   * in-browser runtime (semver, its runner) loads on first use.
   */
  async function useRuntime(kind: "local" | "browser") {
    let next: Runner | RemoteRunner;
    if (kind === "local") {
      if (!local || localState() !== "connected") return;
      next = remoteRunner ??= new RemoteRunner(vfs, log, local);
    } else {
      if (!browserOk) return;
      semver ??= await loadSemver();
      next = browserRunner ??= new Runner(vfs, log);
      if (size) browserRunner.resize(size.cols, size.rows);
    }
    if (next === runner) return;
    const previous = runner;
    runner = next;
    runner.attach();
    runner.onExit = (code) => session.setStatus(exited(code));
    runner.onLateStart = () => {
      previews.reload();
      session.setStatus({ state: "running", text: `Running ${lastEntry}` });
    };
    runner.onStdinWait = (on) => terminal.reading(on);
    if (runner instanceof Runner) runner.onStdinRaw = (on) => terminal.rawMode(on);
    runner.onPorts = (ports, shown) => {
      const had = session.previewPort();
      session.setPorts(ports);
      session.setPreviewPort(shown);
      // A server that comes up after the program counted as started (a dev server that reads keys before it listens,
      // one slower than the wait for it): the preview tabs that asked before it did ask again.
      if (had === undefined && shown !== undefined) previews.retryUnserved();
    };
    setRuntime(kind);
    if (previous) {
      if (session.settled().state === "running") session.setStatus({ state: "idle", text: "Stopped" });
      await previous.stop();
    }
    // Without a runner for this page, the browser is the only runtime: nothing to say.
    if (kind === "local" && local!.vm) log("sys", `[vm] running on Bun ${local!.bun} ${local!.where}`);
    else if (kind === "local") log("sys", `[local] running on Bun ${local!.bun} on this machine, sandbox ${local!.sandbox}`);
    else if (localUrl || vmEnabled()) log("sys", "[browser] running in the browser");
  }

  /**
   * Where the project came from when it's someone else's code (a share link, a GitHub repo; see `start`): native Bun
   * runs it only once the reader agreed, once per page. While asking, `asking` is that source.
   */
  let untrustedFrom: string | undefined;
  const [asking, setAsking] = createSignal<string>();
  let answer: ((ok: boolean) => void) | undefined;
  async function mayRunNative(): Promise<boolean> {
    // The VM is this tab's sandbox: its code reaches neither this machine nor the network beyond npm.
    if (untrustedFrom === undefined || local?.vm) return true;
    answer?.(false);
    const ok = await new Promise<boolean>((r) => {
      answer = r;
      setAsking(untrustedFrom);
    });
    setAsking(undefined);
    answer = undefined;
    if (ok) untrustedFrom = undefined;
    else log("sys", "[local] cancelled. Nothing ran on this machine.");
    return ok;
  }

  /**
   * The header's switch: runs go to `kind` from now on (and on later visits). A running program starts again there;
   * moving to the browser installs first if node_modules is missing (the runner's own stays on the runner).
   */
  async function switchRuntime(kind: "local" | "browser") {
    await session.started;
    if (kind === runtime()) return;
    if (kind === "local" && !(await mayRunNative())) return;
    localStorage.setItem(RUNTIME_KEY, kind);
    const wasRunning = session.settled().state === "running";
    await useRuntime(kind);
    if (kind === "browser" && missingDeps()) await install();
    if (wasRunning && lastEntry !== undefined) await run(lastEntry, lastArgs);
  }

  /**
   * Another project opened in place (main.ts): `from` names it when it's someone else's code. Like `start`, that keeps
   * it in the browser, where it can't reach this machine, until the reader moves it; one of the reader's own goes
   * where they last chose to run.
   */
  async function opened(from?: string) {
    untrustedFrom = from;
    answer?.(false);
    if (!local || localState() !== "connected" || !browserOk) return;
    const kind = (from === undefined || local.vm) && localStorage.getItem(RUNTIME_KEY) !== "browser" ? "local" : "browser";
    await useRuntime(kind);
    if (from !== undefined && !local.vm) log("sys", `[local] ${from} runs in the browser. Choose Local in Run in to use this machine.`);
  }

  /** Brings up the service worker, semver and the runner (when the browser can run code) and the console's shell. */
  async function start({ reset, from }: { reset(): Promise<void>; from?: string }) {
    if (canRun) {
      await setupServiceWorker();
      // A runner that answers at once (it serves this page, or the browser allowed access before) decides where the
      // first run goes. One still waiting on the browser's permission prompt doesn't hold the page up where the
      // browser can run code itself: the project opens and runs there, and moves to the runner once it connects.
      let later: Promise<void> | undefined;
      if (localUrl || vmOn) {
        const connecting = localUrl ? connectLocal(localUrl) : connectVm();
        const answered = await Promise.race([connecting.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), LOCAL_WAIT_MS))]);
        // The VM, once asked for, is where runs go: not a first run in the browser that moves over a moment later.
        if (answered || !browserOk || vmOn) await connecting;
        else later = connecting;
      }
      untrustedFrom = from;
      // Someone else's project stays in the browser (where it can't reach this machine) until the reader moves it.
      // The VM is a sandbox of its own: someone else's project may run there.
      const preferBrowser = ((from !== undefined && !vmOn) || localStorage.getItem(RUNTIME_KEY) === "browser") && browserOk;
      await useRuntime(local && !preferBrowser ? "local" : "browser");
      if (local && !local.vm && from !== undefined && browserOk) log("sys", `[local] ${from} runs in the browser. Choose Local in Run in to use this machine.`);
      void later?.then(async () => {
        if (!local || preferBrowser) return;
        await session.started;
        // Not in the middle of startup's install or run: the switch restarts a running program on the runner.
        while (session.busy.run || session.busy.install) await new Promise((r) => setTimeout(r, 200));
        await switchRuntime("local");
      });
    }
    exec = createShell({ vfs, log, run, install, test, stop, clear: clearConsole, reset, git, gitRan: () => gitStore.commandRan(),
      gitProgress: (() => {
        // The status pill says what `git fetch` is doing, then goes back to what it said before.
        let before: ReturnType<typeof session.settled> | undefined;
        return (text: string | null) => {
          if (text === null) {
            if (before) session.setStatus(before);
            before = undefined;
            return;
          }
          before ??= session.settled();
          session.setStatus({ state: "busy", text: `git · ${text}` });
        };
      })(), cookies: runner && { list: () => runner!.listCookies(), clear: () => runner!.clearCookies() } });
    session.markReady();
  }

  return {
    support,
    canRun,
    /** The Git panel's state over the project's files. */
    git: gitStore,
    /** Where runs go, and the runner on this machine (localBun.ts) to switch to. */
    runtime: {
      current: runtime,
      local: localState,
      /** Native Bun's version, sandbox and where it runs, once connected. */
      info: localInfo,
      /** Real Bun in a Linux VM in this tab (vmBun.ts, beta): whether it's on, whether this browser can run it, the switch. */
      vm: { on: vmEnabled, supported: () => vmSupported() && !localUrl && vmImage(), set: setVm },
      /** Whether the last run used the fast path it was asked for (false: the project doesn't qualify; the console says why). */
      fastUsed,
      /** Whether this browser can run the program itself. */
      browserOk,
      switchTo: switchRuntime,
      /** Where the project came from, while asking whether to run it on this machine; `answer` replies. */
      asking,
      answer: (ok: boolean) => answer?.(ok),
    },
    terminal,
    session,
    workspace,
    previews,
    vfs,
    log,
    /** Calls `fn` with every console line (`partial`: text that ends mid-line, a prompt); returns the unsubscribe. */
    onLog(fn: (level: string, text: string, partial: boolean) => void) {
      logListeners.add(fn);
      return () => void logListeners.delete(fn);
    },
    entryFile,
    run,
    install,
    test,
    stop,
    choosePort,
    clearConsole,
    clearProject,
    opened,
    newFile,
    renamePath,
    removePath,
    missingDeps,
    start,
    get semver() {
      return semver;
    },
    /** What the last Run started. */
    get lastEntry() {
      return lastEntry;
    },
    /** True while the running program's file writes reach the VFS (see Runner.applying). */
    get programWriting() {
      return !!runner?.applying;
    },
  };
}

export type Playground = ReturnType<typeof createPlayground>;
