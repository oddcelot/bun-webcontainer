// `Bun.build({ plugins })`: Bun's BundlerPlugin.ts (runSetupFunction, runOnResolvePlugins, runOnLoadPlugins,
// runOnEndCallbacks) for the wasm bundler. The bundler asks through the `bun_plugin.*` imports
// (crates/bundle-wasm/src/plugins.rs): which paths a filter matches, then the onResolve / onLoad chain for each. One
// request runs at a time, inside the bundle: an async hook suspends the bundler (JSPI) until it settles, so without
// `WebAssembly.Suspending` only hooks that answer synchronously work. See crates/bundle-wasm/NOTES.md.

type Hook = [filter: RegExp, callback: (args: object) => unknown];
/** An onResolve hook: without a namespace it runs for importers in any namespace (Bun 1.5). */
type ResolveHook = [filter: RegExp, callback: (args: object) => unknown, namespace: string | undefined];
type MaybePromise<T> = T | Promise<T>;
type Callback = (...args: never[]) => unknown;

/** `bun_ast::Loader` in discriminant order (bun/src/ast/loader.rs): the ids the bundler sends and takes. */
const LOADERS = [
  "jsx", "js", "ts", "tsx", "css", "file", "json", "jsonc", "toml", "wasm", "napi", "base64", "dataurl", "text", "bunsh",
  "sqlite", "sqlite_embedded", "html", "yaml", "json5", "md", "xml", "binary", "empty", "copy", "local-css", "global-css",
];

/** JSPI: async hooks suspend the bundler. Chrome 137+; without it hooks must answer synchronously. */
export const jspi = typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";

const enc = new TextEncoder();
const dec = new TextDecoder();
const isPromise = (v: unknown): v is Promise<unknown> => v instanceof Promise;
const isObject = (v: unknown): v is Record<string, unknown> => (typeof v === "object" && v !== null) || typeof v === "function";
const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) || "/" : ".");
/** `path.resolve` for an absolute or worker-cwd-relative directory (a returned `resolveDir`). */
const resolvePath = (p: string) => {
  const parts: string[] = [];
  for (const seg of (p.startsWith("/") ? p : `${globalThis.process?.cwd?.() ?? "/"}/${p}`).split("/")) {
    if (seg === "..") parts.pop();
    else if (seg && seg !== ".") parts.push(seg);
  }
  return "/" + parts.join("/");
};

const invalidArgs = (message: string) => Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_TYPE" });
/** Node's validateString / validateObject message for `value`. */
const received = (v: unknown) =>
  v == null ? ` Received ${v}` : typeof v === "function" ? ` Received function ${v.name || "<anonymous>"}` : typeof v === "object" ? " Received an instance of " + (v.constructor?.name ?? "Object") : ` Received type ${typeof v} (${typeof v === "string" ? `'${v}'` : String(v)})`;
const mustBe = (name: string, type: string, v: unknown) => invalidArgs(`The "${name}" argument must be of type ${type}.${received(v)}`);
const IMPORT_KINDS = ["entry-point-run", "entry-point-build", "import-statement", "require-call", "dynamic-import", "require-resolve", "import-rule", "url-token", "internal", "html-manifest"];

/**
 * Bun 1.5's `build.resolve(path, options)` (async, so a bad argument rejects): its arguments are checked as Bun's are; resolving runs inside Bun's
 * bundler (the other plugins' onResolve, then its resolver), which the wasm bundler doesn't offer plugins yet.
 */
async function buildResolve(path?: unknown, options: unknown = {}): Promise<never> {
  if (typeof path !== "string") throw mustBe("path", "string", path);
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw mustBe("options", "object", options);
  const { importer = "", namespace = "", resolveDir = "", kind, with: attributes = {} } = options as Record<string, unknown>;
  for (const [name, v] of [["importer", importer], ["namespace", namespace], ["resolveDir", resolveDir]] as const)
    if (typeof v !== "string") throw mustBe(`options.${name}`, "string", v);
  if (attributes === null || typeof attributes !== "object" || Array.isArray(attributes)) throw mustBe("options.with", "object", attributes);
  if (!IMPORT_KINDS.includes((kind === "entry-point" ? "entry-point-build" : kind) as string))
    throw Object.assign(new TypeError(`The property 'options.kind' must be a kind of import, such as "import-statement". Received ${typeof kind === "string" ? `'${kind}'` : String(kind)}`), { code: "ERR_INVALID_ARG_VALUE" });
  throw new TypeError("build.resolve() is not supported in the browser yet: the bundler doesn't let plugins call its resolver");
}

