// Matchers Bun 1.5 has (and the aliases Jest and Vitest have for them), passing, and failing with Bun's messages.
import { describe, expect, mock, test } from "bun:test";

const called = () => {
  const f = mock((...a: unknown[]) => a.length);
  f(1, "a");
  f(2);
  return f;
};

describe("aliases", () => {
  test("pass", () => {
    const f = called();
    expect(f).toBeCalled();
    expect(f).toBeCalledTimes(2);
    expect(f).toBeCalledWith(2);
    expect(f).lastCalledWith(2);
    expect(f).nthCalledWith(1, 1, "a");
    expect(mock()).not.toBeCalled();
    expect(() => {
      throw new TypeError("boom");
    }).toThrowError(TypeError);
  });
  test("toBeCalled", () => expect(mock()).toBeCalled());
  test("not.toBeCalled", () => expect(called()).not.toBeCalled());
  test("toBeCalledTimes", () => expect(called()).toBeCalledTimes(3));
  test("toBeCalledWith, several calls", () => expect(called()).toBeCalledWith(3));
  test("toBeCalledWith, no call", () => expect(mock()).toBeCalledWith(3));
  test("lastCalledWith", () => expect(called()).lastCalledWith(3));
  test("nthCalledWith", () => expect(called()).nthCalledWith(1, 1, "b"));
  test("nthCalledWith past the calls", () => expect(called()).nthCalledWith(3, 1));
  test("toThrowError", () =>
    expect(() => {
      throw new Error("boom");
    }).toThrowError("bang"));
  test("toBeCalled of a value", () => expect(5).toBeCalled());
});

describe("calls", () => {
  test("pass", () => {
    const once = mock();
    once({ a: 1 });
    expect(once).toHaveBeenCalledExactlyOnceWith({ a: 1 });
    expect(called()).not.toHaveBeenCalledExactlyOnceWith(1, "a");
    const first = mock();
    const second = mock();
    first();
    second();
    first();
    expect(first).toHaveBeenCalledBefore(second);
    expect(second).toHaveBeenCalledAfter(first);
    expect(second).not.toHaveBeenCalledBefore(first);
    expect(mock()).not.toHaveBeenCalledAfter(first);
  });
  test("not.toHaveBeenCalledWith", () => expect(called()).not.toHaveBeenCalledWith(1, "a"));
  test("not.toHaveBeenLastCalledWith", () => expect(called()).not.toHaveBeenLastCalledWith(2));
  test("not.toHaveBeenNthCalledWith", () => expect(called()).not.toHaveBeenNthCalledWith(1, 1, "a"));
  test("not.toHaveBeenCalledTimes", () => expect(called()).not.toHaveBeenCalledTimes(2));
  test("toHaveBeenCalledOnce", () => expect(called()).toHaveBeenCalledOnce());
  test("toHaveBeenCalledExactlyOnceWith, several calls", () => expect(called()).toHaveBeenCalledExactlyOnceWith(1, "a"));
  test("toHaveBeenCalledExactlyOnceWith, other arguments", () => {
    const f = mock();
    f({ a: 1 });
    expect(f).toHaveBeenCalledExactlyOnceWith({ a: 2 });
  });
  test("toHaveBeenCalledExactlyOnceWith, no call", () => expect(mock()).toHaveBeenCalledExactlyOnceWith(1));
  test("toHaveBeenCalledBefore, a value", () => expect(called()).toHaveBeenCalledBefore(5 as never));
  test("toHaveBeenCalledWith of a function", () => expect(() => {}).toHaveBeenCalledWith(1));
});

describe("types and numbers", () => {
  test("pass", () => {
    expect(1).toBeTypeOf("number");
    expect(null).toBeTypeOf("object");
    expect(() => {}).toBeTypeOf("function");
    expect(1n).not.toBeTypeOf("number");
    expect(1).toBePositive();
    expect(-0.5).toBeNegative();
    expect(0).not.toBePositive();
    expect("1").not.toBePositive();
  });
  test("toBeTypeOf", () => expect(1).toBeTypeOf("string"));
  test("not.toBeTypeOf", () => expect("a").not.toBeTypeOf("string"));
  test("toBePositive", () => expect(-1).toBePositive());
  test("not.toBeNegative", () => expect(-1).not.toBeNegative());
  test("toBeNegative of a string", () => expect("-1").toBeNegative());
});

