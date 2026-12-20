import { charDiff, isUtf8Cont } from "./charDiff";
import { fakeTimers, real, realNow, resetFakeTimers, useVitestFakeTimers } from "./fakeTimers";
import { dedent, domNodesEqual, prettyFormat, printDom, serialize, skipBalanced, skipLiteral, SnapshotFile, withMatchers, type SnapshotCounts, type SnapshotIO } from "./snapshot";
import { bunInspect, formatLog } from "../inspect";
import { inspect, isDeepStrictEqual } from "./util";
import { TEST_ENVIRONMENTS, type TestEnvironmentName, type TestOptions } from "../../testArgs";
import { EnvironmentError, environmentPragmas, testEnvironments } from "./testEnvironment";
import type { MockHost } from "./module";

// `bun:test`: a compact Jest-style runner. Files register suites while they load; `runTestFiles` loads each file in
// turn, runs what it registered and reports in the style of `bun test`. Coverage is worker/coverage.ts; not supported: --watch.

type Fn = (done?: (err?: unknown) => void) => unknown;
/** `body`: whether it was given a function (a `test.todo` without one doesn't run with `--todo`). */
type Case = { kind: "case"; name: string; fn: Fn; body: boolean; mode: Mode; timeout: number; failing: boolean; vitest: boolean; fixtures?: Fixtures; param?: Param };
/** What `test.skip.failing` and friends have said so far: the mode, and `.failing`; `vitest`: the function is `"vitest"`'s (test.ts vitestModule). `.concurrent` and `.serial` change nothing here (tests run in turn). */
type Flags = { mode: Mode; failing: boolean; vitest: boolean; fixtures?: Fixtures; row?: { value: unknown } };
type Suite = { kind: "suite"; name: string; parent?: Suite; items: (Suite | Case)[]; mode: Mode; hooks: Record<Hook, Fn[]> };
type Mode = "run" | "skip" | "todo" | "only";
type Hook = "beforeAll" | "beforeEach" | "afterEach" | "afterAll" | "aroundEach" | "aroundAll";

const newSuite = (name: string, parent?: Suite, mode: Mode = "run"): Suite => ({ kind: "suite", name, parent, items: [], mode, hooks: { beforeAll: [], beforeEach: [], afterEach: [], afterAll: [], aroundEach: [], aroundAll: [] } });

let root = newSuite("");
let current = root;
let expectCalls = 0;
let defaultTimeout = 5000;

// ---- formatting ----

/** Code point order, as Bun sorts property names (`"10"` before `"2"`, unlike `Object.keys`). */
function byCodePoint(a: string, b: string): number {
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Bun's value format: JSON-like, one entry per line, trailing commas. `forDiff`: as Bun's diffs (JestPrettyFormat)
 * print it, the keys in code point order and strings in quotes as they are (not escaped; one of several lines inside
 * an object or array on lines of its own, unindented).
 */
function pretty(v: unknown, ind = "", seen: unknown[] = [], forDiff = false): string {
  if (typeof v === "string") return !forDiff ? JSON.stringify(v) : seen.length && v.includes("\n") ? `\n"${v}"\n` : `"${v}"`;
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v !== "object" || v === null) return typeof v === "function" ? `[Function: ${v.name || "(anonymous)"}]` : String(v);
  if (v instanceof Asym) return v.label;
  if (seen.includes(v)) return "[Circular]";
  // A DOM node as markup: on lines of its own in a diff, on one in a message.
  const dom = printDom(v, forDiff ? "indented" : "min", forDiff ? "bun" : "jest", (x, indent) => pretty(x, "  ".repeat(indent), [...seen, v], forDiff), ind.length / 2);
  if (dom !== undefined) return dom;
  // Bun prints these three by what `toJSON()` gives (URLSearchParams) or as empty (Headers, URL).
  if (v instanceof URLSearchParams) return JSON.stringify(paramsJSON(v));
  if (v instanceof Headers) return "Headers {}";
  if (v instanceof URL) return "URL {}";
  const proto = Object.getPrototypeOf(v);
  const isArr = Array.isArray(v);
  if (!isArr && proto !== Object.prototype && proto !== null) return inspect(v, { depth: 2 });
  const inner = (x: unknown) => pretty(x, ind + "  ", [...seen, v], forDiff);
  const keys = Object.keys(v);
  if (forDiff) keys.sort(byCodePoint);
  const entries = isArr ? (v as unknown[]).map(inner) : keys.map((k) => `${JSON.stringify(k)}: ${inner((v as Record<string, unknown>)[k])}`);
  const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
  return entries.length ? `${open}\n${entries.map((e) => `${ind}  ${e},\n`).join("")}${ind}${close}` : open + close;
}

/** What native Bun's diff printer (test_runner/diff/printDiff.rs) does for a person, not an agent. */
const DIFF = { chunkOver: 2 * 1024, context: 5, truncateOver: 2 * 1024, truncateKeep: 100 };
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** Whether diffs are coloured, as Bun colours them on a terminal: the console's `bun test`, not a spawned one's pipe. */
let diffColors = true;

const ANSI = { red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", dim: "\x1b[2m", invert: "\x1b[7m", brightWhite: "\x1b[97m", reset: "\x1b[0m" };
/** A row's prefix and colours: `- ` green for the expected side, `+ ` red for the received one, dim context. */
type Style = { prefix: string; prefixColor: string; textColor: string };
const INSERTED: Style = { prefix: "+ ", prefixColor: ANSI.red, textColor: ANSI.red };
const REMOVED: Style = { prefix: "- ", prefixColor: ANSI.green, textColor: ANSI.green };
const EQUAL: Style = { prefix: "  ", prefixColor: "", textColor: ANSI.dim };
const SINGLE_INSERTED: Style = { ...INSERTED, prefix: "Received: ", prefixColor: "" };
const SINGLE_REMOVED: Style = { ...REMOVED, prefix: "Expected: ", prefixColor: "" };

const NEWLINE = 10;
function maxLineLen(text: Uint8Array): number {
  let max = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i++) if (i === text.length || text[i] === NEWLINE) (max = Math.max(max, i - start)), (start = i + 1);
  return max;
}

/** Bun's `Printer`: the rows of a diff, with colours or without. */
class DiffPrinter {
  out = "";
  constructor(readonly colors: boolean) {}
  color(c: string) {
    if (this.colors) this.out += c;
  }
  bytes(b: Uint8Array) {
    this.out += fromUtf8.decode(b);
  }
  prefix(style: Style) {
    this.color(style.prefixColor);
    this.out += style.prefix;
    this.color(ANSI.reset);
  }
  /** `text` as whole rows: prefix, content, newline for each line. */
  rows(text: Uint8Array, style: Style) {
    this.prefix(style);
    this.segment(text, style);
    this.out += "\n";
  }
  /** `text` continuing the current row; a line break in it starts a new row with `style`'s prefix. Lines over 2 KiB lose their middle. */
  segment(text: Uint8Array, style: Style) {
    this.color(style.textColor);
    let start = 0;
    for (;;) {
      let end = text.indexOf(NEWLINE, start);
      if (end < 0) end = text.length;
      const line = text.subarray(start, end);
      if (line.length <= DIFF.truncateOver) this.bytes(line);
      else this.truncatedLine(line, style);
      if (end === text.length) break;
      this.color(ANSI.reset);
      this.out += "\n";
      this.prefix(style);
      this.color(style.textColor);
      start = end + 1;
    }
    this.color(ANSI.reset);
  }
  truncatedLine(line: Uint8Array, style: Style) {
    let head = DIFF.truncateKeep;
    let tail = line.length - DIFF.truncateKeep;
    while (head > 0 && isUtf8Cont(line, head)) head--;
    while (isUtf8Cont(line, tail)) tail++;
    this.bytes(line.subarray(0, head));
    this.color(ANSI.reset);
    this.color(ANSI.brightWhite);
    this.out += `... (${tail - head} bytes truncated) ...`;
    this.color(ANSI.reset);
    this.color(style.textColor);
    this.bytes(line.subarray(tail));
  }
  withoutHighlight(removed: Uint8Array, inserted: Uint8Array, rs: Style, is: Style, singleLine: boolean) {
    this.prefix(rs);
    this.segment(removed, REMOVED);
    this.out += "\n";
    this.prefix(is);
    this.segment(inserted, INSERTED);
    if (!singleLine) this.out += "\n";
  }
  /**
   * A change: what it removes, then what it inserts, the characters that changed highlighted (with a background
   * where only whitespace changed). Without colours that shows only where a line over 2 KiB is cut, as each piece
   * is cut on its own.
   */
  modified(removed: Uint8Array, inserted: Uint8Array, singleLine: boolean) {
    const [rs, is] = singleLine ? [SINGLE_REMOVED, SINGLE_INSERTED] : [REMOVED, INSERTED];
    const larger = Math.max(removed.length, inserted.length);
    const smaller = Math.min(removed.length, inserted.length);
    if (larger > 30 && smaller * 3 < larger) return this.withoutHighlight(removed, inserted, rs, is, singleLine);
    if (!this.colors && maxLineLen(removed) <= DIFF.truncateOver && maxLineLen(inserted) <= DIFF.truncateOver) return this.withoutHighlight(removed, inserted, rs, is, singleLine);
    const hunks = charDiff(removed, inserted);
    const del = hunks.reduce((n, h) => n + h.aHi - h.aLo, 0);
    const ins = hunks.reduce((n, h) => n + h.bHi - h.bLo, 0);
    // More than 2/3 of one side changed, or one long line shredded into an edit every few characters: noise.
    const noise =
      (del > 10 && del > Math.floor(removed.length / 3) * 2) ||
      (ins > 10 && ins > Math.floor(inserted.length / 3) * 2) ||
      (!removed.includes(NEWLINE) && !inserted.includes(NEWLINE) && hunks.length > 32 && hunks.length * 16 > smaller);
    const splits = hunks.some((h) => isUtf8Cont(removed, h.aLo) || isUtf8Cont(removed, h.aHi) || isUtf8Cont(inserted, h.bLo) || isUtf8Cont(inserted, h.bHi));
    if (noise || splits) return this.withoutHighlight(removed, inserted, rs, is, singleLine);
    const side = (text: Uint8Array, style: Style, whitespace: Style, lo: "aLo" | "bLo", hi: "aHi" | "bHi") => {
      let prev = 0;
      for (const h of hunks) {
        if (h[lo] > prev) this.segment(text.subarray(prev, h[lo]), style);
        const changed = text.subarray(h[lo], h[hi]);
        if (changed.length) this.segment(changed, changed.every((c) => c <= 0x20 || c === 0x7f) ? whitespace : style);
        prev = h[hi];
      }
      if (text.length > prev) this.segment(text.subarray(prev), style);
    };
    this.prefix(rs);
    side(removed, REMOVED, { ...REMOVED, textColor: ANSI.green + ANSI.invert }, "aLo", "aHi");
    this.out += "\n";
    this.prefix(is);
    side(inserted, INSERTED, { ...INSERTED, textColor: ANSI.red + ANSI.invert }, "bLo", "bHi");
    if (!singleLine) this.out += "\n";
  }
}

type Segment = { kind: "equal"; lines: string[] } | { kind: "change"; removed: string[]; inserted: string[] } | { kind: "skipped"; count: number };

/**
 * Bun's line diff of two texts: every line, `- ` for the expected side and `+ ` for the received one, then the
 * `- Expected  - n` / `+ Received  + n` totals. Over 2 KiB, only 5 lines of context around each change remain, under
 * hunk headers (`@@ -2,3 +2,6 @@`). From a line-level LCS; two single lines are `Expected:` and `Received:`.
 */
function diffText(expectedText: string, receivedText: string): string {
  const p = new DiffPrinter(diffColors);
  if (!expectedText.includes("\n") && !receivedText.includes("\n")) {
    p.modified(utf8.encode(expectedText), utf8.encode(receivedText), true);
    return p.out;
  }
  const a = expectedText.split("\n");
  const b = receivedText.split("\n");
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  // Runs of equal lines, and between them each change: what it removes, then what it inserts.
  let segments: Segment[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const s = segments.at(-1);
    if (i < a.length && j < b.length && a[i] === b[j]) {
      if (s?.kind === "equal") s.lines.push(a[i]);
      else segments.push({ kind: "equal", lines: [a[i]] });
      i++;
      j++;
      continue;
    }
    const change = s?.kind === "change" ? s : (segments[segments.push({ kind: "change", removed: [], inserted: [] }) - 1] as Segment & { kind: "change" });
    if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) change.removed.push(a[i++]);
    else change.inserted.push(b[j++]);
  }
  if (utf8.encode(expectedText).length > DIFF.chunkOver || utf8.encode(receivedText).length > DIFF.chunkOver) {
    // Only the context next to each change remains of an equal run.
    const n = segments.length;
    segments = segments.flatMap((s, k): Segment[] => {
      if (s.kind !== "equal") return [s];
      const head = k > 0 ? DIFF.context : 0;
      const tail = k + 1 < n ? DIFF.context : 0;
      if (s.lines.length <= head + tail) return [s];
      return [
        ...(head ? [{ kind: "equal" as const, lines: s.lines.slice(0, head) }] : []),
        { kind: "skipped" as const, count: s.lines.length - head - tail },
        ...(tail ? [{ kind: "equal" as const, lines: s.lines.slice(-tail) }] : []),
      ];
    });
  }
  const text = (lines: string[]) => utf8.encode(lines.join("\n"));
  let oldLine = 1;
  let newLine = 1;
  let minus = 0;
  let plus = 0;
  // A hunk header starts each group of rows after elided lines (and the first, if any were elided).
  let header = segments.some((s) => s.kind === "skipped");
  for (const [k, s] of segments.entries()) {
    if (s.kind === "skipped") {
      header = true;
      oldLine += s.count;
      newLine += s.count;
      continue;
    }
    if (header) {
      header = false;
      let nOld = 0;
      let nNew = 0;
      for (const t of segments.slice(k)) {
        if (t.kind === "skipped") break;
        nOld += t.kind === "equal" ? t.lines.length : t.removed.length;
        nNew += t.kind === "equal" ? t.lines.length : t.inserted.length;
      }
      p.color(ANSI.yellow);
      p.out += `@@ -${oldLine},${nOld} +${newLine},${nNew} @@`;
      p.color(ANSI.reset);
      p.out += "\n";
    }
    if (s.kind === "equal") {
      p.rows(text(s.lines), EQUAL);
      oldLine += s.lines.length;
      newLine += s.lines.length;
    } else {
      if (s.removed.length && s.inserted.length) p.modified(text(s.removed), text(s.inserted), false);
      else if (s.removed.length) p.rows(text(s.removed), REMOVED);
      else p.rows(text(s.inserted), INSERTED);
      oldLine += s.removed.length;
      newLine += s.inserted.length;
      minus += s.removed.length;
      plus += s.inserted.length;
    }
  }
  p.out += "\n";
  p.color(REMOVED.prefixColor);
  p.out += `- Expected  - ${minus}`;
  p.color(ANSI.reset);
  p.out += "\n";
  p.color(INSERTED.prefixColor);
  p.out += `+ Received  + ${plus}`;
  p.color(ANSI.reset);
  return p.out;
}
const diff = (expected: unknown, received: unknown) => diffText(pretty(expected, "", [], true), pretty(received, "", [], true));

// ---- equality ----

class Asym {
  constructor(
    public label: string,
    public test: (v: unknown) => boolean,
  ) {}
}

/** Bun's `URLSearchParams#toJSON()`: each name once, its values an array if it has several. */
function paramsJSON(p: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const k of new Set(p.keys())) {
    const all = p.getAll(k);
    out[k] = all.length > 1 ? all : all[0];
  }
  return out;
}

function equals(a: unknown, b: unknown, strict = false): boolean {
  if (a instanceof Asym) return a.test(b);
  if (b instanceof Asym) return b.test(a);
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  // DOM nodes: by isEqualNode() (Bun 1.5).
  const nodes = domNodesEqual(a, b, strict ? "strict" : "equal");
  if (nodes !== undefined) return nodes;
  if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (a instanceof Date || a instanceof RegExp || a instanceof Map || a instanceof Set || ArrayBuffer.isView(a)) return isDeepStrictEqual(a, b, false);
  // As Bun compares them: by their entries (a name's values in order, names in any order), or by `href`.
  if (a instanceof URLSearchParams || b instanceof URLSearchParams) return a instanceof URLSearchParams && b instanceof URLSearchParams && equals(paramsJSON(a), paramsJSON(b), strict);
  if (a instanceof Headers || b instanceof Headers) return a instanceof Headers && b instanceof Headers && equals(Object.fromEntries(a), Object.fromEntries(b), strict);
  if (a instanceof URL || b instanceof URL) return a instanceof URL && b instanceof URL && a.href === b.href;
  if (a instanceof Error && b instanceof Error && (a.message !== b.message || a.name !== b.name)) return false;
  const keys = (o: object) => Object.keys(o).filter((k) => strict || (o as Record<string, unknown>)[k] !== undefined);
  const ka = keys(a);
  const kb = keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => k in b && equals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], strict));
}

