// `jest.useFakeTimers()` and `setSystemTime` of `bun:test` (test.ts), as Bun does them: `setTimeout`, `setInterval`,
// their clears, `Date`, `performance.now`, `requestAnimationFrame` (where a DOM library defined it) and `Bun.sleep` run
// on a clock that only `advanceTimersByTime` and friends move (or, with `shouldAdvanceTime`, the real time). `Date`
// starts at the real time (or `{ now }`), `performance.now()` at 0. `toFake`/`doNotFake` pick among them; Vitest's
// `vi` fakes `setImmediate` too. `process.nextTick` and microtasks stay real. `setSystemTime` alone freezes `Date`.

const RealDate = Date;
/** What the test runner itself must keep using while a test fakes the timers (its own timeout). */
export const real = { setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis), now: performance.now.bind(performance) };
/** The real time, in milliseconds, whatever is faked. */
export const realNow = () => RealDate.now();

type Timer = { id: number; ms: number; time: number; seq: number; fn: (...a: unknown[]) => void; args: unknown[]; every?: number };

const NOT_ACTIVE = "Fake timers are not active. Call useFakeTimers() first.";
/** Jest's bound on `runAllTimers`: an interval nothing clears would otherwise never end. */
const MAX_RUN = 100_000;

let active = false;
let clock = 0;
/** Where `performance.now()` is 0 on the fake clock: where it started (setSystemTime moves both). */
let perfBase = 0;
/** What the fake timers replace (the names of `toFake`). */
let faked = new Set<string>();
/** `shouldAdvanceTime`: the real timer that moves the clock along. */
let ticking: ReturnType<typeof setTimeout> | undefined;
/** `requestAnimationFrame`'s frame length, as @sinonjs/fake-timers has it. */
const FRAME_MS = 16;
let frozen: number | undefined;
let seq = 0;
let nextId = 1;
const timers = new Map<number, Timer>();

const nowMs = () => (active ? clock : (frozen ?? RealDate.now()));
const stamp = (t: number | Date) => (t instanceof RealDate ? t.getTime() : Number(t));

class FakeTimeout {
  constructor(public _id: number) {}
  ref() {
    return this;
  }
  unref() {
    return this;
  }
  hasRef() {
    return true;
  }
  refresh() {
    const t = timers.get(this._id);
    if (t) (t.time = clock + t.ms), (t.seq = seq++);
    return this;
  }
  close() {
    timers.delete(this._id);
    return this;
  }
  [Symbol.toPrimitive]() {
    return this._id;
  }
}

/** A delay under 1 ms (or none) is 0 for a timeout, which `advanceTimersByTime(0)` runs (Bun 1.5), and 1 for an interval. */
const delayOf = (d: unknown, repeat: boolean) => {
  const n = Number(d);
  return n >= 1 && n <= 2 ** 31 - 1 ? Math.trunc(n) : n > 2 ** 31 - 1 || repeat ? 1 : 0;
};

function schedule(fn: unknown, delay: unknown, args: unknown[], repeat: boolean) {
  if (typeof fn !== "function") throw new TypeError('The "callback" argument must be of type function.');
  const ms = delayOf(delay, repeat);
  const id = nextId++;
  timers.set(id, { id, ms, time: clock + ms, seq: seq++, fn: fn as Timer["fn"], args, every: repeat ? ms : undefined });
  return new FakeTimeout(id);
}

function clear(handle: unknown) {
  const id = handle instanceof FakeTimeout ? handle._id : typeof handle === "number" || typeof handle === "string" ? Number(handle) : undefined;
  if (id !== undefined) timers.delete(id);
}

function FakeDate(this: unknown, ...args: unknown[]): unknown {
  if (!new.target) return new RealDate(nowMs()).toString();
  return Reflect.construct(RealDate, args.length ? args : [nowMs()], new.target);
}
FakeDate.prototype = RealDate.prototype;
FakeDate.now = () => nowMs();
FakeDate.parse = RealDate.parse;
FakeDate.UTC = RealDate.UTC;

function sleep(ms: number | Date) {
  const wait = ms instanceof RealDate ? ms.getTime() - nowMs() : ms;
  return new Promise<void>((resolve) => void schedule(resolve, wait, [], false));
}

