// Builtins that Bun 1.5's JavaScriptCore has and the oldest supported browsers (Chrome 133, Firefox 134) lack, where
// JavaScript can give the exact semantics: RegExp.escape, Math.sumPrecise, getOrInsert/getOrInsertComputed on Map
// and WeakMap, and Symbol.dispose/asyncDispose. Each follows its spec's steps, with JavaScriptCore's messages, and is only installed where the browser
// has none. Not here, because a polyfill can't be exact: Error.isError (no brand check for errors), Temporal,
// Float16Array, DisposableStack, Iterator helpers, ShadowRealm (see the docs' browsers page).

const define = (target: object, name: string, fn: (...args: never[]) => unknown, length: number) => {
  if (Object.hasOwn(target, name)) return;
  Object.defineProperty(fn, "name", { value: name });
  Object.defineProperty(fn, "length", { value: length });
  Object.defineProperty(target, name, { value: fn, writable: true, enumerable: false, configurable: true });
};

// ───────────── RegExp.escape (ES2025) ─────────────

const SYNTAX = new Set("^$\\.*+?()[]{}|/");
const CONTROL: Record<string, string> = { "\t": "t", "\n": "n", "\v": "v", "\f": "f", "\r": "r" };
const PUNCTUATORS = new Set(",-=<>#&!%:;@~'`\"");
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");

export function regExpEscape(s: unknown): string {
  if (typeof s !== "string") throw new TypeError("RegExp.escape requires a string");
  let out = "";
  let first = true;
  // Code points, lone surrogates included.
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    if (first && /^[0-9A-Za-z]$/.test(c)) out += `\\x${hex(cp, 2)}`;
    else if (SYNTAX.has(c)) out += `\\${c}`;
    else if (c in CONTROL) out += `\\${CONTROL[c]}`;
    else if (PUNCTUATORS.has(c) || /^\s$/.test(c) || (cp >= 0xd800 && cp <= 0xdfff)) out += cp <= 0xff ? `\\x${hex(cp, 2)}` : `\\u${hex(cp, 4)}`;
    else out += c;
    first = false;
  }
  return out;
}

// ───────────── Math.sumPrecise (ES2026) ─────────────
// Shewchuk's exact partial sums, with overflow counted in units of 2**1024, as the proposal's reference polyfill.

const MAX_DOUBLE = Number.MAX_VALUE;
const MAX_ULP = 2 ** (1023 - 52);
const TWO_1023 = 2 ** 1023;

/** Requires |x| >= |y|. */
function twoSum(x: number, y: number): [number, number] {
  const hi = x + y;
  return [hi, y - (hi - x)];
}

