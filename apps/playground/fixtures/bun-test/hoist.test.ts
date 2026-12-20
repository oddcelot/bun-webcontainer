// Vitest's module mocks (Bun 1.5): `vi.mock` and `vi.hoisted` run before the static imports, as in Bun.
import { aroundEach, describe, expect, test, vi } from "vitest";
import def, { a, f, obj } from "./hoist-dep";
import { name } from "./hoist-other";

const h = vi.hoisted(() => ({ value: 42 }));
vi.mock("./hoist-dep", async (importOriginal) => {
  const original = await importOriginal<typeof import("./hoist-dep")>();
  return { ...original, a: h.value, f: vi.fn(() => 9) };
});
vi.mock("./hoist-other");

describe("hoisted vi.mock", () => {
  test("the static imports get the mock", () => {
    expect(a).toBe(42);
    expect(f(1)).toBe(9);
    expect(vi.isMockFunction(f)).toBe(true);
    expect(def()).toBe("def");
    expect(obj.n).toBe(7);
  });
  test("a mock without a factory takes the __mocks__ file", () => {
    expect(name).toBe("from __mocks__");
  });
  test("vi.importActual gets the original", async () => {
    const real = await vi.importActual<typeof import("./hoist-dep")>("./hoist-dep");
    expect(real.a).toBe(1);
    expect(real.f(2)).toBe(4);
  });
  test("vi.importMock gets the mock", async () => {
    const m = await vi.importMock<typeof import("./hoist-dep")>("./hoist-dep");
    expect(m.a).toBe(42);
  });
});

describe("vi's other functions", () => {
  test("mockObject, mocked, hoisted", () => {
    const o = vi.mockObject({ a: () => 1, b: { c: () => 2 }, n: 3 });
    expect([o.a(), o.b.c(), o.n, vi.isMockFunction(o.a)]).toEqual([undefined, undefined, 3, true]);
    const s = vi.mockObject({ a: () => 1 }, { spy: true });
    expect([s.a(), vi.isMockFunction(s.a)]).toEqual([1, true]);
    expect(vi.mocked(obj)).toBe(obj);
    expect(vi.hoisted(() => 5)).toBe(5);
  });
  test("stubEnv and stubGlobal, undone by unstubAll*", () => {
    const before = process.env.NODE_ENV;
    expect(vi.stubEnv("NODE_ENV", "production")).toBe(vi);
    vi.stubEnv("HOIST_NEW", "x");
    expect([process.env.NODE_ENV, process.env.HOIST_NEW]).toEqual(["production", "x"]);
    vi.unstubAllEnvs();
    expect([process.env.NODE_ENV, "HOIST_NEW" in process.env]).toEqual([before, false]);
    expect(vi.stubGlobal("hoistGlobal", 100)).toBe(vi);
    expect((globalThis as { hoistGlobal?: number }).hoistGlobal).toBe(100);
    vi.unstubAllGlobals();
    expect("hoistGlobal" in globalThis).toBe(false);
  });
  test("waitFor retries until the callback passes", async () => {
    let n = 0;
    const v = await vi.waitFor(
      () => {
        if (++n < 3) throw new Error(`not yet ${n}`);
        return "ok";
      },
      { interval: 5 },
    );
    expect([v, n]).toEqual(["ok", 3]);
    await expect(vi.waitFor(() => Promise.reject(new Error("never")), { timeout: 30, interval: 5 })).rejects.toThrow("never");
  });
  test("waitUntil waits for a truthy value", async () => {
    let m = 0;
    expect(await vi.waitUntil(() => ++m >= 2 && m, { interval: 5 })).toBe(2);
    await expect(vi.waitUntil(() => false, { timeout: 30, interval: 5 })).rejects.toThrow("Timed out in waitUntil!");
  });
  test("the *Async timer functions let promises settle between timers", async () => {
    vi.useFakeTimers({ now: 1000 });
    expect(vi.getMockedSystemTime()?.getTime()).toBe(1000);
    let n = 0;
    setTimeout(async () => {
      await Promise.resolve();
      n++;
      setTimeout(() => n++, 10);
    }, 10);
    await vi.advanceTimersByTimeAsync(30);
    expect(n).toBe(2);
    setTimeout(() => n++, 5);
    await vi.runAllTimersAsync();
    expect(n).toBe(3);
    vi.useRealTimers();
    expect(vi.getMockedSystemTime()).toBe(null);
  });
  test("left for the next file: a spy, a variable, fake timers", () => {
    vi.spyOn(Math, "max").mockReturnValue(-1);
    vi.stubEnv("HOIST_LEFT", "1");
    vi.useFakeTimers();
    expect(Math.max(1, 2)).toBe(-1);
  });
});

describe("aroundEach", () => {
  const log: string[] = [];
  aroundEach(async (runTest) => {
    log.push("<");
    await runTest();
    log.push(">");
  });
  test("runs around the test", () => {
    log.push("test");
    expect(log).toEqual(["<", "test"]);
  });
  test("and after it", () => {
    expect(log).toEqual(["<", "test", ">", "<"]);
  });
});
