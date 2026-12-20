// @vitest-environment jsdom
// This project doesn't install jsdom: a warning, and the file runs without a DOM.
import { expect, test } from "bun:test";

test("no DOM without the package", () => {
  expect(typeof document).toBe("undefined");
});