/** `expect.arrayContaining`: `v` is an array with an equal of each of `a`. */
const containsAll = (v: unknown, a: unknown[]) => Array.isArray(v) && a.every((x) => v.some((y) => equals(y, x)));

/** `toMatchObject`: every property of `sub` is in `obj` (recursively), arrays element by element. */
function subset(obj: unknown, sub: unknown): boolean {
  if (sub instanceof Asym) return sub.test(obj);
  if (typeof sub !== "object" || sub === null || typeof obj !== "object" || obj === null) return equals(obj, sub);
  const nodes = domNodesEqual(obj, sub, "match");
  if (nodes !== undefined) return nodes;
  if (Array.isArray(sub)) return Array.isArray(obj) && obj.length === sub.length && sub.every((s, i) => subset(obj[i], s));
  return Object.keys(sub).every((k) => subset((obj as Record<string, unknown>)[k], (sub as Record<string, unknown>)[k]));
}

// ---- matchers ----

/**
 * What a matcher found. `message` (with `args`, the signature's arguments): the whole text after the signature, as
 * the matchers whose report Bun words itself print it; else it is built from `expected`/`received` and `label`.
 */
type Result = { pass: boolean; expected?: unknown; received?: unknown; label?: string; rlabel?: string; diff?: boolean; noArg?: boolean; custom?: { args?: string; message: string }; args?: string; message?: string };
/** `name`: the matcher's own name (`toThrow` for `toThrowError`), as its signature prints it. */
/** `label`: expect()'s message, which takes the signature's place; `polled`: an attempt of expect.poll (not counted). */
type Ctx = { mode?: "resolves" | "rejects"; not?: boolean; name?: string; label?: string; polled?: boolean };
const num = (v: unknown, name: string) => {
  if (typeof v !== "number" && typeof v !== "bigint") throw new TypeError(`expect(received).${name}(): received value must be a number or bigint`);
  return v;
};
const isObject = (v: unknown) => typeof v === "object" && v !== null;
const lenOf = (v: unknown) => (v as { length?: number } | null)?.length;

/** A value in a matcher's message, as Bun's console prints it (`[ 1, "a" ]`, objects over lines). */
const show = (v: unknown) => bunInspect(v);
/** The signature of the matcher `ctx` runs, with `args` between the parentheses. */
const sigOf = (ctx: Ctx, args: string) => `expect(received)${ctx.not ? ".not" : ""}.${ctx.name}(${args})`;

type MockState = { calls: unknown[][]; results: { type: string; value: unknown }[]; settledResults: { type: string; value: unknown }[]; invocationCallOrder: number[] };
const isMock = (v: unknown): v is { mock: MockState } => typeof v === "function" && isObject((v as { mock?: unknown }).mock);
/** A mock's state; Bun's errors for anything else (`with`: the matchers that take arguments word theirs as a matcher error). */
function mockOf(v: unknown, ctx: Ctx, args = ""): MockState {
  if (isMock(v)) return v.mock;
  if (!args) throw new ExpectError(`Expected value must be a mock function: ${show(v)}`);
  throw new ExpectError(`${sigOf(ctx, args)}\n\nMatcher error: received value must be a mock function\nReceived: ${show(v)}`);
}
const callsOf = (v: unknown, ctx: Ctx = { name: "toHaveBeenCalled" }) => mockOf(v, ctx).calls;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Bun's list of each call's arguments (or each value), numbered, when no single one compares. */
const callList = (expected: unknown, values: unknown[]) => `    Expected: ${show(expected)}\n    Received:\n${values.map((v, i) => `              ${i + 1}: ${show(v)}`).join("\n")}\n`;

/** `toHaveBeenCalledWith` and the matchers like it: arguments `a` against the calls of `r`. */
function calledWith(kind: "any" | "last" | "nth" | "once") {
  const args = kind === "nth" ? "n, ...expected" : "...expected";
  return (r: unknown, ...rest: unknown[]) =>
    (ctx: Ctx): Result => {
      const calls = mockOf(r, ctx, args).calls;
      const n = kind === "nth" ? Number(rest[0]) : 0;
      const a = kind === "nth" ? rest.slice(1) : rest;
      const pick = kind === "last" ? calls.at(-1) : kind === "nth" ? calls[n - 1] : calls[0];
      const pass = kind === "any" ? calls.some((c) => equals(c, a)) : kind === "once" ? calls.length === 1 && equals(calls[0], a) : pick !== undefined && equals(pick, a);
      let message: string;
      if (ctx.not) {
        const what = { any: "Expected mock function not to have been called with", last: "Expected last call not to be with", nth: `Expected call #${n} not to be with`, once: "Expected mock function not to have been called exactly once with" }[kind];
        message = `${what}: ${show(a)}\nBut it was.`;
      } else if (kind === "nth" && pick === undefined) message = `The mock function was called ${plural(calls.length, "time")}, but call ${n} was requested.`;
      else if (!calls.length) message = `Expected: ${show(a)}\nBut it was not called.`;
      else if (kind === "any" && calls.length > 1) message = `${callList(a, calls)}\n    Number of calls: ${calls.length}\n`;
      else if (kind === "once" && calls.length > 1) message = `${callList(a, calls)}\n    Expected number of calls: 1\n    Received number of calls: ${calls.length}\n`;
      else message = `${kind === "nth" ? `Call #${n}:\n` : ""}${diff(a, pick)}\n`;
      return { pass, args, message };
    };
}

/** `toHaveBeenCalledBefore` / `toHaveBeenCalledAfter`: by the first calls' places among all mocks' calls. */
function calledOrder(before: boolean) {
  return (r: unknown, e: unknown) =>
    (ctx: Ctx): Result => {
      const mr = mockOf(r, ctx, "expected");
      if (!isMock(e)) throw new ExpectError(`${sigOf(ctx, "expected")}\n\nMatcher error: expected value must be a mock function\nExpected: ${show(e)}`);
      const fr = mr.invocationCallOrder[0];
      const fe = e.mock.invocationCallOrder[0];
      const pass = fr !== undefined && fe !== undefined && (before ? fr < fe : fr > fe);
      const at = (i: number | undefined) => (i === undefined ? "(no calls)" : `invocation ${i}`);
      const message = `Expected the first call of received ${ctx.not ? "not " : ""}to be ${before ? "before" : "after"} the first call of expected\n\nFirst call of received: ${at(fr)}\nFirst call of expected: ${at(fe)}\n`;
      return { pass, args: "expected", message };
    };
}

/** The values a mock's calls resolved to (or returned, not being promises), and how many calls it had. */
const resolvedOf = (r: unknown, ctx: Ctx, args: string) => {
  const m = mockOf(r, ctx, args);
  return { settled: m.settledResults, values: m.settledResults.filter((s) => s.type === "fulfilled").map((s) => s.value), calls: m.calls.length };
};

/** `toHaveResolved` / `toHaveResolvedTimes`: the count, its comparison lined up as Bun does. */
function resolvedCount(r: unknown, ctx: Ctx, op: string, want: number | undefined) {
  const { values, calls } = resolvedOf(r, ctx, want === undefined ? "" : "expected");
  const pass = want === undefined ? values.length >= 1 : values.length === want;
  const shown = ctx.not ? (want === undefined ? "< 1" : `!= ${want}`) : op;
  const pad = " ".repeat(shown.indexOf(" ") + 1);
  const message = `Expected number of resolved calls: ${shown}\nReceived number of resolved calls: ${pad}${values.length}\nReceived number of calls:          ${pad}${calls}\n`;
  return { pass, args: want === undefined ? "" : "expected", message };
}

/** The type names `toBeTypeOf` takes. */
const TYPES = ["function", "object", "bigint", "boolean", "number", "string", "symbol", "undefined"];

/** `toThrow`: what was expected of the error (by `e`), against `err` (or the function's return value if it didn't throw). */
function thrownResult(e: unknown, threw: boolean, err: unknown, ctx: Ctx, returned: string): Result {
  const msg = isObject(err) && "message" in (err as object) ? String((err as Error).message) : String(err);
  const kind = e === undefined ? "any" : typeof e === "string" ? "substring" : e instanceof RegExp ? "pattern" : typeof e === "function" ? "constructor" : "message";
  const expectedMessage = kind === "message" ? String((e as { message?: unknown })?.message) : "";
  const pass =
    threw &&
    (kind === "any" ||
      (kind === "substring" ? msg.includes(e as string) : kind === "pattern" ? (e as RegExp).test(msg) : kind === "constructor" ? err instanceof (e as Function) : msg === expectedMessage));
  const not = ctx.not ? "not " : "";
  const head =
    kind === "substring" ? `Expected substring: ${not}${show(e)}` : kind === "pattern" ? `Expected pattern: ${not}${show(e)}` : kind === "constructor" ? `Expected constructor: ${not}${(e as Function).name}` : `Expected message: ${not}${show(expectedMessage)}`;
  const args = kind === "any" ? "" : "expected";
  let message: string;
  if (ctx.not) {
    if (kind === "any") message = err instanceof Error ? `Error name: ${show(err.name)}\nError message: ${show(err.message)}\n` : `Thrown value: ${show(err)}\n`;
    else if (kind === "message") message = `${head}\n`;
    else message = `${head}${kind === "constructor" ? "\n" : ""}\nReceived message: ${show(msg)}\n`;
  } else if (!threw) message = `${kind === "any" ? "" : `${head}\n\n`}Received function did not throw\nReceived value: ${returned}\n`;
  else if (kind === "constructor") message = `${head}\nReceived constructor: ${(err as { constructor?: { name?: string } })?.constructor?.name}\n\nReceived message: ${show(msg)}\n`;
  else message = `${head}\nReceived message: ${show(msg)}\n`;
  return { pass, args, message };
}

