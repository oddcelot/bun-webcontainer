// Automocked by automock.test.ts: `jest.mock("./hoist-auto")` with no factory and no __mocks__ file.
export const arr = [1, 2];
export const n = 3;
export const obj = { k: () => 5, n: 7 };
export class C {
  static s() {
    return 1;
  }
  m() {
    return 3;
  }
}
export function f(x: number) {
  return x + 1;
}
export async function af() {
  return 1;
}
