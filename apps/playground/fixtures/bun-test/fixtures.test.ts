// Vitest's fixtures (Bun 1.5): test.extend, test.for and the fixtures in a test's context.
import { afterEach, beforeEach, describe, expect, test as base } from "vitest";
import * as bunTest from "bun:test";

const log: string[] = [];
const test = base.extend<{ a: number; b: number; auto: string; plain: number; perFile: string; built: string }>({
  a: async ({}, use) => {
    log.push("a up");
    await use(1);
    log.push("a down");
  },
  b: async ({ a }, use) => {
    log.push("b up");
    await use(a + 1);
    log.push("b down");
  },
  auto: [
    async ({}, use) => {
      log.push("auto up");
      await use("x");
      log.push("auto down");
    },
    { auto: true },
  ],
  plain: 42,
  perFile: [
    async ({}, use) => {
      log.push("file up");
      await use("f");
      log.push("file down");
    },
    { scope: "file" },
  ],
});

describe("set up and torn down", () => {
  test("dependencies first, then torn down last first", ({ b, task }) => {
    expect(b).toBe(2);
    expect(task.name).toBe("dependencies first, then torn down last first");
    expect(log).toEqual(["a up", "b up", "auto up"]);
  });
  test("…after the test", () => {
    expect(log.slice(3)).toEqual(["auto down", "b down", "a down", "auto up"]);
    log.length = 0;
  });
  test("values, and file scope set up once", ({ plain, perFile }) => {
    expect(plain).toBe(42);
    expect(perFile).toBe("f");
    expect(log).toEqual(["auto down", "auto up", "file up"]);
  });
  test("file scope again", ({ perFile }) => {
    expect(perFile).toBe("f");
    expect(log.filter((l) => l.startsWith("file"))).toEqual(["file up"]);
  });
});

describe("hooks", () => {
  const seen: string[] = [];
  beforeEach(({ a }: { a?: number }) => {
    seen.push(`before ${a}`);
    return () => void seen.push("before's teardown");
  });
  afterEach(({ a }: { a?: number }) => void seen.push(`after ${a}`));
  test("a hook gets the test's fixtures", ({ a }) => {
    seen.push(`test ${a}`);
  });
  base("a plain test has none", () => void seen.push("plain"));
  base("in order", () => {
    expect(seen).toEqual(["before 1", "test 1", "after 1", "before's teardown", "before undefined", "plain", "after undefined", "before's teardown", "before undefined"]);
  });
});

const more = test.extend({ c: async ({ b }: { b: number }, use: (v: number) => Promise<void>) => use(b * 10) });
more("extend an extended test", ({ c }: { c: number }) => expect(c).toBe(20));

const builder = base.extend("built", async ({}, { onCleanup }: { onCleanup: (fn: () => void) => void }) => {
  onCleanup(() => void log.push("built cleanup"));
  return "made";
});
builder("a builder's value", ({ built }: { built: string }) => expect(built).toBe("made"));
test("its cleanup ran", () => expect(log).toContain("built cleanup"));

const fromBun = bunTest.test.extend({ v: 5 });
fromBun("bun:test's test.extend", ({ v, task }: { v: number; task: { name: string } }) => {
  expect(v).toBe(5);
  expect(task.name).toBe("bun:test's test.extend");
});

test.for([
  [1, 2],
  [3, 4],
])("for %i %i", ([x, y], { a }) => {
  expect(y - x).toBe(1);
  expect(a).toBe(1);
});
base.for([1, 2])("base for %i", (n: number, ctx: { task: { name: string } }) => {
  expect(ctx.task.name).toBe(`base for ${n}`);
});
bunTest.test.for([{ k: "v" }])("bun:test's for $k", (row: { k: string }, ctx: { task: { name: string } }) => {
  expect(row).toEqual({ k: "v" });
  expect(ctx.task.name).toBe("bun:test's for v");
});
base.each([[1, 2], 3])("Vitest's each spreads only rows of arrays: %s", (...args: unknown[]) => {
  expect(args.length).toBe(1);
});

describe("what fails", () => {
  test("the context not destructured", (ctx) => {
    expect(ctx).toBeDefined();
  });
  const noUse = base.extend({ n: async () => {} });
  noUse("a fixture that never calls use()", ({ n }: { n: unknown }) => expect(n).toBeUndefined());
  const twice = base.extend({
    n: async ({}, use: (v: number) => Promise<void>) => {
      await use(1);
      await use(2);
    },
  });
  twice("use() twice", ({ n }: { n: number }) => expect(n).toBe(1));
  const throws = base.extend({
    boom: async () => {
      throw new Error("setup failed");
    },
  });
  throws("a fixture that throws", ({ boom }: { boom: unknown }) => expect(boom).toBeUndefined());
  test("extend's errors", () => {
    expect(() => base.extend({ n: async ({ missing }: { missing: unknown }, use: (v: unknown) => void) => use(missing) })).toThrow(
      'test.extend(): fixture "n" depends on "missing", which is not a fixture',
    );
    expect(() => base.extend({ n: async (ctx: unknown, use: (v: unknown) => void) => use(ctx) })).toThrow(
      'test.extend(): the first parameter of fixture "n" must be an object destructuring pattern, received "ctx"',
    );
    expect(() => base.extend({ n: [async ({}, use: (v: number) => void) => use(1), { scope: "suite" }] } as never)).toThrow(
      'test.extend(): fixture "n" has the unknown scope "suite". Expected "test", "file" or "worker"',
    );
  });
});
