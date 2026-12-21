// What `import * as ns` gives for built-ins, stylesheets, data files and CommonJS files: their export names only, and
// what require() of them gives from a CommonJS file (ns-dep.cjs).
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "bun:sqlite";
import * as css from "./ns-style.css";
import * as cssModule from "./ns-style.module.css";
import * as data from "./ns-data.json";
import * as dep from "./ns-dep.cjs";
import { createRequire } from "node:module";
import type { Case } from "./cases.ts";

export async function namespacesCases(t: Case) {
  const require = createRequire(import.meta.url);
  const keys = (ns: object) => Object.keys(ns).sort().join();
  const internal = (ns: object) => Object.keys(ns).filter((k) => k.startsWith("__") && k !== "__esModule").join();
  t("namespace builtins", () => [fs, path, sqlite].map((ns) => [internal(ns), "default" in ns]));
  t("namespace bun:sqlite", () => keys(sqlite));
  const os = await import("node:os");
  t("namespace node:os dynamic", () => [internal(os), os.default === require("node:os")]);
  t("namespace css", () => keys(css));
  t("namespace css module", () => [keys(cssModule), Object.keys((cssModule as { default: object }).default).join()]);
  t("namespace json", () => keys(data));
  t("namespace cjs", () => keys(dep));
  t("cjs requires", () => dep.default);
}
