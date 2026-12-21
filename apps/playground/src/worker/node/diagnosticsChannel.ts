// node:diagnostics_channel, after Bun's port of Node's lib/diagnostics_channel.js (bun/src/js/node/diagnostics_channel.ts):
// a channel switches its prototype to ActiveChannel while it has subscribers or bound stores, and channels are held
// weakly by name, so `channel(name)` gives the same object back as long as anyone holds it.
import { codeError } from "./errors";
import process from "./process";

type Fn = (...args: any[]) => any;
type Store = {
  run<R>(store: unknown, fn: () => R): R;
  getStore(): unknown;
  enterWith(store: unknown): void;
  withScope?(store: unknown): Disposable;
};
type Transform = (data: unknown) => unknown;

const received = (v: unknown) =>
  v === null ? " Received null" : v === undefined ? " Received undefined" : typeof v === "function" ? ` Received function ${v.name}` : typeof v === "object" ? ` Received an instance of ${(v as object).constructor?.name ?? "Object"}` : ` Received type ${typeof v} (${String(v)})`;

function validateFunction(v: unknown, name: string): asserts v is Fn {
  if (typeof v !== "function") throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The "${name}" argument must be of type function.${received(v)}`);
}

/** An error out of a subscriber doesn't stop the publisher: it is reported as uncaught on the next tick. */
const report = (err: unknown) => process.nextTick(() => globalThis.reportError(err));

class WeakReference<T extends object> extends WeakRef<T> {
  #refs = 0;
  incRef() {
    return ++this.#refs;
  }
  decRef() {
    return --this.#refs;
  }
}

class WeakRefMap<K, V extends object> extends Map<K, WeakReference<V>> {
  #finalizers = new FinalizationRegistry<K>((key) => this.delete(key));
  // @ts-expect-error: stores the value weakly
  override set(key: K, value: V) {
    this.#finalizers.register(value, key);
    return super.set(key, new WeakReference(value));
  }
  // @ts-expect-error: gives the value back
  override get(key: K): V | undefined {
    return super.get(key)?.deref();
  }
  incRef(key: K) {
    return super.get(key)?.incRef();
  }
  decRef(key: K) {
    return super.get(key)?.decRef();
  }
}

const channels = new WeakRefMap<string | symbol, Channel>();

interface Active {
  _subscribers: Fn[];
  _stores: Map<Store, Transform | undefined>;
}

function markActive(channel: Channel) {
  Object.setPrototypeOf(channel, ActiveChannel.prototype);
  channel._subscribers = [];
  channel._stores = new Map();
}

function maybeMarkInactive(channel: Channel) {
  if (!channel._subscribers!.length && !channel._stores!.size) {
    Object.setPrototypeOf(channel, Channel.prototype);
    channel._subscribers = undefined;
    channel._stores = undefined;
  }
}

function wrapStoreRun(store: Store, data: unknown, next: () => unknown, transform: Transform = (d) => d) {
  return () => {
    let context;
    try {
      context = transform(data);
    } catch (err) {
      report(err);
      return next();
    }
    return store.run(context, next);
  };
}

const noScopes: Disposable[] = [];

// Node throws without withScope(), which the playground's AsyncLocalStorage lacks; Bun falls back to enterWith().
function enterStore(store: Store, context: unknown): Disposable {
  if (store.withScope) return store.withScope(context);
  const previous = store.getStore();
  store.enterWith(context);
  return { [Symbol.dispose]: () => store.enterWith(previous) };
}

/** Enters the channel's stores and publishes `data`; the scopes to exit (`exitStores`). */
function enterStores(channel: Channel | ActiveChannel, data: unknown) {
  const stores = channel._stores;
  const scopes: Disposable[] = stores?.size ? [] : noScopes;
  try {
    stores?.forEach((transform, store) => {
      let context = data;
      if (transform) {
        try {
          context = transform(data);
        } catch (err) {
          report(err);
          return;
        }
      }
      scopes.push(enterStore(store, context));
    });
    channel.publish(data);
  } catch (err) {
    exitStores(scopes, true, err);
  }
  return scopes;
}

/** Throws `error` if `failed`, or what a scope throws on exit. */
function exitStores(scopes: Disposable[], failed: boolean, error?: unknown) {
  for (let i = scopes.length - 1; i >= 0; i--) {
    try {
      scopes[i][Symbol.dispose]();
    } catch (thrown) {
      error = failed ? aggregate(thrown, error) : thrown;
      failed = true;
    }
  }
  if (failed) throw error;
}

/** Node's aggregateTwoErrors(inner, outer). */
function aggregate(inner: unknown, outer: unknown) {
  if (!(inner instanceof Error) || !(outer instanceof Error)) return inner ?? outer;
  if (Array.isArray((outer as AggregateError).errors)) return ((outer as AggregateError).errors.push(inner), outer);
  return Object.assign(new AggregateError([outer, inner], outer.message), { code: (outer as { code?: unknown }).code });
}

class ActiveChannel {
  declare _subscribers: Fn[];
  declare _stores: Map<Store, Transform | undefined>;
  declare name: string | symbol;

  subscribe(subscription: Fn) {
    validateFunction(subscription, "subscription");
    this._subscribers = [...this._subscribers, subscription];
    channels.incRef(this.name);
  }

  unsubscribe(subscription: Fn) {
    const index = this._subscribers.indexOf(subscription);
    if (index === -1) return false;
    const subscribers = this._subscribers.slice();
    subscribers.splice(index, 1);
    this._subscribers = subscribers;
    channels.decRef(this.name);
    maybeMarkInactive(this as unknown as Channel);
    return true;
  }

  bindStore(store: Store, transform?: Transform) {
    if (!this._stores.has(store)) channels.incRef(this.name);
    this._stores.set(store, transform);
  }

  unbindStore(store: Store) {
    if (!this._stores.has(store)) return false;
    this._stores.delete(store);
    channels.decRef(this.name);
    maybeMarkInactive(this as unknown as Channel);
    return true;
  }

  get hasSubscribers() {
    return true;
  }

  publish(data?: unknown) {
    const subscribers = this._subscribers;
    for (let i = 0; i < (subscribers?.length || 0); i++) {
      try {
        subscribers[i](data, this.name);
      } catch (err) {
        report(err);
      }
    }
  }

  withStoreScope(data: unknown): Disposable {
    let scopes = enterStores(this, data);
    return {
      [Symbol.dispose]() {
        const s = scopes;
        scopes = noScopes;
        exitStores(s, false);
      },
    };
  }

  runStores(data: unknown, fn: Fn, thisArg?: unknown, ...args: unknown[]) {
    let run = () => {
      this.publish(data);
      return fn.apply(thisArg, args);
    };
    for (const [store, transform] of this._stores) run = wrapStoreRun(store, data, run, transform);
    return run();
  }
}

class Channel {
  _subscribers: Active["_subscribers"] | undefined;
  _stores: Active["_stores"] | undefined;
  name: string | symbol;

  constructor(name: string | symbol) {
    this._subscribers = undefined;
    this._stores = undefined;
    this.name = name;
    channels.set(name, this);
  }

  static [Symbol.hasInstance](instance: unknown) {
    const prototype = instance === null || instance === undefined ? null : Object.getPrototypeOf(instance);
    return prototype === Channel.prototype || prototype === ActiveChannel.prototype;
  }

  subscribe(subscription: Fn) {
    markActive(this);
    this.subscribe(subscription);
  }

  unsubscribe(_subscription?: Fn) {
    return false;
  }

  bindStore(store: Store, transform?: Transform) {
    markActive(this);
    this.bindStore(store, transform);
  }

  unbindStore(_store?: Store) {
    return false;
  }

  get hasSubscribers() {
    return false;
  }

  publish(_data?: unknown) {}

  runStores(_data: unknown, fn: Fn, thisArg?: unknown, ...args: unknown[]) {
    return fn.apply(thisArg, args);
  }

  withStoreScope(_data?: unknown): Disposable {
    return { [Symbol.dispose]() {} };
  }
}

function channel(name: string | symbol): Channel {
  const existing = channels.get(name);
  if (existing) return existing;
  if (typeof name !== "string" && typeof name !== "symbol") throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The "channel" argument must be one of type string or symbol.${received(name)}`);
  return new Channel(name);
}