export function sumPrecise(items: unknown): number {
  if (items === undefined || items === null) throw new TypeError("Math.sumPrecise requires first argument not be null or undefined");
  if (typeof (items as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== "function") throw new TypeError("Type error");
  let partials: number[] = [];
  let overflow = 0;
  let state: "minus-zero" | "finite" | "plus-infinity" | "minus-infinity" | "nan" = "minus-zero";
  for (const value of items as Iterable<unknown>) {
    if (typeof value !== "number") throw new TypeError("Math.sumPrecise was passed a non-number");
    if (state === "nan") continue;
    if (Number.isNaN(value)) state = "nan";
    else if (value === Infinity) state = state === "minus-infinity" ? "nan" : "plus-infinity";
    else if (value === -Infinity) state = state === "plus-infinity" ? "nan" : "minus-infinity";
    else if (!Object.is(value, -0) && (state === "minus-zero" || state === "finite")) {
      state = "finite";
      let x = value;
      const used: number[] = [];
      for (let y of partials) {
        if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
        let [hi, lo] = twoSum(x, y);
        if (Math.abs(hi) === Infinity) {
          const sign = hi === Infinity ? 1 : -1;
          overflow += sign;
          x = x - sign * TWO_1023 - sign * TWO_1023;
          if (Math.abs(x) < Math.abs(y)) [x, y] = [y, x];
          [hi, lo] = twoSum(x, y);
        }
        if (lo !== 0) used.push(lo);
        x = hi;
      }
      partials = used;
      if (x !== 0) partials.push(x);
    }
  }
  if (state === "nan") return Number.NaN;
  if (state === "plus-infinity") return Infinity;
  if (state === "minus-infinity") return -Infinity;
  if (state === "minus-zero") return -0;

  let n = partials.length - 1;
  let hi = 0;
  let lo = 0;
  if (overflow !== 0) {
    const next = n >= 0 ? partials[n] : 0;
    n--;
    if (Math.abs(overflow) > 1 || (overflow > 0 && next > 0) || (overflow < 0 && next < 0)) return overflow > 0 ? Infinity : -Infinity;
    // Halved so that the sum doesn't overflow.
    [hi, lo] = twoSum(overflow * TWO_1023, next / 2);
    lo *= 2;
    if (Math.abs(2 * hi) === Infinity) {
      // Exactly half an ulp below 2**1024 rounds to infinity unless a later partial pulls it back to MAX_VALUE.
      if (hi > 0) return hi === TWO_1023 && lo === -(MAX_ULP / 2) && n >= 0 && partials[n] < 0 ? MAX_DOUBLE : Infinity;
      return hi === -TWO_1023 && lo === MAX_ULP / 2 && n >= 0 && partials[n] > 0 ? -MAX_DOUBLE : -Infinity;
    }
    if (lo !== 0) {
      partials[++n] = lo;
      lo = 0;
    }
    hi *= 2;
  }
  while (n >= 0) {
    [hi, lo] = twoSum(hi, partials[n--]);
    if (lo !== 0) break;
  }
  // A roundoff of exactly half an ulp: the next partial says which way to round.
  if (n >= 0 && ((lo < 0 && partials[n] < 0) || (lo > 0 && partials[n] > 0))) {
    const y = lo * 2;
    const x = hi + y;
    if (y === x - hi) hi = x;
  }
  return hi;
}

// ───────────── Map and WeakMap getOrInsert / getOrInsertComputed (ES2026) ─────────────

const mapHas = Map.prototype.has;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const weakHas = WeakMap.prototype.has;
const weakGet = WeakMap.prototype.get;
const weakSet = WeakMap.prototype.set;

function isMap(m: unknown): m is Map<unknown, unknown> {
  try {
    mapHas.call(m, undefined);
    return true;
  } catch {
    return false;
  }
}
function isWeakMap(m: unknown): m is WeakMap<WeakKey, unknown> {
  try {
    weakHas.call(m, {});
    return true;
  } catch {
    return false;
  }
}
const canBeHeldWeakly = (k: unknown) => (typeof k === "object" && k !== null) || typeof k === "function" || (typeof k === "symbol" && Symbol.keyFor(k) === undefined);
const notMap = () => new TypeError("Map operation called on non-Map object");
const notWeakMap = () => new TypeError("Called WeakMap function on a non-WeakMap object");
const badKey = () => new TypeError("WeakMap keys must be objects or non-registered symbols");

function mapGetOrInsert(this: unknown, key: unknown, value: unknown) {
  if (!isMap(this)) throw notMap();
  if (key === 0) key = 0;
  if (mapHas.call(this, key)) return mapGet.call(this, key);
  mapSet.call(this, key, value);
  return value;
}
function mapGetOrInsertComputed(this: unknown, key: unknown, callback: unknown) {
  if (!isMap(this)) throw notMap();
  if (typeof callback !== "function") throw new TypeError("Map.prototype.getOrInsertComputed requires the callback argument to be callable.");
  if (key === 0) key = 0;
  if (mapHas.call(this, key)) return mapGet.call(this, key);
  const value = callback(key);
  // The callback may have added the key: the value it returned replaces that one.
  mapSet.call(this, key, value);
  return value;
}
function weakMapGetOrInsert(this: unknown, key: unknown, value: unknown) {
  if (!isWeakMap(this)) throw notWeakMap();
  if (!canBeHeldWeakly(key)) throw badKey();
  if (weakHas.call(this, key as WeakKey)) return weakGet.call(this, key as WeakKey);
  weakSet.call(this, key as WeakKey, value);
  return value;
}
function weakMapGetOrInsertComputed(this: unknown, key: unknown, callback: unknown) {
  if (!isWeakMap(this)) throw notWeakMap();
  if (!canBeHeldWeakly(key)) throw badKey();
  if (typeof callback !== "function") throw new TypeError("WeakMap.prototype.getOrInsertComputed requires the callback argument to be callable.");
  if (weakHas.call(this, key as WeakKey)) return weakGet.call(this, key as WeakKey);
  const value = callback(key);
  weakSet.call(this, key as WeakKey, value);
  return value;
}

// ───────────── Symbol.dispose, Symbol.asyncDispose (Firefox before 141) ─────────────
// What `using` and `await using` call, which Bun's transpiler lowers (bun:wrap's __using). Without them a program's
// `[Symbol.dispose]()` is a method named "undefined". Unregistered, as well-known symbols are.

export function installDisposeSymbols(target: object = Symbol) {
  for (const name of ["dispose", "asyncDispose"])
    if (!Object.hasOwn(target, name)) Object.defineProperty(target, name, { value: Symbol(`Symbol.${name}`), writable: false, enumerable: false, configurable: false });
}

export function installBuiltins() {
  installDisposeSymbols();
  define(RegExp, "escape", regExpEscape, 1);
  define(Math, "sumPrecise", sumPrecise, 1);
  define(Map.prototype, "getOrInsert", mapGetOrInsert, 2);
  define(Map.prototype, "getOrInsertComputed", mapGetOrInsertComputed, 2);
  define(WeakMap.prototype, "getOrInsert", weakMapGetOrInsert, 2);
  define(WeakMap.prototype, "getOrInsertComputed", weakMapGetOrInsertComputed, 2);
}