/** What install() replaced: the owner, the property and what it was. */
let swapped: [owner: Record<string, unknown>, key: string, was: PropertyDescriptor | undefined][] = [];

function swap(owner: Record<string, unknown> | undefined, key: string, value: unknown) {
  if (!owner) return;
  swapped.push([owner, key, Object.getOwnPropertyDescriptor(owner, key)]);
  Object.defineProperty(owner, key, { value, writable: true, configurable: true, enumerable: Object.getOwnPropertyDescriptor(owner, key)?.enumerable ?? true });
}

/** Puts back what was faked, then fakes what is faked now: the timer functions while faked, `Date` (also when frozen). */
function install() {
  for (const [owner, key, was] of swapped.reverse()) {
    if (was) Object.defineProperty(owner, key, was);
    else delete owner[key];
  }
  swapped = [];
  const g = globalThis as unknown as Record<string, unknown>;
  const bun = g.Bun as Record<string, unknown> | undefined;
  if (frozen !== undefined && !active) return swap(g, "Date", FakeDate);
  if (!active) return;
  const timer = (fn: unknown, d: unknown, a: unknown[], repeat: boolean) => schedule(fn, d, a, repeat);
  const fakes: Record<string, () => void> = {
    Date: () => swap(g, "Date", FakeDate),
    setTimeout: () => (swap(g, "setTimeout", (fn: unknown, d?: unknown, ...a: unknown[]) => timer(fn, d, a, false)), swap(bun, "sleep", sleep)),
    setInterval: () => swap(g, "setInterval", (fn: unknown, d?: unknown, ...a: unknown[]) => timer(fn, d, a, true)),
    clearTimeout: () => swap(g, "clearTimeout", clear),
    clearInterval: () => swap(g, "clearInterval", clear),
    setImmediate: () => swap(g, "setImmediate", (fn: unknown, ...a: unknown[]) => timer(fn, 0, a, false)),
    clearImmediate: () => swap(g, "clearImmediate", clear),
    performance: () => swap(performance as unknown as Record<string, unknown>, "now", () => clock - perfBase),
    // Only a DOM library defines these two.
    requestAnimationFrame: () => typeof g.requestAnimationFrame === "function" && swap(g, "requestAnimationFrame", requestFrame),
    cancelAnimationFrame: () => typeof g.cancelAnimationFrame === "function" && swap(g, "cancelAnimationFrame", clear),
  };
  for (const api of faked) fakes[api]?.();
}

/** A fake `requestAnimationFrame`: its callback runs at the next frame (every 16 ms of `performance.now()`), given that time. */
function requestFrame(fn: unknown) {
  if (typeof fn !== "function") throw new TypeError('The "callback" argument must be of type function.');
  const ms = FRAME_MS - ((clock - perfBase) % FRAME_MS);
  const id = nextId++;
  timers.set(id, { id, ms, time: clock + ms, seq: seq++, fn: () => (fn as (t: number) => void)(clock - perfBase), args: [] });
  return id;
}

/** The functions `toFake` can name (Bun 1.5's list); the last four are accepted, with nothing to fake. */
const APIS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "nextTick", "queueMicrotask", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance", "hrtime", "requestIdleCallback", "cancelIdleCallback", "Intl", "Temporal"];
const DEFAULT_FAKED = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance", "hrtime"];

function apiList(option: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new TypeError(`'${option}' must be an array of strings`);
  for (const name of value) if (!APIS.includes(name)) throw new TypeError(`'${option}' contains "${name}", which can't be faked`);
  return value;
}
function intervalOf(what: string, value: unknown): number {
  if (typeof value !== "number") throw new TypeError(`${what} must be a number of milliseconds`);
  return value === 0 ? 20 : value;
}

export type FakeTimerOptions = { now?: number | Date; toFake?: string[]; doNotFake?: string[]; toNotFake?: string[]; shouldAdvanceTime?: boolean; advanceTimeDelta?: number; advanceTimers?: boolean | number };

