// expect.soft and expect.poll (Vitest's, Bun 1.5), and expect()'s message.
import { describe, expect, test } from "bun:test";

describe("expect.soft", () => {
  test("two failures, then the test goes on", () => {
    let after = false;
    expect.soft(1).toBe(2);
    expect.soft("a").toEqual("b");
    after = true;
    expect(after).toBe(true);
  });
  test("a soft failure, then a hard one", () => {
    expect.soft(1).toBe(2);
    expect(3).toBe(4);
  });
  test("passes", () => {
    expect.soft(1).toBe(1);
    expect.soft([1]).not.toEqual([2]);
  });
  test("not", () => {
    expect.soft(1).not.toBe(1);
  });
  test("with a message", () => {
    expect.soft(1, "my message").toBe(2);
  });
  test("resolves", async () => {
    await expect.soft(Promise.resolve(1)).resolves.toBe(2);
    expect(1).toBe(1);
  });
});

describe("expect.poll", () => {
  test("until it passes", async () => {
    let n = 0;
    await expect.poll(() => ++n, { interval: 5 }).toBe(3);
    expect(n).toBe(3);
  });
  test("an async function", async () => {
    await expect.poll(async () => 5, { timeout: 50 }).toBeGreaterThan(4);
  });
  test("not", async () => {
    let n = 0;
    await expect.poll(() => ++n, { interval: 5 }).not.toBeLessThan(3);
  });
  test("returns a promise", async () => {
    const p = expect.poll(() => 1).toBe(1);
    expect(p).toBeInstanceOf(Promise);
    await p;
  });
  test("times out", async () => {
    await expect.poll(() => 1, { timeout: 50, interval: 10 }).toBe(2);
  });
  test("times out, the function throwing", async () => {
    await expect
      .poll(
        () => {
          throw new Error("nope");
        },
        { timeout: 50, interval: 10 },
      )
      .toBe(2);
  });
  test("with a message", async () => {
    await expect.poll(() => 1, { timeout: 30, message: "custom message" }).toBe(2);
  });
  test("not awaited, the test waits for it", () => {
    expect.poll(() => 1, { timeout: 30 }).toBe(2);
  });
  test("no resolves", async () => {
    await expect.poll(() => 1).resolves.toBe(1);
  });
  test("no toThrow", async () => {
    await expect.poll(() => 1).toThrow();
  });
});

test("expect()'s message", () => {
  expect(1, "one isn't two").toBe(2);
});
