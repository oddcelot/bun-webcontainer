// `util.diff(actual, expected)`: Myers' algorithm as in Node's lib/internal/assert/myers_diff.js (and Bun's
// internal/util/diff.ts), so ties come out in the same order. Each entry is `[0, item]` (in both), `[1, item]` (only
// in `actual`) or `[-1, item]` (only in `expected`). A string is compared by UTF-16 code unit, as in Node and Bun.
//
// Bun stops this search after a number of steps and finishes with a native diff that breaks ties the same way; here
// the search runs to the end, which gives the same result.
import { codeError } from "./errors";

const received = (v: unknown) =>
  v === null ? "null" : v === undefined ? "undefined" : typeof v === "object" ? `an instance of ${(v as object).constructor?.name ?? "Object"}` : typeof v === "function" ? `function ${(v as Function).name}` : `type ${typeof v} (${String(v)})`;

function validateString(value: unknown, name: string) {
  if (typeof value !== "string") throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The "${name}" argument must be of type string. Received ${received(value)}`);
}

function validateInput(value: unknown, name: string) {
  if (!Array.isArray(value)) return validateString(value, name);
  for (let i = 0; i < value.length; i++) validateString(value[i], `${name}[${i}]`);
}

type Items = ArrayLike<string>;

// `trace[level][i]` is the furthest x on diagonal `lowest[level] + 2 * i` before `level` is searched; diagonals that no
// shortest path can still use are left out.
function myersDiff(actual: Items, expected: Items): [number, string][] {
  const actualLength = actual.length;
  const expectedLength = expected.length;
  let previous = new Int32Array(1);
  let previousLow = 1;
  const trace = [previous];
  const lowest = [previousLow];
  let low = 0;
  let high = 0;
  for (;;) {
    const current = new Int32Array((high - low) / 2 + 1);
    let nextLow = low - 1;
    let nextHigh = high + 1;
    const previousLength = previous.length;
    let above = (low + 1 - previousLow) / 2;
    let below = above > 0 ? previous[above - 1] : -1;
    for (let i = 0, diagonal = low; diagonal <= high; i++, above++, diagonal += 2) {
      const next = above < previousLength ? previous[above] : -1;
      let x = below < next ? next : below + 1;
      below = next;
      let y = x - diagonal;
      while (x < actualLength && y < expectedLength && actual[x] === expected[y]) (x++, y++);
      current[i] = x;
      // After a diagonal has used up an input, no shortest path continues along it or beyond it.
      if (x === actualLength) {
        if (y === expectedLength) return backtrack(trace, lowest, actual, expected);
        nextHigh = diagonal - 1;
        break;
      }
      if (y === expectedLength) nextLow = diagonal + 1;
    }
    trace.push(current);
    lowest.push(low);
    previous = current;
    previousLow = low;
    low = nextLow;
    high = nextHigh;
  }
}

function backtrack(trace: Int32Array[], lowest: number[], actual: Items, expected: Items) {
  let x = actual.length;
  let y = expected.length;
  const result: [number, string][] = [];
  for (let level = trace.length - 1; level >= 0; level--) {
    const row = trace[level];
    const low = lowest[level];
    let index = (x - y + 1 - low) / 2;
    if (index === row.length || (index > 0 && row[index - 1] >= row[index])) index--;
    const previousX = row[index];
    const previousY = previousX - (low + 2 * index);
    while (x > previousX && y > previousY) {
      result.push([0, actual[x - 1]]);
      x--;
      y--;
    }
    if (level > 0) {
      if (x > previousX) result.push([1, actual[--x]]);
      else result.push([-1, expected[--y]]);
    }
  }
  return result.reverse();
}

export function diff(actual: unknown, expected: unknown): [number, string][] {
  if (actual === expected) return [];
  validateInput(actual, "actual");
  validateInput(expected, "expected");
  return myersDiff(actual as Items, expected as Items);
}