/** The options of `useFakeTimers`, checked as Bun 1.5 checks them: what to fake, the start, how the clock moves by itself. */
function parseOptions(opts: unknown, vitest: boolean) {
  const out = { now: undefined as number | undefined, faked: new Set([...DEFAULT_FAKED, ...(vitest ? ["setImmediate", "clearImmediate"] : [])]), tick: 0 };
  if (opts === undefined || typeof opts === "string") return out;
  if (typeof opts !== "object" || opts === null) throw new TypeError("useFakeTimers() expects an options object");
  const o = opts as Record<string, unknown>;
  if (o.now !== undefined) {
    const now = typeof o.now === "number" ? o.now : o.now instanceof RealDate ? o.now.getTime() : undefined;
    if (now === undefined) throw new TypeError("'now' must be a number or Date");
    if (!Number.isFinite(now)) throw new TypeError("'now' must be a finite number or a valid Date");
    out.now = now;
  }
  if (o.toFake !== undefined && o.toFake !== null) {
    const list = apiList("toFake", o.toFake);
    if (list.length) out.faked = new Set(list);
  }
  for (const option of ["toNotFake", "doNotFake"]) if (o[option] !== undefined && o[option] !== null) for (const name of apiList(option, o[option])) out.faked.delete(name);
  if (o.shouldAdvanceTime !== undefined && typeof o.shouldAdvanceTime !== "boolean") throw new TypeError("'shouldAdvanceTime' must be a boolean");
  const delta = o.advanceTimeDelta !== undefined ? intervalOf("'advanceTimeDelta'", o.advanceTimeDelta) : 20;
  if (o.shouldAdvanceTime) out.tick = delta;
  if (o.advanceTimers !== undefined) {
    if (typeof o.advanceTimers === "boolean") {
      if (o.advanceTimers) out.tick = 20;
    } else if (typeof o.advanceTimers === "number") {
      if (o.advanceTimers !== 0) out.tick = intervalOf("'advanceTimers'", o.advanceTimers);
    } else throw new TypeError("'advanceTimers' must be a boolean or a number of milliseconds");
  }
  return out;
}

/** `shouldAdvanceTime`: every `ms` real milliseconds, the clock moves by as much, running the timers due. */
function startTicking(ms: number) {
  const tick = () => {
    ticking = real.setTimeout(() => {
      if (!active) return;
      tick();
      runUntil(clock + ms);
    }, ms);
  };
  tick();
}
function stopTicking() {
  if (ticking !== undefined) real.clearTimeout(ticking);
  ticking = undefined;
}

const need = () => {
  if (!active) throw new Error(NOT_ACTIVE);
};
const byTime = (a: Timer, b: Timer) => a.time - b.time || a.seq - b.seq;

/** Runs the timer (an interval is set again first, so its callback can clear it). */
function fire(t: Timer) {
  if (t.every !== undefined) (t.time = clock + t.every), (t.seq = seq++);
  else timers.delete(t.id);
  t.fn(...t.args);
}

function runUntil(limit: number, only?: Set<number>) {
  for (;;) {
    const next = [...timers.values()].filter((t) => t.time <= limit && (!only || only.has(t.id))).sort(byTime)[0];
    if (!next) break;
    clock = Math.max(clock, next.time);
    fire(next);
  }
  clock = Math.max(clock, limit === Infinity ? clock : limit);
}

