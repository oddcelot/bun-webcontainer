// "@jest/globals" is bun:test itself (Bun 1.5): Jest's ways, where Vitest's differ.
import * as jestGlobals from "@jest/globals";
import * as bunTest from "bun:test";
import { beforeEach, describe, expect, jest, test } from "@jest/globals";

const counted = jest.fn();
let tornDown = 0;
beforeEach(() => {
  counted();
  return () => void tornDown++;
});

describe("@jest/globals", () => {
  test("exports bun:test's", () => {
    for (const k of ["test", "it", "describe", "expect", "jest", "vi", "mock", "spyOn", "beforeEach", "afterAll", "xit", "xtest", "xdescribe", "onTestFinished", "expectTypeOf", "setSystemTime", "setDefaultTimeout"])
      expect(jestGlobals[k as keyof typeof jestGlobals]).toBe(bunTest[k as keyof typeof bunTest]);
  });
  test("a test's first parameter is done", (done) => {
    expect(typeof done).toBe("function");
    done();
  });
  test("mocks aren't cleared between tests", () => {
    expect(counted).toHaveBeenCalledTimes(3);
  });
  test("a function a beforeEach returns doesn't run", () => {
    expect(tornDown).toBe(0);
  });
});
