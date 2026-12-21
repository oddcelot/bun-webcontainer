// Bun.build plugins, as one project both native Bun and the playground run (scripts/build-plugins.ts compares what
// they print): onResolve / onLoad (virtual modules, aliasing, externals, namespaces, custom loaders, async hooks),
// onStart, onEnd, build.config, setup validation and the errors hooks throw; and the outputs of builds with CSS and
// assets, in memory and into an outdir (BuildArtifact's path, kind, loader, hash, type).
import type { BunPlugin } from "bun";

const root = import.meta.dir;
const src = `${root === "/" ? "" : root}/src`;
/** Paths under the project as `./…`, so native Bun (a temp folder) and the playground print the same. */
const prefix = new RegExp(`(^|[\\s"'(])${(root === "/" ? "/(?=[^/*\\s\"'])" : root.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&") + "/")}`, "g");
const rel = (v: unknown): unknown =>
  typeof v === "string"
    ? v.replace(prefix, "$1./")
    : Array.isArray(v)
      ? v.map(rel)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rel(x)]))
        : v;
const show = (v: unknown) => JSON.stringify(rel(v));
const log = (label: string, ...v: unknown[]) => console.log(`${label}: ${v.map((x) => (typeof x === "string" ? (rel(x) as string) : show(x))).join(" ")}`);

const outputs = async (r: Bun.BuildOutput) => Promise.all(r.outputs.map(async (o) => ({ path: o.path, kind: o.kind, loader: o.loader, text: await o.text() })));
const errorInfo = (e: unknown) => {
  const err = e as { name?: string; message?: string; errors?: { name?: string; message?: string; level?: string; position?: { file?: string; line?: number; column?: number } | null }[] };
  return {
    name: err?.name,
    message: err?.message,
    errors: err?.errors?.map((x) => ({ name: x.name, message: x.message, level: x.level, file: x.position?.file, line: x.position?.line })),
  };
};

/** Runs one build and prints its outputs (or how it failed). */
async function run(label: string, entry: string, plugins: BunPlugin[], extra: Partial<Bun.BuildConfig> = {}) {
  try {
    const r = await Bun.build({ entrypoints: [`${src}/${entry}`], plugins, ...extra });
    log(`${label}.success`, r.success);
    for (const o of await outputs(r)) {
      log(`${label}.output`, { path: o.path, kind: o.kind, loader: o.loader });
      for (const line of o.text.split("\n")) if (line.trim()) log(`${label}.text`, line);
    }
    for (const l of r.logs) log(`${label}.log`, { level: l.level, message: l.message });
  } catch (e) {
    log(`${label}.threw`, errorInfo(e));
  }
}

console.log("__start__");

// Virtual modules, aliasing, a plugin text loader, a yaml loader, all with the args the hooks get.
const seen: unknown[] = [];
await run("main", "entry.ts", [
  {
    name: "virtual",
    setup(build) {
      build.onResolve({ filter: /^virtual:/ }, (args) => {
        seen.push(["resolve virtual", args]);
        return { path: args.path.slice("virtual:".length), namespace: "virtual" };
      });
      build.onLoad({ filter: /.*/, namespace: "virtual" }, (args) => {
        seen.push(["load virtual", args.path, args.namespace, args.loader, args.side]);
        return { contents: `export default ${JSON.stringify("hi from " + args.path)};`, loader: "js" };
      });
    },
  },
  {
    name: "alias",
    setup(build) {
      build.onResolve({ filter: /^@alias\// }, async (args) => {
        await Bun.sleep(1);
        seen.push(["resolve alias", args.path, args.importer, args.kind, args.namespace, args.resolveDir]);
        return { path: `${src}/${args.path.slice("@alias/".length)}.ts` };
      });
    },
  },
  {
    name: "loaders",
    setup(build) {
      build.onLoad({ filter: /\.txt$/ }, async (args) => {
        seen.push(["load txt", args.path, args.namespace, args.loader]);
        const text = await Bun.file(args.path).text();
        return { contents: `export default ${JSON.stringify(text.trim().toUpperCase())};`, loader: "js" };
      });
      build.onLoad({ filter: /\.yaml$/ }, async (args) => ({ contents: await Bun.file(args.path).text(), loader: "yaml" }));
    },
  },
]);
// Sorted: native Bun runs the hooks in parallel, the playground one at a time.
for (const s of seen.map((x) => show(x)).sort()) console.log(`main.seen: ${s}`);