const subscribe = (name: string | symbol, subscription: Fn) => channel(name).subscribe(subscription);
const unsubscribe = (name: string | symbol, subscription: Fn) => channel(name).unsubscribe(subscription);
const hasSubscribers = (name: string | symbol) => channels.get(name)?.hasSubscribers ?? false;

type BoundedEvent = "start" | "end";
type TraceEvent = BoundedEvent | "asyncStart" | "asyncEnd" | "error";
type NameOrChannels<E extends TraceEvent> = string | Record<E, Channel>;
type Handlers<E extends TraceEvent> = Partial<Record<E, Fn>>;
interface TraceContext {
  result?: unknown;
  error?: unknown;
  [k: string]: unknown;
}

function channelFromMap<E extends TraceEvent>(nameOrChannels: NameOrChannels<E>, name: E, className: string): Channel {
  if (typeof nameOrChannels === "string") return channel(`tracing:${nameOrChannels}:${name}`);
  if (typeof nameOrChannels === "object" && nameOrChannels !== null) {
    const ch: unknown = nameOrChannels[name];
    if (!(ch instanceof Channel)) throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The "nameOrChannels.${name}" property must be an instance of Channel.${received(ch)}`);
    return ch;
  }
  throw codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The "nameOrChannels" argument must be of type string or an instance of ${className} or Object.${received(nameOrChannels)}`);
}

