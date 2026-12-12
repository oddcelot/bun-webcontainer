import { action, createOptimistic, createOptimisticStore, createSignal, createStore, flush } from "solid-js";

export type Status = { state: "idle" | "busy" | "running" | "error"; text: string };
/** What the status pill shows: the status, or an activity in progress with its detail (`45 of 210 packages`). */
export type Shown = Status & { detail?: string };
export type Task = "run" | "install";

/** Something taking a while that the status pill shows while it lasts (`session.activity`). */
export interface Activity {
  /** What it's at now, shown after the text (`45 of 210 packages`, `23 MB downloaded`); undefined for none. */
  detail(text?: string): void;
  /** It's over: the pill shows the status (or an older activity still going) again. */
  done(): void;
}

/** What the header shows about the program: create it inside a root (main.ts) and pass it to the UI. */
export function createSession(canRun: boolean) {
  // Startup runs the project when the browser can, so say so from the first frame instead of "Stopped".
  const [status, setStatus] = createSignal<Status>(canRun ? { state: "busy", text: "Starting…" } : { state: "idle", text: "Stopped" });
  // While a task is in flight these show "Starting…" and a disabled button; both revert when it settles.
  const [shown, setShown] = createOptimistic(() => status());
  const [busy, setBusy] = createOptimisticStore<Partial<Record<Task, boolean>>>({});
  const [ready, setReady] = createSignal(false);
  let resolveStarted!: () => void;
  const started = new Promise<void>((r) => (resolveStarted = r));
  const [counts, setCounts] = createStore({ lines: 0, error: 0, warn: 0 });
  // The ports the running program serves (Bun.serve, http.Server#listen), as the runner reports them.
  const [ports, setPorts] = createSignal<number[]>([]);
  // Which of them the preview shows: the first, unless the reader picked another (runner.ts choosePort).
  const [previewPort, setPreviewPort] = createSignal<number | undefined>(undefined);
  const [project, setProject] = createSignal<{ selected: string; extra: [label: string, value: string][]; reopen?: string }>({ selected: "", extra: [] });
  // Activities in progress, oldest first: the newest shows over the status. Only the pill sees them, not `status`
  // (runState.ts, the embed's status event): a count that moves with every package is no change of state.
  const [activities, setActivities] = createSignal<{ id: number; text: string; detail?: string }[]>([]);
  let nextActivity = 0;

  // Writes made in the action's frame are held until it settles, so `work` starts after that frame is flushed:
  // what it writes along the way (console counts, say) shows as it happens. Only the busy state and the end
  // status ride the action.
  const settle = action(function* (kind: Task, text: string, work: Promise<Status | void>) {
    setBusy((b) => {
      b[kind] = true;
    });
    setShown({ state: "busy", text });
    const next: Status | void = yield work;
    if (next) setStatus(next);
  });
  /** Runs `work` with `kind`'s button disabled and `text` as the status; `work` returns the status to settle on, or nothing to keep the current one. */
  const task = (kind: Task, text: string, work: () => Promise<Status | void>) => {
    let start!: (work: Promise<Status | void>) => void;
    // Commit what the caller wrote just before (startup's ready flag and opened file), or the action holds it too.
    flush();
    const done = settle(kind, text, new Promise((r) => (start = r)));
    flush();
    start(work());
    return done;
  };

  return {
    canRun,
    /** The status as shown, busy text included. */
    status: shown,
    /** What the status pill shows: the newest activity in progress (`activity`) with its detail, else the status. */
    display(): Shown {
      const a = activities().at(-1);
      return a ? { state: "busy", text: a.text, detail: a.detail } : shown();
    },
    /**
     * Shows `text` (`Starting the VM…`) in the status pill until `done()`, over the status and any older activity,
     * with a detail that can change as it goes. Call `done()` in a `finally`: nothing else takes it down.
     */
    activity(text: string): Activity {
      const id = nextActivity++;
      setActivities((list) => [...list, { id, text }]);
      return {
        detail: (detail) => setActivities((list) => list.map((a) => (a.id === id ? { ...a, detail } : a))),
        done: () => setActivities((list) => list.filter((a) => a.id !== id)),
      };
    },
    /** The status a task settled on (or `setStatus` set). */
    settled: status,
    setStatus,
    busy,
    task,
    /** False until main.ts has set up the runner and loaded the project. */
    ready,
    /** Resolves once ready: actions clicked during startup wait for it instead of disabling their buttons. */
    started,
    markReady() {
      setReady(true);
      resolveStarted();
    },
    /** Console lines, and how many of them are errors and warnings. */
    counts,
    countLine(level: string) {
      setCounts((c) => {
        c.lines++;
        if (level === "error" || level === "warn") c[level]++;
      });
    },
    resetCounts() {
      setCounts((c) => {
        c.lines = c.error = c.warn = 0;
      });
    },
    /** The ports the running program serves; empty with no server (or a runner that doesn't say, Local Bun). */
    ports,
    setPorts,
    /** The port the preview shows, of `ports`. */
    previewPort,
    setPreviewPort,
    /** The project picker: which entry is selected, plus entries for the loaded repo or shared project. */
    project,
    setProject,
  };
}

export type Session = ReturnType<typeof createSession>;