// Entry point hooks: the args an entry point's onResolve gets, and a filter that also matches the entry.
const entryArgs: unknown[] = [];
await run("entry", "plain.ts", [
  {
    name: "entry",
    setup(build) {
      build.onResolve({ filter: /plain/ }, (args) => {
        entryArgs.push(args);
        return undefined;
      });
      build.onLoad({ filter: /plain\.ts$/ }, (args) => {
        entryArgs.push(["load", args.path, args.loader, args.side]);
        return undefined;
      });
    },
  },
]);
for (const a of entryArgs) log("entry.args", a);

// Externals: marked by a plugin, kept as imports.
await run("external", "external.ts", [
  { name: "ext", setup: (b) => void b.onResolve({ filter: /^ext-/ }, (args) => ({ path: args.path, external: true })) },
]);

// Namespaces: a namespace's onLoad, `loader: "object"`, Uint8Array contents.
await run("object", "ns.ts", [
  {
    name: "data",
    setup(build) {
      build.onResolve({ filter: /^data:thing$/ }, () => ({ path: "thing", namespace: "data" }));
      build.onLoad({ filter: /.*/, namespace: "data" }, () => ({ exports: { a: 1, b: [true, null] }, loader: "object" }));
    },
  },
]);
await run("bytes", "ns.ts", [
  {
    name: "bytes",
    setup(build) {
      build.onResolve({ filter: /^data:thing$/ }, () => ({ path: "thing", namespace: "bytes" }));
      build.onLoad({ filter: /.*/, namespace: "bytes" }, () => ({ contents: new TextEncoder().encode("export default 'from bytes'"), loader: "ts" }));
    },
  },
]);

// onLoad replacing files on disk; the first hook that answers wins, a hook returning nothing passes.
await run("replace", "replace.ts", [
  { name: "skip", setup: (b) => void b.onLoad({ filter: /replaced\.ts$/ }, () => undefined) },
  {
    name: "replace",
    setup(build) {
      build.onLoad({ filter: /replaced\.ts$/ }, () => ({ contents: "export const original = 'replaced';" }));
      build.onLoad({ filter: /replaced\.ts$/ }, () => ({ contents: "export const original = 'never';" }));
    },
  },
]);

// target: bun / node / browser: the side onLoad reports.
for (const target of ["browser", "bun", "node"] as const) {
  const sides: unknown[] = [];
  await run(`target-${target}`, "plain.ts", [{ name: "side", setup: (b) => void b.onLoad({ filter: /plain\.ts$/ }, (a) => (sides.push(a.side), undefined)) }], { target });
  log(`target-${target}.side`, sides);
}

// Errors thrown in hooks, sync and async, and invalid answers.
const throwing = (label: string, hook: "resolve" | "load", fn: (args: { path: string }) => unknown, extra?: Partial<Bun.BuildConfig>) =>
  run(label, "replace.ts", [
    {
      name: label,
      setup(build) {
        if (hook === "resolve") build.onResolve({ filter: /replaced/ }, fn as never);
        else build.onLoad({ filter: /replaced\.ts$/ }, fn as never);
      },
    },
  ], extra);
await throwing("resolve-throws", "resolve", () => {
  throw new Error("resolve boom");
});
await throwing("load-rejects", "load", async () => {
  await Bun.sleep(1);
  throw new TypeError("load boom");
});
await throwing("load-throws-string", "load", () => {
  throw "a string";
});
await throwing("throw-false", "load", () => {
  throw new Error("quiet");
}, { throw: false });
await throwing("relative-path", "resolve", () => ({ path: "relative.ts" }));
await throwing("bad-path", "resolve", () => ({ path: 42 }));
await throwing("bad-external", "resolve", () => ({ path: "/x", external: "yes" }));
await throwing("no-onload-ns", "resolve", () => ({ path: "x", namespace: "nowhere" }));
await throwing("bad-loader", "load", () => ({ contents: "x", loader: "nope" }));
await throwing("bad-contents", "load", () => ({ contents: 42 }));
await throwing("object-no-exports", "load", () => ({ loader: "object" }));

