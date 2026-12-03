// nativeOnly (src/install.ts): which of the project's own dependencies `bun install` warns can't run in the browser.
import type { VFS } from "@runbun/vfs";
import { nativeOnly } from "../src/install";

const manifests: Record<string, object> = {
  // Per-platform binaries and nothing else.
  esbuild: { optionalDependencies: { "@esbuild/darwin-arm64": "0.25.0", "@esbuild/linux-x64": "0.25.0" } },
  // A wasm build among the optional ones.
  sharp: { optionalDependencies: { "@img/sharp-darwin-arm64": "0.34.0", "@img/sharp-wasm32": "0.34.0" } },
  rollup: { optionalDependencies: { "@rollup/rollup-linux-x64-gnu": "4.0.0" } },
  // Its wasm32-wasi binding isn't listed, but the install put it next to it (install.ts installWasiBindings).
  "oxc-parser": { optionalDependencies: { "@oxc-parser/binding-darwin-arm64": "0.155.0" } },
  "@oxc-parser/binding-wasm32-wasi": {},
  // An addon built with node-gyp.
  "better-sqlite3": { gypfile: true },
  addon: {},
  // The playground's own (worker/hostPackages.ts).
  rolldown: { optionalDependencies: { "@rolldown/binding-darwin-arm64": "1.0.0" } },
  // Plain JavaScript.
  elysia: { dependencies: { cookie: "1" } },
  // Brought by another package, not the project's: no warning.
  lightningcss: { optionalDependencies: { "lightningcss-linux-x64-gnu": "1.30.0" } },
};
const files = new Map(Object.entries(manifests).map(([n, m]) => [`node_modules/${n}/package.json`, JSON.stringify(m)]));
files.set("node_modules/addon/binding.gyp", "{}");
const vfs = { readText: (p: string) => files.get(p), files } as unknown as VFS;

const got = nativeOnly(vfs, {
  dependencies: { esbuild: "*", sharp: "*", "oxc-parser": "*", elysia: "*", "not-installed": "*" },
  devDependencies: { rollup: "*", "better-sqlite3": "*", addon: "*", rolldown: "*" },
} as never).sort();
const want = ["addon", "better-sqlite3", "esbuild", "rollup"];
if (JSON.stringify(got) !== JSON.stringify(want)) {
  console.error(`✗ nativeOnly: ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  process.exit(1);
}
console.log(`✓ nativeOnly: ${got.join(", ")}`);
