// import.meta.glob (Bun 1.5), expanded when the module is transpiled: the files it finds, lazy and eager imports,
// `import`, negated patterns, `base`, and its errors.
export async function glob(log: (line: string) => void) {
  const lazy = import.meta.glob("./glob/*.ts");
  log(`glob lazy: ${JSON.stringify(Object.keys(lazy))} ${typeof lazy["./glob/about.ts"]}`);
  const about = (await lazy["./glob/about.ts"]()) as { default: string; title: string };
  log(`glob lazy call: ${about.default} ${about.title}`);
  const titles = import.meta.glob("./glob/**/*.ts", { import: "title" });
  log(`glob import: ${(await Promise.all(Object.values(titles).map((f) => f()))).join(",")}`);
  const eager = import.meta.glob<{ title: string }>(["./glob/**/*", "!**/*.json"], { eager: true });
  log(`glob eager: ${Object.entries(eager).map(([k, m]) => `${k}=${m.title}`).join(",")}`);
  const named = import.meta.glob("./glob/*.ts", { eager: true, import: "default" });
  log(`glob eager import: ${JSON.stringify(named)}`);
  log(`glob exhaustive: ${JSON.stringify(Object.keys(import.meta.glob("./glob/**/*.ts", { exhaustive: true })))}`);
  log(`glob base: ${JSON.stringify(Object.keys(import.meta.glob("./**/*.ts", { base: "./glob" })))}`);
  log(`glob root: ${JSON.stringify(Object.keys(import.meta.glob("/glob/*.json")))}`);
  const json = import.meta.glob("./glob/*.json", { eager: true, import: "default" });
  log(`glob json: ${JSON.stringify(json)}`);
  log(`glob none: ${JSON.stringify(import.meta.glob("./glob/nope/*"))}`);
  log(`glob typeof: ${typeof import.meta.glob}`);
  try {
    import.meta.glob("glob/*.ts");
  } catch (e) {
    log(`glob error: ${(e as Error).name}: ${(e as Error).message}`);
  }
  // Through tsconfig `paths`: keys from the root.
  log(`glob alias: ${JSON.stringify(Object.keys(import.meta.glob("@glob/*.ts")))}`);
  log(`glob alias eager: ${JSON.stringify(import.meta.glob("@glob/*.ts", { eager: true, import: "title" }))}`);
  // In CommonJS, required with a literal and with a computed path.
  const dynamic = "./globcjs/dynamic.cjs";
  for (const [label, m] of [["static", require("./globcjs/static.cjs")], ["dynamic", require(dynamic)]] as [string, { lazy: Record<string, () => Promise<{ title: string }>>; eager: string; file: string }][]) {
    log(`glob cjs ${label}: ${m.file} ${JSON.stringify(Object.keys(m.lazy))} ${(await m.lazy["../glob/home.ts"]()).title}`);
    log(`glob cjs ${label} eager: ${m.eager}`);
  }
  // In an ES module require() runs synchronously.
  const required = require("./globcjs/required.ts");
  log(`glob required: ${JSON.stringify(required.lazy)} ${JSON.stringify(required.eager)} ${JSON.stringify(required.aliased)}`);
}
