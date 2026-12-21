#!/usr/bin/env bun
// The worker's polyfills of JavaScriptCore builtins (src/worker/builtins.ts) against native Bun's: RegExp.escape,
// Math.sumPrecise, getOrInsert/getOrInsertComputed on Map and WeakMap, and Symbol.dispose/asyncDispose, called the
// same way on edge cases and on random inputs, must return the same values and throw the same errors. The worker
// installs each only where the browser has none (Chrome before 147, Firefox before 144), so this is where they are
// compared.
//   bun scripts/builtins.ts
import { regExpEscape, sumPrecise, installBuiltins, installDisposeSymbols } from "../src/worker/builtins";

let bad = 0;
let checked = 0;
const outcome = (f: () => unknown) => {
  try {
    const v = f();
    return Object.is(v, -0) ? "-0" : typeof v === "number" ? `n ${v}` : JSON.stringify(v);
  } catch (e) {
    return `threw ${(e as Error).constructor.name}: ${(e as Error).message}`;
  }
};
const same = (label: string, ours: () => unknown, native: () => unknown) => {
  checked++;
  const [a, b] = [outcome(ours), outcome(native)];
  if (a !== b && bad++ < 30) console.error(`✗ ${label}\n  ours   ${a}\n  native ${b}`);
};

// Deterministic randomness.
let seed = 0x2545f491;
const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 2 ** 32);
const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

// RegExp.escape
const nativeEscape = (RegExp as unknown as { escape(s: unknown): string }).escape;
const escapeCases: unknown[] = ["", "a", "1", "_", "abc", "Abc", "9lives", "a.b*c", "^$\\.*+?()[]{}|/", ",-=<>#&!%:;@~'`\"", "\t\n\v\f\r", "         　﻿", "\ud800", "x\udc00y", "😀", "éĀÿ", "_a", "-1", "\u0085", 1, null, undefined, {}, Symbol.iterator];
// Lone surrogates, white space, line terminators and astral characters among ASCII ones.
const pool = [..."aZ09_-.$^\\/|()[]{}?*+,=<>#&!%:;@~'`\" \t\n", ...[0xa0, 0x2028, 0xfeff, 0xd800, 0xdc00, 0xe9, 0x100].map((c) => String.fromCharCode(c)), String.fromCodePoint(0x1f600)];
for (let i = 0; i < 2000; i++) escapeCases.push(Array.from({ length: 1 + Math.floor(rand() * 8) }, () => pick(pool)).join(""));
for (const s of escapeCases) same(`RegExp.escape(${JSON.stringify(typeof s === "symbol" ? "symbol" : s)})`, () => regExpEscape(s), () => nativeEscape(s));

// Math.sumPrecise
const nativeSum = (Math as unknown as { sumPrecise(x: unknown): number }).sumPrecise;
const M = Number.MAX_VALUE;
const ulp = 2 ** 971;
const sumCases: unknown[] = [
  undefined, null, 5, "12", [], [-0], [-0, -0], [0, -0], [-0, 0], [1, "2"], [1n], [NaN], [Infinity, -Infinity], [Infinity, 1], [-Infinity, -0], [1, NaN, Infinity],
  [0.1, 0.2, 0.3], [1e308, 1e308, -1e308], [M, M, -M], [M, ulp / 2], [M, ulp / 2, -1], [M, ulp / 2, 1], [-M, -ulp / 2], [-M, -ulp / 2, 1], [M, M, -M, -M], [M, M, M, -M, -M],
  [2 ** 53, 1, -1], [1e16, 1, -1e16], [1, 1e100, 1, -1e100], [5e-324, 5e-324], [1, 2 ** -53, 2 ** -106], [1, 2 ** -53, -(2 ** -106)], [3, 2 ** -52, 2 ** -105],
  new Set([1, 2, 3]),
];
const gen = function* () {
  yield 1;
  yield 2 ** -60;
};
same("Math.sumPrecise(generator)", () => sumPrecise(gen()), () => nativeSum(gen()));
const interesting = [0, -0, 1, -1, 0.1, 1e308, -1e308, M, -M, ulp, -ulp, 5e-324, -5e-324, 2 ** 53, 2 ** -53, 1e-300, 3.5, -7.25, 1e16];
for (let i = 0; i < 4000; i++)
  sumCases.push(Array.from({ length: Math.floor(rand() * 7) }, () => (rand() < 0.5 ? pick(interesting) : (rand() - 0.5) * 2 ** Math.floor(rand() * 2100 - 1075))));
