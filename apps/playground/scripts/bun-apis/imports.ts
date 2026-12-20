// Vite's import suffixes and `import source`, which Bun 1.5 takes at run time.
import { join } from "node:path";
import raw from "./assets/logo.svg?raw";
import url from "./assets/logo.svg?url";
import inline from "./assets/logo.svg?inline";
import textInline from "./assets/text.svg?inline";
import blob from "./assets/blob.bin?inline";
import cssInline from "./assets/title.css?inline";
import tsRaw from "./assets/double.ts?raw";
import init from "./assets/add.wasm?init";
import Double from "./assets/double.ts?worker";
import workerUrl from "./assets/double.ts?worker&url";
import source addModule from "./assets/add.wasm";
import source again from "./assets/add.wasm";

export async function imports(log: (line: string) => void) {
  log(`suffix raw: ${JSON.stringify(raw)}`);
  log(`suffix url: ${url === join(import.meta.dir, "assets/logo.svg")}`);
  log(`suffix inline: ${inline}`);
  log(`suffix inline text svg: ${textInline}`);
  log(`suffix inline bin: ${blob}`);
  log(`suffix css inline: ${JSON.stringify(cssInline)}`);
  log(`suffix ts raw: ${JSON.stringify(tsRaw)}`);
  const instance = await init();
  log(`suffix init: ${instance instanceof WebAssembly.Instance} ${(instance.exports.add as (a: number, b: number) => number)(1, 2)}`);
  log(`suffix worker url: ${workerUrl === join(import.meta.dir, "assets/double.ts")}`);
  const worker = new Double();
  const doubled = await new Promise((resolve) => {
    worker.onmessage = (e: MessageEvent) => resolve(e.data);
    worker.postMessage(21);
  });
  worker.terminate();
  log(`suffix worker: ${doubled}`);
  log(`import source: ${addModule instanceof WebAssembly.Module} ${addModule === again} ${JSON.stringify(WebAssembly.Module.exports(addModule))}`);
  const { exports } = await WebAssembly.instantiate(addModule);
  log(`import source add: ${(exports.add as (a: number, b: number) => number)(2, 3)}`);
  log(`import.source: ${(await import.source("./assets/add.wasm")) === addModule}`);
  const name = "./assets/add.wasm";
  log(`import.source computed: ${(await import.source(name)) === addModule}`);
  try {
    await import.source("./assets/double.ts");
  } catch (e) {
    log(`import.source ts: ${(e as Error).name} ${(e as { code?: string }).code}`);
  }
  const texts = import.meta.glob("./assets/*.css", { query: "?raw", import: "default", eager: true });
  log(`glob raw: ${JSON.stringify(texts)}`);
}
