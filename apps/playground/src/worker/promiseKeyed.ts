// `Promise.allKeyed` and `Promise.allSettledKeyed` (TC39's "await dictionary", built into Bun 1.5's JavaScriptCore),
// which no browser has yet: `Promise.all` and `Promise.allSettled` over the own enumerable properties of an object,
// fulfilling with an object without a prototype that has the same keys. They follow the proposal's steps in order (a
// program can observe them with a Proxy or a getter), with JavaScriptCore's messages.

type Capability = { promise: unknown; resolve: (v: unknown) => void; reject: (e: unknown) => void };

function capability(C: unknown): Capability {
  if (typeof C !== "function") throw new TypeError("argument is not a constructor");
  let resolve: unknown, reject: unknown;
  const promise = Reflect.construct(C, [
    (res: unknown, rej: unknown) => {
      if (resolve !== undefined || reject !== undefined) throw new TypeError("Resolving functions were already set");
      resolve = res;
      reject = rej;
    },
  ]);
  if (typeof resolve !== "function") throw new TypeError("executor did not take a resolve function");
  if (typeof reject !== "function") throw new TypeError("executor did not take a reject function");
  return { promise, resolve: resolve as Capability["resolve"], reject: reject as Capability["reject"] };
}

function keyed(C: unknown, promises: unknown, settled: boolean) {
  if (C === null || (typeof C !== "object" && typeof C !== "function")) throw new TypeError("|this| is not an object");
  const cap = capability(C);
  try {
    if (promises === null || (typeof promises !== "object" && typeof promises !== "function"))
      throw new TypeError("Keyed promise combinators require that the first argument be an object");
    const resolveFn = (C as { resolve?: unknown }).resolve;
    if (typeof resolveFn !== "function") throw new TypeError("Promise resolve is not a function");
    const keys: PropertyKey[] = [];
    const values: unknown[] = [];
    let remaining = 1;
    const done = () => {
      const out = Object.create(null);
      for (let i = 0; i < keys.length; i++) out[keys[i]] = values[i];
      cap.resolve(out);
    };
    for (const key of Reflect.ownKeys(promises)) {
      const desc = Reflect.getOwnPropertyDescriptor(promises, key);
      if (!desc?.enumerable) continue;
      const value = (promises as Record<PropertyKey, unknown>)[key];
      const index = keys.length;
      keys.push(key);
      values.push(undefined);
      remaining++;
      const next = resolveFn.call(C, value) as PromiseLike<unknown>;
      let called = false;
      const settle = (v: unknown) => {
        if (called) return;
        called = true;
        values[index] = v;
        if (--remaining === 0) done();
      };
      if (settled) next.then((value) => settle({ status: "fulfilled", value }), (reason) => settle({ status: "rejected", reason }));
      else next.then(settle, cap.reject);
    }
    if (--remaining === 0) done();
  } catch (e) {
    cap.reject(e);
  }
  return cap.promise;
}

const methods = {
  allKeyed(promises: unknown) {
    return keyed(this, promises, false);
  },
  allSettledKeyed(promises: unknown) {
    return keyed(this, promises, true);
  },
};

/** Adds them to `Promise` as JavaScriptCore has them (writable, configurable, not enumerable), unless it has them. */
export function installPromiseKeyed() {
  for (const [name, fn] of Object.entries(methods))
    if (!(name in Promise)) Object.defineProperty(Promise, name, { value: fn, writable: true, enumerable: false, configurable: true });
}