// `.defer()`: native Bun waits for the other modules; the playground runs one request at a time and refuses it.
try {
  const r = await Bun.build({
    entrypoints: [`${src}/replace.ts`],
    plugins: [
      {
        name: "defer",
        setup: (b) =>
          void b.onLoad({ filter: /replaced\.ts$/ }, async (args) => {
            await args.defer();
            return { contents: "export const original = 'after defer';" };
          }),
      },
    ],
  });
  log("defer", r.success, (await r.outputs[0].text()).includes("after defer"));
} catch (e) {
  log("defer", (e as AggregateError).errors?.[0]?.message ?? String(e));
}

// onStart (sync and async, awaited before the build), async setup, onEnd seeing the result and failures.
const order: string[] = [];
await run("lifecycle", "plain.ts", [
  {
    name: "one",
    async setup(build) {
      order.push("setup one");
      await Bun.sleep(1);
      build.onStart(() => void order.push("start one"));
      build.onStart(async () => {
        await Bun.sleep(5);
        order.push("start one async done");
      });
      build.onEnd((r) => void order.push(`end one ${r.success} ${r.outputs.length} ${r.outputs.map((o) => o.kind).join(",")}`));
      order.push("setup one done");
    },
  },
  {
    name: "two",
    setup(build) {
      order.push("setup two");
      build.onEnd(async (r) => {
        await Bun.sleep(1);
        order.push(`end two ${r.logs.length}`);
      });
    },
  },
]);
log("lifecycle.order", order);
order.length = 0;
await throwing("end-on-failure", "resolve", () => {
  throw new Error("fails");
});
await run("end-sees-failure", "replace.ts", [
  {
    name: "f",
    setup(build) {
      build.onResolve({ filter: /replaced/ }, () => ({ path: `${src}/missing.ts` }));
      build.onEnd((r) => void order.push(`end ${r.success} ${r.outputs.length} ${r.logs.length}`));
    },
  },
]);
log("end-sees-failure.order", order);
await run("end-throws", "plain.ts", [{ name: "f", setup: (b) => void b.onEnd(() => Promise.reject(new Error("onEnd boom"))) }]);
await run("end-throws-sync", "plain.ts", [
  {
    name: "f",
    setup: (b) =>
      void b.onEnd(() => {
        throw new Error("onEnd sync boom");
      }),
  },
]);

// build.config, initialOptions, and a setup that changes the config the build then reads.
await run("config", "plain.ts", [
  {
    name: "config",
    setup(build) {
      const c = build.config as Bun.BuildConfig & { define?: Record<string, string> };
      log("config.seen", { entrypoints: c.entrypoints, target: c.target, minify: c.minify, same: c === (build as unknown as { config: unknown }).config });
      const io = (build as unknown as { initialOptions: Record<string, unknown> }).initialOptions;
      log("config.initialOptions", { bundle: io.bundle, entryPoints: io.entryPoints, minify: io.minify, minifyWhitespace: io.minifyWhitespace, platform: io.platform });
      c.minify = true;
    },
  },
], { target: "bun", minify: false });