const isThenable = (v: unknown): v is PromiseLike<unknown> => (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";

const matchers: Record<string, (r: any, ...a: any[]) => Result | ((ctx: Ctx) => Result | Promise<Result>)> = {
  // Two values that aren't objects print as Bun's diff does (`Expected:`/`Received:`, or lines for multi-line strings).
  toBe: (r, e) => ({ pass: Object.is(r, e), expected: e, received: r, diff: !isObject(r) && !isObject(e) }),
  toEqual: (r, e) => ({ pass: equals(r, e), expected: e, received: r, diff: true }),
  toStrictEqual: (r, e) => ({ pass: equals(r, e, true), expected: e, received: r, diff: true }),
  toBeTruthy: (r) => ({ pass: !!r, received: r, label: "Expected truthy" }),
  toBeFalsy: (r) => ({ pass: !r, received: r, label: "Expected falsy" }),
  toBeNull: (r) => ({ pass: r === null, expected: null, received: r }),
  toBeUndefined: (r) => ({ pass: r === undefined, expected: undefined, received: r }),
  toBeDefined: (r) => ({ pass: r !== undefined, received: r, label: "Expected defined" }),
  toBeNaN: (r) => ({ pass: Number.isNaN(r), received: r, label: "Expected NaN" }),
  toBeGreaterThan: (r, e) => ({ pass: num(r, "toBeGreaterThan") > e, expected: e, received: r, label: "Expected greater than" }),
  toBeGreaterThanOrEqual: (r, e) => ({ pass: num(r, "toBeGreaterThanOrEqual") >= e, expected: e, received: r, label: "Expected greater than or equal" }),
  toBeLessThan: (r, e) => ({ pass: num(r, "toBeLessThan") < e, expected: e, received: r, label: "Expected less than" }),
  toBeLessThanOrEqual: (r, e) => ({ pass: num(r, "toBeLessThanOrEqual") <= e, expected: e, received: r, label: "Expected less than or equal" }),
  toBeCloseTo: (r, e, digits = 2) => ({ pass: Math.abs(Number(num(r, "toBeCloseTo")) - e) < 10 ** -digits / 2, expected: e, received: r, label: `Expected (precision ${digits})` }),
  toBeInstanceOf: (r, e) => ({ pass: r instanceof e, expected: e?.name ?? e, received: r, label: "Expected constructor" }),
  toContain: (r, e) => ({ pass: typeof r === "string" ? r.includes(e) : [...(r as Iterable<unknown>)].includes(e), expected: e, received: r, label: "Expected to contain" }),
  toContainEqual: (r, e) => ({ pass: [...(r as Iterable<unknown>)].some((x) => equals(x, e)), expected: e, received: r, label: "Expected to contain equal" }),
  toHaveLength: (r, e) => ({ pass: lenOf(r) === e, expected: e, received: lenOf(r), label: "Expected length" }),
  toHaveProperty: (r, path, ...val) => {
    const keys = Array.isArray(path) ? path : String(path).split(/[.[\]]+/).filter(Boolean);
    let cur = r;
    let found = r !== null && r !== undefined;
    for (const k of keys) {
      if (cur === null || cur === undefined || !(k in Object(cur))) found = false;
      cur = found ? (cur as Record<string, unknown>)[k] : undefined;
    }
    return { pass: found && (!val.length || equals(cur, val[0])), expected: val.length ? val[0] : path, received: val.length ? cur : r, label: val.length ? "Expected" : "Expected path" };
  },
  toMatch: (r, e) => ({ pass: typeof r === "string" && (e instanceof RegExp ? e.test(r) : r.includes(e)), expected: e, received: r, label: "Expected to match" }),
  toMatchObject: (r, e) => ({ pass: subset(r, e), expected: e, received: r, diff: isObject(e) }),
  // A function that returns a promise (an async one) throws when the promise rejects: the matcher's promise settles
  // then (Bun 1.5), and the test waits for it even if nothing awaits it.
  toThrow: (r, e) => (ctx) => {
    if (ctx.mode === "rejects") return thrownResult(e, true, r, ctx, "");
    if (typeof r !== "function") throw new ExpectError("Expected value must be a function");
    let returned: unknown;
    try {
      returned = r();
    } catch (x) {
      return thrownResult(e, true, x, ctx, "");
    }
    if (isThenable(returned))
      return Promise.resolve(returned).then(
        () => thrownResult(e, false, undefined, ctx, "Promise { <resolved> }"),
        (x) => thrownResult(e, true, x, ctx, ""),
      );
    return thrownResult(e, false, undefined, ctx, show(returned));
  },
  toHaveBeenCalled: (r) => (ctx) => {
    const n = callsOf(r, ctx).length;
    return { pass: n > 0, args: "", message: `Expected number of calls: ${ctx.not ? "0" : ">= 1"}\nReceived number of calls: ${n}\n` };
  },
  toHaveBeenCalledTimes: (r, e) => (ctx) => {
    const n = callsOf(r, ctx).length;
    return { pass: n === e, args: "expected", message: `Expected number of calls: ${ctx.not ? "not " : ""}${e}\nReceived number of calls: ${n}\n` };
  },
  toHaveBeenCalledWith: calledWith("any"),
  toHaveBeenLastCalledWith: calledWith("last"),
  toHaveBeenNthCalledWith: calledWith("nth"),
  toHaveBeenCalledExactlyOnceWith: calledWith("once"),
  toHaveBeenCalledBefore: calledOrder(true),
  toHaveBeenCalledAfter: calledOrder(false),
  toBeTypeOf: (r, t) => (ctx) => {
    if (!TYPES.includes(t)) throw new TypeError(`toBeTypeOf() requires a valid type string argument ('${TYPES.join("', '")}')`);
    const type = r === null ? "object" : typeof r;
    return { pass: type === t, args: "", message: `Expected type: ${ctx.not ? "not " : ""}${show(t)}\nReceived type: ${show(type)}\nReceived value: ${show(r)}\n` };
  },
  toBePositive: (r) => ({ pass: typeof r === "number" && r > 0, args: "", message: `Received: ${show(r)}\n` }),
  toBeNegative: (r) => ({ pass: typeof r === "number" && r < 0, args: "", message: `Received: ${show(r)}\n` }),
  toHaveResolved: (r) => (ctx) => resolvedCount(r, ctx, ">= 1", undefined),
  toHaveResolvedTimes: (r, n) => (ctx) => resolvedCount(r, ctx, `== ${n}`, n),
  toHaveResolvedWith: (r, e) => (ctx) => {
    const { settled, values, calls } = resolvedOf(r, ctx, "expected");
    const pass = values.some((v) => equals(v, e));
    let message: string;
    if (ctx.not) message = `Expected mock function not to have resolved with: ${show(e)}\n`;
    else if (!calls) message = `Expected: ${show(e)}\nBut it was not called.`;
    else if (calls === 1 && values.length === 1) message = `Expected: ${show(e)}\nReceived: ${show(values[0])}`;
    else {
      // Every call, a rejected one with its error.
      const each = settled.map((s, i) => `              ${i + 1}: ${s.type === "rejected" ? `function call rejected with: ${failure(s.value)}` : show(s.value)}`);
      message = `    Expected: ${show(e)}\n    Received:\n${each.join("\n")}\n\n    Number of resolved calls: ${values.length}\n    Number of calls:          ${calls}\n`;
    }
    return { pass, args: "expected", message };
  },
  toHaveLastResolvedWith: (r, e) => (ctx) => {
    const { settled } = resolvedOf(r, ctx, "expected");
    const last = settled.at(-1);
    const pass = last?.type === "fulfilled" && equals(last.value, e);
    let message: string;
    if (ctx.not) message = `The last call was expected not to resolve with: ${show(e)}\nBut it did.\n`;
    else if (!last) message = "The mock function was not called.";
    else message = `The last call:\nExpected: ${show(e)}\nReceived: ${show(last.value)}`;
    return { pass, args: "expected", message };
  },
  toHaveNthResolvedWith: (r, n, e) => (ctx) => {
    const { settled } = resolvedOf(r, ctx, "n, expected");
    const call = settled[n - 1];
    const pass = call?.type === "fulfilled" && equals(call.value, e);
    let message: string;
    if (ctx.not) message = `Call ${n} was expected not to resolve with: ${show(e)}\nBut it did.\n`;
    else if (!call) message = `The mock function was called ${plural(settled.length, "time")}, but call ${n} was requested.\n`;
    else if (call.type === "rejected") message = `Call ${n} rejected with: ${failure(call.value)}\n`;
    else message = `Call ${n}:\nExpected: ${show(e)}\nReceived: ${show(call.value)}`;
    return { pass, args: "n, expected", message };
  },
};
matchers.toBeTrue = (r) => ({ pass: r === true, expected: true, received: r });
matchers.toBeFalse = (r) => ({ pass: r === false, expected: false, received: r });
matchers.toHaveBeenCalledOnce = (r) => (ctx) => {
  const n = callsOf(r, ctx).length;
  return { pass: n === 1, args: "expected", message: `Expected number of calls: ${ctx.not ? "not " : ""}1\nReceived number of calls: ${n}\n` };
};
/** jest-extended's object matchers: own keys (`toContainAllKeys`: exactly those) and own values, compared as `toEqual` does. */
const keysOf = (v: unknown) => (isObject(v) ? Object.keys(v as object) : []);
const valuesOf = (v: unknown) => (isObject(v) ? Object.values(v as object) : []);
const hasKey = (r: unknown, k: unknown) => isObject(r) && Object.hasOwn(r as object, k as PropertyKey);
const hasValue = (r: unknown, v: unknown) => valuesOf(r).some((x) => equals(x, v));
const containing = (what: string, pass: boolean, e: unknown, received: unknown) => (ctx: Ctx): Result => ({
  pass,
  args: "expected",
  message: `Expected to ${ctx.not ? "not " : ""}${what}: ${show(e)}\nReceived: ${show(received)}\n`,
});
Object.assign(matchers, {
  toContainKey: (r: unknown, k: unknown) => containing("contain", hasKey(r, k), k, r),
  toContainKeys: (r: unknown, ks: unknown[]) => containing("contain", [...ks].every((k) => hasKey(r, k)), ks, r),
  toContainAllKeys: (r: unknown, ks: unknown[]) => containing("contain all keys", keysOf(r).length === ks.length && ks.every((k) => hasKey(r, k)), ks, keysOf(r)),
  toContainAnyKeys: (r: unknown, ks: unknown[]) => containing("contain", [...ks].some((k) => hasKey(r, k)), ks, r),
  toContainValue: (r: unknown, v: unknown) => containing("contain", hasValue(r, v), v, r),
  toContainValues: (r: unknown, vs: unknown[]) => containing("contain", [...vs].every((v) => hasValue(r, v)), vs, r),
  toContainAllValues: (r: unknown, vs: unknown[]) =>
    containing("contain all values", valuesOf(r).length === vs.length && vs.every((v) => hasValue(r, v)) && valuesOf(r).every((x) => vs.some((v) => equals(x, v))), vs, r),
  toContainAnyValues: (r: unknown, vs: unknown[]) => containing("contain any of the following values", [...vs].some((v) => hasValue(r, v)), vs, r),
});
/** Other names of matchers, which print the matcher's own name in their signature. */
const ALIASES: Record<string, string> = {
  toThrowError: "toThrow",
  toBeCalled: "toHaveBeenCalled",
  toBeCalledTimes: "toHaveBeenCalledTimes",
  toBeCalledWith: "toHaveBeenCalledWith",
  lastCalledWith: "toHaveBeenLastCalledWith",
  nthCalledWith: "toHaveBeenNthCalledWith",
};
const returnsOf = (v: unknown) => {
  callsOf(v);
  return (v as { mock: { results: { type: string; value: unknown }[] } }).mock.results.filter((x) => x.type === "return").map((x) => x.value);
};
const sizeOf = (v: unknown) =>
  typeof v === "string" || Array.isArray(v) ? v.length : v instanceof Map || v instanceof Set ? v.size : v !== null && typeof v === "object" ? Object.keys(v).length : undefined;
Object.assign(matchers, {
  toBeEmpty: (r: unknown) => ({ pass: sizeOf(r) === 0, received: r, label: "Expected empty" }),
  toBeOneOf: (r: unknown, e: unknown[]) => ({ pass: [...e].some((x) => equals(x, r)), expected: e, received: r, label: "Expected one of" }),
  toSatisfy: (r: unknown, fn: (v: unknown) => unknown) => ({ pass: !!fn(r), received: r, label: "Expected to satisfy" }),
  toStartWith: (r: unknown, e: string) => ({ pass: typeof r === "string" && r.startsWith(e), expected: e, received: r, label: "Expected to start with" }),
  toEndWith: (r: unknown, e: string) => ({ pass: typeof r === "string" && r.endsWith(e), expected: e, received: r, label: "Expected to end with" }),
  toInclude: (r: unknown, e: string) => ({ pass: typeof r === "string" && r.includes(e), expected: e, received: r, label: "Expected to include" }),
  toBeArray: (r: unknown) => ({ pass: Array.isArray(r), received: r, label: "Expected array" }),
  toBeArrayOfSize: (r: unknown, n: number) => ({ pass: Array.isArray(r) && r.length === n, expected: n, received: lenOf(r), label: "Expected array of size" }),
  toBeString: (r: unknown) => ({ pass: typeof r === "string", received: r, label: "Expected string" }),
  toBeNumber: (r: unknown) => ({ pass: typeof r === "number", received: r, label: "Expected number" }),
  toBeInteger: (r: unknown) => ({ pass: Number.isInteger(r), received: r, label: "Expected integer" }),
  toBeBoolean: (r: unknown) => ({ pass: typeof r === "boolean", received: r, label: "Expected boolean" }),
  toBeFunction: (r: unknown) => ({ pass: typeof r === "function", received: r, label: "Expected function" }),
  toBeObject: (r: unknown) => ({ pass: r !== null && typeof r === "object", received: r, label: "Expected object" }),
  toHaveReturned: (r: unknown) => ({ pass: returnsOf(r).length > 0, received: returnsOf(r).length, label: "Expected number of returns >= 1\nReceived number of returns" }),
  toHaveReturnedTimes: (r: unknown, n: number) => ({ pass: returnsOf(r).length === n, expected: n, received: returnsOf(r).length, label: "Expected number of returns", rlabel: "Received number of returns" }),
  toHaveReturnedWith: (r: unknown, e: unknown) => ({ pass: returnsOf(r).some((v) => equals(v, e)), expected: e, received: returnsOf(r) }),
  toHaveLastReturnedWith: (r: unknown, e: unknown) => ({ pass: equals(returnsOf(r).at(-1), e), expected: e, received: returnsOf(r).at(-1) }),
  toHaveNthReturnedWith: (r: unknown, n: number, e: unknown) => ({ pass: equals(returnsOf(r)[n - 1], e), expected: e, received: returnsOf(r)[n - 1] }),
});

// ---- snapshots ----

/** The test file being run, its snapshots, and the name of the test running (`describe` names and its own, by spaces). */
let snapshots: SnapshotFile | undefined;
let testName = "";
/** The running test's suites' names and its own, and whether it is a Vitest test (whose new snapshot file is Vitest's). */
let testParts: string[] = [];
let testVitest = false;
const snapCounts: SnapshotCounts = { passed: 0, added: 0, failed: 0 };
const isCI = () => {
  const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.CI;
  return !!v && v !== "false" && v !== "0";
};

/** The line and column of the project file's frame in the stack (the test's call of the matcher). */
function callSite(file: string): [number, number] | undefined {
  for (const line of (new Error().stack ?? "").split("\n")) {
    const m = /(\/[^\s()]*?):(\d+):(\d+)\)?$/.exec(line);
    if (m && m[1] === `/${file}`) return [+m[2], +m[3]];
  }
}

function snapshotMatcher(name: "toMatchSnapshot" | "toMatchInlineSnapshot") {
  const inline = name === "toMatchInlineSnapshot";
  return (r: unknown, ...a: unknown[]) =>
    (ctx: Ctx): Result => {
      const fail = (message: string): never => {
        throw new ExpectError(`expect(received).${ctx.not ? "not." : ""}${name}(${ctx.not ? "" : "expected"})\n\n${message}`);
      };
      const refused = (what: string, tail: string): never => {
        throw new ExpectError(`${what} creation is disabled in CI environments unless --update-snapshots is used\nTo override, set the environment variable CI=false.\n\n${tail}`);
      };
      const received = (v: string) => `Received:${v.includes("\n") ? "\n" : " "}${v}`;
      if (ctx.not) fail("Matcher error: Snapshot matchers cannot be used with not");
      if (!snapshots) throw new Error("Snapshot matchers cannot be used outside of a test");
      // (properties?, hint) or (properties?, inline snapshot), where a string first is the hint or snapshot itself.
      const props = typeof a[0] === "object" && a[0] !== null ? a[0] : undefined;
      const text = props !== undefined ? a[1] : a[0];
      if (props !== undefined && !subset(r, props)) return { pass: false, custom: { args: "propertyMatchers", message: `Expected propertyMatchers to match properties from received object\n\nReceived: ${stringify(r)}` } };
      // A Jest or Vitest file holds values as their pretty-format prints them.
      const pretty = !inline && snapshots.format(testVitest) !== "bun";
      const value = (pretty ? prettyFormat : serialize)(props !== undefined ? withMatchers(r, props) : r);
      const show = (v: string) => (v.includes("\n") ? `\n${v}\n` : v);
      const mismatch = (expected: string) =>
        value.includes("\n") || expected.includes("\n") ? diffText(show(expected), show(value)) : `Expected: ${expected}\nReceived: ${value}\n`;
      const ci = isCI();
      if (inline) {
        const site = callSite(snapshots.file);
        if (typeof text !== "string") {
          if (ci && !update) refused("Inline snapshot", received(value));
          snapCounts.added++;
          if (site) snapshots.rewriteInline(site[0], site[1], value);
          return { pass: true };
        }
        const expected = dedent(text);
        if (expected === value) return (snapCounts.passed++, { pass: true });
        if (update) {
          snapCounts.passed++;
          if (site) snapshots.rewriteInline(site[0], site[1], value);
          return { pass: true };
        }
        snapCounts.failed++;
        return { pass: false, custom: { args: "expected", message: mismatch(expected) } };
      }
      const key = snapshots.key(testParts, typeof text === "string" ? text : undefined);
      const res = snapshots.check(key, value, ci);
      if (res === "ok") return { pass: true };
      if (res === "ci") return refused("Snapshot", `Snapshot name: ${JSON.stringify(key)}\n${received(value)}`);
      return { pass: false, custom: { args: "expected", message: mismatch(res.expected) } };
    };
}
matchers.toMatchSnapshot = snapshotMatcher("toMatchSnapshot");
matchers.toMatchInlineSnapshot = snapshotMatcher("toMatchInlineSnapshot");
/** `bun test --update-snapshots`: new values replace the snapshots that differ. */
let update = false;

/** Matcher promises nothing awaited yet, of the test running now: it waits for them before it ends (Bun 1.5). */
let pendingChecks: Promise<unknown>[] = [];

function check(name: string, recv: unknown, args: unknown[], not: boolean, ctx: Ctx): void | Promise<void> {
  if (!ctx.polled) (expectCalls++, testAssertions++);
  name = ALIASES[name] ?? name;
  const res = matchers[name](recv, ...args);
  const out = typeof res === "function" ? res({ ...ctx, not, name }) : res;
  if (!(out instanceof Promise)) return verdict(name, args, not, ctx, out);
  const settled = out.then((r) => verdict(name, args, not, ctx, r));
  // Handled here, so one nobody awaits isn't an unhandled rejection: the test reports it.
  if (!ctx.mode && !ctx.polled) pendingChecks.push(settled.then(() => undefined, (e: unknown) => ({ failed: e })));
  return settled;
}