/**
 * What a hook returned in `errors` / `warnings`, as bundler_plugin.bind.ts reads it: a string is the text, an object has
 * `text` (or `message`), `location` and `notes`; anything else is an empty message.
 */
type Location = { file?: string; namespace?: string; line?: number; column?: number; length?: number; lineText?: string };
export type PluginMessage = { error: boolean; text: string; location?: Location; notes?: { text: string; location?: Location }[] };
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : undefined);
const locationOf = (l: unknown): Location | undefined =>
  isObject(l) ? { file: str(l.file), namespace: str(l.namespace), line: num(l.line), column: num(l.column), length: num(l.length), lineText: str(l.lineText) } : undefined;
const noteOf = (n: unknown) => (isObject(n) ? { text: str(n.text) ?? str(n.message) ?? "", location: locationOf(n.location) } : { text: "" });
const messageOf = (error: boolean, m: unknown): PluginMessage =>
  typeof m === "string"
    ? { error, text: m }
    : isObject(m)
      ? { error, text: str(m.text) ?? str(m.message) ?? "", location: locationOf(m.location), notes: Array.isArray(m.notes) ? m.notes.map(noteOf) : undefined }
      : { error, text: "" };
/** Adds a result's `errors` and `warnings` to `into`; whether it had errors. */
function collect(result: Record<string, unknown>, into: PluginMessage[]) {
  const { errors, warnings } = result;
  if (Array.isArray(warnings)) for (const w of warnings) into.push(messageOf(false, w));
  if (Array.isArray(errors)) for (const e of errors) into.push(messageOf(true, e));
  return Array.isArray(errors) && errors.length > 0;
}

/** The answer bytes (layout: plugins.rs): a status, then a JSON header and (an onLoad's) contents. */
const answer = (status: 0 | 1, header: object, contents?: Uint8Array) => {
  const h = enc.encode(JSON.stringify(header));
  const out = new Uint8Array(5 + h.length + (contents?.length ?? 0));
  out[0] = status;
  new DataView(out.buffer).setUint32(1, h.length, true);
  out.set(h, 5);
  if (contents) out.set(contents, 5 + h.length);
  return out;
};
const noMatch = answer(0, {});
const failed = (e: unknown) => {
  let text: string;
  try {
    text = e instanceof Error ? e.message : String(e);
  } catch {
    text = "A bundler plugin threw a value that could not be converted to a string";
  }
  const m = enc.encode(text);
  const out = new Uint8Array(1 + m.length);
  out[0] = 2;
  out.set(m, 1);
  return out;
};

/** A request for an onResolve chain (plugins.rs `JSBundlerPlugin__wasmMatchOnResolve`). */
type ResolveRequest = { namespace: string; path: string; importer: string; resolveDir: string; kind: string; with: Record<string, string>; pluginData: number | null };
/** A request for an onLoad chain (plugins.rs `JSBundlerPlugin__wasmMatchOnLoad`). `with`: null when not for an import. */
type LoadRequest = { namespace: string; path: string; loader: number; side: string; suffix: string; with: Record<string, string> | null; hidesType: boolean; pluginData: number | null };

export class BuildPlugins {
  onResolve: ResolveHook[] = [];
  onLoad = new Map<string, Hook[]>();
  onEnd: ((result: unknown) => unknown)[] = [];
  onDispose: (() => unknown)[] = [];
  /** `pluginData` values, by the index the bundler carries (`bun_resolver::PluginData`). */
  private data: unknown[] = [];
  /** `dataForOnLoad`: what an onResolve returned for a module, by `namespace:path suffix with`. */
  private dataForOnLoad = new Map<string, unknown>();
  /** What the `onStart` callbacks returned in `errors` / `warnings`. */
  private startMessages: PluginMessage[] = [];

