// A napi-rs package's wasm32-wasi binding with threads (scripts/napi-wasm.ts): oxc-parser's async parse runs on the
// binding's worker pool, which its browser entry starts with
// `new Worker(new URL("@oxc-parser/binding-wasm32-wasi/wasi-worker-browser.mjs", import.meta.url))`.
// The binding's own dependencies are listed here: the playground installs the binding, which oxc-parser leaves out of
// its optionalDependencies, but not what that needs.
import { parse, parseSync } from "oxc-parser";

console.log("sync", parseSync("a.ts", "let a: number = 1; f(a)").program.body.length);
console.log("async", (await parse("b.ts", "export const b = 2")).program.body.length);
