// @vitest-environment edge-runtime
import { expect, test } from "bun:test";

test("runs without a DOM", () => {
  expect(typeof document).toBe("undefined");
});