  /**
   * Runs each plugin's `setup` with `config` (the object passed to `Bun.build`, which setup may change), in order,
   * awaiting async ones, then the `onStart` callbacks' promises. Validation errors as Bun's `Config::from_js`. An onStart
   * `errors` fails the build (`toLogs` makes them BuildMessages); its `warnings` are printed.
   */
  static async setup(plugins: unknown, config: Record<string, unknown>, toLogs?: (m: PluginMessage[]) => unknown[]): Promise<BuildPlugins | undefined> {
    if (!Array.isArray(plugins) || plugins.length === 0) return undefined;
    const self = new BuildPlugins();
    let promises: Promise<unknown>[] | undefined;
    for (const plugin of plugins as unknown[]) {
      if (!isObject(plugin) || typeof plugin === "function") throw invalidArgs("Expected plugin to be an object");
      if (typeof plugin.name !== "string") throw invalidArgs("Expected plugin to have a name");
      if (plugin.name === "") throw invalidArgs("Expected plugin to have a non-empty name");
      if (typeof plugin.setup !== "function") throw invalidArgs("Expected plugin to have a setup() function");
      promises = await self.runSetup(plugin.setup as Callback, config, promises);
    }
    if (promises?.length) await Promise.all(promises);
    if (self.startMessages.length && toLogs) {
      const logs = toLogs(self.startMessages);
      if (self.startMessages.some((m) => m.error)) throw new AggregateError(logs, "Bundle failed");
      for (const w of logs) console.warn(w);
    }
    return self;
  }

  /** `runSetupFunction`: the builder `setup` gets; its hooks join the maps once setup returns (or settles). */
  private runSetup(setup: Callback, config: Record<string, unknown>, promises: Promise<unknown>[] | undefined) {
    const self = this;
    const onLoadPlugins = new Map<string, Hook[]>();
    const onResolvePlugins: ResolveHook[] = [];
    const validate = (hook: string, filterObject: unknown, callback: unknown) => {
      if (!filterObject || !isObject(filterObject)) throw new TypeError('Expected an object with "filter" RegExp');
      if (!callback || typeof callback !== "function") throw new TypeError(`${hook}() expects a callback function as its second argument`);
      const { filter, namespace } = filterObject as { filter?: unknown; namespace?: unknown };
      if (!filter) throw new TypeError('Expected an object with "filter" RegExp');
      if (!(filter instanceof RegExp)) throw new TypeError("filter must be a RegExp");
      if (!namespace) return { filter, namespace: undefined };
      if (typeof namespace !== "string") throw new TypeError("namespace must be a string");
      if (!/^([/@a-zA-Z0-9_\\-]+)$/.test(namespace)) throw new TypeError('namespace can only contain letters, digits, "/", "@", "_" and "-"');
      return { filter, namespace };
    };
    const addStartMessages = (r: unknown) => void (isObject(r) && collect(r, self.startMessages));
    const minify = config.minify as boolean | { identifiers?: boolean; whitespace?: boolean; syntax?: boolean } | undefined;
    const builder = {
      config,
      onDispose(this: unknown, callback: unknown) {
        if (typeof callback !== "function") throw mustBe("callback", "function", callback);
        self.onDispose.push(callback as () => unknown);
        return this;
      },
      onEnd(this: unknown, callback: unknown) {
        if (typeof callback !== "function") throw mustBe("callback", "function", callback);
        self.onEnd.push(callback as (r: unknown) => unknown);
        return this;
      },
      onLoad(this: unknown, filterObject: unknown, callback: unknown) {
        const { filter, namespace = "file" } = validate("onLoad", filterObject, callback);
        const list = onLoadPlugins.get(namespace);
        if (list) list.push([filter, callback as Hook[1]]);
        else onLoadPlugins.set(namespace, [[filter, callback as Hook[1]]]);
        return this;
      },
      onResolve(this: unknown, filterObject: unknown, callback: unknown) {
        const { filter, namespace } = validate("onResolve", filterObject, callback);
        onResolvePlugins.push([filter, callback as Hook[1], namespace]);
        return this;
      },
      onBeforeParse() {
        throw new TypeError("onBeforeParse `napiModule` must be a Napi module which exports the `BUN_PLUGIN_NAME` symbol.");
      },
      onStart(this: unknown, callback: unknown) {
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        const ret = (callback as () => unknown)();
        if (isPromise(ret)) {
          const pending = ret.then(addStartMessages);
          pending.catch(() => {});
          (promises ??= []).push(pending);
        } else addStartMessages(ret);
        return this;
      },
      resolve: buildResolve,
      module: () => {
        throw new TypeError("module() is not supported in Bun.build() yet. Only via Bun.plugin() at runtime");
      },
      addPreload: () => {
        throw new TypeError("addPreload() is not supported in Bun.build() yet.");
      },
      initialOptions: {
        ...config,
        bundle: true,
        entryPoints: config.entrypoints ?? config.entryPoints ?? [],
        minify: typeof minify === "boolean" ? minify : false,
        minifyIdentifiers: minify === true || (minify as { identifiers?: boolean } | undefined)?.identifiers,
        minifyWhitespace: minify === true || (minify as { whitespace?: boolean } | undefined)?.whitespace,
        minifySyntax: minify === true || (minify as { syntax?: boolean } | undefined)?.syntax,
        outbase: config.root,
        platform: config.target === "bun" ? "node" : config.target,
      },
      esbuild: {},
    };
    const done = () => {
      for (const [ns, hooks] of onLoadPlugins) this.onLoad.set(ns, [...(this.onLoad.get(ns) ?? []), ...hooks]);
      this.onResolve.push(...onResolvePlugins);
      return promises;
    };
    const result = (setup as (b: typeof builder) => unknown)(builder);
    return isPromise(result) ? result.then(done) : done();
  }

