// JavaScriptCore builtins that the playground polyfills where the browser lacks them (src/worker/builtins.ts;
// scripts/builtins.ts compares the polyfills themselves): what a program sees of them, the browser's or ours.
export function builtins(log: (line: string) => void) {
  const t = (label: string, f: () => unknown) => {
    try {
      const v = f();
      log(`${label}: ${Object.is(v, -0) ? "-0" : JSON.stringify(v)}`);
    } catch (e) {
      log(`${label}: threw ${(e as Error).constructor.name}`);
    }
  };
  const R = RegExp as unknown as { escape(s: unknown): string };
  const M = Math as unknown as { sumPrecise(x: unknown): number };
  type Upsert<K, V> = { getOrInsert(k: K, v: V): V; getOrInsertComputed(k: K, f: (k: K) => V): V };
  t("RegExp.escape", () => [R.escape(`1.5$ (a|b) ${String.fromCharCode(0xe9, 0x2028)}`), R.escape.length]);
  t("RegExp.escape number", () => R.escape(1));
  t("Math.sumPrecise", () => [M.sumPrecise([0.1, 0.2, 0.3]), M.sumPrecise([1e308, 1e308, -1e308]), M.sumPrecise([])]);
  t("Math.sumPrecise string", () => M.sumPrecise(["1"]));
  const m = new Map<string, number>() as Map<string, number> & Upsert<string, number>;
  t("Map getOrInsert", () => [m.getOrInsert("a", 1), m.getOrInsert("a", 2), m.getOrInsertComputed("b", (k) => k.length), [...m]]);
  const w = new WeakMap<object, number>() as WeakMap<object, number> & Upsert<object, number>;
  const k = {};
  t("WeakMap getOrInsert", () => [w.getOrInsert(k, 1), w.getOrInsertComputed(k, () => 2)]);
  t("WeakMap getOrInsert primitive", () => w.getOrInsert(1 as never, 1));
}
