// Since Bun 1.5 a loop's condition, a for's update and what a for-in/of assigns to count each time they run.
export function loopHeads(n, o = {}) {
  let s = 0;
  for (let i = 0;
    i < n;
    i++) {
    if (i % 2) continue;
    s++;
  }
  for (;;) {
    if (s++ > 20) break;
  }
  while (
    s < 30
  ) s++;
  do {
    s++;
  } while (s < 35);
  for (
    const k
    of
    [1, 2, 3, 4]
  ) {
    s += k;
  }
  for (
    o.x
    in
    { a: 1, b: 2, c: 3 }
  ) s++;
  for (const [a,
    b] of [[1, 2], [3, 4]]) s += a + b;
  for (let i = 0; i < 3 &&
    s > 0; i++) s++;
  for (let i = 0; i < 2; i++);
  for (const x of []) s += x;
  return s;
}

export async function loopHeadsAwait() {
  let s = 0;
  for await (const x of [1, 2, 3]) {
    s += x;
  }
  return s;
}