  /** Bun's `anyMatches`: is there a filter for `path` in `namespace` (empty: "file"; for onResolve, the importer's)? */
  matches(onLoad: boolean, namespace: string, path: string) {
    namespace ||= "file";
    const hooks = onLoad ? (this.onLoad.get(namespace) ?? []) : this.onResolve.filter(([, , ns]) => ns === undefined || ns === namespace);
    for (const [filter] of hooks) {
      if (filter.global || filter.sticky) filter.lastIndex = 0;
      if (filter.test(path)) return true;
    }
    return false;
  }

  private store(value: unknown) {
    this.data.push(value);
    return this.data.length - 1;
  }

  /**
   * Calls the matching hooks in order until one answers: `answer` turns a result into the answer, or undefined to go
   * on. `messages` collects what results return in `errors` / `warnings`; an error ends the chain without an answer.
   */
  private chain(hooks: Hook[], path: string, args: object, messages: PluginMessage[], answer: (result: Record<string, unknown>) => Uint8Array | undefined): MaybePromise<Uint8Array | undefined> {
    const step = (i: number): MaybePromise<Uint8Array | undefined> => {
      for (; i < hooks.length; i++) {
        const [filter, callback] = hooks[i];
        if (filter.global || filter.sticky) filter.lastIndex = 0;
        if (!filter.test(path)) continue;
        const result = callback(args);
        let stop = false;
        const next = (r: unknown) => {
          if (!r || !isObject(r)) return undefined;
          if (("errors" in r || "warnings" in r) && collect(r, messages)) return (stop = true), undefined;
          return answer(r);
        };
        if (isPromise(result)) {
          const rest = i + 1;
          return result.then((r) => next(r) ?? (stop ? undefined : step(rest)));
        }
        const a = next(result);
        if (a || stop) return a;
      }
      return undefined;
    };
    return step(0);
  }

