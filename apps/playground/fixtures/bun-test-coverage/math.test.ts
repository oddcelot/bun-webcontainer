import { expect, test } from "bun:test";
import { add, branchy, Calc, defaults, gen, later, logic, loops, mul, outer, sw, tc } from "./math";
import { asyncRest, Box, rest, restAfter, restNested, restObject, restPattern, resumed, strict } from "./gens";
import { obj, once } from "./util.js";
import { helper } from "./ignored/helper";
import { loopHeads, loopHeadsAwait } from "./loops.js";
const lib = require("./lib.cjs");
const sloppy = require("./sloppy.cjs");

test("math", async () => {
  expect(add(1, 2)).toBe(3);
  expect(mul(2, 3)).toBe(6);
  expect(new Calc().inc().value).toBe(1);
  expect(branchy(1)).toBe("pos");
  expect(branchy(0)).toBe("zero");
  expect(loops(5)).toBeGreaterThan(0);
  expect(sw("b")).toBe(2);
  expect(tc(() => {})).toBe("ok");
  expect(logic(0, { foo: 1 })).toHaveLength(4);
  expect(defaults()).toBe(3);
  expect(await later(2)).toBe(2);
  gen();
  expect(loopHeads(5)).toBeGreaterThan(0);
  expect(await loopHeadsAwait()).toBe(6);
  outer();
});

test("generators and private chains", () => {
  rest(1, 2);
  restAfter(1, 2);
  strict(1);
  asyncRest();
  expect(restPattern(1).next().value).toBe(3);
  expect(restNested(1, 2, 3, 4).next().value).toEqual([1, 2, true]);
  restObject(1, 2);
  sloppy.strictGen(1);
  sloppy.strictExpr(1, 2);
  expect(sloppy.named.prop.name).toBe("prop");
  expect(sloppy.named.inBlock.call(undefined).next().value).toBeUndefined();
  expect(resumed(1, 2).next().value).toBe(2);
  expect(Box.peek(undefined)).toBeUndefined();
  expect(Box.call(undefined)).toBeUndefined();
  expect(Box.deep({ box: new Box() })).toBe(1);
});

test("util", () => {
  expect(once()).toBe(2);
  expect(obj.method()).toBe(2);
  expect(helper(1)).toBe(2);
  expect(lib.used(1)).toBe(2);
});

function unusedHelper() {
  return 1;
}