describe("keys and values", () => {
  const o = { a: 1, b: { c: 2 } };
  test("pass", () => {
    expect(o).toContainKey("a");
    expect(o).not.toContainKey("c");
    expect(o).toContainKeys(["a", "b"]);
    expect(o).toContainAllKeys(["b", "a"]);
    expect(o).not.toContainAllKeys(["a"]);
    expect(o).toContainAnyKeys(["x", "b"]);
    expect(o).toContainValue({ c: 2 });
    expect(o).toContainValues([1, { c: 2 }]);
    expect(o).toContainAllValues([{ c: 2 }, 1]);
    expect(o).toContainAnyValues([3, 1]);
    expect(o).not.toContainAnyValues([3]);
  });
  test("toContainKey", () => expect(o).toContainKey("x"));
  test("not.toContainKey", () => expect(o).not.toContainKey("a"));
  test("toContainKeys", () => expect(o).toContainKeys(["a", "x"]));
  test("toContainAllKeys", () => expect(o).toContainAllKeys(["a"]));
  test("toContainAnyKeys", () => expect(o).toContainAnyKeys(["x", "y"]));
  test("toContainValue", () => expect(o).toContainValue(3));
  test("not.toContainValue", () => expect(o).not.toContainValue({ c: 2 }));
  test("toContainValues", () => expect(o).toContainValues([1, 3]));
  test("toContainAllValues", () => expect(o).toContainAllValues([1]));
  test("toContainAnyValues", () => expect(o).toContainAnyValues([3, 4]));
});

describe("resolved", () => {
  const settled = async () => {
    const f = mock(async (x: unknown) => {
      if (x === "no") throw new Error("no");
      return x;
    });
    await f(1);
    await f("no").catch(() => {});
    await f({ k: 1 });
    return f;
  };
  test("pass", async () => {
    const f = await settled();
    expect(f).toHaveResolved();
    expect(f).toHaveResolvedTimes(2);
    expect(f).toHaveResolvedWith({ k: 1 });
    expect(f).toHaveLastResolvedWith({ k: 1 });
    expect(f).toHaveNthResolvedWith(1, 1);
    expect(f).not.toHaveNthResolvedWith(2, 1);
    expect(mock()).not.toHaveResolved();
    // A value that isn't a promise counts as resolved.
    const plain = mock(() => 4);
    plain();
    expect(plain).toHaveResolvedWith(4);
  });
  test("toHaveResolved", () => expect(mock()).toHaveResolved());
  test("not.toHaveResolved", async () => expect(await settled()).not.toHaveResolved());
  test("toHaveResolvedTimes", async () => expect(await settled()).toHaveResolvedTimes(3));
  test("not.toHaveResolvedTimes", () => expect(mock()).not.toHaveResolvedTimes(0));
  test("toHaveResolvedWith, several", async () => {
    // (One that rejected lists its error with the source around it, which the playground doesn't print there.)
    const f = mock(async (x: unknown) => x);
    await f(1);
    await f({ k: 1 });
    expect(f).toHaveResolvedWith(2);
  });
  test("toHaveResolvedWith, one", async () => {
    const f = mock(async () => 1);
    await f();
    expect(f).toHaveResolvedWith(2);
  });
  test("toHaveResolvedWith, no call", () => expect(mock()).toHaveResolvedWith(1));
  test("not.toHaveResolvedWith", async () => expect(await settled()).not.toHaveResolvedWith({ k: 1 }));
  test("toHaveLastResolvedWith", async () => expect(await settled()).toHaveLastResolvedWith(1));
  test("toHaveLastResolvedWith, no call", () => expect(mock()).toHaveLastResolvedWith(1));
  test("not.toHaveLastResolvedWith", async () => expect(await settled()).not.toHaveLastResolvedWith({ k: 1 }));
  test("toHaveNthResolvedWith", async () => expect(await settled()).toHaveNthResolvedWith(1, 2));
  test("toHaveNthResolvedWith past the calls", async () => expect(await settled()).toHaveNthResolvedWith(5, 1));
  test("not.toHaveNthResolvedWith", async () => expect(await settled()).not.toHaveNthResolvedWith(1, 1));
});

describe("asymmetric", () => {
  test("pass", () => {
    expect({ a: 1, b: 2 }).toEqual(expect.not.objectContaining({ c: 1 }));
    expect([1, 2]).toEqual(expect.not.arrayContaining([3]));
    expect("abc").toEqual(expect.not.stringContaining("x"));
    expect("abc").toEqual(expect.not.stringMatching(/x/));
    expect({ s: "abc" }).toEqual({ s: expect.stringMatching("a.c") });
    expect("a+c").not.toEqual(expect.stringMatching("a.d"));
  });
  test("not.stringContaining", () => expect("abc").toEqual(expect.not.stringContaining("b")));
  test("not.stringMatching", () => expect("abc").toEqual(expect.not.stringMatching(/b/)));
  test("stringMatching a string", () => expect("abc").toEqual(expect.stringMatching("a.d")));
});

