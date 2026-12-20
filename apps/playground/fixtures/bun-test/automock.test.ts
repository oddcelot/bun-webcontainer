// Jest's module mocks in bun:test (Bun 1.5): a hoisted `jest.mock` without a factory automocks; `{ spy: true }`.
import { expect, jest, test, vi } from "bun:test";
import { af, arr, C, f, n, obj } from "./hoist-auto";
import { add, tools } from "./hoist-spy";

jest.mock("./hoist-auto");
vi.mock("./hoist-spy", { spy: true });

test("functions are mocks that return undefined, values stay", () => {
  expect([f(1), vi.isMockFunction(f), af(), n, arr, obj.n, obj.k()]).toEqual([undefined, true, undefined, 3, [], 7, undefined]);
  expect([vi.isMockFunction(C), C.s(), new C().m()]).toEqual([true, undefined, undefined]);
});

test("jest.requireActual and createMockFromModule", () => {
  expect(jest.requireActual<typeof import("./hoist-auto")>("./hoist-auto").f(1)).toBe(2);
  const m = jest.createMockFromModule<typeof import("./hoist-auto")>("./hoist-auto");
  expect([m.f(1), m.n, vi.isMockFunction(m.f)]).toEqual([undefined, 3, true]);
});

test("{ spy: true } calls through", () => {
  expect(add(1, 2)).toBe(3);
  expect(tools.twice(4)).toBe(8);
  expect(add).toHaveBeenCalledWith(1, 2);
});