/**
 * `body` between `start` (published in its stores) and `end`, which is published whether `body` returns or throws. Not
 * when neither has subscribers: one that comes in between would see an end without a start.
 */
function window<R>(start: Channel, end: Channel, context: unknown, body: () => R): R {
  if (!start.hasSubscribers && !end.hasSubscribers) return body();
  return start.runStores(context, () => {
    try {
      return body();
    } finally {
      end.publish(context);
    }
  });
}

// A context that refuses the write, as a frozen one does, doesn't change the outcome of the traced call.
function setResult(context: TraceContext, result: unknown) {
  try {
    context.result = result;
  } catch {}
}

function publishError(errorChannel: Channel, context: TraceContext, error: unknown) {
  try {
    context.error = error;
  } catch {}
  errorChannel.publish(context);
}

class BoundedChannel {
  declare readonly start: Channel;
  declare readonly end: Channel;

  constructor(nameOrChannels: NameOrChannels<BoundedEvent>) {
    Object.defineProperty(this, "start", { value: channelFromMap(nameOrChannels, "start", "BoundedChannel") });
    Object.defineProperty(this, "end", { value: channelFromMap(nameOrChannels, "end", "BoundedChannel") });
  }

  get hasSubscribers() {
    return this.start.hasSubscribers || this.end.hasSubscribers;
  }

  subscribe(handlers: Handlers<BoundedEvent>) {
    if (handlers.start) this.start.subscribe(handlers.start);
    if (handlers.end) this.end.subscribe(handlers.end);
  }

  unsubscribe(handlers: Handlers<BoundedEvent>) {
    let done = true;
    if (handlers.start && !this.start.unsubscribe(handlers.start)) done = false;
    if (handlers.end && !this.end.unsubscribe(handlers.end)) done = false;
    return done;
  }

  /** Publishes `start` (and enters its stores) now, `end` when disposed. */
  withScope(context: unknown = undefined): Disposable {
    if (!this.hasSubscribers) return { [Symbol.dispose]() {} };
    // Node hands every scope the same frozen object, which a subscriber can neither write to nor tell from another's.
    const ctx = context === undefined ? Object.create(null) : context;
    const { end } = this;
    let scopes: Disposable[] | undefined = enterStores(this.start, ctx);
    return {
      [Symbol.dispose]() {
        if (!scopes) return;
        const s = scopes;
        scopes = undefined;
        let failed = false;
        let error: unknown;
        try {
          end.publish(ctx);
        } catch (thrown) {
          (failed = true), (error = thrown);
        }
        exitStores(s, failed, error);
      },
    };
  }

  run(context: unknown, fn: Fn, thisArg?: unknown, ...args: unknown[]) {
    const scope = this.withScope(context ?? {});
    let result;
    try {
      result = fn.apply(thisArg, args);
    } catch (err) {
      exitStores([scope], true, err);
    }
    scope[Symbol.dispose]();
    return result;
  }
}

const boundedChannel = (nameOrChannels: NameOrChannels<BoundedEvent>) => new BoundedChannel(nameOrChannels);

const warnNonThenable = (fn: Fn) => process.emitWarning(`tracePromise was called with the function '${fn.name || "<anonymous>"}', which returned a non-thenable.`);

/**
 * Publishes asyncStart and asyncEnd once `thenable` settles, without chaining a promise to it as Node does (which
 * rejects unhandled where the original was handled). Unlike Bun, which watches a native promise without handling it,
 * this calls then(): a rejection nobody else handles goes unreported.
 */
function traceSettlement(thenable: unknown, then: Fn, asyncStart: Channel, asyncEnd: Channel, errorChannel: Channel, context: TraceContext) {
  let settled = false;
  const settle = (failed: boolean, value: unknown) => {
    if (settled) return;
    settled = true;
    try {
      if (failed) publishError(errorChannel, context, value);
      else setResult(context, value);
      window(asyncStart, asyncEnd, context, () => {});
    } catch (err) {
      report(err);
    }
  };
  try {
    then.call(
      thenable,
      (result: unknown) => (settle(false, result), result),
      (error: unknown) => settle(true, error),
    );
  } catch (err) {
    settle(true, err);
  }
}

class TracingChannel {
  #start: Channel;
  #end: Channel;
  #asyncStart: Channel;
  #asyncEnd: Channel;
  declare readonly error: Channel;