function verdict(name: string, args: unknown[], not: boolean, ctx: Ctx, res: Result) {
  if (res.pass !== not) return;
  if (res.message !== undefined) throw new ExpectError(`${ctx.label ?? sigOf({ not, name }, res.args ?? "")}\n\n${res.message}`);
  // A matcher of expect.extend fails with its message alone (Bun 1.5); the built-in ones with their signature first.
  if (res.custom) throw new ExpectError(res.custom.args === undefined ? res.custom.message : `expect(received).${name}(${res.custom.args})\n\n${res.custom.message}`);
  // (Bun 1.5 leaves `.resolves`/`.rejects` out of it.)
  const sig = ctx.label ?? `expect(received)${not ? ".not" : ""}.${name}(${args.length ? "expected" : ""})`;
  let detail: string;
  const label = res.label ?? "Expected";
  const hasExpected = "expected" in res;
  if (not) detail = hasExpected ? `${label}: not ${pretty(res.expected)}` : `Received: ${pretty(res.received)}`;
  else if (res.diff) detail = diff(res.expected, res.received);
  else if (name === "toBe" && hasExpected && pretty(res.expected) === pretty(res.received)) detail = `${label}: ${pretty(res.expected)}\nReceived: serializes to the same string`;
  else detail = hasExpected ? `${label}: ${pretty(res.expected)}\n${res.rlabel ?? "Received"}: ${pretty(res.received)}` : `${label}\nReceived: ${pretty(res.received)}`;
  throw new ExpectError(`${sig}\n\n${detail}`);
}

class ExpectError extends Error {
  name = "ExpectError";
}

class AssertionError extends Error {
  name = "AssertionError";
}

/** `soft`: expect.soft's, whose failures fail the test running and let it go on. `label`: expect()'s message. */
type ExpectOpts = { soft?: boolean; label?: string };

function makeExpect(actual: unknown, not = false, mode?: Ctx["mode"], opts: ExpectOpts = {}): object {
  const label = typeof opts.label === "string" ? opts.label : undefined;
  return new Proxy(
    {},
    {
      get(_, name: string) {
        if (name === "not") return makeExpect(actual, !not, mode, opts);
        if (name === "resolves" || name === "rejects") return makeExpect(actual, not, name, opts);
        if (name === "then") return undefined;
        if (!(name in matchers) && !(name in ALIASES)) throw new TypeError(`expect(...).${name} is not supported here`);
        const run = (args: unknown[]) => {
          if (!mode) return check(name, actual, args, not, { label });
          return Promise.resolve(actual).then(
            (v) => {
              if (mode === "rejects") throw new ExpectError("Expected promise that rejects\nReceived promise that resolved");
              return check(name, v, args, not, { mode, label });
            },
            (e) => {
              if (mode === "resolves") throw new ExpectError(`Expected promise that resolves\nReceived promise that rejected: ${pretty(e)}`);
              return check(name, e, args, not, { mode, label });
            },
          );
        };
        if (!opts.soft) return (...args: unknown[]) => run(args);
        return (...args: unknown[]) => {
          try {
            const r = run(args);
            return r instanceof Promise ? r.catch(failSoftly) : r;
          } catch (e) {
            failSoftly(e);
          }
        };
      },
    },
  );
}

/** The failures of the test running now that `expect.soft` let it go on after; outside a test, it throws. */
let softErrors: unknown[] | undefined;
function failSoftly(e: unknown) {
  if (!softErrors) throw e;
  softErrors.push(e);
}

/** Matchers expect.poll refuses (as Vitest does): a throw is retried, and a new snapshot would pass on the first try. */
const NOT_POLLED = ["toThrow", "toThrowError", "toMatchSnapshot", "toMatchInlineSnapshot", "toThrowErrorMatchingSnapshot", "toThrowErrorMatchingInlineSnapshot"];

/**
 * `expect.poll(fn, { interval, timeout, message })`: each matcher calls `fn` (awaited) and checks what it returned
 * until that passes; after `timeout` ms, the last failure, with "Matcher did not succeed in time." as its cause. One
 * expect() call, however many attempts. With fake timers, each wait moves their clock by the interval.
 */
function pollExpect(fn: unknown, options?: unknown): object {
  if (typeof fn !== "function") throw new TypeError(`The "fn" argument must be of type function. Received ${oneLine(fn)}`);
  if (options !== undefined && !isObject(options)) throw new TypeError(`The "options" argument must be of type object. Received ${oneLine(options)}`);
  const o = (options ?? {}) as { interval?: unknown; timeout?: unknown; message?: unknown };
  const interval = o.interval === undefined ? 50 : Number(o.interval) === 0 ? 0 : Math.max(1, Math.trunc(Number(o.interval)) || 1);
  const timeout = o.timeout === undefined ? 1000 : Math.max(0, Number(o.timeout) || 0);
  const label = typeof o.message === "string" ? o.message : undefined;
  const make = (not: boolean): object =>
    new Proxy(
      {},
      {
        get(_, name: string) {
          if (name === "not") return make(!not);
          if (name === "resolves" || name === "rejects") throw new Error(`expect.poll() does not support .${name}`);
          if (name === "then") return undefined;
          if (!(name in matchers) && !(name in ALIASES)) throw new TypeError(`expect(...).${name} is not supported here`);
          return (...args: unknown[]) => {
            expectCalls++;
            testAssertions++;
            if (NOT_POLLED.includes(name)) throw new Error(`expect.poll() does not support .${name}(). Use vi.waitFor() instead`);
            const polled = (async () => {
              const deadline = realNow() + timeout;
              let last: unknown;
              for (;;) {
                try {
                  await check(name, await (fn as () => unknown)(), args, not, { label, polled: true });
                  return;
                } catch (e) {
                  last = e ?? new Error("thrown undefined");
                }
                if (realNow() >= deadline) break;
                if (fakeTimers.isFakeTimers()) fakeTimers.advanceTimersByTime(interval);
                await new Promise((r) => real.setTimeout(r, fakeTimers.isFakeTimers() ? 1 : Math.max(1, Math.min(interval, deadline - realNow()))));
              }
              const timedOut = new Error("Matcher did not succeed in time.");
              if (!isObject(last)) throw timedOut;
              if (!("cause" in (last as object))) Object.defineProperty(last, "cause", { value: timedOut, writable: true, configurable: true, enumerable: false });
              throw last;
            })();
            pendingChecks.push(polled.then(() => undefined, (e: unknown) => ({ failed: e })));
            return polled;
          };
        },
      },
    );
  return make(false);
}

// ---- expect.extend, expect.assertions ----

/** Bun's `pretty-format` look, as `this.utils.stringify` prints: plain keys, one entry per line, trailing commas. */
function stringify(v: unknown, ind = "", seen: unknown[] = []): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v !== "object" || v === null) return typeof v === "function" ? `[Function ${v.name || "anonymous"}]` : typeof v === "bigint" ? `${v}n` : String(v);
  if (seen.includes(v)) return "[Circular]";
  const proto = Object.getPrototypeOf(v);
  const isArr = Array.isArray(v);
  if (!isArr && proto !== Object.prototype && proto !== null) return inspect(v, { depth: 2 });
  const inner = [...seen, v];
  const entries = isArr ? (v as unknown[]).map((x) => stringify(x, ind + "  ", inner)) : Object.keys(v).map((k) => `${k}: ${stringify((v as Record<string, unknown>)[k], ind + "  ", inner)}`);
  const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
  return entries.length ? `${open}\n${entries.map((e) => `${ind}  ${e},\n`).join("")}${ind}${close}` : `${open}${close}`;
}

/** `this.utils` of a custom matcher: the printing helpers of Jest's `expect-utils` that matchers use most. */
const matcherUtils = {
  stringify: (v: unknown) => stringify(v),
  printReceived: (v: unknown) => stringify(v),
  printExpected: (v: unknown) => stringify(v),
  matcherHint: (name: string, received = "received", expected = "expected", opts?: { isNot?: boolean; promise?: string }) =>
    `expect(${received})${opts?.promise ? `.${opts.promise}` : ""}${opts?.isNot ? ".not" : ""}.${name}(${expected})`,
  diff: (a: unknown, b: unknown) => (typeof a === "object" && a !== null ? diff(a, b) : null),
  equals: (a: unknown, b: unknown) => equals(a, b),
};

function extend(defs: Record<string, Function>) {
  for (const [name, fn] of Object.entries(defs)) {
    if (typeof fn !== "function") throw new TypeError(`expect.extend: \`${name}\` is not a valid matcher. Must be a function, is "${typeof fn}"`);
    const self = (ctx: Ctx) => ({ isNot: !!ctx.not, promise: ctx.mode ?? "", equals: (a: unknown, b: unknown) => equals(a, b), utils: matcherUtils });
    matchers[name] = (r, ...a) => (ctx) => {
      const settle = (v: { pass: boolean; message?: string | (() => string) }): Result => {
        if (typeof v !== "object" || v === null || typeof v.pass !== "boolean") throw new TypeError("Unexpected return from matcher function.\nMatcher functions should return an object in the following format:\n  {message?: string | function, pass: boolean}");
        const msg = typeof v.message === "function" ? v.message() : v.message;
        return { pass: v.pass, custom: { message: msg ?? "No message was specified for this matcher." } };
      };
      const v = fn.call(self(ctx), r, ...a);
      return v instanceof Promise ? v.then(settle) : settle(v);
    };
    (expect as unknown as Record<string, unknown>)[name] = (...a: unknown[]) => new Asym(`Custom<${name}>`, (v) => !!(matchers[name](v, ...a) as (c: Ctx) => Result)({}).pass);
  }
}

/** Assertions the running test made so far, and what `expect.assertions` / `hasAssertions` asked of it. */
let testAssertions = 0;
let expectedAssertions: number | undefined;
let needAssertions = false;

const expect = Object.assign((actual: unknown, message?: unknown) => makeExpect(actual, false, undefined, { label: message as string }) as Record<string, any>, {
  soft: (actual: unknown, message?: unknown) => makeExpect(actual, false, undefined, { soft: true, label: message as string }) as Record<string, any>,
  poll: (fn: unknown, options?: unknown) => pollExpect(fn, options) as Record<string, any>,
  anything: () => new Asym("Anything", (v) => v !== null && v !== undefined),
  any: (c: Function) =>
    new Asym(`Any<${c.name}>`, (v) => (c === String ? typeof v === "string" : c === Number ? typeof v === "number" : c === Boolean ? typeof v === "boolean" : c === Function ? typeof v === "function" : v instanceof c)),
  extend,
  assertions: (n: number) => void (expectedAssertions = n),
  hasAssertions: () => void (needAssertions = true),
  objectContaining: (o: object) => new Asym("ObjectContaining", (v) => subset(v, o)),
  arrayContaining: (a: unknown[]) => new Asym("ArrayContaining", (v) => containsAll(v, a)),
  stringContaining: (s: string) => new Asym(`StringContaining ${JSON.stringify(s)}`, (v) => typeof v === "string" && v.includes(s)),
  // A string is a pattern too (`new RegExp`), printed as the string.
  stringMatching: (re: RegExp | string) => new Asym(`StringMatching ${typeof re === "string" ? JSON.stringify(re) : re}`, (v) => typeof v === "string" && new RegExp(re).test(v)),
  /** `expect.not.objectContaining(…)` and the like: what the matcher doesn't match. */
  not: {
    objectContaining: (o: object) => new Asym("ObjectNotContaining", (v) => !subset(v, o)),
    arrayContaining: (a: unknown[]) => new Asym("ArrayNotContaining", (v) => !containsAll(v, a)),
    stringContaining: (s: string) => new Asym(`StringNotContaining ${JSON.stringify(s)}`, (v) => typeof v === "string" && !v.includes(s)),
    stringMatching: (re: RegExp | string) => new Asym(`StringNotMatching ${typeof re === "string" ? JSON.stringify(re) : re}`, (v) => typeof v === "string" && !new RegExp(re).test(v)),
  },
});

/** `expectTypeOf(…)`: only the type checker looks at it; every member and call is the same no-op. */
const typeAssertion: object = new Proxy(function () {}, { get: (_, k) => (k === "then" ? undefined : typeAssertion), apply: () => typeAssertion });
const expectTypeOf = (_?: unknown) => typeAssertion;

// ---- mocks ----

type Settled = { type: "incomplete" | "fulfilled" | "rejected"; value: unknown };
type MockFn = ((...args: any[]) => any) & {
  mock: {
    calls: unknown[][];
    results: { type: "return" | "throw"; value: unknown }[];
    /** What each call's promise settled to (a value that isn't one: fulfilled at once), as Vitest has it. */
    settledResults: Settled[];
    instances: unknown[];
    /** Each call's place among all mocks' calls, from 1. */
    invocationCallOrder: number[];
    lastCall?: unknown[];
  };
  [k: string]: any;
};

/** Every mock and spy made, for `clearAllMocks` & co. and Vitest's clearing before each test. */
const allMocks = new Set<MockFn>();
const allSpies = new Set<MockFn>();
let invocations = 0;
const freshState = (): MockFn["mock"] => ({ calls: [], results: [], settledResults: [], instances: [], invocationCallOrder: [] });

function mock<T extends (...args: any[]) => any>(impl?: T): MockFn {
  let current: Function | undefined = impl;
  const once: Function[] = [];
  const fn = function (this: unknown, ...args: unknown[]) {
    const state = fn.mock;
    state.calls.push(args);
    state.instances.push(this);
    state.invocationCallOrder.push(++invocations);
    state.lastCall = args;
    const settled: Settled = { type: "incomplete", value: undefined };
    state.settledResults.push(settled);
    try {
      const value = (once.shift() ?? current)?.apply(this, args);
      state.results.push({ type: "return", value });
      if (isThenable(value))
        value.then(
          (v) => Object.assign(settled, { type: "fulfilled", value: v }),
          (e) => Object.assign(settled, { type: "rejected", value: e }),
        );
      else Object.assign(settled, { type: "fulfilled", value });
      return value;
    } catch (e) {
      state.results.push({ type: "throw", value: e });
      throw e;
    }
  } as MockFn;
  fn.mock = freshState();
  allMocks.add(fn);
  const clear = () => ((fn.mock = freshState()), fn);
  Object.assign(fn, {
    mockClear: clear,
    mockReset: () => (clear(), (current = undefined), (once.length = 0), fn),
    mockRestore: () => (clear(), (current = impl), fn),
    mockImplementation: (f: Function) => ((current = f), fn),
    mockImplementationOnce: (f: Function) => (once.push(f), fn),
    mockReturnValue: (v: unknown) => ((current = () => v), fn),
    mockReturnValueOnce: (v: unknown) => (once.push(() => v), fn),
    mockResolvedValue: (v: unknown) => ((current = () => Promise.resolve(v)), fn),
    mockRejectedValue: (v: unknown) => ((current = () => Promise.reject(v)), fn),
    mockReturnThis: () => ((current = function (this: unknown) { return this; }), fn),
    getMockImplementation: () => current,
  });
  return fn;
}

function spyOn<T extends object>(obj: T, key: keyof T & string): MockFn {
  const orig = obj[key] as unknown as Function;
  const spy = mock(function (this: unknown, ...a: unknown[]) {
    return orig.apply(this, a);
  });
  const restore = spy.mockRestore;
  spy.mockRestore = () => (allSpies.delete(spy), (obj[key] = orig as T[keyof T & string]), restore());
  obj[key] = spy as unknown as T[keyof T & string];
  allSpies.add(spy);
  return spy;
}