export const fakeTimers = {
  /** Again while faked: a fresh start (Bun 1.5), the pending timers dropped and the clock at the real time (or `now`). */
  useFakeTimers(opts?: FakeTimerOptions) {
    return useFakeTimers.call(this, opts, false);
  },
  useRealTimers() {
    active = false;
    frozen = undefined;
    timers.clear();
    stopTicking();
    install();
    return this;
  },
  isFakeTimers: () => active,
  advanceTimersByTime(ms: number) {
    need();
    const limit = clock + Math.max(0, Number(ms) || 0);
    runUntil(limit);
    clock = limit;
  },
  /** To the next frame of `requestAnimationFrame`: the next multiple of 16 ms of `performance.now()`. */
  advanceTimersToNextFrame() {
    need();
    fakeTimers.advanceTimersByTime(FRAME_MS - ((clock - perfBase) % FRAME_MS));
    return this;
  },
  advanceTimersToNextTimer(steps = 1) {
    need();
    for (let i = 0; i < steps; i++) {
      const next = [...timers.values()].sort(byTime)[0];
      if (!next) break;
      runUntil(next.time);
    }
  },
  runOnlyPendingTimers() {
    need();
    const pending = new Set(timers.keys());
    runUntil(Infinity, pending);
  },
  runAllTimers() {
    need();
    for (let i = 0; timers.size; i++) {
      if (i >= MAX_RUN) throw new Error(`Ran ${MAX_RUN} timers, and there are still more! Assuming we've hit an infinite recursion and bailing out...`);
      const next = [...timers.values()].sort(byTime)[0];
      clock = Math.max(clock, next.time);
      fire(next);
    }
  },
  /** With real timers, nothing to do (Bun 1.5: no error). */
  clearAllTimers() {
    timers.clear();
  },
  getTimerCount() {
    need();
    return timers.size;
  },
  now: () => nowMs(),
  /** A `Date` or milliseconds; none goes back to the real time. */
  setSystemTime(t?: number | Date) {
    // (`performance.now()` doesn't move with it.)
    const move = (to: number) => ((perfBase += to - clock), (clock = to));
    if (t === undefined) {
      frozen = undefined;
      if (active) move(RealDate.now());
    } else if (active) move(stamp(t));
    else frozen = stamp(t);
    install();
  },
};

/** Promise callbacks run out (a real macrotask), between the timers of an `*Async` function. */
const settle = () => new Promise<void>((r) => void real.setTimeout(r, 0));

/** `runUntil`, letting the promises a timer starts settle before the next one fires. */
async function runUntilAsync(limit: number, only?: Set<number>) {
  for (;;) {
    await settle();
    need();
    const next = [...timers.values()].filter((t) => t.time <= limit && (!only || only.has(t.id))).sort(byTime)[0];
    if (!next) break;
    clock = Math.max(clock, next.time);
    fire(next);
  }
}

/** Bun 1.5's other fake-timer functions: the `*Async` ones (promises settle between timers), and the system times. */
Object.assign(fakeTimers, {
  async advanceTimersByTimeAsync(ms: number) {
    need();
    const limit = clock + Math.max(0, Number(ms) || 0);
    await runUntilAsync(limit);
    clock = limit;
  },
  async advanceTimersToNextTimerAsync(steps = 1) {
    need();
    for (let i = 0; i < steps; i++) {
      await settle();
      const next = [...timers.values()].sort(byTime)[0];
      if (!next) break;
      await runUntilAsync(next.time);
    }
  },
  async runOnlyPendingTimersAsync() {
    need();
    await runUntilAsync(Infinity, new Set(timers.keys()));
  },
  async runAllTimersAsync() {
    need();
    for (let i = 0; ; i++) {
      await settle();
      if (!timers.size) break;
      if (i >= MAX_RUN) throw new Error(`Ran ${MAX_RUN} timers, and there are still more! Assuming we've hit an infinite recursion and bailing out...`);
      const next = [...timers.values()].sort(byTime)[0];
      clock = Math.max(clock, next.time);
      fire(next);
    }
  },
  /** `process.nextTick` and `setImmediate` stay real here: nothing to run. */
  runAllTicks() {},
  runAllImmediates() {},
  setTimerTickMode() {},
  /** The faked clock as a `Date`, or null with real timers. */
  getMockedSystemTime: () => (active ? new RealDate(clock) : null),
  getRealSystemTime: () => RealDate.now(),
});

function useFakeTimers(this: unknown, opts: unknown, vitest: boolean) {
  const o = parseOptions(opts, vitest);
  if (active) timers.clear();
  stopTicking();
  clock = o.now ?? (active ? RealDate.now() : (frozen ?? RealDate.now()));
  perfBase = clock;
  faked = o.faked;
  active = true;
  frozen = undefined;
  install();
  if (o.tick) startTicking(o.tick);
  return this;
}
/** Vitest's `vi.useFakeTimers`: `setImmediate` faked as well, unless `toFake` says otherwise. */
export function useVitestFakeTimers(this: unknown, opts?: FakeTimerOptions) {
  return useFakeTimers.call(this, opts, true);
}

/** Ends faking, as when a test run starts or ends. */
export const resetFakeTimers = fakeTimers.useRealTimers;
