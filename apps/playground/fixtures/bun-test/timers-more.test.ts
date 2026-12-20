// Fake timers (Bun 1.5): performance.now, requestAnimationFrame and advanceTimersToNextFrame, toFake and doNotFake,
// shouldAdvanceTime, and Vitest's vi faking setImmediate.
import { afterEach, describe, expect, test, vi } from "bun:test";
import { vi as vitestVi } from "vitest";

const g = globalThis as unknown as Record<string, unknown>;
afterEach(() => void vi.useRealTimers());

describe("performance.now", () => {
  test("starts at 0 and moves with the clock, not with setSystemTime", () => {
    vi.useFakeTimers({ now: 1000 });
    expect(performance.now()).toBe(0);
    vi.advanceTimersByTime(7);
    expect(performance.now()).toBe(7);
    vi.setSystemTime(5000);
    expect([performance.now(), Date.now()]).toEqual([7, 5000]);
    vi.advanceTimersByTime(3);
    expect([performance.now(), Date.now()]).toEqual([10, 5003]);
  });
  test("real again after", () => {
    vi.useFakeTimers();
    vi.useRealTimers();
    expect(performance.now()).toBeGreaterThan(0);
  });
});

describe("frames", () => {
  test("advanceTimersToNextFrame moves to the next 16 ms of performance.now", () => {
    vi.useFakeTimers({ now: 1000 });
    expect(vi.advanceTimersToNextFrame()).toBe(vi);
    expect([performance.now(), Date.now()]).toEqual([16, 1016]);
    vi.advanceTimersByTime(5);
    vi.advanceTimersToNextFrame();
    expect([performance.now(), Date.now()]).toEqual([32, 1032]);
  });
  test("requestAnimationFrame, where a DOM library defined it", () => {
    const own = (_: unknown) => 0;
    const ownCancel = (_: unknown) => {};
    g.requestAnimationFrame = own;
    g.cancelAnimationFrame = ownCancel;
    try {
      const log: unknown[] = [];
      vi.useFakeTimers({ now: 1005 });
      const raf = g.requestAnimationFrame as (cb: (t: number) => void) => number;
      expect(raf).not.toBe(own);
      const id = raf((t) => log.push(["a", t, Date.now()]));
      expect(typeof id).toBe("number");
      (g.cancelAnimationFrame as (id: number) => void)(raf(() => log.push("cancelled")));
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(3);
      vi.advanceTimersToNextFrame();
      raf((t) => log.push(["b", t, Date.now()]));
      vi.runAllTimers();
      expect(log).toEqual([
        ["a", 16, 1021],
        ["b", 32, 1037],
      ]);
      vi.useRealTimers();
      expect(g.requestAnimationFrame).toBe(own);
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      expect(g.requestAnimationFrame).toBe(own);
    } finally {
      vi.useRealTimers();
      delete g.requestAnimationFrame;
      delete g.cancelAnimationFrame;
    }
  });
  test("not with real timers", () => {
    vi.advanceTimersToNextFrame();
  });
});

describe("toFake and doNotFake", () => {
  test("only setTimeout", () => {
    vi.useFakeTimers({ now: 0, toFake: ["setTimeout"] });
    let fired = 0;
    setTimeout(() => fired++, 10);
    expect(Date.now()).toBeGreaterThan(1e12);
    vi.advanceTimersByTime(20);
    expect(fired).toBe(1);
  });
  test("only Date", () => {
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    expect(Date.now()).toBe(0);
    const t = setTimeout(() => {}, 1);
    expect(vi.getTimerCount()).toBe(0);
    clearTimeout(t);
  });
  test("an empty list fakes the usual ones", () => {
    vi.useFakeTimers({ now: 0, toFake: [] });
    expect(Date.now()).toBe(0);
  });
  test("doNotFake", () => {
    vi.useFakeTimers({ now: 0, doNotFake: ["Date"] } as never);
    expect(Date.now()).toBeGreaterThan(1e12);
    expect(performance.now()).toBe(0);
  });
  test("what they take", () => {
    expect(() => vi.useFakeTimers({ toFake: ["bogus"] } as never)).toThrow(`'toFake' contains "bogus", which can't be faked`);
    expect(() => vi.useFakeTimers({ toFake: "setTimeout" } as never)).toThrow("'toFake' must be an array of strings");
    expect(() => vi.useFakeTimers({ shouldAdvanceTime: 1 } as never)).toThrow("'shouldAdvanceTime' must be a boolean");
    expect(() => vi.useFakeTimers({ now: "x" } as never)).toThrow("'now' must be a number or Date");
  });
});

test("shouldAdvanceTime: the clock moves with the real time", async () => {
  vi.useFakeTimers({ now: 0, shouldAdvanceTime: true, advanceTimeDelta: 5 });
  let fired = false;
  setTimeout(() => (fired = true), 20);
  const start = vi.getRealSystemTime();
  while (!fired && vi.getRealSystemTime() - start < 1000) await new Promise((r) => setImmediate(r));
  expect(fired).toBe(true);
  expect(Date.now()).toBeGreaterThanOrEqual(20);
});

test("Vitest's vi fakes setImmediate", () => {
  vitestVi.useFakeTimers();
  let ran = 0;
  setImmediate(() => ran++);
  expect(vitestVi.getTimerCount()).toBe(1);
  vitestVi.runAllTimers();
  expect(ran).toBe(1);
  vitestVi.useRealTimers();
});

test("bun:test's doesn't", async () => {
  vi.useFakeTimers();
  let ran = 0;
  setImmediate(() => ran++);
  expect(vi.getTimerCount()).toBe(0);
  await new Promise((r) => setImmediate(r));
  expect(ran).toBe(1);
});