// Near overflow, where the sum is carried in units of 2**1024.
const huge = [M, -M, ulp / 2, -ulp / 2, ulp, -ulp, 1, -1, 2 ** 1023, -(2 ** 1023), M / 2, -M / 2, 2 ** 970];
for (let i = 0; i < 3000; i++) sumCases.push(Array.from({ length: 1 + Math.floor(rand() * 6) }, () => pick(huge)));
for (const xs of sumCases) same(`Math.sumPrecise(${Array.isArray(xs) ? `[${xs.map(String)}]` : String(xs)})`, () => sumPrecise(xs), () => nativeSum(xs));
// An iterator is closed when a value isn't a number.
{
  const closed: string[] = [];
  const it = (tag: string) => ({ [Symbol.iterator]: () => ({ i: 0, next() { return { done: false, value: this.i++ ? "x" : 1 }; }, return() { closed.push(tag); return {}; } }) });
  same("sumPrecise closes", () => (sumPrecise(it("ours")), 0), () => (nativeSum(it("native")), 0));
  same("sumPrecise closed both", () => closed.join(), () => "ours,native");
}

// getOrInsert / getOrInsertComputed: the polyfills on copies of the prototypes, the natives on the real ones.
const nativeMap = Map.prototype as unknown as Record<string, (this: unknown, ...a: unknown[]) => unknown>;
const nativeWeak = WeakMap.prototype as unknown as Record<string, (this: unknown, ...a: unknown[]) => unknown>;
const saved = Object.fromEntries(["getOrInsert", "getOrInsertComputed"].flatMap((k) => [[`map ${k}`, nativeMap[k]], [`weak ${k}`, nativeWeak[k]]]));
for (const k of ["getOrInsert", "getOrInsertComputed"]) {
  delete nativeMap[k];
  delete nativeWeak[k];
}
installBuiltins();
const ours = Object.fromEntries(["getOrInsert", "getOrInsertComputed"].flatMap((k) => [[`map ${k}`, nativeMap[k]], [`weak ${k}`, nativeWeak[k]]]));
for (const k of ["getOrInsert", "getOrInsertComputed"]) {
  Object.defineProperty(Map.prototype, k, { value: saved[`map ${k}`], writable: true, configurable: true });
  Object.defineProperty(WeakMap.prototype, k, { value: saved[`weak ${k}`], writable: true, configurable: true });
}
for (const [k, f] of Object.entries(ours)) same(`${k} shape`, () => [f.name, f.length, f !== saved[k]], () => [saved[k].name, saved[k].length, true]);
const key = {};
const sym = Symbol("s");
const scenarios: [string, (call: (name: string, self: unknown, ...a: unknown[]) => unknown) => unknown][] = [
  ["map insert", (c) => { const m = new Map(); return [c("map getOrInsert", m, "a", 1), c("map getOrInsert", m, "a", 2), [...m]]; }],
  ["map -0", (c) => { const m = new Map(); const r = c("map getOrInsert", m, -0, 1); return [r, Object.is([...m.keys()][0], -0), c("map getOrInsert", m, 0, 5)]; }],
  ["map computed -0 key", (c) => { const m = new Map(); let seen: unknown; c("map getOrInsertComputed", m, -0, (k: unknown) => ((seen = k), 3)); return [Object.is(seen, -0), [...m]]; }],
  ["map computed existing", (c) => { const m = new Map([["a", 1]]); let called = 0; return [c("map getOrInsertComputed", m, "a", () => ++called), called]; }],
  ["map computed adds in callback", (c) => { const m = new Map(); const r = c("map getOrInsertComputed", m, "k", () => (m.set("k", "inner"), m.set("z", 1), "outer")); return [r, [...m]]; }],
  ["map computed deletes in callback", (c) => { const m = new Map([["a", 1]]); c("map getOrInsertComputed", m, "b", () => (m.delete("a"), 2)); return [...m]; }],
  ["map computed throws", (c) => { const m = new Map(); try { c("map getOrInsertComputed", m, "a", () => { throw new Error("boom"); }); } catch (e) { return [(e as Error).message, m.size]; } }],
  ["map computed this", (c) => { let self: unknown = 1; c("map getOrInsertComputed", new Map(), "a", function (this: unknown) { self = this; }); return self === undefined; }],
  ["map NaN key", (c) => { const m = new Map(); return [c("map getOrInsert", m, NaN, 1), c("map getOrInsert", m, NaN, 2)]; }],
  ["map not callable", (c) => c("map getOrInsertComputed", new Map(), "a", 1)],
  ["map not callable existing", (c) => c("map getOrInsertComputed", new Map([["a", 1]]), "a", {})],
  ["map this object", (c) => c("map getOrInsert", {}, 1, 2)],
  ["map this WeakMap", (c) => c("map getOrInsert", new WeakMap(), 1, 2)],
  ["map computed this object", (c) => c("map getOrInsertComputed", {}, 1, 1)],
  ["map subclass", (c) => { class M2 extends Map {} const m = new M2(); return [c("map getOrInsert", m, 1, 2), m.get(1)]; }],
  ["map own set ignored", (c) => { const m = new Map(); (m as unknown as { set: unknown }).set = () => { throw new Error("set"); }; return [c("map getOrInsert", m, 1, 2), Map.prototype.get.call(m, 1)]; }],
  ["weak insert", (c) => { const w = new WeakMap(); return [c("weak getOrInsert", w, key, 1), c("weak getOrInsert", w, key, 2), w.get(key)]; }],
  ["weak symbol", (c) => { const w = new WeakMap(); return [c("weak getOrInsert", w, sym, 1), c("weak getOrInsertComputed", w, sym, () => 2)]; }],
  ["weak registered symbol", (c) => c("weak getOrInsert", new WeakMap(), Symbol.for("r"), 1)],
  ["weak primitive", (c) => c("weak getOrInsert", new WeakMap(), 1, 2)],
  ["weak computed primitive", (c) => c("weak getOrInsertComputed", new WeakMap(), 1, () => 2)],
  ["weak computed primitive not callable", (c) => c("weak getOrInsertComputed", new WeakMap(), 1, 2)],
  ["weak computed not callable", (c) => c("weak getOrInsertComputed", new WeakMap(), {}, 2)],
  ["weak computed existing", (c) => { const w = new WeakMap([[key, 7]]); return c("weak getOrInsertComputed", w, key, () => 8); }],
  ["weak computed adds in callback", (c) => { const w = new WeakMap(); const k = {}; return [c("weak getOrInsertComputed", w, k, () => (w.set(k, "inner"), "outer")), w.get(k)]; }],
  ["weak this Map", (c) => c("weak getOrInsert", new Map(), {}, 2)],
  ["weak computed this Map", (c) => c("weak getOrInsertComputed", new Map(), {}, () => 2)],
  ["weak function key", (c) => { const w = new WeakMap(); const f = () => {}; return [c("weak getOrInsert", w, f, "f"), w.get(f)]; }],
];
for (const [label, run] of scenarios)
  same(label, () => run((name, self, ...a) => ours[name].call(self, ...a)), () => run((name, self, ...a) => saved[name].call(self, ...a)));

// Symbol.dispose and Symbol.asyncDispose: the polyfill's on a stand-in for Symbol.
const fakeSymbol = {};
installDisposeSymbols(fakeSymbol);
for (const name of ["dispose", "asyncDispose"]) {
  const shape = (target: object) => {
    const d = Object.getOwnPropertyDescriptor(target, name)!;
    const s = d.value as symbol;
    return [typeof s, s.description, String(s), Symbol.keyFor(s), d.writable, d.enumerable, d.configurable, s === Symbol.for(`Symbol.${name}`)];
  };
  same(`Symbol.${name}`, () => shape(fakeSymbol), () => shape(Symbol));
}

if (bad) console.error(`✗ ${bad} of ${checked} differ`);
else console.log(`✓ builtins: ${checked} cases as native Bun`);
process.exit(bad ? 1 : 0);
