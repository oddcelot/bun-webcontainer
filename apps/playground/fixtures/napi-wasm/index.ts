// A napi-rs package's wasm32-wasi binding with threads (scripts/napi-wasm.ts): oxc-parser's async parse runs on the
// binding's worker pool, which its browser entry starts with
// `new Worker(new URL("@oxc-parser/binding-wasm32-wasi/wasi-worker-browser.mjs", import.meta.url))`.
// oxc-parser leaves the binding out of its optionalDependencies: the install adds it, and what it needs
// (@napi-rs/wasm-runtime, @emnapi/*), which no other package brings here.
import { parse, parseSync } from "oxc-parser";

console.log("sync", parseSync("a.ts", "let a: number = 1; f(a)").program.body.length);
console.log("async", (await parse("b.ts", "export const b = 2")).program.body.length);