/** `jest.clearAllMocks()` and the like, over every mock made (`restoreAllMocks`: the spies put back). */
const clearAllMocks = () => void allMocks.forEach((m) => m.mockClear());
const mockHelpers = {
  clearAllMocks,
  resetAllMocks: () => void allMocks.forEach((m) => m.mockReset()),
  restoreAllMocks: () => void [...allSpies].forEach((m) => m.mockRestore()),
  isMockFunction: (v: unknown) => typeof v === "function" && allMocks.has(v as MockFn),
};
/** The path of the project file whose code is running (the first frame the stacks don't hide), for resolving a relative specifier. */
function callerPath(): string {
  for (const line of (new Error().stack ?? "").split("\n")) {
    const m = /(\/[^\s()]*?):\d+:\d+\)?$/.exec(line);
    if (m) return m[1];
  }
  return "/";
}
/** worker/node/module.ts's side of module mocks. */
function mockHost(): MockHost {
  const host = (globalThis as { __bwcMocks?: MockHost }).__bwcMocks;
  if (!host) throw new Error("mock.module() is not supported here");
  return host;
}

/** `mock.module(specifier, factory)`: imports of the module that follow (and requires) get what the factory returns. */
mock.module = (spec: string, factory: () => object) => mockWith(spec, factory, callerPath());

/**
 * `vi.mock`/`jest.mock` (hoisted above the imports of a test file, see moduleServer.ts testEntries) and `vi.doMock`:
 * the factory's exports (it gets `importOriginal`), the module's own functions as spies (`{ spy: true }`), its
 * `__mocks__` file, or else the module automocked. The factory runs now, not on the first import as in Bun.
 */
function mockWith(spec: string, factory: unknown, from: string) {
  const host = mockHost();
  // Started after `host.mock` has marked the module mocked, so it is the original that loads.
  const later = <T>(fn: () => T | PromiseLike<T>) => Promise.resolve().then(fn);
  if (typeof factory === "function") {
    let exports: object | PromiseLike<object>;
    try {
      exports = (factory as (importOriginal: () => Promise<object>) => object)(() => later(() => host.importActual(spec, from)));
    } catch (e) {
      exports = Promise.reject(e);
    }
    return host.mock(spec, from, exports);
  }
  if (isObject(factory) && (factory as { spy?: unknown }).spy) return host.mock(spec, from, later(() => host.importActual(spec, from)).then((m) => spyObject(m)));
  const manual = host.manualMock(spec, from);
  host.mock(spec, from, later(() => (manual ? host.importFile(manual) : host.importActual(spec, from).then((m) => automock(m) as object))));
}

const PLAIN_FUNCTION_KEYS = new Set(["length", "name", "prototype", "caller", "arguments"]);
const isClass = (f: Function) => /^class\b/.test(Function.prototype.toString.call(f));

/**
 * Jest's automock (Bun 1.5's for `jest.mock(path)` without a factory, `createMockFromModule`, `vi.mockObject`):
 * functions become mocks that return undefined (a class's methods too), objects are copied so, arrays are empty, and
 * other values stay.
 */
function automock(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof value === "function") {
    if (seen.has(value)) return seen.get(value);
    const m = mock();
    seen.set(value, m);
    const proto = (value as { prototype?: object }).prototype;
    if (proto) {
      const methods: Record<string, unknown> = {};
      for (let p: object | null = proto; p && p !== Object.prototype && p !== Function.prototype; p = Object.getPrototypeOf(p)) {
        for (const k of Object.getOwnPropertyNames(p)) {
          if (k === "constructor" || k in methods) continue;
          const d = Object.getOwnPropertyDescriptor(p, k);
          if (typeof d?.value === "function") methods[k] = mock();
        }
      }
      m.prototype = Object.assign(Object.create(Object.prototype), methods, { constructor: m });
    }
    for (const k of Object.getOwnPropertyNames(value)) {
      if (PLAIN_FUNCTION_KEYS.has(k) || k in m) continue;
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (d && "value" in d) (m as Record<string, unknown>)[k] = automock(d.value, seen);
    }
    return m;
  }
  if (Array.isArray(value)) return [];
  if (isObject(value)) {
    if (seen.has(value)) return seen.get(value);
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const k of Object.keys(value)) out[k] = automock((value as Record<string, unknown>)[k], seen);
    return out;
  }
  return value;
}

/** `{ spy: true }`: the module's functions (in its objects too) as mocks that call them. Classes stay as they are. */
function spyObject(value: object, seen = new Map<object, object>()): object {
  if (seen.has(value)) return seen.get(value)!;
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const k of Object.keys(value)) {
    const v = (value as Record<string, unknown>)[k];
    if (typeof v === "function" && !isClass(v)) out[k] = mock(v as (...a: unknown[]) => unknown);
    else if (isObject(v) && !Array.isArray(v)) out[k] = spyObject(v, seen);
    else out[k] = v;
  }
  return out;
}

/** `vi.stubEnv`, `vi.stubGlobal`: what was there first, put back by `unstubAll*` (and at the end of a test file). */
const stubbedEnv = new Map<string, string | undefined>();
const stubbedGlobals = new Map<PropertyKey, PropertyDescriptor | undefined>();
const env = () => (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
function unstubAllEnvs() {
  const e = env();
  for (const [k, v] of stubbedEnv) if (v === undefined) delete e[k];
  else e[k] = v;
  stubbedEnv.clear();
}
function unstubAllGlobals() {
  const g = globalThis as Record<PropertyKey, unknown>;
  for (const [k, d] of stubbedGlobals) if (d) Object.defineProperty(g, k, d);
  else delete g[k];
  stubbedGlobals.clear();
}

/** `vi.waitFor`: calls `cb` until it doesn't throw (or reject), every `interval` ms, for up to `timeout` ms. */
async function waitFor<T>(cb: () => T | Promise<T>, opts: number | { timeout?: number; interval?: number } = {}): Promise<T> {
  const { timeout = 1000, interval = 50 } = typeof opts === "number" ? { timeout: opts } : opts;
  const end = real.now() + timeout;
  for (;;) {
    try {
      return await cb();
    } catch (e) {
      if (real.now() + interval > end) throw e;
    }
    await new Promise((r) => real.setTimeout(r, interval));
  }
}
/** `vi.waitUntil`: calls `cb` until it returns something truthy, which it returns; Vitest's error after `timeout` ms. */
async function waitUntil<T>(cb: () => T | Promise<T>, opts: number | { timeout?: number; interval?: number } = {}): Promise<T> {
  const { timeout = 1000, interval = 50 } = typeof opts === "number" ? { timeout: opts } : opts;
  const end = real.now() + timeout;
  for (;;) {
    const v = await cb();
    if (v) return v;
    if (real.now() + interval > end) throw new Error("Timed out in waitUntil!");
    await new Promise((r) => real.setTimeout(r, interval));
  }
}

/** What `vi` and `jest` share (Bun 1.5): mocks, module mocks, fake timers. */
const mockApi = {
  fn: mock,
  spyOn,
  mock: (spec: string, factory?: unknown) => mockWith(spec, factory, callerPath()),
  doMock: (spec: string, factory?: unknown) => mockWith(spec, factory, callerPath()),
  unmock: (spec: string) => mockHost().unmock(spec, callerPath()),
  mocked: <T>(v: T) => v,
  /** Bun evaluates modules again after it; here they stay as they are. */
  resetModules() {
    return this;
  },
  ...mockHelpers,
  ...fakeTimers,
};
const jest = {
  ...mockApi,
  dontMock: (spec: string) => mockHost().unmock(spec, callerPath()),
  requireActual: (spec: string) => mockHost().requireActual(spec, callerPath()),
  requireMock(spec: string) {
    const host = mockHost();
    const from = callerPath();
    const mocked = (globalThis as { __bunMock?: (path: string) => object | undefined }).__bunMock?.(host.path(spec, from));
    return mocked ?? automock(host.requireActual(spec, from));
  },
  createMockFromModule: (spec: string) => automock(mockHost().requireActual(spec, callerPath())),
};
const vi = {
  ...mockApi,
  doUnmock: (spec: string) => mockHost().unmock(spec, callerPath()),
  hoisted: <T>(fn: () => T) => fn(),
  importActual: (spec: string) => mockHost().importActual(spec, callerPath()),
  async importMock(spec: string) {
    const host = mockHost();
    const from = callerPath();
    const path = host.path(spec, from);
    return host.isMocked(path) ? host.importFile(path) : automock(await host.importActual(spec, from));
  },
  mockObject: (obj: object, opts?: { spy?: boolean }) => (opts?.spy ? spyObject(obj) : automock(obj)),
  stubEnv(name: string, value: string | undefined) {
    const e = env();
    if (!stubbedEnv.has(name)) stubbedEnv.set(name, e[name]);
    if (value === undefined) delete e[name];
    else e[name] = String(value);
    return this;
  },
  unstubAllEnvs() {
    unstubAllEnvs();
    return this;
  },
  stubGlobal(name: PropertyKey, value: unknown) {
    const g = globalThis as Record<PropertyKey, unknown>;
    if (!stubbedGlobals.has(name)) stubbedGlobals.set(name, Object.getOwnPropertyDescriptor(g, name));
    Object.defineProperty(g, name, { value, writable: true, configurable: true, enumerable: true });
    return this;
  },
  unstubAllGlobals() {
    unstubAllGlobals();
    return this;
  },
  waitFor,
  waitUntil,
  dynamicImportSettled: () => new Promise<void>((r) => void real.setTimeout(r, 0)),
  /** Bun takes these for Vitest's sake; none of the options changes a run. */
  setConfig() {},
  resetConfig() {},
};

// ---- fixtures (Vitest's test.extend, as Bun 1.5 has them) ----

/**
 * What a callback's parameter at `index` is, read from its source as Bun does (test_context_parameter.rs): absent, an
 * object pattern (the names it destructures), one with a rest property, or something else (its name, if an identifier).
 */
type Param = { kind: "absent" } | { kind: "props"; names: string[] } | { kind: "rest" } | { kind: "other"; name?: string };

/** The top-level pieces of `src` between `from` and `to`, split at commas. */
function splitTop(src: string, from: number, to: number): string[] {
  const out: string[] = [];
  let start = from;
  for (let j = from; j < to; j++) {
    const skipped = skipLiteral(src, j);
    if (skipped !== j) j = skipped - 1;
    else if ("([{".includes(src[j])) j = skipBalanced(src, j) - 1;
    else if (src[j] === ",") (out.push(src.slice(start, j).trim()), (start = j + 1));
  }
  const last = src.slice(start, to).trim();
  if (last) out.push(last);
  return out;
}

function paramOf(fn: unknown, index: number): Param {
  if (typeof fn !== "function") return { kind: "absent" };
  const src = Function.prototype.toString.call(fn);
  if (/\{\s*\[native code\]\s*\}$/.test(src) || /^class\b/.test(src)) return { kind: "absent" };
  let params: string[];
  const single = /^(?:async\s+)?([\w$]+)\s*=>/.exec(src);
  if (single && single[1] !== "async") params = [single[1]];
  else {
    const open = src.indexOf("(");
    if (open < 0) return { kind: "absent" };
    params = splitTop(src, open + 1, skipBalanced(src, open) - 1);
  }
  const p = params[index];
  if (p === undefined) return { kind: "absent" };
  if (p.startsWith("...")) return { kind: "other" };
  if (p.startsWith("{")) {
    const names: string[] = [];
    for (const prop of splitTop(p, 1, skipBalanced(p, 0) - 1)) {
      if (prop.startsWith("...")) return { kind: "rest" };
      if (prop.startsWith("[")) continue;
      const key = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([\w$]+))/.exec(prop);
      if (!key) continue;
      const name = key[1] ?? key[2] ?? key[3];
      names.push(key[3] !== undefined && /^\d/.test(name) ? String(Number(name)) : name);
    }
    return { kind: "props", names };
  }
  const id = /^([\w$]+)\s*(?:=|$)/.exec(p);
  return { kind: "other", name: id?.[1] };
}

type Scope = "test" | "file" | "worker";
const SCOPES: Scope[] = ["test", "file", "worker"];
type FixtureDef = { name: string; kind: "value" | "use" | "builder"; value: unknown; auto: boolean; scope: Scope; deps: string[]; parent?: FixtureDef };
/** What `test.extend()` returned a test for: its fixtures (the latest of each name), and those of file scope set up so far. */
type Fixtures = { defs: FixtureDef[]; started: Map<FixtureDef, Promise<unknown>>; values: Map<string, unknown> };
/** The context names a fixture can depend on without being one (Bun's BUILTIN). */
const BUILTIN = new Set(["task", "expect", "signal", "skip", "annotate", "onTestFinished", "onTestFailed", "bench"]);
/** File- and worker-scoped fixtures' teardowns, run when the file's tests are done (last set up first). */
let fileTeardowns: (() => Promise<unknown>)[] = [];

const isFixtureOptions = (v: unknown) => isObject(v) && !Array.isArray(v) && typeof v !== "function" && ["auto", "scope", "injected"].some((k) => (v as Record<string, unknown>)[k] !== undefined);

/** `test.extend(fixtures)` or `test.extend(name, [options,] builder)`: the parent's fixtures with these on top. */
function defineFixtures(parent: Fixtures | undefined, first: unknown, second: unknown, third: unknown): Fixtures {
  const sig = "test.extend()";
  const defs = [...(parent?.defs ?? [])];
  const errors: string[] = [];
  const add = (name: string, value: unknown, options: unknown, kind: FixtureDef["kind"]) => {
    const replaced = defs.find((d) => d.name === name);
    let auto = replaced?.auto ?? false;
    let scope: Scope = replaced?.scope ?? "test";
    if (isObject(options)) {
      const o = options as { auto?: unknown; scope?: unknown };
      const givenAuto = !!o.auto;
      let givenScope: Scope = "test";
      if (o.scope !== undefined) {
        if (SCOPES.includes(String(o.scope) as Scope)) givenScope = String(o.scope) as Scope;
        else errors.push(`${sig}: fixture ${JSON.stringify(name)} has the unknown scope ${JSON.stringify(String(o.scope))}. Expected "test", "file" or "worker"`);
      }
      if (replaced && givenScope !== scope) errors.push(`${sig}: fixture ${JSON.stringify(name)} is already defined with the scope "${scope}"`);
      if (replaced && givenAuto !== auto) errors.push(`${sig}: fixture ${JSON.stringify(name)} is already defined with { auto: ${auto} }`);
      auto = givenAuto;
      scope = givenScope;
    }
    if (current !== root && scope !== "test") errors.push(`${sig}: the ${scope}-scoped fixture ${JSON.stringify(name)} cannot be defined inside describe(). Define it at the top level of the file`);
    let deps: string[] = [];
    if (typeof value === "function") {
      const p = paramOf(value, 0);
      if (p.kind === "props") deps = p.names;
      else if (p.kind === "rest") errors.push(`${sig}: the first parameter of fixture ${JSON.stringify(name)} cannot have a rest property`);
      else if (p.kind === "other") errors.push(`${sig}: the first parameter of fixture ${JSON.stringify(name)} must be an object destructuring pattern${p.name ? `, received ${JSON.stringify(p.name)}` : ""}`);
    }
    const def: FixtureDef = { name, kind: typeof value === "function" ? kind : "value", value, auto, scope, deps, parent: replaced };
    const at = replaced ? defs.indexOf(replaced) : -1;
    if (at >= 0) defs[at] = def;
    else defs.push(def);
  };
  if (typeof first === "string") {
    if (third !== undefined) add(first, third, second, "builder");
    else if (isFixtureOptions(second)) add(first, {}, second, "builder");
    else add(first, second, undefined, "builder");
  } else if (isObject(first) && typeof first !== "function") {
    for (const [name, raw] of Object.entries(first as object)) {
      let value: unknown = raw;
      let options: unknown;
      if (Array.isArray(raw) && raw.length >= 2 && isFixtureOptions(raw[1])) [value, options] = raw;
      add(name, value, options, "use");
    }
  } else throw new TypeError(`The "fixtures" argument must be of type object or string. Received ${oneLine(first)}`);
  for (const def of defs)
    for (const dep of def.deps) {
      if (BUILTIN.has(dep)) continue;
      const found = defs.find((d) => d.name === dep);
      if (!found) errors.push(`${sig}: fixture ${JSON.stringify(def.name)} depends on ${JSON.stringify(dep)}, which is not a fixture`);
      else if (found === def && !def.parent) errors.push(`${sig}: fixture ${JSON.stringify(def.name)} depends on itself, and there is no earlier ${JSON.stringify(def.name)} for it to extend`);
      else if (found !== def && SCOPES.indexOf(def.scope) > SCOPES.indexOf(found.scope))
        errors.push(`${sig}: the ${def.scope}-scoped fixture ${JSON.stringify(def.name)} cannot depend on the ${found.scope}-scoped fixture ${JSON.stringify(dep)}`);
    }
  if (errors.length === 1) throw new Error(errors[0]);
  if (errors.length) throw new AggregateError(errors.map((e) => new Error(e)), `${sig}: ${errors.length} of the fixtures cannot be used`);
  return { defs, started: new Map(), values: new Map() };
}