describe("toEqual of web objects", () => {
  test("pass", () => {
    expect(new URLSearchParams("a=1&b=2")).toEqual(new URLSearchParams("b=2&a=1"));
    expect(new URLSearchParams("a=1&a=2")).not.toEqual(new URLSearchParams("a=2&a=1"));
    expect(new URLSearchParams("a=1")).not.toEqual({ a: "1" });
    expect(new Headers({ A: "1", b: "2" })).toEqual(new Headers([["b", "2"], ["a", "1"]]));
    expect(new Headers({ a: "1" })).not.toEqual(new Headers({ a: "2" }));
    expect(new URL("http://a/x")).toEqual(new URL("http://a/x"));
    expect(new URL("http://a/")).not.toEqual(new URL("http://b/"));
  });
  test("URLSearchParams", () => expect(new URLSearchParams("a=1&a=2&b=3")).toEqual(new URLSearchParams("a=1&b=3")));
  test("Headers", () => expect(new Headers({ a: "1" })).toEqual(new Headers({ a: "2" })));
  test("Headers, strictly", () => expect(new Headers({ a: "1" })).toStrictEqual(new Headers({ b: "1" })));
  test("URL", () => expect(new URL("http://a/")).toEqual(new URL("http://b/")));
});

describe("toThrow", () => {
  const boom = () => {
    throw new Error("boom");
  };
  class MyError extends Error {}
  test("pass", async () => {
    expect(boom).toThrow(/bo+m/);
    expect(boom).toThrow(new Error("boom"));
    expect(() => {}).not.toThrow();
    // An async function throws when its promise rejects: awaited or not, the test waits.
    await expect(async () => {
      throw new Error("async");
    }).toThrow("async");
    expect(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("later");
    }).toThrow("later");
    await expect(async () => {}).not.toThrow();
  });
  test("nothing thrown", () => expect(() => 5).toThrow());
  test("nothing thrown, a substring", () => expect(() => {}).toThrow("x"));
  test("nothing thrown, a pattern", () => expect(() => {}).toThrow(/x/));
  test("nothing thrown, a class", () => expect(() => {}).toThrow(MyError));
  test("nothing thrown, an error", () => expect(() => {}).toThrow(new Error("x")));
  test("a pattern", () => expect(boom).toThrow(/bang/));
  test("a class", () => expect(boom).toThrow(TypeError));
  test("an error", () => expect(boom).toThrow(new Error("bang")));
  test("not, anything", () => expect(boom).not.toThrow());
  test("not, a pattern", () => expect(boom).not.toThrow(/bo/));
  test("not, a class", () => expect(boom).not.toThrow(Error));
  test("not, an error", () => expect(boom).not.toThrow(new Error("boom")));
  test("not, a value", () =>
    expect(() => {
      throw 5;
    }).not.toThrow());
  test("of a value", () => expect(5).toThrow());
  test("rejects", () => expect(Promise.reject(new Error("r"))).rejects.toThrow("x"));
  test("an async function that resolves", async () => {
    await expect(async () => 1).toThrow();
  });
  test("an async function that throws something else, not awaited", () => {
    expect(async () => {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("y");
    }).toThrow("z");
  });
});

describe("test.failing", () => {
  test.failing("an uncaught error alone doesn't make it fail", () => {
    setTimeout(() => {
      throw new Error("uncaught in a failing test");
    }, 0);
    return new Promise((r) => setTimeout(r, 20));
  });
  test.failing("what it throws itself does", async () => {
    await new Promise((r) => setTimeout(r, 1));
    throw new Error("its own");
  });
});

describe("each titles", () => {
  const no = () => {
    throw new Error("x");
  };
  test.each([[{ a: 1 }, "s", [1, 2]]])("%o | %p | %o", no);
  test.each([["s", 1, -0, 2n, null, undefined]])("%p %o %o %o %o %o", no);
  test.each([[new Map([[1, 2]]), new Set([1]), /r/g, new Error("err"), function named() {}]])("%p %p %p %p %p", no);
  test.each([["a\nb", { b: { c: { d: [1] } } }]])("%o %p %s", no);
  test.each([[{ a: 1, b: "two" }, [1, "x"]]])("%j %s %s %d", no);
});
