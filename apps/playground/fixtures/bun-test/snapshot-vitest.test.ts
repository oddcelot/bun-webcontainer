// A Vitest test's snapshots (Bun 1.5): a new file is written in Vitest's format, its keys joined by " > ", its values
// as Vitest prints them, and sorted.
import { describe, expect, test, vi } from "vitest";

class Point {
  x = 1;
  y = 2;
}
function named() {}

describe("suite", () => {
  test("values", () => {
    expect({ b: 2, a: [1, "s"], map: new Map([[1, { k: "v" }]]), set: new Set([1]), point: new Point(), date: new Date(0), u: undefined, n: null, neg: -0, big: 10n }).toMatchSnapshot();
    expect({ fn: () => 1, named, cls: Point, mockFn: vi.fn(), re: /a\/b.c/g, err: new Error("boom"), multi: "a\nb", sym: Symbol("q"), [Symbol("key")]: 1, nested: [[], {}], bytes: new Uint8Array([1, 2]) }).toMatchSnapshot();
    expect("multi\nline `tick` ${x} \\ $").toMatchSnapshot("a hint");
    expect("one").toMatchSnapshot();
    expect(new Map()).toMatchSnapshot();
    expect({ id: 5, x: 1 }).toMatchSnapshot({ id: expect.any(Number) });
  });
});
test("z last", () => {
  expect([]).toMatchSnapshot();
  expect({}).toMatchSnapshot();
});
test("a10", () => expect(10).toMatchSnapshot());
test("a9", () => expect(9).toMatchSnapshot());
test("A capital", () => expect("A").toMatchSnapshot());
