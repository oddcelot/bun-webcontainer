// "vitest" (Bun 1.5): bun:test, with Vitest's ways where Jest's differ.
import * as vitestModule from "vitest";
import * as bunTest from "bun:test";
import { afterAll, afterEach, assertType, beforeAll, beforeEach, describe, expect, inject, it, onTestFinished, suite, test, vi, vitest } from "vitest";

const log: string[] = [];
const spy = vi.fn();
const bunMock = bunTest.mock();

describe("Vitest's test", () => {
  beforeAll(() => {
    log.push("beforeAll");
    return () => log.push("beforeAll teardown");
  });
  beforeEach((ctx) => {
    log.push(`beforeEach: ${ctx.task.name}`);
    spy("hook");
    return () => log.push("teardown");
  });
  beforeEach(async () => {
    return () => log.push("async teardown");
  });
  afterEach(() => void log.push("afterEach"));

  test("gets the context, not done", (ctx) => {
    expect(ctx.task.name).toBe("gets the context, not done");
    expect(typeof ctx.skip).toBe("function");
    expect(ctx.signal).toBeInstanceOf(AbortSignal);
    ctx.expect(1).toBe(1);
    spy("test");
    bunMock();
  });
  test("mocks are cleared before each test, all of them", () => {
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("hook");
    expect(bunMock).not.toHaveBeenCalled();
  });
  it("runs what beforeEach returns after afterEach, last first", () => {
    expect(log.slice(0, 6)).toEqual(["beforeAll", "beforeEach: gets the context, not done", "afterEach", "async teardown", "teardown", "beforeEach: mocks are cleared before each test, all of them"]);
  });
  test("then onTestFinished, last first", (ctx) => {
    ctx.onTestFinished(() => void log.push("finished 1"));
    onTestFinished(() => void log.push("finished 2"));
  });
  test("…as they ran", () => {
    expect(log.slice(-6, -1)).toEqual(["afterEach", "async teardown", "teardown", "finished 2", "finished 1"]);
  });
  test("ctx.skip() skips it", (ctx) => {
    ctx.skip();
    throw new Error("not reached");
  });
  test.fails("test.fails", () => {
    expect(1).toBe(2);
  });
  test("fails as bun:test's do", () => {
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

suite("after the suite", () => {
  test("its beforeAll's teardown ran", () => {
    expect(log.filter((l) => l.startsWith("beforeAll"))).toEqual(["beforeAll", "beforeAll teardown"]);
  });
});

test("the module", () => {
  expect(Object.keys(vitestModule)).toEqual(
    expect.arrayContaining(["afterAll", "afterEach", "assertType", "beforeAll", "beforeEach", "describe", "expect", "expectTypeOf", "inject", "it", "jest", "mock", "onTestFailed", "onTestFinished", "setDefaultTimeout", "setSystemTime", "spyOn", "suite", "test", "vi", "vitest", "xdescribe", "xit", "xtest"]),
  );
  expect(vi).toBe(vitest);
  expect(vi).not.toBe(bunTest.vi);
  expect(typeof vi.fn).toBe("function");
  expect(expect).toBe(bunTest.expect);
  expect(test).not.toBe(bunTest.test);
  expect(describe).not.toBe(bunTest.describe);
  expect(vitestModule.jest).toBe(bunTest.jest);
  expect(assertType(1)).toBeUndefined();
  expect(inject("x" as never)).toBeUndefined();
});

test.each([1, 2])("each %i gets no context", (n, ctx?: unknown) => {
  expect(typeof n).toBe("number");
  expect(ctx).toBeUndefined();
});
