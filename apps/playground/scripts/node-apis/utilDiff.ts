// util.diff (Node 23.11, Bun 1.5): Myers' diff of two strings (by UTF-16 code unit) or two arrays of strings.
import util from "node:util";
import type { Case } from "./cases.ts";

export function utilDiffCases(t: Case) {
  const diff = (util as unknown as { diff(a: unknown, b: unknown): unknown }).diff;
  t("util.diff shape", () => [typeof diff, diff.length, diff.name]);
  const cases: [unknown, unknown][] = [
    [["a", "b"], ["a", "c"]],
    ["abc", "abx"],
    ["a😀", "a😃"],
    ["", ""],
    ["ab", ["a", "b"]],
    ["kitten sitting", "sitting kitten"],
    [["a\n", "b"], ["b", "a\n"]],
    ["xy".repeat(300), "yx".repeat(300)],
    [1, 1],
    [1, "a"],
    ["a", 1],
    [{}, []],
    [[{}, 1], [{}, 1]],
    [[NaN], [NaN]],
    [new Uint8Array([1]), [1]],
    [() => 1, "a"],
  ];
  for (const [i, [a, b]] of cases.entries()) t(`util.diff ${i}`, () => diff(a, b));
}