/** The fixtures a callback destructuring `names` needs, dependencies first (and the automatic ones). */
function fixtureOrder(f: Fixtures, names: string[], inSuiteHook = false): FixtureDef[] {
  const order: FixtureDef[] = [];
  const visit = (def: FixtureDef, stack: FixtureDef[]) => {
    if (order.includes(def)) return;
    if (stack.includes(def)) throw new Error(`Fixtures depend on each other: ${[...stack.slice(stack.indexOf(def)), def].map((d) => d.name).join(" <- ")}`);
    for (const dep of def.deps) {
      const next = dep === def.name ? def.parent : f.defs.find((d) => d.name === dep);
      if (next) visit(next, [...stack, def]);
    }
    order.push(def);
  };
  for (const def of f.defs) if ((def.auto && !(inSuiteHook && def.scope === "test")) || names.includes(def.name)) visit(def, []);
  return order;
}

/** A test's fixtures set up so far, and how to tear them down (last first). */
type FixtureRun = { ready: Set<FixtureDef>; teardowns: (() => Promise<unknown>)[] };

/**
 * Starts one fixture with `ctx` (the values it depends on): resolves once it has a value (`use(value)`, or what a
 * builder returns); `onReady` gets the value and the teardown, which lets `use()` return and awaits the rest of it.
 */
function startFixture(def: FixtureDef, ctx: object, onReady: (value: unknown, teardown: () => Promise<unknown>) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let used = false;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let cleanup: (() => unknown) | undefined;
    let returned: unknown;
    const ready = (value: unknown, teardown: () => Promise<unknown>) => {
      used = true;
      onReady(value, teardown);
      resolve(value);
    };
    const use = (value: unknown) => {
      if (used) throw new Error(`use() of fixture ${JSON.stringify(def.name)} was called more than once`);
      ready(value, async () => (release(), await returned));
      return released;
    };
    const onCleanup = (fn: unknown) => {
      if (typeof fn !== "function") throw new TypeError(`The "cleanup" argument must be of type function. Received ${oneLine(fn)}`);
      if (cleanup) throw new Error(`onCleanup() of fixture ${JSON.stringify(def.name)} was called more than once`);
      cleanup = fn as () => unknown;
    };
    try {
      returned = (def.value as (ctx: object, second: unknown) => unknown)(ctx, def.kind === "builder" ? { onCleanup } : use);
    } catch (e) {
      return reject(e);
    }
    Promise.resolve(returned).then(
      (v) => {
        if (used) return;
        if (def.kind === "builder") ready(v, async () => cleanup?.());
        else reject(new Error(`Fixture ${JSON.stringify(def.name)} returned without calling use()`));
      },
      (e) => void (used || reject(e)),
    );
    // A rejection after use() is the teardown's to report.
    if (isThenable(returned)) (returned as Promise<unknown>).catch(() => {});
  });
}

/** Sets up what a callback destructuring `param` needs in `ctx` (a test's context), in order. */
async function setUpFixtures(f: Fixtures, param: Param, ctx: Record<string, unknown>, run: FixtureRun) {
  if (param.kind === "rest") throw new Error("The parameter that fixtures are destructured from cannot have a rest property");
  if (param.kind === "other")
    throw new Error(`The parameter that fixtures are destructured from must be an object destructuring pattern${param.name ? `, received ${JSON.stringify(param.name)}` : ""}`);
  for (const def of fixtureOrder(f, param.kind === "props" ? param.names : [])) {
    if (def.scope !== "test") {
      ctx[def.name] = await fileFixture(f, def);
      continue;
    }
    if (run.ready.has(def)) continue;
    if (def.kind === "value") {
      run.ready.add(def);
      ctx[def.name] = def.value;
      continue;
    }
    await startFixture(def, ctx, (value, teardown) => {
      run.ready.add(def);
      ctx[def.name] = value;
      run.teardowns.unshift(teardown);
    });
  }
}

/** A file- or worker-scoped fixture's value, set up the first time a test of the file asks for it. */
function fileFixture(f: Fixtures, def: FixtureDef): Promise<unknown> {
  let started = f.started.get(def);
  if (!started) {
    if (def.kind === "value") started = Promise.resolve(def.value);
    else {
      const ctx: Record<string, unknown> = {};
      for (const d of f.defs) if (d.scope !== "test" && SCOPES.indexOf(d.scope) >= SCOPES.indexOf(def.scope) && f.values.has(d.name)) ctx[d.name] = f.values.get(d.name);
      started = startFixture(def, ctx, (value, teardown) => {
        f.values.set(def.name, value);
        fileTeardowns.unshift(teardown);
      });
    }
    f.started.set(def, started);
    started.catch(() => {});
  }
  return started;
}

/** The end of a file: its file-scoped fixtures torn down, and forgotten (the next file sets them up again). */
async function tearDownFileFixtures(touched: Set<Fixtures>) {
  for (const t of fileTeardowns.splice(0)) {
    try {
      await t();
    } catch (e) {
      unhandledErrors++;
      report.error(`\n# Unhandled error between tests\n-------------------------------\n${failure(e)}\n-------------------------------\n`);
    }
  }
  for (const f of touched) (f.started.clear(), f.values.clear());
  touched.clear();
}
/** The fixture sets the file's tests used. */
const usedFixtures = new Set<Fixtures>();

// ---- registration ----

/** A value in a title (`%o`, `%p`, `%s` of what isn't a string): Bun's console format on one line, an error as `[Error: message]`. */
const oneLine = (v: unknown) => (v instanceof Error ? `[${v.name}: ${v.message}]` : bunInspect(v, { compact: true }));

/** `%s %d %i %f %j %o %p %#` and `$prop` in `.each` titles. */
function title(t: string, row: unknown, idx: number): string {
  const args = Array.isArray(row) ? [...row] : [row];
  const value = (c: string, v: unknown) =>
    c === "s" && typeof v === "string" ? v : c === "d" || c === "i" || c === "f" ? String(Number(v)) : c === "j" ? JSON.stringify(v) : oneLine(v);
  let out = t.replace(/%([sdifjop#%])/g, (m, c: string) => (c === "%" ? "%" : c === "#" ? String(idx) : m === "%%" ? "%" : args.length ? value(c, args.shift()) : m));
  if (row && typeof row === "object" && !Array.isArray(row)) out = out.replace(/\$(\w+)/g, (m, k: string) => (k in row ? String((row as Record<string, unknown>)[k]) : m));
  return out;
}

function defineTest(name: string, fn: Fn | undefined, flags: Flags, opts?: number | { timeout?: number }) {
  const timeout = typeof opts === "number" ? opts : (opts?.timeout ?? defaultTimeout);
  let body = fn;
  let param: Param | undefined;
  // An extended test's fixtures are the properties its callback destructures (the second parameter of `.for`'s).
  if (fn && flags.fixtures) {
    param = paramOf(fn, flags.row ? 1 : 0);
    const [call, ordinal] = flags.row ? ["test.for()", "second"] : ["test()", "first"];
    const why = "fixtures are chosen by the properties it destructures";
    const wrong =
      param.kind === "rest"
        ? `${call} expects the ${ordinal} parameter of its callback not to have a rest property: ${why}`
        : param.kind === "other"
          ? `${call} expects the ${ordinal} parameter of its callback to be an object destructuring pattern${param.name ? `, received ${JSON.stringify(param.name)}` : ""}: ${why}`
          : undefined;
    if (wrong) {
      const err = new Error(wrong);
      body = () => Promise.reject(err);
      param = undefined;
    }
  }
  if (body && flags.row) {
    const inner = body as (row: unknown, ctx: unknown) => unknown;
    const row = flags.row.value;
    body = ((ctx: unknown) => inner(row, ctx)) as Fn;
  }
  current.items.push({ kind: "case", name, fn: body ?? (() => {}), body: !!fn, mode: fn || flags.mode === "todo" ? flags.mode : "todo", timeout, failing: flags.failing, vitest: flags.vitest, fixtures: flags.fixtures, param });
}

function defineSuite(name: string, fn: () => void, flags: Flags) {
  const s = newSuite(name, current, flags.mode);
  current.items.push(s);
  const prev = current;
  current = s;
  try {
    fn();
  } finally {
    current = prev;
  }
}

/**
 * `test`/`describe` with `.skip`, `.only`, `.todo`, `.failing`, `.concurrent`, `.serial` (each chaining into the others),
 * `.each`, `.if`, `.skipIf`, `.todoIf`.
 */
function api<A extends unknown[]>(define: (name: string, fn: any, flags: Flags, ...rest: A) => void, vitest = false, isTest = false) {
  const make = (flags: Flags): any => {
    const mode = (m: Mode) => make({ ...flags, mode: m });
    const call = (name: string, fn: any, ...rest: A) => define(name, fn, flags, ...rest);
    // Vitest spreads the rows only when every one is an array.
    const each = (rows: unknown[]) => (name: string, fn: (...a: any[]) => unknown, ...rest: A) => {
      const spread = !flags.vitest || rows.every((row) => Array.isArray(row));
      rows.forEach((row, i) => define(title(name, row, i), spread && Array.isArray(row) ? () => fn(...row) : () => fn(row), flags, ...rest));
    };
    // `.for` (Vitest's, from "bun:test" too): the row as it is, then (a test's) the context.
    const forRows = (rows: unknown[]) => (name: string, fn: (...a: any[]) => unknown, ...rest: A) => {
      if (!Array.isArray(rows)) throw new Error(`Expected array, got ${oneLine(rows)}`);
      rows.forEach((row, i) =>
        define(title(name, row ?? [], i), isTest || !fn ? fn : () => fn(row), { ...flags, vitest: true, ...(isTest && { row: { value: row } }) }, ...rest),
      );
    };
    const lazy = (get: () => unknown) => ({ get, enumerable: true });
    return Object.defineProperties(call, {
      skip: lazy(() => mode("skip")),
      only: lazy(() => mode("only")),
      todo: lazy(() => mode("todo")),
      failing: lazy(() => make({ ...flags, failing: true })),
      // Vitest's name for it.
      ...(vitest && { fails: lazy(() => make({ ...flags, failing: true })) }),
      concurrent: lazy(() => make(flags)),
      serial: lazy(() => make(flags)),
      each: { value: each },
      for: { value: forRows },
      // `test.extend()`: a Vitest test with these fixtures (and the ones it had).
      ...(isTest && { extend: { value: (a: unknown, b?: unknown, c?: unknown) => make({ mode: "run", failing: false, vitest: true, fixtures: defineFixtures(flags.fixtures, a, b, c) }) } }),
      if: { value: (c: boolean) => (c ? make(flags) : mode("skip")) },
      skipIf: { value: (c: boolean) => (c ? mode("skip") : make(flags)) },
      todoIf: { value: (c: boolean) => (c ? mode("todo") : make(flags)) },
    });
  };
  return make({ mode: "run", failing: false, vitest });
}

type Api = {
  (name: string, fn?: any, ...rest: any[]): void;
  skip: Api; only: Api; todo: Api; failing: Api; concurrent: Api; serial: Api;
  each: (rows: unknown[]) => (name: string, fn: (...a: any[]) => unknown, ...rest: any[]) => void;
  for: (rows: unknown[]) => (name: string, fn: (...a: any[]) => unknown, ...rest: any[]) => void;
  extend: (fixtures: unknown, options?: unknown, value?: unknown) => Api;
  if: (c: boolean) => Api; skipIf: (c: boolean) => Api; todoIf: (c: boolean) => Api;
};
const test: Api = api(defineTest, false, true);
const describe: Api = api(defineSuite);
/** The hooks `"vitest"` registered: called with the test's context (not `done`), and a function one returns tears down. */
const vitestHooks = new WeakSet<Fn>();
const hook = (h: Hook, vitest = false) => (fn: Fn) => {
  if (vitest) vitestHooks.add(fn);
  current.hooks[h].push(fn);
};

/** Callbacks for the end of the test running now: `onTestFinished` (always), `onTestFailed` (when it failed). */
let finishing: { fn: Fn; failedOnly: boolean }[] | undefined;
const onTest = (failedOnly: boolean) => (fn: Fn) => {
  if (!finishing) throw new Error(`${failedOnly ? "onTestFailed" : "onTestFinished"}() can only be called inside a test`);
  finishing.push({ fn, failedOnly });
};
const onTestFinished = onTest(false);

/** What `ctx.skip()` throws: the test ends, skipped. */
const SKIP = Symbol("skip");

/** The first argument of a `"vitest"` test (and its hooks): Vitest's test context. */
class TestContext {
  readonly signal = new AbortController().signal;
  readonly expect = expect;
  readonly task: { name: string; fullName: string; mode: string; type: string; meta: object };
  constructor(name: string, fullName: string) {
    this.task = { name, fullName, mode: "run", type: "test", meta: {} };
  }
  skip(condition?: unknown, _note?: string) {
    if (arguments.length && typeof condition === "boolean" && !condition) return;
    runningMark = "skip";
    throw SKIP;
  }
  onTestFinished(fn: Fn) {
    onTest(false)(fn);
  }
  onTestFailed(fn: Fn) {
    onTest(true)(fn);
  }
  annotate() {
    return Promise.resolve();
  }
}

// ---- running ----

/**
 * Where the report goes: the console (the run's own), or, in a spawned `bun test` (runtime.ts), its stdout (the version
 * line) and stderr (the rest) as Bun writes them to a pipe.
 */
let report = { log: (text: string) => console.log(text), error: (text: string) => console.error(text) };
/** A spawned `bun test`'s report: Bun writes it to a pipe, its diffs without colours. */
export function setReport(r: typeof report) {
  report = r;
  diffColors = false;
}

const paint = (n: number, s: string) => `\x1b[${n}m${s}\x1b[0m`;
const dim = (s: string) => paint(90, s);
const ms = (t: number) => (t >= 1000 ? `${(t / 1000).toFixed(2)}s` : `${t.toFixed(2)}ms`);

/** The status lines of the tests that were skipped, todo or failed: past 20 passing tests, Bun lists them again at the end. */
const listedLines = { skip: [] as string[], todo: [] as string[], fail: [] as string[] };
const listed = (kind: keyof typeof listedLines, line: string) => (listedLines[kind].push(line), line);

const hasOnly = (s: Suite): boolean => s.mode === "only" || s.items.some((i) => i.mode === "only" || (i.kind === "suite" && hasOnly(i)));

/** Ends the callback running now (a test or a hook) with an error; see `failRunning`. */
let failCurrent: ((err: unknown) => void) | undefined;

/**
 * An uncaught error or unhandled rejection while `bun test` runs: as in Bun, it fails the test (or hook) running now,
 * whichever callback threw it. False between tests, where Bun lets it go.
 */
export function failRunning(err: unknown): boolean {
  if (!failCurrent) return false;
  // A `.failing` test is judged by what it throws itself (Bun 1.5): one uncaught meanwhile is reported on its own.
  if (failCurrent === failingBody) {
    unhandledErrors++;
    report.error(`\n# Unhandled error between tests\n-------------------------------\n${failure(err)}\n-------------------------------\n`);
    return true;
  }
  failCurrent(err ?? new Error("thrown undefined"));
  return true;
}
/** The `finish` of the `.failing` test's body running now, and the errors reported apart from any test so far. */
let failingBody: ((err?: unknown) => void) | undefined;
let unhandledErrors = 0;

/** node:test's `t.skip()` and `t.todo()` (nodeTest.ts): the running test counts as skipped or todo once it ends. */
let runningMark: "skip" | "todo" | undefined;
export const markRunning = (mark: "skip" | "todo") => void (runningMark = mark);
/** The test file loading or running now (relative to the project), for node:test's `filePath`. */
let currentFile = "";
export const testFile = () => currentFile;

/** A callback that ran past its timeout: a test reports it as Bun does, under its name. */
class Timeout extends Error {
  constructor(readonly ms: number) {
    super(`test timed out after ${ms}ms`);
  }
}

/**
 * Runs one callback with `done` support and a timeout; resolves to what it returned (awaited). `opts.context`: a
 * `"vitest"` callback, given that instead of `done`. `opts.failing`: a `.failing` test's body (see failRunning).
 */
function call(fn: Fn, timeout: number, opts: { context?: unknown; failing?: boolean } = {}): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    const timer = real.setTimeout(() => finish(new Timeout(timeout)), timeout);
    const finish = (err?: unknown, value?: unknown) => {
      real.clearTimeout(timer);
      if (failCurrent === finish) failCurrent = undefined;
      if (failingBody === finish) failingBody = undefined;
      err ? reject(err) : resolve(value);
    };
    failCurrent = finish;
    if (opts.failing) failingBody = finish;
    try {
      if ("context" in opts) Promise.resolve((fn as (ctx: unknown) => unknown)(opts.context)).then((v) => finish(undefined, v), finish);
      else if (fn.length > 0) fn(finish);
      else Promise.resolve(fn()).then((v) => finish(undefined, v), finish);
    } catch (e) {
      finish(e ?? new Error("thrown undefined"));
    }
  });
}