// Setup validation and the builder's unsupported parts.
const invalid = async (label: string, plugins: unknown[]) => {
  try {
    await Bun.build({ entrypoints: [`${src}/plain.ts`], plugins: plugins as BunPlugin[] });
    log(label, "built");
  } catch (e) {
    const err = e as { name?: string; message?: string; code?: string };
    log(label, { name: err.name, message: err.message, code: err.code });
  }
};
await invalid("invalid-not-object", [42]);
await invalid("invalid-no-name", [{ setup() {} }]);
await invalid("invalid-empty-name", [{ name: "", setup() {} }]);
await invalid("invalid-no-setup", [{ name: "x" }]);
await invalid("invalid-filter", [{ name: "x", setup: (b: Bun.PluginBuilder) => b.onLoad({ filter: "x" as never }, () => undefined) }]);
await invalid("invalid-namespace", [{ name: "x", setup: (b: Bun.PluginBuilder) => b.onLoad({ filter: /x/, namespace: "a b" }, () => undefined) }]);
await invalid("setup-throws", [
  {
    name: "x",
    setup() {
      throw new Error("setup boom");
    },
  },
]);
await invalid("setup-rejects", [
  {
    name: "x",
    async setup() {
      throw new Error("async setup boom");
    },
  },
]);
await invalid("build-resolve", [{ name: "x", setup: (b: Bun.PluginBuilder & { resolve: () => void }) => b.resolve() }]);
await invalid("build-module", [{ name: "x", setup: (b: Bun.PluginBuilder) => b.module("x", () => ({ exports: {}, loader: "object" })) }]);

// Outputs beyond one JS file: CSS imported from JS (bundled into a CSS asset), assets, chunks, sourcemaps, without
// and with outdir. BuildArtifact.loader is the entry point's loader on every output but assets and sourcemaps.
async function artifacts(label: string, entry: string, extra: Partial<Bun.BuildConfig> = {}, sorted = false) {
  try {
    const r = await Bun.build({ entrypoints: [`${src}/css/${entry}`], ...extra });
    log(`${label}.success`, r.success, r.outputs.length);
    for (const o of sorted ? r.outputs.toSorted((a, b) => a.path.localeCompare(b.path)) : r.outputs) {
      log(`${label}.output`, { path: o.path, kind: o.kind, loader: o.loader, hash: o.hash, type: o.type, size: o.size, sourcemap: !!o.sourcemap });
      // The JS outputs' text is the bundler's (compared by crates/bundle-wasm/test.ts); CSS and assets are short.
      // (Printed as is: `rel` would take the playground's root, "/", in `/* … */` for a path.)
      if (!/\.(js|map)$/.test(o.path)) for (const line of (await o.text()).split("\n")) if (line.trim()) console.log(`${label}.text: ${line}`);
    }
    if (extra.outdir) for (const o of r.outputs) log(`${label}.written`, rel(o.path), (await Bun.file(o.path).text()) === (await o.text()));
    // With outdir a map's sources are relative to it (`../src/css/styled.ts`).
    if (extra.outdir) for (const o of r.outputs) if (o.path.endsWith(".map")) log(`${label}.sources`, JSON.parse(await o.text()).sources);
  } catch (e) {
    log(`${label}.threw`, errorInfo(e));
  }
}
await artifacts("css-mem", "styled.ts");
await artifacts("css-outdir", "styled.ts", { outdir: `${root === "/" ? "" : root}/out` });
// Sorted: where native puts the CSS chunks among the outputs changes with the folder the project is in.
await artifacts("css-split", "styled.ts", { splitting: true }, true);
await artifacts("css-sourcemap", "styled.ts", { sourcemap: "linked" });
await artifacts("css-sourcemap-external", "styled.ts", { sourcemap: "external" });
await artifacts("css-sourcemap-outdir", "styled.ts", { sourcemap: "linked", outdir: `${root === "/" ? "" : root}/out/maps` });
await artifacts("css-js-entry", "plain.js");
await artifacts("css-entry", "styled.css");
// (Not `[hash]` in an entry's name: native's then depends on the folder the project is in.)
await artifacts("css-naming", "styled.ts", { naming: { entry: "[dir]/[name]-out.[ext]", asset: "assets/[name].[ext]" } });
await artifacts("css-two-entries", "plain.js", { entrypoints: [`${src}/css/plain.js`, `${src}/css/lazy.ts`] });
await artifacts("css-minify", "styled.ts", { minify: true });

