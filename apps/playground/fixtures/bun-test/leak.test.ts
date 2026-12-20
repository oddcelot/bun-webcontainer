// Runs after hoist.test.ts: what that file left (a spy, a variable, fake timers, a module mock) ended with it (Bun 1.5).
import { expect, test, vi } from "vitest";
import { a } from "./hoist-dep";
import { name } from "./hoist-other";

vi.mock("./hoist-dep", async (importOriginal) => ({ ...(await importOriginal<typeof import("./hoist-dep")>()), a: 7 }));

test("the other file's spy, variables and fake timers are gone", () => {
  expect(Math.max(1, 2)).toBe(2);
  expect(process.env.HOIST_LEFT).toBe(undefined);
  expect(vi.isFakeTimers()).toBe(false);
});

test("its module mocks too, and this file's own apply", () => {
  expect(name).toBe("real");
  expect(a).toBe(7);
});