/** `filtered`: tests `-t` left out. */
type Totals = { pass: number; fail: number; skip: number; todo: number; filtered: number };
const totals: Totals = { pass: 0, fail: 0, skip: 0, todo: 0, filtered: 0 };

/** What the run's flags ask (testArgs.ts): `-t`, `--bail`, `--todo`, `--only`. */
let runOpts: Pick<TestOptions, "namePattern" | "bail" | "todo" | "only"> = { todo: false, only: false };
/** What `--bail` throws once the run has failed often enough. */
const BAIL = Symbol("bail");
/** A failure: counted, and with `--bail`, the end of the run once there are enough. */
function countFailure() {
  totals.fail++;
  if (runOpts.bail && totals.fail >= runOpts.bail) throw BAIL;
}

/** How Bun reports what failed a test: an error as its printer has it (source, own properties, frames, cause). */
function failure(e: unknown): string {
  if (e instanceof ExpectError) return `error: ${e.message}${e.cause instanceof Error ? `\n${failure(e.cause)}` : ""}`;
  if (e instanceof Error) return formatLog([e], "error").replace(/\n+$/, "");
  return `error: ${pretty(e)}`;
}

const names = (s: Suite): string[] => (s.parent ? [...names(s.parent), ...(s.name ? [s.name] : [])] : []);

/**
 * What becomes of a test: left out (`.only` elsewhere), filtered out by `-t`, skipped, todo, or run. In a file with
 * `.only` tests (any file, with `--only`), the others don't run or count, as in Bun.
 */
function fate(s: Suite, item: Case, only: boolean, skipAll: boolean): "hidden" | "filtered" | "skip" | "todo" | "run" {
  const inOnly = (): boolean => {
    for (let p: Suite | undefined = s; p; p = p.parent) if (p.mode === "only") return true;
    return false;
  };
  if (only && item.mode !== "only" && !inOnly()) return "hidden";
  if (runOpts.namePattern && !runOpts.namePattern.test([...names(s), item.name].join(" "))) return "filtered";
  if (skipAll || s.mode === "skip" || item.mode === "skip") return "skip";
  // `--todo`: a todo test with a body runs, and fails if it passes.
  if ((item.mode === "todo" || s.mode === "todo") && !(runOpts.todo && item.body)) return "todo";
  return "run";
}

/** Whether a test of `s`, or of a suite in it, runs. */
const runsAny = (s: Suite, only: boolean, skipAll: boolean): boolean =>
  s.items.some((i) => (i.kind === "suite" ? runsAny(i, only, skipAll || s.mode === "skip" || i.mode === "skip") : fate(s, i, only, skipAll) === "run"));

/**
 * Runs a suite: its `beforeAll` hooks, its tests and suites in order, its `afterAll` hooks. As in Bun, the hooks run
 * for every suite (even one without tests) unless `-t` or `.only` picks tests, and then only around a suite with a
 * test that runs. A hook that throws fails as a test of its own, `<suite> > (unnamed)`; after a `beforeAll`, nothing
 * else of the suite runs but its `afterAll` hooks. In a skipped (or todo) suite they don't run, and (since Bun 1.5)
 * don't count as skipped (todo) tests either.
 */
async function runSuite(s: Suite, only: boolean, skipAll: boolean, allHooks: boolean) {
  const ancestors: Suite[] = [];
  for (let p: Suite | undefined = s; p; p = p.parent) ancestors.unshift(p);
  const label = (c: Case) => [...names(s), c.name].join(" > ");
  const hookLabel = [...names(s), "(unnamed)"].join(" > ");
  const todo = s.mode === "todo";
  const useHooks = allHooks || runsAny(s, only, skipAll);
  const inactive = skipAll || s.mode === "skip" || (todo && !runOpts.todo);
  /** What `"vitest"`'s `beforeAll` hooks returned to tear down with, after the `afterAll` hooks. */
  const teardowns: Fn[] = [];
  /** The suite's `beforeAll` or `afterAll` hooks, in turn until one throws: whether none did. */
  const hooks = async (fns: Fn[]) => {
    if (!useHooks || inactive) return true;
    for (const fn of fns) {
      const t0 = real.now();
      try {
        if (!vitestHooks.has(fn)) await call(fn, defaultTimeout);
        else {
          const v = await call(fn, defaultTimeout, { context: undefined });
          if (typeof v === "function") teardowns.unshift(v as Fn);
        }
      } catch (e) {
        report.error(`${failure(e)}\n${listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${hookLabel}\x1b[0m ${dim(`[${ms(real.now() - t0)}]`)}`)}`);
        countFailure();
        return false;
      }
    }
    return true;
  };
  const inner = async () => {
    if (await hooks(s.hooks.beforeAll))
      for (const item of s.items) {
        if (item.kind === "suite") {
          await runSuite(item, only, skipAll || s.mode === "skip" || item.mode === "skip", allHooks);
          continue;
        }
        await runCase(s, item, ancestors, fate(s, item, only, skipAll), label(item));
      }
    await hooks(s.hooks.afterAll);
    if (teardowns.length) await hooks(teardowns.splice(0));
  };
  // Its `aroundAll` hooks around all of that, unless none of its tests runs.
  if (!useHooks || inactive) return inner();
  await around(s.hooks.aroundAll, inner, (e) => {
    report.error(`${failure(e)}\n${listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${hookLabel}\x1b[0m`)}`);
    countFailure();
  }, "aroundAll");
}

/** What a hook of Bun 1.5's `aroundEach`/`aroundAll` did wrong, named as Bun's errors are. */
class AroundHookError extends Error {
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
  }
}

/**
 * Runs `inner` inside `hooks` (`aroundEach`'s or `aroundAll`'s, the first outermost); each gets the function that runs
 * the rest (and `context`). A hook that throws, never calls it or calls it twice goes to `fail`.
 */
async function around(hooks: Fn[], inner: () => Promise<void>, fail: (e: unknown) => void, kind: "aroundEach" | "aroundAll", context?: unknown): Promise<void> {
  const [hook, ...rest] = hooks;
  if (!hook) return inner();
  const run = kind === "aroundEach" ? "runTest" : "runSuite";
  let ran: Promise<void> | undefined;
  const next = () => {
    if (ran) return Promise.reject(new AroundHookError("AroundHookMultipleCallsError", `The \`${run}()\` callback was called multiple times in the \`${kind}\` hook. The callback can only be called once per hook.`));
    return (ran = around(rest, inner, fail, kind, context));
  };
  try {
    await (hook as (run: () => Promise<void>, context?: unknown) => unknown)(next, context);
  } catch (e) {
    fail(e);
  }
  if (!ran) fail(new AroundHookError("AroundHookSetupError", `The \`${run}()\` callback was not called in the \`${kind}\` hook. Make sure to call \`${run}()\` to run the ${kind === "aroundEach" ? "test" : "suite"}.`));
  else await ran;
}

