// `Bun.FetchSession` (Bun 1.5): connection settings and a keep-alive pool that `fetch()` calls share. The browser owns
// the connections, so a session here only checks its options as Bun's constructor does (same order, same errors) and
// passes requests on to the playground's fetch: `tls`, `proxy`, `keepAlive` and `unix` have no effect, and `close()`
// has no idle connections to close. `fetch(url, { session })` takes it too (checkSession).
import { codeError } from "./node/errors";

const received = (v: unknown) =>
  v === null ? "null" : v === undefined ? "undefined" : typeof v === "object" ? `an instance of ${(v as object).constructor?.name ?? "Object"}` : typeof v === "function" ? `function ${(v as Function).name}` : `type ${typeof v} (${String(v)})`;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && (typeof v === "object" || typeof v === "function");
const invalidType = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", message);

function checkTls(tls: unknown) {
  if (tls == null) return;
  if (!isObject(tls)) throw invalidType("FetchSession: 'tls' must be an object");
  if (tls.rejectUnauthorized !== undefined && typeof tls.rejectUnauthorized !== "boolean") throw invalidType("TLSOptions.rejectUnauthorized must be a boolean");
  if (tls.checkServerIdentity != null && typeof tls.checkServerIdentity !== "function")
    throw invalidType(`The "tls.checkServerIdentity" property must be of type function. Received ${typeof tls.checkServerIdentity}`);
}

const proxyType = (v: unknown) => invalidType(`The "proxy" argument must be a string, a URL, an object with a "url", or false. Received ${received(v)}`);
const proxyUrl = (url: unknown) => {
  if (url instanceof URL) return;
  if (typeof url !== "string" || !URL.canParse(url)) throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", "fetch() proxy URL is invalid");
};

function checkProxy(proxy: unknown) {
  if (proxy == null || proxy === "" || proxy === false) return;
  if (typeof proxy === "string" || proxy instanceof URL) return proxyUrl(proxy);
  if (!isObject(proxy) || proxy.url == null) throw proxyType(proxy);
  proxyUrl(proxy.url);
  if (proxy.headers != null && !isObject(proxy.headers)) throw invalidType(`The "headers" argument must be an instance of Headers, Array, or Object. Received ${received(proxy.headers)}`);
  if (proxy.respectNoProxy !== undefined && typeof proxy.respectNoProxy !== "boolean")
    throw invalidType(`The "respectNoProxy" property must be of type boolean, got ${typeof proxy.respectNoProxy}`);
}

function checkKeepAlive(keepAlive: unknown) {
  if (keepAlive == null || typeof keepAlive === "boolean") return;
  if (!isObject(keepAlive)) throw invalidType("FetchSession: 'keepAlive' must be a boolean or an object");
  const { idleTimeout, maxIdleSockets } = keepAlive;
  if (idleTimeout !== undefined && !(typeof idleTimeout === "number" && idleTimeout > 0 && Number.isFinite(idleTimeout)))
    throw invalidType("FetchSession: 'keepAlive.idleTimeout' must be a positive number");
  if (maxIdleSockets === undefined) return;
  if (typeof maxIdleSockets !== "number") throw invalidType(`The "keepAlive.maxIdleSockets" property must be of type number. Received ${maxIdleSockets === null ? "object" : typeof maxIdleSockets}`);
  if (!(maxIdleSockets >= 1 && maxIdleSockets <= 65535))
    throw codeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "keepAlive.maxIdleSockets" is out of range. It must be >= 1 and <= 65535. Received ${maxIdleSockets}`);
  if (!Number.isInteger(maxIdleSockets)) throw invalidType(`The "keepAlive.maxIdleSockets" property must be of type integer. Received number`);
}

/** The class, over `fetchFn` (the playground's fetch, which a program replacing the global doesn't change). */
export function makeFetchSession(fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  /** Each session's bound fetch, made on first read. */
  const sessions = new WeakMap<object, ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | undefined>();
  // A function rather than a class: called without `new`, it throws Bun's error rather than the browser's.
  function FetchSession(this: object, ...args: unknown[]) {
    const init = args[0];
    if (new.target === undefined) throw codeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "FetchSession constructor cannot be invoked without 'new'");
    if (init != null) {
      if (!isObject(init)) throw invalidType("FetchSession: options must be an object");
      checkTls(init.tls);
      checkProxy(init.proxy);
      if (init.unix != null && (typeof init.unix !== "string" || init.unix === "")) throw invalidType("FetchSession: 'unix' must be a non-empty string");
      checkKeepAlive(init.keepAlive);
    }
    sessions.set(this, undefined);
  }
  const close = {
    close(this: object) {
      if (!sessions.has(this)) throw codeError(TypeError, "ERR_INVALID_THIS", `Expected this to be instanceof FetchSession, but received ${received(this)}`);
    },
  }.close;
  // Bun's accessors and methods are enumerable (console.log lists them) and not configurable.
  Object.defineProperties(FetchSession.prototype, {
    close: { value: close, writable: true, enumerable: true },
    // Bound, and the same function each time. A `session` in `init` doesn't replace this one.
    fetch: {
      enumerable: true,
      get: {
        fetch(this: object) {
          if (!sessions.has(this)) throw new TypeError("The FetchSession.fetch getter can only be used on instances of FetchSession");
          let bound = sessions.get(this);
          if (!bound) {
            bound = function fetch(input: RequestInfo | URL, init?: RequestInit) {
              if (isObject(init) && "session" in init) init = { ...init, session: undefined } as RequestInit;
              return fetchFn(input, init);
            }.bind(undefined);
            sessions.set(this, bound);
          }
          return bound;
        },
      }.fetch,
    },
    [Symbol.dispose]: { value: { [Symbol.dispose](this: object) { close.call(this); } }[Symbol.dispose], writable: true, enumerable: true },
    [Symbol.toStringTag]: { value: "FetchSession", configurable: true },
  });

  /** `fetch(input, { session })`: a value that is set must be a session. Returns the error to reject with. */
  const checkSession = (init: unknown): Error | undefined => {
    if (!isObject(init)) return;
    const session = init.session;
    if (session != null && !(isObject(session) && sessions.has(session))) return invalidType("fetch: 'session' must be a Bun.FetchSession");
  };
  return { FetchSession, checkSession };
}
