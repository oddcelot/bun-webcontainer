// `Bun.diff` (Bun 1.5): compare text and arrays, and create, parse and apply unified diffs. Bun's is Rust
// (bun/src/text_diff, bun/src/runtime/api/DiffObject.rs) that gives the diff of the package `diff` 9.0.0, which the
// playground has: tokens are made here as Bun makes them, numbered, and compared with its `diffArrays`, so ties come out
// the same. Hunks, patches, the parser and `applyPatch` are ports of Bun's, with its options, checks and messages.
//
// Differs from Bun: Bun limits the work of a search and past it returns a diff that can be longer than the shortest
// (inputs of about 70,000 tokens or more); here the search goes on to the shortest. `applyPatch` looks for a moved hunk
// line by line, without Bun's limit on that search.
import { diffArrays } from "diff";
import { codeError } from "./node/errors";

// ───────────────────────────── arguments ─────────────────────────────

const typeError = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", message);
const valueError = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_VALUE", message);

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw typeError(`${name} must be a string`);
  return value;
}

type Spec = Record<string, "number" | "bool" | "refused" | "string">;
const FOR_ALL: Spec = { maxEditLength: "number", timeout: "refused", callback: "refused", comparator: "refused", oneChangePerToken: "refused" };
const FOR_TEXT: Spec = { ...FOR_ALL, ignoreCase: "bool" };
const FOR_LINES: Spec = { ...FOR_TEXT, ignoreWhitespace: "bool", stripTrailingCr: "bool", newlineIsToken: "refused", ignoreNewlineAtEof: "refused" };
const SPECS = {
  arrays: { ...FOR_ALL, ignoreCase: "refused" } as Spec,
  text: { ...FOR_TEXT, intlSegmenter: "refused" } as Spec,
  lines: FOR_LINES,
  hunks: { context: "number", ...FOR_LINES } as Spec,
  patch: { oldFileName: "string", newFileName: "string", oldHeader: "string", newHeader: "string", headerOptions: "refused", context: "number", ...FOR_LINES } as Spec,
};
const REFUSED_FIRST = ["timeout", "callback", "comparator", "oneChangePerToken"];

type Options = { [key: string]: unknown; maxEditLength?: number; context?: number; ignoreCase?: boolean; ignoreWhitespace?: boolean; stripTrailingCr?: boolean };

/** Reads `options` as Bun's bindings do: each member in order, then the refused ones. */
function readOptions(options: unknown, spec: Spec): Options {
  if (options === undefined) options = {};
  if (options === null || (typeof options !== "object" && typeof options !== "function") || Array.isArray(options)) throw typeError("options must be an object");
  const out: Options = {};
  for (const [key, kind] of Object.entries(spec)) {
    const v = (options as Record<string, unknown>)[key];
    if (kind === "refused") out[key] = !!v;
    else if (v === undefined) continue;
    else if (kind === "number" && typeof v !== "number") throw typeError(`options.${key} must be a number`);
    else if (kind === "bool" && typeof v !== "boolean") throw typeError(`options.${key} must be a boolean`);
    else if (kind === "string" && typeof v !== "string") throw typeError(`options.${key} must be a string`);
    else out[key] = v;
  }
  return out;
}

function refuse(options: Options, names: string[]) {
  for (const name of names) if (options[name]) throw valueError(`The property 'options.${name}' is not supported`);
}

