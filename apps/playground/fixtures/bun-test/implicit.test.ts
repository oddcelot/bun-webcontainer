// No import: `bun test` gives a test file bun:test's globals (or, with bunfig.toml's `[test] globals = "vitest"`,
// Vitest's: the last step of scripts/bun-test.ts runs this file so, where the tests that differ fail).
const counted = vi.fn();

describe("test globals", () => {
  beforeEach(() => counted());
  it("are there without an import", () => {
    expect(typeof vi.fn).toBe("function");
    expect(typeof expectTypeOf).toBe("function");
    expect(typeof onTestFinished).toBe("function");
  });
  test("bun:test's own: jest, xit", () => {
    expect(typeof jest).toBe("object");
    expect(typeof xit).toBe("function");
  });
  test("Vitest's own: suite, vitest", () => {
    expect(typeof suite).toBe("undefined");
    expect(typeof vitest).toBe("undefined");
  });
  test("the first parameter is done", (arg) => {
    expect(arg.task === undefined).toBe(true);
    if (typeof arg === "function" && !arg.task) arg();
  });
  test("mocks are kept from test to test", () => {
    expect(counted).toHaveBeenCalledTimes(5);
  });
});