// Bun 1.5's plugin API: pluginData (onResolve → onLoad → the onResolve of its imports), a resolveDir from onLoad,
// onResolve without a namespace for imports from any namespace, suffix, `with`, the newer loaders, errors and warnings
// that hooks return, and onDispose.
const v15: unknown[] = [];
const v15src = `${src}/v15`;
await run("v15", "v15/entry.ts", [
  {
    name: "v15",
    setup(build) {
      build.onResolve({ filter: /^virt$/ }, (a) => {
        v15.push(["resolve virt", a.namespace, a.kind, a.with, a.pluginData]);
        return { path: "virt", namespace: "v", pluginData: { from: "resolve" } };
      });
      build.onLoad({ filter: /.*/, namespace: "v" }, (a) => {
        v15.push(["load virt", a.path, a.namespace, a.pluginData, a.suffix]);
        return {
          contents: 'export * from "./rel"; export const v = 1;',
          loader: "ts",
          resolveDir: v15src,
          pluginData: { from: "load" },
          warnings: ["load warning", { text: "with a location", location: { line: 1, column: 2, lineText: "abc" } }],
        };
      });
      // No namespace: it also sees "./rel" from the "v" module, with that module's resolveDir and pluginData.
      build.onResolve({ filter: /^\.\/rel$/ }, (a) => {
        v15.push(["resolve rel", a.namespace, a.importer, a.resolveDir, a.pluginData]);
        return undefined;
      });
      build.onResolve({ filter: /\?raw$/ }, (a) => ({ path: a.path.slice(2, -4), suffix: "?raw", namespace: "raw" }));
      build.onLoad({ filter: /.*/, namespace: "raw" }, async (a) => {
        v15.push(["load raw", a.path, a.suffix]);
        return { contents: await Bun.file(`${v15src}/${a.path}`).text(), loader: "text" };
      });
      build.onResolve({ filter: /^virtual-/ }, (a) => {
        v15.push(["resolve", a.path, a.with]);
        return { path: a.path, namespace: "gen", sideEffects: false };
      });
      build.onLoad({ filter: /.*/, namespace: "gen" }, (a) => {
        v15.push(["load", a.path, a.with]);
        if (a.path === "virtual-empty") return { contents: "ignored", loader: "empty" };
        if (a.path === "virtual-bin") return { contents: new Uint8Array([1, 2, 255]), loader: "binary" };
        if (a.path === "virtual-css") return { contents: ".a { color: red }", loader: "local-css" };
        return { contents: '{"j": true}', loader: "json" };
      });
      build.onEnd(() => ({ warnings: ["end warning"] }));
    },
  },
]);
for (const s of v15.map((x) => show(x)).sort()) console.log(`v15.seen: ${s}`);

await run("resolve-errors", "replace.ts", [
  { name: "e", setup: (b) => void b.onResolve({ filter: /replaced/ }, () => ({ errors: [{ text: "resolve error" }, "second"], warnings: ["resolve warning"] })) },
]);
await run("load-errors", "replace.ts", [
  { name: "e", setup: (b) => void b.onLoad({ filter: /replaced\.ts$/ }, () => ({ errors: [new Error("load error")], contents: "never" })) },
]);
await run("load-warnings-only", "replace.ts", [
  {
    name: "w",
    setup(build) {
      build.onLoad({ filter: /replaced\.ts$/ }, () => ({ warnings: ["first warns and passes"] }));
      build.onLoad({ filter: /replaced\.ts$/ }, () => ({ contents: "export const original = 'second';" }));
    },
  },
]);
await run("unused-namespace", "replace.ts", [
  { name: "u", setup: (b) => void b.onResolve({ filter: /replaced/ }, () => ({ namespace: "nothing" })) },
]);
await run("end-errors", "plain.ts", [{ name: "e", setup: (b) => void b.onEnd(() => ({ errors: ["end error"] })) }]);
await run("end-errors-no-throw", "plain.ts", [{ name: "e", setup: (b) => void b.onEnd(() => ({ errors: ["end error"] })) }], { throw: false });
await run("start-errors", "plain.ts", [{ name: "e", setup: (b) => void b.onStart(() => ({ errors: ["start error"] })) }]);
const disposed: string[] = [];
await run("dispose", "plain.ts", [
  {
    name: "d",
    setup(build) {
      build.onEnd(async () => {
        await Bun.sleep(1);
        disposed.push("end");
      });
      build.onDispose(() => void disposed.push("dispose one"));
      build.onDispose(() => void disposed.push("dispose two"));
    },
  },
]);
await Bun.sleep(20);
log("dispose.order", disposed);
await invalid("dispose-not-function", [{ name: "x", setup: (b: Bun.PluginBuilder) => b.onDispose(42 as never) }]);

