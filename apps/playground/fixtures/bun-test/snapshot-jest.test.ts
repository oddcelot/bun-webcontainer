// A snapshot file in Jest's format (Bun 1.5 reads it, and writes it back in that format, sorted): what it holds is
// matched, new snapshots are added, and with --update-snapshots, entries no test asked for go (a skipped test's stay).
import { describe, expect, test } from "bun:test";

describe("saved", () => {
  test("matches", () => {
    expect({ a: 1, list: [1, 2] }).toMatchSnapshot();
    expect("text").toMatchSnapshot("hint");
  });
  test("differs", () => {
    expect({ a: 2 }).toMatchSnapshot();
  });
  test.skip("skipped", () => {
    expect(1).toMatchSnapshot();
  });
});
test("new", () => {
  expect(new Set(["x"])).toMatchSnapshot();
  expect("two\nlines").toMatchSnapshot();
});
test("item 10", () => expect(10).toMatchSnapshot());
test("item 9", () => expect(9).toMatchSnapshot());