const formatDouble = (v: number) => (Object.is(v, -0) ? "0" : String(v));
function limit(name: string, value: number): number {
  if (value >= 0 && Math.trunc(value) === value) return value;
  throw codeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "options.${name}" is out of range. It must be an integer >= 0 or Infinity. Received ${formatDouble(value)}`);
}

/** The refused options of every function that compares, then `maxEditLength`. */
function maxEdits(options: Options, refused: string[]): number {
  refuse(options, [...REFUSED_FIRST, ...refused]);
  return limit("maxEditLength", options.maxEditLength ?? Infinity);
}

// ───────────────────────────── tokens ─────────────────────────────

type Split = "lines" | "words" | "chars";

const enum Class {
  Word,
  Hangul,
  Space,
  Return,
  Newline,
  High,
  Low,
  Other,
}

const SPACE = /\s/;
const ID_CONTINUE = /[\p{ID_Continue}\u200C\u200D]/u;

function classOfLatin1(u: number): Class {
  if (u === 0x0a) return Class.Newline;
  if (u === 0x0d) return Class.Return;
  if (u === 0xd7 || u === 0xf7) return Class.Other;
  if ((u >= 0x30 && u <= 0x39) || (u >= 0x41 && u <= 0x5a) || u === 0x5f || (u >= 0x61 && u <= 0x7a)) return Class.Word;
  if (u === 0xaa || u === 0xad || u === 0xb5 || u === 0xba || u >= 0xc0) return Class.Word;
  return SPACE.test(String.fromCharCode(u)) ? Class.Space : Class.Other;
}

/** Han, kana, Yi, Thai, Lao, Myanmar, Khmer and the Tai scripts have no spaces between words. */
function classByRange(u: number): Class | undefined {
  if (u === 0x2c7 || (u >= 0x2d8 && u <= 0x2dd) || u === 0x387 || (u >= 0x2190 && u <= 0x2bff)) return Class.Other;
  if ((u >= 0x100 && u <= 0x2ff) || (u >= 0x400 && u <= 0x47f)) return Class.Word;
  if ((u >= 0xe00 && u <= 0xeff) || (u >= 0x1000 && u <= 0x109f) || (u >= 0x1780 && u <= 0x17ff) || (u >= 0x1950 && u <= 0x19ff)) return Class.Other;
  if ((u >= 0x1a20 && u <= 0x1aaf) || (u >= 0xa9e0 && u <= 0xa9ff) || (u >= 0xaa60 && u <= 0xaadf)) return Class.Other;
  if ((u >= 0x1100 && u <= 0x11ff) || (u >= 0x3130 && u <= 0x318f) || (u >= 0xac00 && u <= 0xd7ff)) return Class.Hangul;
  if ((u >= 0xa960 && u <= 0xa97f) || (u >= 0xffa0 && u <= 0xffdc)) return Class.Hangul;
  if ((u >= 0x2e80 && u <= 0x2fff) || (u >= 0x3001 && u <= 0xa4cf) || (u >= 0xe000 && u <= 0xfaff) || (u >= 0xff61 && u <= 0xff9f)) return Class.Other;
  if (u >= 0xd800 && u <= 0xdbff) return Class.High;
  if (u >= 0xdc00 && u <= 0xdfff) return Class.Low;
  // These follow emoji and other symbols.
  if ((u >= 0x20d0 && u <= 0x20ff) || (u >= 0xfe00 && u <= 0xfe0f)) return Class.Other;
  return undefined;
}

function classOf(u: number): Class {
  if (u < 0x100) return classOfLatin1(u);
  const c = classByRange(u);
  if (c !== undefined) return c;
  const ch = String.fromCharCode(u);
  return ID_CONTINUE.test(ch) ? Class.Word : SPACE.test(ch) ? Class.Space : Class.Other;
}

/** The class the next unit needs to be in the same token. */
function nextOf(c: Class): Class | undefined {
  switch (c) {
    case Class.Word:
    case Class.Hangul:
    case Class.Space:
      return c;
    case Class.Return:
      return Class.Newline;
    case Class.High:
      return Class.Low;
    default:
      return undefined;
  }
}

/** Where each token of `s` starts, and `s.length` at the end. */
function offsets(s: string, split: Split): number[] {
  const out = [0];
  const n = s.length;
  if (split === "lines") {
    for (let at = 0; at < n; ) {
      const nl = s.indexOf("\n", at);
      at = nl < 0 ? n : nl + 1;
      out.push(at);
    }
  } else if (split === "chars") {
    for (let at = 0; at < n; ) {
      const c = s.charCodeAt(at);
      at += c >= 0xd800 && c <= 0xdbff && at + 1 < n && (s.charCodeAt(at + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
      out.push(at);
    }
  } else {
    let expected: Class | undefined;
    for (let at = 0; at < n; at++) {
      const c = classOf(s.charCodeAt(at));
      if (at > 0 && expected !== c) out.push(at);
      expected = nextOf(c);
    }
    if (n > 0) out.push(n);
  }
  return out;
}

/** `text.toLowerCase()`; Latin-1 text as Bun lowers it (no `µ` or `ÿ` to a letter outside Latin-1). */
function lower(s: string): string {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) return s.toLowerCase();
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    out += String.fromCharCode((u >= 0x41 && u <= 0x5a) || (u >= 0xc0 && u <= 0xde && u !== 0xd7) ? u | 0x20 : u);
  }
  return out;
}

const trimJs = (s: string) => s.replace(/^\s+|\s+$/g, "");

type Ignore = { case?: boolean; whitespace?: boolean };

// ───────────────────────────── compare ─────────────────────────────

/** Numbers equal keys alike. */
function ids(a: string[], b: string[]): [number[], number[]] {
  const known = new Map<string, number>();
  const id = (k: string) => {
    let n = known.get(k);
    if (n === undefined) known.set(k, (n = known.size));
    return n;
  };
  return [a.map(id), b.map(id)];
}

/** A replacement: the old tokens `[aLo, aHi)` became the new `[bLo, bHi)`. */
type TokenEdit = { aLo: number; aHi: number; bLo: number; bHi: number };

/** jsdiff's diff of the two lists of numbers, as replacements. */
function editsOfIds(a: number[], b: number[], maxEditLength: number): TokenEdit[] | undefined {
  // Abortable: with `maxEditLength` it returns undefined past it.
  const changes = diffArrays(a, b, (Number.isFinite(maxEditLength) ? { maxEditLength } : {}) as never) as { count?: number; added: boolean; removed: boolean }[] | undefined;
  if (!changes) return undefined;
  const edits: TokenEdit[] = [];
  let ta = 0;
  let tb = 0;
  let edit: TokenEdit | undefined;
  for (const c of changes) {
    const count = c.count!;
    if (!c.added && !c.removed) {
      ta += count;
      tb += count;
      edit = undefined;
      continue;
    }
    if (!edit) edits.push((edit = { aLo: ta, aHi: ta, bLo: tb, bHi: tb }));
    if (c.removed) edit.aHi = ta += count;
    else edit.bHi = tb += count;
  }
  return edits;
}

/** Bun's runs: before each replacement the tokens kept, then those removed, then those added. Each is `[from, to)`
 *  in tokens of the old input if removed, else of the new one. */
function runsOf(edits: TokenEdit[], newLength: number): Run[] {
  const runs: Run[] = [];
  const push = (kind: Run["kind"], from: number, to: number) => {
    if (to > from) runs.push({ kind, from, to, count: to - from });
  };
  let token = 0;
  for (const e of edits) {
    push("kept", token, e.bLo);
    push("removed", e.aLo, e.aHi);
    push("added", e.bLo, e.bHi);
    token = e.bHi;
  }
  push("kept", token, newLength);
  return runs;
}

type Run = { kind: "kept" | "removed" | "added"; from: number; to: number; count: number };

type Tokenized = { edits: TokenEdit[]; oa: number[]; ob: number[] };

function textEdits(split: Split, old: string, now: string, ignore: Ignore, maxEditLength: number): Tokenized | undefined {
  const oa = offsets(old, split);
  const ob = offsets(now, split);
  const keys = (s: string, o: number[]) => {
    const out: string[] = new Array(o.length - 1);
    for (let i = 0; i + 1 < o.length; i++) {
      let k = s.slice(o[i], o[i + 1]);
      if (ignore.case) k = lower(k);
      if (ignore.whitespace) k = trimJs(k);
      out[i] = k;
    }
    return out;
  };
  const [a, b] = ids(keys(old, oa), keys(now, ob));
  const edits = editsOfIds(a, b, maxEditLength);
  return edits && { edits, oa, ob };
}

type Change<T = string> = { value: T; added: boolean; removed: boolean; count: number };

function changes(split: Split, old: string, now: string, ignore: Ignore, maxEditLength: number): Change[] | undefined {
  const t = textEdits(split, old, now, ignore, maxEditLength);
  if (!t) return undefined;
  return runsOf(t.edits, t.ob.length - 1).map((r) => {
    const [s, o] = r.kind === "removed" ? [old, t.oa] : [now, t.ob];
    return { value: s.slice(o[r.from], o[r.to]), added: r.kind === "added", removed: r.kind === "removed", count: r.count };
  });
}

const stripCr = (s: string) => s.replace(/\r\n/g, "\n");

function linesCompare(options: Options) {
  const max = maxEdits(options, ["newlineIsToken", "ignoreNewlineAtEof"]);
  return { ignore: { case: options.ignoreCase, whitespace: options.ignoreWhitespace }, max };
}

function lines(oldText: unknown, newText: unknown, ...rest: unknown[]) {
  const options = rest[0];
  const a = text(oldText, "oldText");
  const b = text(newText, "newText");
  const o = readOptions(options, SPECS.lines);
  const { ignore, max } = linesCompare(o);
  return o.stripTrailingCr ? changes("lines", stripCr(a), stripCr(b), ignore, max) : changes("lines", a, b, ignore, max);
}

function byText(split: "words" | "chars") {
  return {
    [split](oldText: unknown, newText: unknown, ...rest: unknown[]) {
      const options = rest[0];
      const a = text(oldText, "oldText");
      const b = text(newText, "newText");
      const o = readOptions(options, SPECS.text);
      const max = maxEdits(o, ["intlSegmenter"]);
      return changes(split, a, b, { case: o.ignoreCase }, max);
    },
  }[split];
}

function arrays(oldArray: unknown, newArray: unknown, ...rest: unknown[]) {
  const options = rest[0];
  if (!Array.isArray(oldArray)) throw typeError("oldArray must be an array");
  if (!Array.isArray(newArray)) throw typeError("newArray must be an array");
  const o = readOptions(options, SPECS.arrays);
  const max = maxEdits(o, ["ignoreCase"]);
  // Elements are read once (a getter can change the array), and numbered: `===`, so NaN matches nothing.
  const known = new Map<unknown, number>();
  let distinct = 0;
  const read = (array: unknown[]) => {
    const copy = Array.from(array);
    const numbers = copy.map((v) => {
      if (typeof v === "number" && Number.isNaN(v)) return distinct++;
      let n = known.get(v);
      if (n === undefined) known.set(v, (n = distinct++));
      return n;
    });
    return { copy, numbers };
  };
  const a = read(oldArray);
  const b = read(newArray);
  const edits = editsOfIds(a.numbers, b.numbers, max);
  if (!edits) return undefined;
  return runsOf(edits, b.copy.length).map((r): Change<unknown[]> => ({ value: (r.kind === "removed" ? a.copy : b.copy).slice(r.from, r.to), added: r.kind === "added", removed: r.kind === "removed", count: r.count }));
}

// ───────────────────────────── create ─────────────────────────────

const NO_NEWLINE = "\\ No newline at end of file";

type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };

/** A replacement of lines, with its units: `[uaLo, uaHi)` of the old text and `[ubLo, ubHi)` of the new. */
type Edit = TokenEdit & { uaLo: number; uaHi: number; ubLo: number; ubHi: number };

function editsOf(old: string, now: string, ignore: Ignore, max: number): Edit[] | undefined {
  const t = textEdits("lines", old, now, ignore, max);
  return t?.edits.map((e) => ({ ...e, uaLo: t.oa[e.aLo], uaHi: t.oa[e.aHi], ubLo: t.ob[e.bLo], ubHi: t.ob[e.bHi] }));
}

/** Just after the last `\n` before `at`. */
const lineStart = (s: string, at: number) => (at <= 0 ? 0 : s.lastIndexOf("\n", at - 1) + 1);

/** The lines of `s[from, to)`, each after `op`, with the marker after one without a newline. */
function pushLines(out: string[], op: string, s: string, from: number, to: number) {
  for (let at = from; at < to; ) {
    const nl = s.indexOf("\n", at);
    if (nl >= 0 && nl < to) {
      out.push(op + s.slice(at, nl));
      at = nl + 1;
    } else {
      out.push(op + s.slice(at, to), NO_NEWLINE);
      at = to;
    }
  }
}

/** Bun's `patch::hunks`: groups of edits at most `2 * context` lines apart. The lines kept are those of `b`. */
function hunksOf(a: string, b: string, edits: Edit[], context: number): Hunk[] {
  const reach = context * 2;
  const groups: Edit[][] = [];
  for (const e of edits) {
    const last = groups.at(-1);
    if (last && e.aLo - last.at(-1)!.aHi <= reach) last.push(e);
    else groups.push([e]);
  }
  return groups.map((group) => {
    const first = group[0];
    const before = Math.min(context, first.aLo);
    let at = first.ubLo;
    for (let i = 0; i < before; i++) at = lineStart(b, at - 1);
    const startA = first.aLo - before;
    const startB = first.bLo - before;
    const lines: string[] = [];
    for (const e of group) {
      pushLines(lines, " ", b, at, e.ubLo);
      pushLines(lines, "-", a, e.uaLo, e.uaHi);
      pushLines(lines, "+", b, e.ubLo, e.ubHi);
      at = e.ubHi;
    }
    let after = 0;
    while (after < context && at < b.length) {
      const nl = b.indexOf("\n", at);
      const end = nl < 0 ? b.length : nl + 1;
      pushLines(lines, " ", b, at, end);
      at = end;
      after++;
    }
    const last = group.at(-1)!;
    return { oldStart: startA + 1, oldLines: last.aHi - startA + after, newStart: startB + 1, newLines: last.bHi - startB + after, lines };
  });
}

function hunks(oldText: unknown, newText: unknown, ...rest: unknown[]) {
  const options = rest[0];
  let a = text(oldText, "oldText");
  let b = text(newText, "newText");
  const o = readOptions(options, SPECS.hunks);
  const context = limit("context", o.context ?? 3);
  const { ignore, max } = linesCompare(o);
  if (o.stripTrailingCr) (a = stripCr(a)), (b = stripCr(b));
  const edits = editsOf(a, b, ignore, max);
  return edits && hunksOf(a, b, edits, context);
}

const ESCAPES: Record<number, string> = { 0x07: "a", 0x08: "b", 0x09: "t", 0x0a: "n", 0x0b: "v", 0x0c: "f", 0x0d: "r", 0x22: '"', 0x5c: "\\" };

/** As Git and GNU diff quote a file name in UTF-8. The result is ASCII. */
function quote(name: string): string {
  const bytes = new TextEncoder().encode(name);
  const plain = (b: number) => b >= 0x20 && b <= 0x7e && b !== 0x22 && b !== 0x5c;
  if (!name.startsWith(" ") && !name.endsWith(" ") && bytes.every(plain)) return name;
  let out = '"';
  for (const b of bytes) out += plain(b) ? String.fromCharCode(b) : ESCAPES[b] ? "\\" + ESCAPES[b] : "\\" + b.toString(8).padStart(3, "0");
  return out + '"';
}

/** `--- name` or `+++ name`, and after a tab `header`. Without the tab, GNU patch ends the name at a space. */
const fileHeader = (marker: string, name: string, header: string) => `${marker}${quote(name)}${header || name.includes(" ") ? "\t" + header : ""}\n`;

function range(start: number, count: number) {
  // An empty range names the line before it.
  return count === 0 ? `${start - 1},0` : count === 1 ? `${start}` : `${start},${count}`;
}

function createPatch(oldText: unknown, newText: unknown, ...rest: unknown[]) {
  const options = rest[0];
  let a = text(oldText, "oldText");
  let b = text(newText, "newText");
  const o = readOptions(options, SPECS.patch);
  refuse(o, ["headerOptions"]);
  const context = limit("context", o.context ?? 3);
  const { ignore, max } = linesCompare(o);
  if (o.stripTrailingCr) (a = stripCr(a)), (b = stripCr(b));
  const oldName = o.oldFileName as string | undefined;
  const newName = o.newFileName as string | undefined;
  const headers: string[] = [];
  for (const [marker, name, option, header] of [
    ["--- ", oldName ?? newName, "oldHeader", o.oldHeader],
    ["+++ ", newName ?? oldName, "newHeader", o.newHeader],
  ] as [string, string | undefined, string, string | undefined][]) {
    if (header !== undefined && /[\n\r]/.test(header)) throw valueError(`The property 'options.${option}' must not contain a line break`);
    if (name !== undefined) headers.push(fileHeader(marker, name, header ?? ""));
    else if (header !== undefined) throw valueError(`The property 'options.${option}' requires 'options.oldFileName' or 'options.newFileName'`);
  }
  const edits = editsOf(a, b, ignore, max);
  if (!edits) return undefined;
  // As `diff -u`: no differences, no output.
  if (!edits.length) return "";
  let out = headers.join("");
  for (const h of hunksOf(a, b, edits, context)) out += `@@ -${range(h.oldStart, h.oldLines)} +${range(h.newStart, h.newLines)} @@\n` + h.lines.map((l) => l + "\n").join("");
  return out;
}

// ───────────────────────────── parse ─────────────────────────────

/** How much of the patch a message repeats. */
const MAX_QUOTED = 256;

const isDigit = (c: string) => c >= "0" && c <= "9";
const startsWithSpace = (s: string) => s.length > 0 && SPACE.test(s[0]);
const withoutCr = (s: string) => (s.endsWith("\r") ? s.slice(0, -1) : s);
const afterMarker = (line: string, marker: string) => (line.startsWith(marker) && startsWithSpace(line.slice(marker.length)) ? line.slice(marker.length) : undefined);
const isFileHeader = (line: string) => afterMarker(line, "---") !== undefined || afterMarker(line, "+++") !== undefined;
const isHunkHeader = (line: string) => line.startsWith("@@") && (line.length === 2 || startsWithSpace(line.slice(2)));
const GIT_HEADER = "diff --git ";
const RULE = "=".repeat(67);

/** `Index: name`, or Mercurial's `diff -r 9117c6561b0b -r 273ce12ad8f1 name`. */
function indexName(line: string): string | undefined {
  const index = afterMarker(line, "Index:");
  if (index !== undefined) return index;
  if (!line.startsWith("diff")) return undefined;
  let rest = line.slice(4);
  let name: string | undefined;
  for (;;) {
    if (!rest.startsWith(" -r ")) break;
    const m = /^[A-Za-z0-9_]*/.exec(rest.slice(4))![0];
    const after = rest.slice(4 + m.length);
    if (!m || !startsWithSpace(after)) break;
    rest = name = after;
  }
  return name;
}

const isDiffHeader = (line: string) => line.startsWith(GIT_HEADER) || indexName(line) !== undefined;
const isRule = (line: string) => line.startsWith(RULE);

/** The name that `text` starts with in quotes, and what follows it. */
function unquote(text: string): [string, string] | undefined {
  if (!text.startsWith('"')) return undefined;
  let rest = text.slice(1);
  let name = "";
  let bytes: number[] = [];
  for (;;) {
    const esc = /^\\([0-3][0-7][0-7])/.exec(rest);
    if (esc) {
      bytes.push(parseInt(esc[1], 8));
      rest = rest.slice(4);
      continue;
    }
    if (bytes.length) {
      name += new TextDecoder().decode(new Uint8Array(bytes));
      bytes = [];
    }
    if (!rest) return undefined;
    const c = rest[0];
    rest = rest.slice(1);
    if (c === '"') return [name, rest];
    if (c === "\\") {
      if (!rest) return undefined;
      const code = Object.entries(ESCAPES).find(([, letter]) => letter === rest[0]);
      if (!code) return undefined;
      name += String.fromCharCode(Number(code[0]));
      rest = rest.slice(1);
    } else name += c;
  }
}

const unquoteIfQuoted = (text: string) => unquote(text)?.[0] ?? text;

/** `a/old b/new` */
function gitHeaderNames(names: string): [string, string] | undefined {
  const q = names.indexOf('"');
  if (q === 0) {
    const r = unquote(names);
    if (!r) return undefined;
    const next = r[1].slice(1);
    if (next.startsWith('"')) {
      const n = unquote(next);
      return n && [r[0], n[0]];
    }
    return [r[0], next];
  }
  if (q > 0) {
    const n = unquote(names.slice(q));
    return n && [names.slice(0, q - 1), n[0]];
  }
  if (!names.startsWith("a/")) return undefined;
  // A name can have ` b/` in it. Unless the names are the same, a later line has them, and if they are, it is the one
  // in the middle that is between them.
  const splits: number[] = [];
  for (let at = 1; at < names.length; at++) if (names.startsWith(" b/", at)) splits.push(at);
  const split = splits[Math.floor(splits.length / 2)];
  return split === undefined ? undefined : [names.slice(0, split), names.slice(split + 1)];
}

type Git = { oldMode?: string; newMode?: string; isRename: boolean; isCopy: boolean; isCreate: boolean; isDelete: boolean; isBinary: boolean };

type FilePatchIn = {
  index?: string;
  oldFileName?: string;
  oldHeader?: string;
  newFileName?: string;
  newHeader?: string;
  git?: Git;
  /** The patch was trimmed: its last lines need the `\r` that the others have. */
  lostCr: boolean;
  /** Lines as `[start, end)` in the patch. */
  hunks: { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: [number, number][] }[];
};

function readGitLine(git: Git, file: FilePatchIn, line: string) {
  const name = (prefix: string, side: string) => {
    if (!line.startsWith(prefix)) return undefined;
    const rest = /^[^\n\r\u2028\u2029]*/.exec(line.slice(prefix.length))![0];
    return side + "/" + unquoteIfQuoted(rest);
  };
  const mode = (prefix: string) => {
    if (!line.startsWith(prefix)) return undefined;
    const digits = /^[0-9]*/.exec(line.slice(prefix.length))![0];
    return digits || undefined;
  };
  let v: string | undefined;
  if ((v = name("rename from ", "a")) !== undefined) (file.oldFileName = v), (git.isRename = true);
  else if ((v = name("rename to ", "b")) !== undefined) (file.newFileName = v), (git.isRename = true);
  else if ((v = name("copy from ", "a")) !== undefined) (file.oldFileName = v), (git.isCopy = true);
  else if ((v = name("copy to ", "b")) !== undefined) (file.newFileName = v), (git.isCopy = true);
  else if ((v = mode("new file mode ")) !== undefined) (git.newMode = v), (git.isCreate = true);
  else if ((v = mode("deleted file mode ")) !== undefined) (git.oldMode = v), (git.isDelete = true);
  else if ((v = mode("old mode ")) !== undefined) git.oldMode = v;
  else if ((v = mode("new mode ")) !== undefined) git.newMode = v;
  else if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) git.isBinary = true;
}

function readFileHeader(file: FilePatchIn, line: string) {
  const fields = trimJs(line.slice(3)).split("\t");
  const raw = fields[0] ?? "";
  const header = trimJs(fields[1] ?? "");
  let name: string;
  if (raw.startsWith('"')) name = unquoteIfQuoted(raw);
  else {
    name = "";
    for (let i = 0; i < raw.length; ) {
      name += raw[i];
      i += raw.startsWith("\\\\", i) ? 2 : 1;
    }
  }
  if (line.startsWith("-")) (file.oldFileName = name), (file.oldHeader = header);
  else (file.newFileName = name), (file.newHeader = header);
}

function hunkRange(text: string): [number, number, string] | undefined {
  const number = (t: string): [number, string] | undefined => {
    const d = /^[0-9]*/.exec(t)![0];
    if (!d) return undefined;
    const v = Number(d);
    return v > 0x7fffffff ? undefined : [v, t.slice(d.length)];
  };
  const s = number(text);
  if (!s) return undefined;
  let [start, rest] = s;
  let lines = 1;
  if (rest.startsWith(",")) {
    const l = number(rest.slice(1));
    if (!l) return undefined;
    [lines, rest] = l;
  }
  return [start + (lines === 0 ? 1 : 0), lines, rest];
}

function hunkHeader(line: string) {
  if (!line.startsWith("@@ -")) return undefined;
  const o = hunkRange(line.slice(4));
  if (!o || !o[2].startsWith(" +")) return undefined;
  const n = hunkRange(o[2].slice(2));
  if (!n || !n[2].startsWith(" @@")) return undefined;
  return { oldStart: o[0], oldLines: o[1], newStart: n[0], newLines: n[1], lines: [] as [number, number][] };
}

const opOf = (line: string) => {
  // Mail clients and editors strip the space of an empty line that is kept.
  const c = line.length ? line[0] : " ";
  return c === " " ? "keep" : c === "-" ? "remove" : c === "+" ? "add" : c === "\\" ? "marker" : undefined;
};

class ParseError extends Error {}

/** Bun's parser: `text.split("\n")`, one line at a time. */
class Parser {
  /** `[start, end)` of the line, `undefined` after the last. */
  line: [number, number] | undefined;
  /** From 1. */
  number = 1;
  nextHeader = { number: 0, isSection: false };
  constructor(readonly text: string) {
    this.line = Parser.lineFrom(text, 0);
  }
  static lineFrom(text: string, start: number): [number, number] {
    const nl = text.indexOf("\n", start);
    return [start, nl < 0 ? text.length : nl];
  }
  /** Without its `\r`, which only the lines of a hunk keep. */
  peek(): string | undefined {
    return this.line && withoutCr(this.text.slice(this.line[0], this.line[1]));
  }
  advance() {
    const l = this.line;
    this.line = l && l[1] < this.text.length ? Parser.lineFrom(this.text, l[1] + 1) : undefined;
    this.number++;
  }
  clone() {
    const p = new Parser(this.text);
    p.line = this.line;
    p.number = this.number;
    p.nextHeader = this.nextHeader;
    return p;
  }
  /** A commit message can have a line like `--- Original Message ---`. It is alone, and a section follows it. */
  isAtFileHeader(): boolean {
    const line = this.peek();
    if (line === undefined || !isFileHeader(line)) return false;
    const ahead = this.clone();
    ahead.advance();
    const next = ahead.peek() ?? "";
    if (line.startsWith("-") && (afterMarker(next, "+++") !== undefined || this.isInHeader(next))) return true;
    if (this.number >= this.nextHeader.number) {
      let last = line;
      for (let l = ahead.peek(); l !== undefined && !isDiffHeader(l) && !l.startsWith("@@") && !(afterMarker(l, "+++") !== undefined && afterMarker(last, "---") !== undefined); l = ahead.peek()) {
        last = l;
        ahead.advance();
      }
      const p = ahead.peek();
      this.nextHeader = { number: ahead.number, isSection: p !== undefined && !p.startsWith("@@") };
    }
    return !this.nextHeader.isSection;
  }
  /** The lines before this one, from the nearest. */
  *before(): Generator<string> {
    let start = this.line ? this.line[0] : 0;
    while (start > 0) {
      const end = start - 1;
      start = lineStart(this.text, end);
      yield withoutCr(this.text.slice(start, end));
    }
  }
  isAfterRuleOfIndex(): boolean {
    const it = this.before();
    const a = it.next();
    if (a.done || !isRule(a.value)) return false;
    const b = it.next();
    return !b.done && indexName(b.value) !== undefined;
  }
  /** After `Index:` or its rule, or between `*** name` and the stars that start a hunk of `diff -c`. */
  isInHeader(next: string): boolean {
    const last = this.before().next().value ?? "";
    return indexName(last) !== undefined || this.isAfterRuleOfIndex() || (afterMarker(last, "***") !== undefined && next.startsWith("*".repeat(15)));
  }
  file(): FilePatchIn {
    const file: FilePatchIn = { lostCr: false, hunks: [] };
    let hasDiffHeader = false;
    for (let line = this.peek(); line !== undefined && !this.isAtFileHeader() && !isHunkHeader(line); line = this.peek()) {
      // `svn diff --git` writes `Index:`, the rule and `diff --git`.
      const isSvnGit = line.startsWith(GIT_HEADER) && this.isAfterRuleOfIndex();
      if (isDiffHeader(line)) {
        const had = hasDiffHeader;
        hasDiffHeader = true;
        if (had && !isSvnGit) return file;
      }
      if (file.git) readGitLine(file.git, file, line);
      else if (line.startsWith(GIT_HEADER)) {
        file.git = { isRename: false, isCopy: false, isCreate: false, isDelete: false, isBinary: false };
        const names = gitHeaderNames(line.slice(GIT_HEADER.length));
        file.oldFileName = names?.[0];
        file.newFileName = names?.[1];
      } else {
        const name = indexName(line);
        if (name !== undefined) file.index = trimJs(name);
      }
      this.advance();
    }
    for (let i = 0; i < 2; i++) {
      const line = this.peek();
      if (line !== undefined && isFileHeader(line)) {
        readFileHeader(file, line);
        this.advance();
      }
    }
    if (file.oldFileName !== undefined && file.newFileName === undefined) throw new ParseError(`Missing "+++ ..." file header for ${file.oldFileName.slice(0, MAX_QUOTED)}`);
    if (file.oldFileName === undefined && file.newFileName !== undefined) throw new ParseError(`Missing "--- ..." file header for ${file.newFileName.slice(0, MAX_QUOTED)}`);
    if (this.isAtStrayLine()) throw new ParseError(invalidHunkHeader(this.number));

    let firstText: [number, string] | undefined;
    for (let line = this.peek(); line !== undefined && !isDiffHeader(line) && !this.isAtFileHeader() && !isRule(line); line = this.peek()) {
      if (isHunkHeader(line)) {
        const header = this.text.slice(this.line![0], this.line![1]);
        file.hunks.push(this.hunk(line));
        file.lostCr = this.restoreCr(header, file.hunks);
      } else {
        if (!firstText && trimJs(line)) firstText = [this.number, line];
        // `Only in dir: file` of `diff -r`, `Property changes on:` of `svn diff`, the rest of an email.
        this.advance();
      }
    }
    if (firstText && !file.hunks.length && !firstText[1].startsWith("Property changes on:")) throw new ParseError(invalidHunkHeader(firstText[0]));
    return file;
  }
  /** See `lostCr`. */
  restoreCr(header: string, hunks: FilePatchIn["hunks"]): boolean {
    const end = this.text.length;
    if (this.line || this.text.endsWith("\r")) return false;
    const last = hunks.at(-1);
    if (!last) return false;
    const at = last.lines.findIndex((l) => !(l[1] < end));
    const split = at < 0 ? last.lines.length : at;
    const whole = last.lines.slice(0, split);
    const trimmed = last.lines.slice(split);
    const earlier = whole.length === 0 ? hunks.slice(0, -1) : [];
    const all = [...earlier.flatMap((h) => h.lines), ...whole];
    const isMarker = (l: [number, number]) => this.text[l[0]] === "\\";
    const hasCr = (l: [number, number]) => this.text[l[1] - 1] === "\r" && l[1] > l[0];
    const lostCr =
      trimmed.length > 0 &&
      (header.endsWith("\r") ||
        (!trimmed.some(isMarker) && all.every((l, i) => (i + 1 < all.length && isMarker(all[i + 1])) || isMarker(l) || hasCr(l)) && all.some(hasCr)));
    if (lostCr) for (const l of trimmed) l[1] += 1;
    return lostCr;
  }
  /** At a line that only a hunk has. */
  isAtStrayLine(): boolean {
    const next = this.peek() ?? "";
    return next.length > 0 && " +-".includes(next[0]) && !this.isAtFileHeader() && trimJs(next) !== "--"; // the signature of `git format-patch`
  }
  hunk(header: string) {
    const at = this.number;
    const hunk = hunkHeader(withoutCr(header));
    if (!hunk) throw new ParseError(invalidHunkHeader(at));
    this.advance();
    let added = 0;
    let removed = 0;
    let kept = 0;
    while (this.line) {
      const place = this.line;
      const line = withoutCr(this.text.slice(place[0], place[1]));
      if (removed >= hunk.oldLines && added >= hunk.newLines && !line.startsWith("\\")) break;
      const isAfterLastNewline = line === "" && place[1] === this.text.length;
      const op = isAfterLastNewline ? undefined : opOf(line);
      if (op === "add") added++;
      else if (op === "remove") removed++;
      else if (op === "keep") (added++, removed++, kept++);
      else if (op !== "marker") throw new ParseError(`Hunk at line ${at} contained invalid line ${line.slice(0, MAX_QUOTED)}`);
      hunk.lines.push(place);
      this.advance();
    }
    // `trim()` takes the empty lines that the last hunk keeps at its end.
    const end = this.text.length;
    const missing = hunk.oldLines - removed;
    if (
      !this.line &&
      missing >= 1 &&
      missing <= 3 &&
      added + missing === hunk.newLines &&
      !startsWithSpace(this.text.slice(end - 1)) &&
      added + removed !== 2 * kept &&
      this.text[lineStart(this.text, end)] !== "\\"
    ) {
      for (let i = 0; i < missing; i++) hunk.lines.push([end, end]);
      return hunk;
    }
    if (added !== hunk.newLines) throw new ParseError(`Added line count did not match for hunk at line ${at}`);
    if (removed !== hunk.oldLines) throw new ParseError(`Removed line count did not match for hunk at line ${at}`);
    if (this.isAtStrayLine()) throw new ParseError(`Hunk at line ${at} has more lines than expected (expected ${hunk.oldLines} old lines and ${hunk.newLines} new lines)`);
    return hunk;
  }
}

const invalidHunkHeader = (at: number) => `Hunk at line ${at} does not start with "@@ -start,lines +start,lines @@"`;

const isEmptyFile = (f: FilePatchIn) => !f.git && f.index === undefined && f.oldFileName === undefined && !f.hunks.length;

/** The files of `text`, and the text the lines of their hunks are in (with a `\r` added if it was trimmed). */
function parseText(text: string): { files: FilePatchIn[]; text: string } {
  const parser = new Parser(text);
  const files: FilePatchIn[] = [];
  try {
    while (parser.line) {
      const file = parser.file();
      if (!isEmptyFile(file)) files.push(file);
    }
  } catch (e) {
    if (e instanceof ParseError) throw new SyntaxError(e.message);
    throw e;
  }
  return { files, text: files.at(-1)?.lostCr ? text + "\r" : text };
}

function parsePatch(patch: unknown) {
  const { files, text: t } = parseText(text(patch, "patch"));
  return files.map((f) => {
    const out: Record<string, unknown> = {};
    if (f.index !== undefined) out.index = f.index;
    if (f.oldFileName !== undefined) out.oldFileName = f.oldFileName;
    if (f.oldHeader !== undefined) out.oldHeader = f.oldHeader;
    if (f.newFileName !== undefined) out.newFileName = f.newFileName;
    if (f.newHeader !== undefined) out.newHeader = f.newHeader;
    if (f.git?.oldMode !== undefined) out.oldMode = f.git.oldMode;
    if (f.git?.newMode !== undefined) out.newMode = f.git.newMode;
    if (f.git) {
      out.isGit = true;
      for (const k of ["isRename", "isCopy", "isCreate", "isDelete", "isBinary"] as const) if (f.git[k]) out[k] = true;
    }
    out.hunks = f.hunks.map((h) => ({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: h.lines.map(([s, e]) => t.slice(s, e)) }));
    return out;
  });
}

/** Whether `text`, which has `file` or none and no hunks, is a patch that changes no lines. */
function canLackHunks(text: string, file: FilePatchIn | undefined) {
  if (!file) return trimJs(text) === "";
  return !!(file.git && (file.git.isRename || file.git.isCopy || file.git.oldMode !== undefined || file.git.newMode !== undefined)) || file.newHeader !== undefined;
}

// ───────────────────────────── apply ─────────────────────────────

type Op = "keep" | "remove" | "add" | "marker";
type Step = { op: Op; text: string; cr: boolean; hasLineEnding: boolean };

const stepLength = (s: Step) => s.text.length + (s.cr ? 1 : 0);

class InvalidOperation {
  constructor(readonly hunk: number, readonly line: number) {}
}

function stepsOf(lines: string[], hunk: number): Step[] {
  const isMarker = (at: number) => at < lines.length && lines[at].startsWith("\\");
  return lines.map((raw, at) => {
    const cr = raw.endsWith("\r");
    const line = cr ? raw.slice(0, -1) : raw;
    // No tool writes `\r` after the marker, so the patch was converted, and this line got one too.
    const isConverted = isMarker(at + 1) && lines[at + 1].endsWith("\r");
    const op = opOf(line);
    if (!op) throw new InvalidOperation(hunk, at);
    return { op, text: line.slice(1), cr: cr && !isConverted, hasLineEnding: !isMarker(at) && !isMarker(at + 1) };
  });
}

/** A patch with only `\n` gets `\r\n` for a source with only `\r\n`, and the other way round. */
function convertLineEndings(source: string, hunks: Step[][]) {
  const start = lineStart(source, source.length);
  const terminated = source.slice(0, start);
  if (!terminated) return;
  const sourceLines = terminated.slice(0, -1).split("\n");
  const steps = hunks.flat();
  if (steps.every((s) => !s.cr || s.op === "marker") && sourceLines.every((l) => l.endsWith("\r"))) {
    for (const s of steps) s.cr = s.hasLineEnding;
  } else if (
    steps.every((s) => s.cr || !s.hasLineEnding) &&
    // On a line without a newline it is text.
    steps.some((s) => s.cr && (s.hasLineEnding || s.op === "marker")) &&
    !sourceLines.some((l) => l.endsWith("\r"))
  ) {
    for (const s of steps) s.cr = false;
  }
}

/** Where a line of `source.split("\n")` starts, counting a newline after each line, even the last. */
type Place = { line: number; unit: number };
const after = (p: Place, length: number): Place => ({ line: p.line + 1, unit: p.unit + length + 1 });

type MismatchReason = { kind: "line"; line: number; expected: string; found: string | undefined } | { kind: "applied" } | { kind: "order" } | { kind: "lastNewline" };

class Mismatch {
  constructor(readonly hunk: number, readonly reason: MismatchReason) {}
}

/** Rust's `{:?}` of a string, as Bun's messages quote lines. */
function debugString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c === 0) out += "\\0";
    else if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0xd800 && c <= 0xdfff)) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return out + '"';
}

function describe(reason: MismatchReason): string {
  switch (reason.kind) {
    case "line":
      return `expected ${debugString(reason.expected)} at line ${reason.line}, ${reason.found === undefined ? "found the end of the source" : `found ${debugString(reason.found)}`}`;
    case "applied":
      return "the source already has its changes";
    case "order":
      return "it goes before the end of the previous hunk";
    case "lastNewline":
      return "the source does not end as the hunk says";
  }
}

/** A last newline makes an empty last line. `end` moves by that line if `lastHunk` adds or removes the newline. */
function changeLastNewline(end: Place, hasNewline: boolean, lastHunk: Step[]): boolean {
  const lacks = (side: Op) => lastHunk.some((s, i) => s.op === side && lastHunk[i + 1]?.op === "marker");
  const r = lacks("remove");
  const a = lacks("add");
  if (!r && !a) return true;
  if (r && hasNewline) return false;
  if (r && a) return true;
  if (r) {
    Object.assign(end, after(end, 0));
    return true;
  }
  if (hasNewline) {
    end.line -= 1;
    end.unit -= 1;
    return true;
  }
  return false;
}

/** As if the end of the source had cut it short. */
const hasOnlyContextBefore = (hunk: Step[]) => hunk.length > 0 && hunk[0].op === "keep" && hunk.at(-1)!.op !== "keep";
const growth = (hunk: Step[]) => hunk.filter((s) => s.op === "add").length - hunk.filter((s) => s.op === "remove").length;

class Source {
  /** Where each line starts (`starts[n]` for line n), past the end too. */
  readonly starts: number[] = [0];
  constructor(
    readonly text: string,
    /** Without the empty one after the last newline. */
    readonly lineCount: number,
    readonly end: Place,
  ) {
    for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) this.starts.push(at + 1);
  }
  textFrom(unit: number) {
    return unit < this.text.length ? this.text.slice(unit) : "";
  }
  /** The line at `unit`, without its `\n` (empty past the end). */
  lineAt(unit: number): string {
    if (unit >= this.text.length) return "";
    const nl = this.text.indexOf("\n", unit);
    return this.text.slice(unit, nl < 0 ? this.text.length : nl);
  }
  /** Where `line` starts. */
  place(line: number): Place {
    const unit = line < this.starts.length ? this.starts[line] : this.text.length + 1 + (line - this.starts.length);
    return { line, unit };
  }
  /** The units from `from` to `to`. Past the end of the text they are the newlines that `Place` counts. */
  copy(out: string[], from: Place, to: Place) {
    const length = to.unit - from.unit;
    const piece = this.textFrom(from.unit).slice(0, length);
    out.push(piece + "\n".repeat(Math.max(0, length - piece.length)));
  }
  /** The first step that the lines from `at` on do not have, and where. */
  difference(steps: Step[], at: Place): [Step, Place] | undefined {
    for (const step of steps) {
      const want = step.text + (step.cr ? "\r" : "");
      if (this.text.startsWith(want, at.unit) || (want === "" && at.unit >= this.text.length)) {
        const next = at.unit + want.length;
        if (next >= this.text.length || this.text[next] === "\n") {
          at = after(at, stepLength(step));
          continue;
        }
      }
      return [step, at];
    }
    return undefined;
  }
  /** `wanted`, if it is a line of the source from `first` on. */
  declared(wanted: number, first: Place): Place | undefined {
    return wanted >= first.line && wanted < this.lineCount ? this.place(wanted) : undefined;
  }
  isApplied(steps: Step[], wanted: number, first: Place): boolean {
    const now = steps.filter((s) => s.op === "keep" || s.op === "add");
    if (!now.some((s) => s.op === "add")) return false;
    const at = this.declared(wanted, first);
    return !!at && at.line + now.length <= this.lineCount && !this.difference(now, at);
  }
  /** Why `locate` found nothing. */
  mismatch(steps: Step[], wanted: number, first: Place): MismatchReason {
    if (this.isApplied(steps, wanted, first)) return { kind: "applied" };
    const old = steps.filter((s) => s.op === "keep" || s.op === "remove");
    const line = Math.min(Math.max(wanted, first.line), this.lineCount);
    const at = this.place(line);
    const left = this.lineCount - line;
    let difference: [Step, Place] | undefined;
    let rest: Step[];
    const before = old.findIndex((s) => s.text.includes("\n"));
    if (before >= 0) {
      difference = [old[before], this.place(line + Math.min(before, left))];
      rest = old.slice(before + 1);
    } else {
      const taken = old.slice(0, left);
      difference = this.difference(taken, at);
      rest = difference ? old.slice(taken.indexOf(difference[0]) + 1) : old.slice(left);
    }
    const found = difference && difference[1].line < this.lineCount ? this.lineAt(difference[1].unit) : undefined;
    let step: Step;
    let at2: number;
    if (difference) [step, at2] = [difference[0], difference[1].line];
    else if (rest.length) [step, at2] = [rest[0], this.lineCount];
    else return { kind: "order" };
    let same = 0;
    const f = found ?? "";
    while (same < step.text.length && same < f.length && step.text[same] === f[same]) same++;
    const quoteFrom = (t: string, cr: boolean) => (t.slice(Math.max(0, same - MAX_QUOTED / 2)) + (cr ? "\r" : "")).slice(0, MAX_QUOTED);
    return { kind: "line", line: at2 + 1, expected: quoteFrom(step.text, step.cr), found: found === undefined ? undefined : quoteFrom(found, false) };
  }
  /** The place from `first` on, nearest to `wanted`, that has what the hunk keeps and removes. */
  locate(steps: Step[], wanted: number, first: Place, prefersEnd: boolean): Place | undefined {
    const old = steps.filter((s) => s.op === "keep" || s.op === "remove");
    const oldLines = old.length;
    // The empty line after the last newline can only be kept.
    const lastOp = steps.at(-1)?.op;
    const end = lastOp === "keep" || lastOp === "marker" ? this.end.line : this.lineCount;
    const min = first.line;
    const max = end - oldLines;
    if (max < 0) return undefined;
    if (oldLines === 0) {
      const w = Math.min(Math.max(wanted, 0), max);
      return w >= min ? this.place(w) : undefined;
    }
    if (min > max) return undefined;
    // `fits` would match such a line across two lines of the source.
    if (old.some((s) => s.text.includes("\n"))) return undefined;
    const fits = (at: Place) => !this.difference(old, at);
    // It can fit again, next to what it added. Without context, having those lines can be chance.
    const isApplied = (from: Place) => old.some((s) => s.op === "keep") && this.isApplied(steps, wanted, from);
    const units = old.reduce((n, s) => n + stepLength(s) + 1, 0);
    const hasNewline = this.text.endsWith("\n");
    if (prefersEnd) {
      const line = this.lineCount - oldLines;
      const unit = this.text.length + (hasNewline ? 0 : 1) - units;
      if (line >= 0 && unit >= 0 && unit >= first.unit && (unit === 0 || this.text[unit - 1] === "\n") && old.at(-1)!.hasLineEnding === hasNewline && fits({ line, unit })) {
        const moved = line - wanted;
        const isTwice = moved > 0 && moved === growth(steps) && isApplied(first);
        return isTwice ? undefined : { line, unit };
      }
    }
    const nearest = Math.min(Math.max(wanted, min), max);
    const at = this.place(nearest);
    const fitsHere = fits(at);
    if ((prefersEnd || !fitsHere) && isApplied(at)) return undefined;
    if (fitsHere) return at;
    for (let distance = 1; distance <= Math.max(max - nearest, nearest - min); distance++) {
      for (const line of [nearest + distance, nearest - distance]) {
        if (line < min || line > max) continue;
        const p = this.place(line);
        if (fits(p)) return p;
      }
    }
    return undefined;
  }
}

/** `hunks` count from 0 in errors. */
function apply(source: string, hunks: { oldStart: number; lines: string[] }[]): string {
  const steps = hunks.map((h, i) => stepsOf(h.lines, i));
  const mismatch = (left: number, reason: MismatchReason) => new Mismatch(Math.max(0, hunks.length - (left + 1)), reason);
  convertLineEndings(source, steps);
  // Without the empty one after the last newline.
  const lineCount = (source.match(/\n/g)?.length ?? 0) + (source.length > 0 && !source.endsWith("\n") ? 1 : 0);
  const hasNewline = source.length === 0 || source.endsWith("\n");
  const end: Place = { line: lineCount + (hasNewline ? 1 : 0), unit: source.length + 1 };
  const lastHunk = steps.at(-1) ?? [];
  const hasMarker = lastHunk.some((s) => !s.hasLineEnding);
  if (hasMarker && !changeLastNewline(end, hasNewline, lastHunk)) throw mismatch(0, { kind: "lastNewline" });
  const isMadeAtEnd = hasMarker || hasOnlyContextBefore(lastHunk);
  const src = new Source(source, lineCount, end);
  const out: string[] = [];
  // Lines that a hunk keeps after its last change are not copied yet: the next hunk can start among them.
  let copied: Place = { line: 0, unit: 0 };
  let offset = 0;
  hunks.forEach((hunk, i) => {
    const left = hunks.length - 1 - i;
    const hunkSteps = steps[i];
    const declared = Math.max(0, hunk.oldStart - 1);
    const prefersEnd = left === 0 && isMadeAtEnd;
    let at = src.locate(hunkSteps, declared + offset, copied, prefersEnd);
    if (!at) throw mismatch(left, src.mismatch(hunkSteps, declared + offset, copied));
    offset = at.line - declared;
    src.copy(out, copied, at);
    copied = at;
    let hasLastLine = false;
    for (const step of hunkSteps) {
      hasLastLine ||= !step.hasLineEnding && (step.op === "add" || step.op === "remove");
      const next = after(at, stepLength(step));
      if (step.op === "keep") at = next;
      else if (step.op === "remove") {
        src.copy(out, copied, at);
        at = copied = next;
      } else if (step.op === "add") {
        src.copy(out, copied, at);
        copied = at;
        out.push(step.text + (step.cr ? "\r" : "") + "\n");
      }
    }
    if (copied.line > lineCount || (hasLastLine && at.line < lineCount)) throw mismatch(left, { kind: "lastNewline" });
  });
  src.copy(out, copied, end);
  let result = out.join("");
  result = result.slice(0, -1);
  // Half of a line ending, unless a line without a newline had it.
  if (result.endsWith("\r") && !source.endsWith("\r")) {
    const lastAdded = steps.flat().filter((s) => s.op === "add").at(-1);
    if (!lastAdded || lastAdded.hasLineEnding) throw mismatch(0, { kind: "lastNewline" });
  }
  return result;
}

const U32_MAX = 4294967295;

/** A hunk to apply, read as Bun's bindings read `{ oldStart, lines }`. */
function hunkToApply(value: unknown): { oldStart: number; lines: string[] } {
  if (value === null || typeof value !== "object") throw typeError("hunk must be an object");
  const h = value as { oldStart?: unknown; lines?: unknown };
  const oldStart = h.oldStart;
  if (oldStart === undefined) throw typeError("hunk.oldStart is required");
  if (typeof oldStart !== "number") throw typeError("hunk.oldStart must be a number");
  if (!Number.isInteger(oldStart)) throw codeError(RangeError, "ERR_OUT_OF_RANGE", `hunk.oldStart must be an integer (received ${formatDouble(oldStart)})`);
  if (oldStart < 0 || oldStart > U32_MAX) throw codeError(RangeError, "ERR_OUT_OF_RANGE", `hunk.oldStart must be in the range [0, ${U32_MAX}] (received ${formatDouble(oldStart)})`);
  const lines = h.lines;
  if (lines === undefined) throw typeError("hunk.lines is required");
  if (!Array.isArray(lines)) throw typeError("hunk.lines must be an array of string");
  for (const l of lines) if (typeof l !== "string") throw typeError("element of hunk.lines must be a string");
  return { oldStart, lines: lines.slice() };
}

const binaryPatch = () => valueError("The argument 'patch' must change a text file. Received a binary patch");

function applyHunks(source: string, hunks: { oldStart: number; lines: string[] }[]): string {
  try {
    return apply(source, hunks);
  } catch (e) {
    if (e instanceof Mismatch) throw codeError(Error, "ERR_PATCH_DOES_NOT_APPLY", `Hunk ${e.hunk + 1} does not apply: ${describe(e.reason)}`);
    if (e instanceof InvalidOperation) throw valueError(`The property 'patch[${e.hunk}].lines[${e.line}]' must start with " ", "-", "+" or "\\"`);
    throw e;
  }
}

function applyPatch(source: unknown, patch: unknown, ...rest: unknown[]) {
  const options = rest[0];
  const src = text(source, "source");
  let toApply: { oldStart: number; lines: string[] }[] | undefined;
  let patchText: string | undefined;
  let isBinary = false;
  if (typeof patch === "string") patchText = patch;
  else if (Array.isArray(patch)) toApply = patch.map(hunkToApply);
  else if (patch !== null && typeof patch === "object") {
    const p = patch as { hunks?: unknown; isBinary?: unknown };
    if (p.hunks === undefined) throw typeError("patch.hunks is required");
    if (!Array.isArray(p.hunks)) throw typeError("patch.hunks must be an array");
    toApply = p.hunks.map(hunkToApply);
    if (p.isBinary !== undefined && typeof p.isBinary !== "boolean") throw typeError("patch.isBinary must be a boolean");
    isBinary = p.isBinary === true;
  } else throw typeError("patch must be a string, a file from parsePatch() or an array of hunks");
  // Not an object (`patches.reduce(applyPatch, source)` passes an index): no options.
  const o = options !== null && typeof options === "object" ? (options as Record<string, unknown>) : {};
  for (const name of ["fuzzFactor", "compareLine"]) if (o[name]) throw valueError(`The property 'options.${name}' is not supported`);
  const ace = o.autoConvertLineEndings;
  if (ace != null && !ace) throw valueError("The property 'options.autoConvertLineEndings' is not supported");

  if (patchText === undefined) {
    if (isBinary) throw binaryPatch();
    return applyHunks(src, toApply!);
  }
  const { files, text: t } = parseText(patchText);
  if (files.length > 1) throw valueError(`The argument 'patch' must change one file. Received a patch for ${files.length} files`);
  const file = files[0];
  if (file?.git?.isBinary) throw binaryPatch();
  const hunks = file?.hunks ?? [];
  if (!hunks.length && !canLackHunks(t, file)) throw new SyntaxError('The patch has no line that starts with "@@ -start,lines +start,lines @@"');
  return applyHunks(
    src,
    hunks.map((h) => ({ oldStart: h.oldStart, lines: h.lines.map(([s, e]) => t.slice(s, e)) })),
  );
}

/** The `Bun.diff` namespace. */
export const diff = {
  lines,
  words: byText("words"),
  chars: byText("chars"),
  arrays,
  hunks,
  createPatch,
  parsePatch,
  applyPatch,
};
