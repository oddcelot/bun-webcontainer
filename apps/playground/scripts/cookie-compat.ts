#!/usr/bin/env bun
// The playground's Bun.Cookie / Bun.CookieMap (src/worker/cookie.ts) vs native Bun's, in this process: each case runs
// on both and must print the same. Exits 1 on a mismatch.
import { Cookie, CookieMap } from "../src/worker/cookie";

type Impl = { Cookie: typeof Bun.Cookie; CookieMap: typeof Bun.CookieMap };
const ours = { Cookie, CookieMap } as unknown as Impl;
const native: Impl = { Cookie: Bun.Cookie, CookieMap: Bun.CookieMap };

const cases: [string, (b: Impl) => unknown][] = [];
// A parsed cookie's value text goes back as it was while it is a cookie-value (Bun 1.5); anything else is encoded.
for (const s of ["a=b%2520c", "a=b c", "a=%E2%82%AC", "a=x%zz", 'a="q"', 'a="q', "a=b\\c", "a=[x]", "a=", "a=b,c"]) {
  cases.push([`parse ${s}`, (b) => [b.Cookie.parse(s).value, b.Cookie.parse(s).toString()]]);
  cases.push([`new Cookie(${s})`, (b) => new b.Cookie(s).serialize()]);
}
cases.push(["value assigned after parse", (b) => {
  const c = b.Cookie.parse("a=b%2520c");
  c.value = c.value;
  return c.toString();
}]);
cases.push(["Cookie.from encodes", (b) => b.Cookie.from("a", "b%20c").toString()]);
cases.push(["new Cookie(name, value) encodes", (b) => new b.Cookie("a", "x y;z").toString()]);
cases.push(["CookieMap keeps a parsed cookie", (b) => {
  const m = new b.CookieMap();
  m.set(b.Cookie.parse("a=b%2520c"));
  m.set("d", "e f");
  return m.toSetCookieHeaders();
}]);

let bad = 0;
const run = (b: Impl, f: (b: Impl) => unknown) => {
  try {
    return JSON.stringify(f(b));
  } catch (e) {
    return `throws ${(e as Error).name}: ${(e as Error).message}`;
  }
};
for (const [name, f] of cases) {
  const [got, want] = [run(ours, f), run(native, f)];
  if (got !== want) (bad++, console.error(`✗ ${name}\n  got  ${got}\n  want ${want}`));
}
console.log(`cookie-compat: ${cases.length - bad}/${cases.length} cases match native Bun`);
if (bad) process.exit(1);