  /** `runOnResolvePlugins`; the answer as plugins.rs reads it. */
  resolve(request: ResolveRequest): MaybePromise<Uint8Array> {
    const { path: specifier, namespace, importer, kind } = request;
    const hooks = this.onResolve.filter(([, , ns]) => ns === undefined || ns === namespace).map(([f, c]) => [f, c] as Hook);
    if (!hooks.length) return noMatch;
    const messages: PluginMessage[] = [];
    const args = {
      path: specifier,
      importer,
      namespace,
      resolveDir: request.resolveDir || dirname(importer),
      kind,
      with: { ...request.with },
      pluginData: request.pluginData === null ? undefined : this.data[request.pluginData],
    };
    const result = this.chain(hooks, specifier, args, messages, (result) => {
      let { path, namespace: userNamespace, external, suffix = "", pluginData } = result as { path?: unknown; namespace?: unknown; external?: unknown; suffix?: unknown; pluginData?: unknown };
      if (path !== undefined && typeof path !== "string") throw new TypeError("onResolve plugins 'path' field must be a string if provided");
      if (userNamespace !== undefined && typeof userNamespace !== "string")
        throw new TypeError("onResolve plugins 'namespace' field must be a string if provided");
      suffix ??= "";
      if (typeof suffix !== "string" || (suffix && suffix[0] !== "?" && suffix[0] !== "#"))
        throw new TypeError('onResolve plugin "suffix" must be a string that starts with "?" or "#"');
      // A filter for package names, like /^[^.]/, also matches the entry point "index.js".
      if (external === true && !("path" in result) && kind !== "entry-point-build") path = specifier;
      if (!path || typeof path !== "string") {
        const unused = userNamespace ? "namespace" : suffix ? "suffix" : pluginData !== undefined ? "pluginData" : undefined;
        if (unused && !importer.includes("node_modules")) messages.push({ error: false, text: `Returning "${unused}" doesn't do anything when "path" is empty` });
        return undefined;
      }
      if (typeof external !== "boolean" && external !== undefined && external !== null)
        throw new TypeError('onResolve plugins "external" field must be boolean or unspecified');
      // resolve() gives this URL for a disabled file, and a callback may pass on only the path.
      userNamespace ||= external ? "" : path === "data:text/javascript;disabled," ? "dataurl" : "file";
      if (!external && userNamespace === "file" && (path[0] !== "/" || /[\\/]\.\.(?:[\\/]|$)/.test(path)))
        throw new TypeError('onResolve plugin "path" must be absolute when the namespace is "file"');
      if (!external && userNamespace === "dataurl" && !path.startsWith("data:"))
        throw new TypeError('onResolve plugin "path" must start with "data:" when the namespace is "dataurl"');
      let index: number | undefined;
      if (!external) {
        if (userNamespace !== "file" && userNamespace !== "dataurl" && !this.onLoad.has(userNamespace as string))
          throw new TypeError(`onResolve() returned the namespace "${userNamespace}", but no onLoad() callback handles that namespace`);
        if (pluginData !== undefined) {
          index = this.store(pluginData);
          this.dataForOnLoad.set(`${userNamespace}:${path}${suffix}${JSON.stringify(request.with)}`, pluginData);
        }
      }
      return answer(1, { path, namespace: userNamespace, suffix, external: !!external, sideEffects: result.sideEffects !== false, pluginData: index, messages });
    });
    const settle = (a: Uint8Array | undefined) => a ?? answer(0, { messages });
    return isPromise(result) ? result.then(settle) : settle(result);
  }

