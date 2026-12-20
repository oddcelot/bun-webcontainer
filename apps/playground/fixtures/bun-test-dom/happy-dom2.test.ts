// The window of the files before with the same environment (bun test without --isolate).
// @vitest-environment happy-dom
import { expect, test } from "bun:test";

test("the window outlives a file", () => {
  expect(document.body.innerHTML).toBe("<main>left by happy-dom.test.ts</main>");
});
