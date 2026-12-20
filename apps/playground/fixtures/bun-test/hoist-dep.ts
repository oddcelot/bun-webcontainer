// Mocked by hoist.test.ts and leak.test.ts with hoisted vi.mock calls (each over its own static import).
export const a = 1;
export function f(x: number) {
  return x * 2;
}
export const obj = { k: () => 5, n: 7, nested: { g: () => 1 } };
export default function def() {
  return "def";
}
