// No comment: the run's environment (--environment, bunfig.toml's [test] environment), else none.
import { expect, test } from "bun:test";

test("no DOM", () => {
  expect(typeof document).toBe("undefined");
  expect(typeof HTMLElement).toBe("undefined");
});