  constructor(nameOrChannels: NameOrChannels<TraceEvent>) {
    this.#start = channelFromMap(nameOrChannels, "start", "TracingChannel");
    this.#end = channelFromMap(nameOrChannels, "end", "TracingChannel");
    this.#asyncStart = channelFromMap(nameOrChannels, "asyncStart", "TracingChannel");
    this.#asyncEnd = channelFromMap(nameOrChannels, "asyncEnd", "TracingChannel");
    Object.defineProperty(this, "error", { value: channelFromMap(nameOrChannels, "error", "TracingChannel") });
  }

  get start() {
    return this.#start;
  }

  get end() {
    return this.#end;
  }

  get asyncStart() {
    return this.#asyncStart;
  }

  get asyncEnd() {
    return this.#asyncEnd;
  }

  get hasSubscribers() {
    return this.#start.hasSubscribers || this.#end.hasSubscribers || this.#asyncStart.hasSubscribers || this.#asyncEnd.hasSubscribers || this.error.hasSubscribers;
  }

  subscribe(handlers: Handlers<TraceEvent>) {
    const { start, end, asyncStart, asyncEnd, error } = handlers;
    if (start) this.#start.subscribe(start);
    if (end) this.#end.subscribe(end);
    if (asyncStart) this.#asyncStart.subscribe(asyncStart);
    if (asyncEnd) this.#asyncEnd.subscribe(asyncEnd);
    if (error) this.error.subscribe(error);
  }

  unsubscribe(handlers: Handlers<TraceEvent>) {
    const { start, end, asyncStart, asyncEnd, error } = handlers;
    let done = true;
    if (start && !this.#start.unsubscribe(start)) done = false;
    if (end && !this.#end.unsubscribe(end)) done = false;
    if (asyncStart && !this.#asyncStart.unsubscribe(asyncStart)) done = false;
    if (asyncEnd && !this.#asyncEnd.unsubscribe(asyncEnd)) done = false;
    if (error && !this.error.unsubscribe(error)) done = false;
    return done;
  }

  traceSync(fn: Fn, context?: TraceContext, thisArg?: unknown, ...args: unknown[]) {
    if (!this.hasSubscribers) return fn.apply(thisArg, args);
    const ctx: TraceContext = context ?? Object.create(null);
    const { error } = this;
    return window(this.#start, this.#end, ctx, () => {
      let result;
      try {
        result = fn.apply(thisArg, args);
      } catch (err) {
        publishError(error, ctx, err);
        throw err;
      }
      setResult(ctx, result);
      return result;
    });
  }

  /** Returns what `fn` returns, not a promise chained to it. */
  tracePromise(fn: Fn, context?: TraceContext, thisArg?: unknown, ...args: unknown[]) {
    if (!this.hasSubscribers) {
      const result = fn.apply(thisArg, args);
      if (typeof result?.then !== "function") warnNonThenable(fn);
      return result;
    }
    const ctx: TraceContext = context ?? Object.create(null);
    const { error } = this;
    const asyncStart = this.#asyncStart;
    const asyncEnd = this.#asyncEnd;
    return window(this.#start, this.#end, ctx, () => {
      try {
        const result = fn.apply(thisArg, args);
        const then = result?.then;
        if (typeof then === "function") traceSettlement(result, then, asyncStart, asyncEnd, error, ctx);
        else {
          warnNonThenable(fn);
          setResult(ctx, result);
        }
        return result;
      } catch (err) {
        publishError(error, ctx, err);
        throw err;
      }
    });
  }

  traceCallback(fn: Fn, position = -1, context?: TraceContext, thisArg?: unknown, ...args: unknown[]) {
    if (!this.hasSubscribers) return fn.apply(thisArg, args);
    const ctx: TraceContext = context ?? Object.create(null);
    const { error } = this;
    const asyncStart = this.#asyncStart;
    const asyncEnd = this.#asyncEnd;
    const callback = args.at(position);
    validateFunction(callback, "callback");
    function wrappedCallback(this: unknown, err: unknown, res: unknown) {
      if (err) publishError(error, ctx, err);
      else setResult(ctx, res);
      // eslint-disable-next-line prefer-rest-params
      const a = arguments as unknown as unknown[];
      return window(asyncStart, asyncEnd, ctx, () => (callback as Fn).apply(this, a));
    }
    args.splice(position, 1, wrappedCallback);
    return window(this.#start, this.#end, ctx, () => {
      try {
        return fn.apply(thisArg, args);
      } catch (err) {
        publishError(error, ctx, err);
        throw err;
      }
    });
  }
}

const tracingChannel = (nameOrChannels: NameOrChannels<TraceEvent>) => new TracingChannel(nameOrChannels);

export default { channel, hasSubscribers, subscribe, tracingChannel, unsubscribe, boundedChannel, Channel, BoundedChannel };
