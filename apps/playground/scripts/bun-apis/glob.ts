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
}