/** One test of `s` (`ancestors`: the suites it is in, outermost first), with its `beforeEach`/`afterEach` hooks. */
async function runCase(s: Suite, item: Case, ancestors: Suite[], what: ReturnType<typeof fate>, label: string) {
  // A test that doesn't pass (or end as todo) keeps its snapshots through `--update-snapshots`.
  if (what !== "run" && what !== "todo") snapshots?.keep([...names(s), item.name]);
  if (what === "hidden") return;
  if (what === "filtered") return void totals.filtered++;
  if (what === "skip") {
    totals.skip++;
    report.log(listed("skip", dim(`» ${label}`)));
    return;
  }
  if (what === "todo") {
    totals.todo++;
    report.log(listed("todo", `\x1b[35m✎\x1b[0m ${label} ${dim("[todo]")}`));
    return;
  }
const todoRun = item.mode === "todo" || s.mode === "todo";
  testName = [...names(s), item.name].join(" ");
  testParts = [...names(s), item.name];
  testVitest = item.vitest;
  const t0 = real.now();
  let err: unknown;
  let failed = false;
  testAssertions = 0;
  expectedAssertions = undefined;
  needAssertions = false;
  let threw = false;
  runningMark = undefined;
  const fail = (e: unknown) => void (failed || ((failed = true), (err = e)));
  // Vitest's: the context its test and hooks get, mocks cleared first (Vitest 5's `clearMocks`, as Bun 1.5 has it),
  // and what its `beforeEach` hooks return runs after the `afterEach` hooks, last first.
  const context = new TestContext(item.name, [...names(s), item.name].join(" "));
  const teardowns: Fn[] = [];
  // An extended test's fixtures: set up before the first callback that destructures them (the automatic ones before
  // the first callback with the context), torn down after what `beforeEach` returned.
  const fixtureRun: FixtureRun = { ready: new Set(), teardowns: [] };
  const fixturesFor = async (param: Param | undefined) => {
    if (!item.fixtures || !param) return;
    usedFixtures.add(item.fixtures);
    await setUpFixtures(item.fixtures, param, context as unknown as Record<string, unknown>, fixtureRun);
  };
  const runHook = async (h: Fn) => {
    if (!vitestHooks.has(h)) return void (await call(h, defaultTimeout));
    if (item.fixtures) {
      const p = paramOf(h, 0);
      await fixturesFor(p.kind === "props" ? p : { kind: "absent" });
    }
    const v = await call(h, defaultTimeout, { context });
    if (typeof v === "function") teardowns.unshift(v as Fn);
  };
  // `aroundEach` hooks (outer suites' first) around the rest: the `beforeEach` hooks, the test, what runs after it.
  const inner = async () => {
    finishing = [];
    pendingChecks = [];
    softErrors = [];
    if (item.vitest) clearAllMocks();
    // As in Bun: a `beforeEach` that throws skips the rest of them and the test, not the `afterEach` hooks; an
    // `afterEach` that throws skips the ones after it.
    try {
      for (const a of ancestors) for (const h of a.hooks.beforeEach) await runHook(h);
    } catch (e) {
      fail(e);
    }
    if (!failed) {
      try {
        await fixturesFor(item.param);
        await call(item.fn, item.timeout, item.vitest ? { context, failing: item.failing } : { failing: item.failing });
        // The matchers' promises it didn't await (an async function's `toThrow`).
        for (const p of pendingChecks.splice(0)) {
          const r = (await p) as { failed: unknown } | undefined;
          if (r) throw r.failed;
        }
        if (expectedAssertions !== undefined && testAssertions !== expectedAssertions) {
          throw new AssertionError(`expected ${expectedAssertions} assertion${expectedAssertions === 1 ? "" : "s"}, but test ended with ${testAssertions} assertion${testAssertions === 1 ? "" : "s"}`);
        }
        if (needAssertions && testAssertions === 0) throw new AssertionError("received 0 assertions, but expected at least one assertion to be called");
      } catch (e) {
        // `ctx.skip()`: skipped, not failed. `.failing`: the test is meant to throw; the afterEach hooks run all the same.
        if (e === SKIP) {
          /* counted by runningMark */
        } else if (item.failing) threw = true;
        else fail(e);
      }
    }
    try {
      for (const a of [...ancestors].reverse()) for (const h of a.hooks.afterEach) await runHook(h);
    } catch (e) {
      fail(e);
    }
    // Then the teardowns, then `onTestFinished` (and, if it failed, `onTestFailed`) callbacks, last first.
    const after = [...teardowns, ...fixtureRun.teardowns, ...(finishing ?? []).reverse().filter((f) => !f.failedOnly || failed).map((f) => f.fn)];
    finishing = undefined;
    for (const fn of after) {
      try {
        await call(fn, defaultTimeout);
      } catch (e) {
        fail(e);
      }
    }
  };
  await around(ancestors.flatMap((a) => a.hooks.aroundEach), inner, fail, "aroundEach", context);
  // expect.soft's failures come first, then what ended the test.
  const soft = softErrors ?? [];
  softErrors = undefined;
  const errors = [...soft, ...(failed ? [err] : [])];
  if (soft.length && !failed) (failed = true), (err = soft[0]);
  const time = dim(`[${ms(real.now() - t0)}]`);
  const mark = runningMark;
  runningMark = undefined;
  // (Only a pass or a todo lets `--update-snapshots` drop the test's snapshots nothing asked for.)
  if (mark === "skip" || (failed && !todoRun) || (todoRun && !failed) || (item.failing && !threw && !failed)) snapshots?.keep(testParts);
  if (mark === "skip") {
    totals.skip++;
    report.log(listed("skip", dim(`» ${label}`)));
  } else if (mark === "todo") {
    totals.todo++;
    report.log(listed("todo", `\x1b[35m✎\x1b[0m ${label} ${dim("[todo]")}`));
  } else if (todoRun && failed) {
    totals.todo++;
    report.error(`${failure(err)}\n${listed("todo", `\x1b[35m✎\x1b[0m ${label} ${time}`)}`);
  } else if (todoRun) {
    report.error(listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${label}\x1b[0m ${time}\n  ^ this test is marked as todo but passes. Remove \`.todo\` if tested behavior now works`));
    countFailure();
  } else if (item.failing && !threw && !failed) {
    report.error(listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${label}\x1b[0m\n  ^ this test is marked as failing but it passed. Remove \`.failing\` if tested behavior now works`));
    countFailure();
  } else if (failed && err instanceof Timeout && err.ms === item.timeout) {
    report.error(listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${label}\x1b[0m ${time}\n  ^ this test timed out after ${err.ms}ms.`));
    countFailure();
  } else if (failed) {
    report.error(`${errors.map(failure).join("\n")}\n${listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m ${label}\x1b[0m ${time}`)}`);
    countFailure();
  } else {
    totals.pass++;
    report.log(`\x1b[32m✓\x1b[0m ${label} ${time}`);
  }
}

/** Snapshot files in the project, through the worker's `fs`. */
async function fsIO(): Promise<SnapshotIO> {
  const { default: fs } = await import("./fs");
  return {
    read: (p) => (fs.existsSync(`/${p}`) ? (fs.readFileSync(`/${p}`, "utf8") as string) : undefined),
    write: (p, text) => {
      fs.mkdirSync(`/${p}`.replace(/\/[^/]*$/, "") || "/", { recursive: true });
      fs.writeFileSync(`/${p}`, text);
    },
  };
}

/** Failed tests in all, and per file in the order they ran. */
export type TestOutcome = { failed: number; results: { file: string; failed: number }[]; coverageFailed?: boolean };

/**
 * Loads each file (its top level registers suites in `bun:test`), runs it and prints Bun's report.
 * Resolves to the number of failed tests, in all and per file (import errors count as failures).
 */
export async function runTestFiles(
  files: string[],
  load: (file: string) => Promise<unknown>,
  version: string,
  opts: Partial<TestOptions> & {
    io?: SnapshotIO;
    preload?: () => string[];
    coverage?: () => boolean;
    label?: (file: string) => string;
    globals?: () => string | undefined;
    /** bunfig.toml's `[test] environment` (throws Bun's message for a value it rejects). */
    bunfigEnvironment?: () => string | undefined;
  } = {},
): Promise<TestOutcome> {
  update = !!opts.update;
  runOpts = { namePattern: opts.namePattern, bail: opts.bail, todo: !!opts.todo, only: !!opts.only };
  if (opts.timeout !== undefined) defaultTimeout = opts.timeout;
  snapCounts.passed = snapCounts.added = snapCounts.failed = 0;
  const io = opts.io ?? (await fsIO());
  const t0 = real.now();
  resetFakeTimers();
  totals.pass = totals.fail = totals.skip = totals.todo = totals.filtered = 0;
  expectCalls = 0;
  unhandledErrors = 0;
  invocations = 0;
  for (const lines of Object.values(listedLines)) lines.length = 0;
  const results: TestOutcome["results"] = [];
  // The DOM of files without an environment comment: `--environment`, else bunfig.toml's.
  let projectEnvironment: TestEnvironmentName;
  try {
    const fromBunfig = opts.bunfigEnvironment?.();
    projectEnvironment = opts.environment ?? (fromBunfig as TestEnvironmentName | undefined) ?? "node";
  } catch (e) {
    report.error(`error: ${e instanceof Error ? e.message : String(e)}\n\nInvalid Bunfig: failed to load bunfig`);
    return { failed: 1, results };
  }
  report.log(`bun test v${version.replace(/-.*/, "")}`);
  // bunfig.toml's `[test] preload`: resolved up front, run with the first file. Its hooks are global: `beforeEach` and
  // `afterEach` around every test, `beforeAll` before the first file's tests, `afterAll` after the last file's.
  let preloads: string[] = [];
  try {
    preloads = opts.preload?.() ?? [];
  } catch (e) {
    report.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return { failed: 1, results };
  }
  const global = newSuite("");
  let globalStarted = false;
  const environments = testEnvironments(reportUncaught);
  const globals = testGlobals();
  let vitestGlobals = false;
  try {
    vitestGlobals = opts.globals?.() === "vitest";
  } catch {
    /* a bunfig.toml that doesn't parse: preload reported it */
  }
  // The page transpiles these as Bun's test entry points: their top-level `vi.mock`s go above their imports.
  (globalThis as { __bwcMocks?: MockHost }).__bwcMocks?.tests([...files, ...preloads], vitestGlobals);
  const globalHook = (hook: "beforeAll" | "afterAll") =>
    (async () => {
      for (const h of global.hooks[hook]) await call(h, defaultTimeout);
    })().catch((e) => (totals.fail++, report.error(`${failure(e)}\n${listed("fail", `\x1b[31m✗\x1b[0m\x1b[31m (${hook})\x1b[0m`)}`)));
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const ran = () => totals.pass + totals.fail + totals.skip + totals.todo;
  const runs = Math.max(1, opts.rerunEach ?? 1);
  let started = 0;
  try {
    for (const file of files) {
      started++;
      currentFile = file;
      snapshots = new SnapshotFile(io, file, update, snapCounts);
      const before = totals.fail;
      // `--rerun-each`: the tests the file registered run that many times.
      for (let run = 1; run <= runs; run++) {
        report.log(`\n${opts.label?.(file) ?? file}:${runs > 1 ? ` (run #${run})` : ""}`);
        if (run === 1) {
          // Its DOM (testEnvironment.ts): a comment's that can't be had is a warning, the run's an error of the file.
          const dom = environmentOf(file, io.read(file), projectEnvironment);
          if (dom.unsupported !== undefined) report.error(dom.unsupported);
          try {
            globals.use(vitestGlobals || importsVitest(io.read(file)));
            // The preloads run once: in the run's environment, as in Bun, even where the first file asks for another.
            if (preloads.length && (dom.name !== projectEnvironment || dom.options !== undefined)) {
              environments.setup(projectEnvironment, undefined, file, false);
              root = current = global;
              for (const p of preloads.splice(0)) await load(p);
            }
            const warning = environments.setup(dom.name, dom.options, file, dom.fromComment);
            if (warning !== undefined) report.error(warn(warning));
            if (preloads.length) {
              root = current = global;
              for (const p of preloads.splice(0)) await load(p);
            }
            root = current = newSuite("", global);
            const host = (globalThis as { __bwcMocks?: MockHost }).__bwcMocks;
            await host?.prepare(file);
            await load(file);
            // Its async mock factories have finished before its tests run (a module served already doesn't wait).
            await host?.settled();
          } catch (e) {
            if (e instanceof EnvironmentError) {
              unhandledErrors++;
              report.error(`\n# Unhandled error between tests\n-------------------------------\nerror: ${e.message}\n-------------------------------\n`);
            } else report.error(`${failure(e)}\n\x1b[31m✗\x1b[0m\x1b[31m ${file}\x1b[0m`);
            results.push({ file, failed: 1 });
            countFailure();
            break;
          }
          if (!globalStarted) (globalStarted = true), await globalHook("beforeAll");
        }
        await runSuite(root, runOpts.only || hasOnly(root), false, !hasOnly(root) && !runOpts.namePattern);
      }
      await tearDownFileFixtures(usedFixtures);
      await endOfFile();
      // (A file that didn't load leaves its snapshot file as it is.)
      if (results.at(-1)?.file === file) continue;
      snapshots.flush();
      results.push({ file, failed: totals.fail - before });
    }
  } catch (e) {
    globals.remove();
    environments.end();
    if (e !== BAIL) throw e;
    // `--bail`: no summary, as in Bun, but how far it got.
    report.log(`Ran ${plural(ran(), "test")} across ${plural(started, "file")}. ${dim(`[${ms(real.now() - t0)}]`)}`);
    report.error(`Bailed out after ${plural(totals.fail, "failure")}`);
    resetFakeTimers();
    return { failed: totals.fail, results };
  }
  if (globalStarted) await globalHook("afterAll");
  globals.remove();
  environments.end();
  const n = ran();
  if (runOpts.namePattern && !n) {
    report.log("");
    report.error(`error: regex ${JSON.stringify(runOpts.namePattern.source)} matched 0 tests. Searched ${plural(files.length, "file")} (skipping ${plural(totals.filtered, "test")}) ${dim(`[${ms(real.now() - t0)}]`)}`);
    resetFakeTimers();
    return { failed: 1, results };
  }
  // Past 20 passing tests (for a person, not an agent), what didn't pass, again.
  if (totals.pass > 20) {
    let first = true;
    for (const [kind, word] of [["skip", "skipped"], ["todo", "todo"], ["fail", "failed"]] as const) {
      if (!totals[kind]) continue;
      report[kind === "fail" ? "error" : "log"](`${first ? "" : "\n"}\n${dim(`${totals[kind]} tests ${word}:`)}${listedLines[kind].map((l) => `\n${l}`).join("")}`);
      first = false;
    }
  }
  // `--coverage`: its table goes before the summary.
  const coverageFailed = opts.coverage?.() ?? false;
  const row = (count: number, word: string) => (count ? ` ${count} ${word}` : "");
  report.log("");
  report.log(paint(32, ` ${totals.pass} pass`));
  // Bun counts the tests `-t` left out only where none was skipped.
  for (const [c, w] of [[totals.skip, "skip"], [totals.skip ? 0 : totals.filtered, "filtered out"], [totals.todo, "todo"]] as const) if (c) report.log(row(c, w));
  if (totals.fail) report.error(` ${totals.fail} fail`);
  else report.log(" 0 fail");
  if (unhandledErrors) report.error(` ${plural(unhandledErrors, "error")}`);
  const { passed, added, failed } = snapCounts;
  if (passed + added + failed) {
    const parts = [passed && `${passed} passed`, added && (passed || failed ? `${added} added` : `+${added} added`), failed && `${failed} failed`].filter(Boolean);
    report.log(`snapshots: ${parts.join(", ")}`);
  }
  if (expectCalls) report.log(` ${expectCalls} expect() calls`);
  report.log(`Ran ${plural(n, "test")} across ${plural(files.length, "file")}. ${dim(`[${ms(real.now() - t0)}]`)}`);
  resetFakeTimers();
  return { failed: totals.fail + unhandledErrors, results, ...(coverageFailed && { coverageFailed }) };
}

const warn = (text: string) => `\x1b[33mwarn\x1b[0m\x1b[2m:\x1b[0m ${text}`;
const note = (text: string) => `\x1b[34mnote\x1b[0m\x1b[2m:\x1b[0m ${text}`;

/**
 * The DOM environment `file` asks for: its comment's, else `project`. `unsupported`: the warning for a comment that names
 * one Bun doesn't have (the file runs without one).
 */
function environmentOf(file: string, source: string | undefined, project: TestEnvironmentName) {
  const { environment, options } = environmentPragmas(source ?? "");
  if (environment === undefined) return { name: project, options, fromComment: false };
  if (TEST_ENVIRONMENTS.includes(environment)) return { name: environment as TestEnvironmentName, options, fromComment: true };
  const unsupported = `${warn(`The ${JSON.stringify(environment)} test environment requested by "/${file}" is not supported`)}\n${note('the supported environments are "node", "jsdom" and "happy-dom"')}`;
  return { name: "node" as const, options, fromComment: true, unsupported };
}

/** An error a DOM environment's window reports (an event listener's): the running test's, else one between tests. */
function reportUncaught(error: unknown) {
  if (failRunning(error)) return;
  unhandledErrors++;
  report.error(`\n# Unhandled error between tests\n-------------------------------\n${failure(error)}\n-------------------------------\n`);
}

/**
 * What a test file leaves behind ends with it (Bun 1.5): its fake timers, spies, stubbed variables and globals, and
 * module mocks. (A module it imported stays loaded: the browser can't evaluate one again.)
 */
async function endOfFile() {
  resetFakeTimers();
  mockHelpers.restoreAllMocks();
  unstubAllEnvs();
  unstubAllGlobals();
  await (globalThis as { __bwcMocks?: MockHost }).__bwcMocks?.reset();
}

/** `bun:test` (and `"@jest/globals"`). */
const bunTest = {
  describe,
  test,
  it: test,
  xtest: test.skip,
  xit: test.skip,
  xdescribe: describe.skip,
  expect,
  expectTypeOf,
  mock,
  spyOn,
  jest,
  vi,
  onTestFinished,
  setSystemTime: fakeTimers.setSystemTime,
  beforeAll: hook("beforeAll"),
  beforeEach: hook("beforeEach"),
  afterEach: hook("afterEach"),
  afterAll: hook("afterAll"),
  aroundEach: hook("aroundEach"),
  aroundAll: hook("aroundAll"),
  setDefaultTimeout: (t: number) => void (defaultTimeout = t),
};
export default bunTest;

// ---- "vitest" ----

/**
 * The `"vitest"` module (Bun 1.5): `bun:test`'s, with a test, describe and hooks of its own that behave as Vitest's
 * where Vitest and Jest differ (see runCase), and `vi` with Vitest's extras. `"@jest/globals"` is `bun:test` itself.
 */
const vtest: Api = api(defineTest, true, true);
const vdescribe: Api = api(defineSuite, true);
// (Its fake timers fake `setImmediate` too.)
const vitestVi = { ...vi, useFakeTimers: useVitestFakeTimers };
export const vitestModule = {
  ...bunTest,
  test: vtest,
  it: vtest,
  xtest: vtest.skip,
  xit: vtest.skip,
  describe: vdescribe,
  xdescribe: vdescribe.skip,
  suite: vdescribe,
  beforeAll: hook("beforeAll", true),
  beforeEach: hook("beforeEach", true),
  afterEach: hook("afterEach", true),
  afterAll: hook("afterAll", true),
  onTestFailed: onTest(true),
  TestRunner: class TestRunner {},
  vi: vitestVi,
  vitest: vitestVi,
  assertType: (_?: unknown) => undefined,
  inject: (_?: unknown) => undefined,
};

/** The names `bun test` gives test files without an import, by the module they come from (bun/src/js_parser Jest::GLOBALS). */
const GLOBALS = ["test", "it", "describe", "expect", "expectTypeOf", "beforeAll", "beforeEach", "afterEach", "afterAll", "onTestFinished", "aroundEach", "aroundAll"];
const BUN_ONLY = ["jest", "vi", "xit", "xtest", "xdescribe"];
const VITEST_ONLY = ["vi", "suite", "vitest", "onTestFailed", "assertType"];
/** A file that imports `"vitest"` gets its globals (as Bun's transpiler picks them per file). */
const importsVitest = (source: string | undefined) => !!source && /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*["']vitest["']/.test(source);

/**
 * The test globals, on `globalThis` for the run (Bun binds them in each file it loads): `bun:test`'s, or `"vitest"`'s
 * (bunfig.toml's `[test] globals = "vitest"`, or a file that imports it). Names a program put there itself stay its own.
 */
function testGlobals() {
  const g = globalThis as unknown as Record<string, unknown>;
  const own = new Set([...GLOBALS, ...BUN_ONLY, ...VITEST_ONLY].filter((k) => Object.hasOwn(g, k)));
  const set = new Set<string>();
  const remove = () => {
    for (const k of set) delete g[k];
    set.clear();
  };
  return {
    use(vitest: boolean) {
      remove();
      const from = (vitest ? vitestModule : bunTest) as Record<string, unknown>;
      for (const k of [...GLOBALS, ...(vitest ? VITEST_ONLY : BUN_ONLY)]) {
        if (own.has(k)) continue;
        Object.defineProperty(g, k, { value: from[k], writable: true, configurable: true, enumerable: false });
        set.add(k);
      }
    },
    remove,
  };
}