  /** `runOnLoadPlugins`; the answer as plugins.rs reads it. */
  load(request: LoadRequest): MaybePromise<Uint8Array> {
    const { path, namespace, suffix } = request;
    const hooks = this.onLoad.get(namespace);
    if (!hooks) return noMatch;
    const defaultLoader = LOADERS[request.loader];
    const defer = () => {
      throw new TypeError("onLoad's defer() is not supported in the browser: the bundler runs one plugin request at a time");
    };
    const attributes = request.with ?? {};
    const moduleKey = `${namespace}:${path}${suffix}`;
    let dataOfImport: unknown;
    if (request.with && request.pluginData !== null) {
      dataOfImport = this.data[request.pluginData];
      this.data[request.pluginData] = undefined;
    }
    const pluginData = dataOfImport !== undefined ? dataOfImport : this.dataForOnLoad.get(moduleKey + JSON.stringify(attributes));
    const messages: PluginMessage[] = [];
    let readsAttributes = false;
    const args = Object.defineProperty({ path, namespace, loader: defaultLoader, defer, side: request.side, suffix, pluginData }, "with", {
      configurable: true,
      // Not enumerable: a callback that copies or logs its argument does not depend on the attributes.
      get: () => {
        readsAttributes = true;
        const visible = { ...attributes };
        if (request.hidesType) delete visible.type;
        return visible;
      },
      set(this: object, value: unknown) {
        Object.defineProperty(this, "with", { value, writable: true, enumerable: true });
      },
    });
    const result = this.chain(hooks, path, args, messages, (result) => {
      let { contents, loader = defaultLoader, resolveDir } = result as { contents?: unknown; loader?: unknown; resolveDir?: unknown };
      if (("errors" in result || "warnings" in result) && contents === undefined && loader !== "object") return undefined;
      if (loader === "object") {
        if (!("exports" in result)) throw new TypeError('onLoad plugin returning loader: "object" must have "exports" property');
        try {
          contents = JSON.stringify(result.exports);
          loader = "json";
        } catch (e) {
          throw new TypeError("When using Bun.build, onLoad plugin must return a JSON-serializable object: " + e);
        }
      }
      if (typeof contents !== "string" && !(ArrayBuffer.isView(contents) && !(contents instanceof DataView)))
        throw new TypeError('onLoad plugins must return an object with "contents" as a string or Uint8Array');
      if (typeof loader !== "string") throw new TypeError('onLoad plugins must return an object with "loader" as a string');
      const id = LOADERS.indexOf(loader);
      if (id < 0) throw new TypeError(`onLoad() returned the loader "${loader}", which is not supported`);
      if (resolveDir !== undefined && resolveDir !== null && typeof resolveDir !== "string")
        throw new TypeError('onLoad plugins must return an object with "resolveDir" as a string');
      if (resolveDir?.includes("\0")) throw new TypeError('onLoad plugins must return a "resolveDir" without null bytes');
      const bytes =
        typeof contents === "string" ? enc.encode(contents) : new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength);
      const index = result.pluginData !== undefined ? this.store(result.pluginData) : undefined;
      return answer(1, { loader: id, resolveDir: resolveDir ? resolvePath(resolveDir) : "", pluginData: index, readsAttributes, messages }, bytes);
    });
    const settle = (a: Uint8Array | undefined) => a ?? answer(0, { readsAttributes, messages });
    return isPromise(result) ? result.then(settle) : settle(result);
  }

  /**
   * The `bun_plugin` imports for one bundle over `memory`. With JSPI, `resolve` and `load` suspend the bundler while
   * an async hook runs (the caller must call `bundle_c` through `WebAssembly.promising`); without it an async hook
   * fails its request.
   */
  imports(memory: () => WebAssembly.Memory): WebAssembly.ModuleImports {
    let pending: Uint8Array = noMatch;
    const text = (p: bigint, n: bigint) => dec.decode(new Uint8Array(memory().buffer, Number(p), Number(n)));
    const settle = (run: () => MaybePromise<Uint8Array>): MaybePromise<bigint> => {
      const done = (a: Uint8Array) => {
        pending = a;
        return BigInt(a.length);
      };
      let a: MaybePromise<Uint8Array>;
      try {
        a = run();
      } catch (e) {
        return done(failed(e));
      }
      if (!isPromise(a)) return done(a);
      if (!jspi) {
        a.catch(() => {});
        return done(failed(new TypeError("Async bundler plugin hooks need WebAssembly JSPI (Chrome 137+): this browser can only run hooks that return synchronously")));
      }
      return a.then(done, (e) => done(failed(e)));
    };
    const suspending = (f: (...a: never[]) => unknown) =>
      jspi ? new (WebAssembly as unknown as { Suspending: new (f: unknown) => unknown }).Suspending(f) : f;
    return {
      any_matches: (onLoad: number, np: bigint, nl: bigint, pp: bigint, pl: bigint) => (this.matches(onLoad !== 0, text(np, nl), text(pp, pl)) ? 1 : 0),
      resolve: suspending((p: bigint, n: bigint) => settle(() => this.resolve(JSON.parse(text(p, n))))) as WebAssembly.ImportValue,
      load: suspending((p: bigint, n: bigint) => settle(() => this.load(JSON.parse(text(p, n))))) as WebAssembly.ImportValue,
      take: (dst: bigint) => void new Uint8Array(memory().buffer, Number(dst), pending.length).set(pending),
    };
  }

  /**
   * `runOnEndCallbacks`: each sees the result; what they return in `errors` / `warnings` joins `result.logs` (made by
   * `toLogs`), and an error fails the build (`hasNewErrors`). A throw or rejection becomes the build's rejection. Then
   * the `onDispose` callbacks, each once the onEnd callbacks have settled.
   */
  async end(result: { success: boolean; logs: unknown[]; outputs?: unknown[] }, toLogs: (m: PluginMessage[]) => unknown[] = () => []): Promise<{ newErrors: boolean }> {
    const promises: Promise<unknown>[] = [];
    let newErrors = false;
    const add = (r: unknown) => {
      if (!isObject(r)) return;
      const messages: PluginMessage[] = [];
      if (collect(r, messages)) (newErrors = true), (result.success = false);
      result.logs.push(...toLogs(messages));
    };
    for (const callback of this.onEnd) {
      try {
        const r = callback(result);
        if (isPromise(r)) promises.push(r.then(add));
        else add(r);
      } catch (e) {
        promises.push(Promise.reject(e));
      }
    }
    this.dispose(promises);
    if (promises.length) await Promise.all(promises);
    return { newErrors };
  }

  /** The `onDispose` callbacks, once `running` settle (for a build that never started: the onStart promises). */
  dispose(running: Promise<unknown>[] = []) {
    for (const callback of this.onDispose) void Promise.allSettled(running).then(() => setTimeout(() => callback(), 0));
  }
}