// Bun 1.5's Bun.build options, through the playground's runtime (crates/bundle-wasm/test.ts compares more of them).
const classic = { jsx: { runtime: "classic", factory: "h" } } as Partial<Bun.BuildConfig>;
await run("opt-plain", "v15/opts.tsx", [], { ...classic });
await run("opt-many", "v15/opts.tsx", [], {
  ...classic,
  cssTarget: "chrome80",
  dropLabels: ["DEV"],
  features: ["PREMIUM"],
  legalComments: "eof",
  minify: { identifiers: true, keepNames: true },
} as Partial<Bun.BuildConfig>);
await run("opt-preserve", "v15/opts.tsx", [], { jsx: { runtime: "preserve" }, lineLimit: 30, ignoreDCEAnnotations: true } as Partial<Bun.BuildConfig>);
await run("opt-tsconfigRaw", "v15/opts.tsx", [], { tsconfigRaw: { compilerOptions: { jsx: "react", jsxFactory: "hh" } }, legalComments: "none" } as Partial<Bun.BuildConfig>);
await run("opt-glob", "v15/o*.ts", []);
const badOption = async (label: string, extra: Record<string, unknown>) => {
  try {
    await Bun.build({ entrypoints: [`${src}/plain.ts`], ...extra });
    log(label, "built");
  } catch (e) {
    const err = e as { name?: string; message?: string; code?: string };
    log(label, { name: err.name, message: err.message, code: err.code });
  }
};
await badOption("bad-cssTarget", { cssTarget: ["chrome80", "netscape4"] });
await badOption("bad-cssTarget-empty", { cssTarget: [] });
await badOption("bad-cssTarget-type", { cssTarget: 5 });
await badOption("bad-jsx", { jsx: "x" });
await badOption("bad-jsx-runtime", { jsx: { runtime: "nope" } });
await badOption("bad-legalComments", { legalComments: "x" });
await badOption("bad-legalComments-type", { legalComments: 5 });
await badOption("bad-lineLimit", { lineLimit: -1 });
await badOption("bad-lineLimit-type", { lineLimit: "x" });
await badOption("bad-dropLabels", { dropLabels: "DEV" });
await badOption("bad-features", { features: "X" });
await badOption("bad-tsconfigRaw", { tsconfigRaw: [] });
await badOption("bad-tsconfig-both", { tsconfigRaw: "{}", tsconfig: "./tsconfig.json" });
// Native Bun writes declaration files; the playground's checker can't and says so.
await badOption("dts", { entrypoints: [`${v15src}/rel.ts`], dts: true, outdir: `${root === "/" ? "" : root}/dts-out` });
// `check`: the type checker runs on the entry points first, and its errors fail the build as BuildMessages.
const checkMessage = (m: { name?: string; level?: string; message?: string; position?: unknown; notes?: { message?: string; position?: unknown }[] }) => ({
  name: m.name,
  level: m.level,
  message: m.message,
  position: m.position,
  notes: m.notes?.map((n) => ({ message: n.message, position: n.position })),
});
const checked = async (label: string, entry: string, extra: Record<string, unknown> = {}) => {
  try {
    const r = await Bun.build({ entrypoints: [`${v15src}/${entry}`], check: true, ...extra });
    log(`${label}.success`, r.success, r.outputs.length);
    for (const l of r.logs) log(`${label}.log`, checkMessage(l as never), String(l));
  } catch (e) {
    const err = e as AggregateError;
    log(`${label}.threw`, err.name, err.message);
    for (const l of err.errors ?? []) log(`${label}.error`, checkMessage(l));
  }
};
await checked("check", "typeerr.ts");
await checked("check-result", "typenote.ts", { throw: false });
await checked("check-no-lib", "one.ts");
await checked("check-clean", "typeclean.ts");
await checked("check-glob", "type*.ts", { throw: false });

console.log("__end__");
