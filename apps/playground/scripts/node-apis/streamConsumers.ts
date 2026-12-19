// node:stream/consumers over Node Readables, async and sync iterables and web ReadableStreams. Engine-worded errors
// (JSON.parse, TextDecoder, for-await of a non-iterable) are compared by name only.
import * as consumers from "node:stream/consumers";
import { Readable } from "node:stream";
import { createRequire } from "node:module";
import module from "node:module";
import type { Case } from "./cases.ts";

type Consumer = keyof typeof consumers.default;
const NAMES: Consumer[] = ["arrayBuffer", "blob", "buffer", "bytes", "json", "text"];

async function show(v: unknown): Promise<string> {
  if (v instanceof Blob) return `Blob ${v.size} ${JSON.stringify(v.type)} ${[...new Uint8Array(await v.arrayBuffer())].join(",")}`;
  if (Buffer.isBuffer(v)) return `Buffer ${[...v].join(",")}`;
  if (v instanceof Uint8Array) return `${v.constructor.name} ${[...v].join(",")}`;
  if (v instanceof ArrayBuffer) return `ArrayBuffer ${[...new Uint8Array(v)].join(",")}`;
  return JSON.stringify(v);
}

export async function streamConsumersCases(t: Case, log: (line: string) => void) {
  const require = createRequire(import.meta.url);
  // Every built-in's namespace in the playground also has `__cjs` (moduleServer.ts), whatever the module.
  t("stream/consumers names", () => [Object.keys(consumers).filter((k) => k !== "__cjs").sort().join(), Object.keys(consumers.default).join(), NAMES.map((n) => `${n}:${consumers[n].length}`).join()].join(" | "));
  t("stream/consumers specifiers", () => [require("stream/consumers") === require("node:stream/consumers"), require("stream/consumers").text === consumers.text, module.isBuiltin("stream/consumers"), module.isBuiltin("node:stream/consumers"), module.builtinModules.includes("stream/consumers"), typeof process.getBuiltinModule("node:stream/consumers")?.json, require("node:stream").consumers].join());

  const web = (chunks: unknown[]) => new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
  const sources: [string, () => unknown][] = [
    ["readable strings", () => Readable.from(["[1,", '"h☃"]'])],
    ["readable buffers", () => Readable.from([Buffer.from("[2,"), Buffer.from([0x22, 0xe2, 0x98]), Buffer.from([0x83, 0x22, 0x5d])])],
    ["readable split utf8", () => Readable.from([Buffer.from([0x22, 0xe2]), Buffer.from([0x98, 0x83, 0x22])])],
    ["async generator", () => (async function* () { yield "{\"a\":"; yield new Uint8Array([49, 125]); })()],
    ["array", () => ["\"x", "y\""]],
    ["string", () => "\"abc\""],
    ["bom bytes iterable", () => [new Uint8Array([0xef, 0xbb, 0xbf, 0x34, 0x32])]],
    ["empty readable", () => Readable.from([])],
    ["web bytes", () => web([new Uint8Array([91, 51]), new Uint8Array([93])])],
    ["web strings and bytes", () => web(["﻿[1", new Uint8Array([44, 50, 93])])],
    ["web bom bytes", () => web([new Uint8Array([0xef, 0xbb, 0xbf, 0x37])])],
    ["web arraybuffer and view", () => web([new Uint8Array([34, 104]).buffer, new DataView(new Uint8Array([0, 105, 34, 0]).buffer, 1, 2)])],
    ["web empty", () => web([])],
    ["web response body", () => new Response('{"r":true}').body],
    ["web number chunk", () => web([1])],
    ["web locked", () => { const s = web([new Uint8Array([1])]); s.getReader(); return s; }],
    ["object mode readable", () => Readable.from([{ a: 1 }], { objectMode: true })],
    ["iterable of numbers", () => (async function* () { yield 7; })()],
  ];
  for (const [label, make] of sources) {
    for (const name of NAMES) {
      let line: string;
      try {
        line = await show(await consumers[name](make() as never));
      } catch (e) {
        const err = e as Error & { code?: string };
        const engineWorded = err instanceof SyntaxError || /decode|iterable|iterator|iterate|not an object/i.test(err.message);
        line = `threw ${err.name}${engineWorded ? "" : " " + err.message}`;
      }
      log(`stream/consumers ${name} ${label}: ${line}`);
    }
  }
  for (const [label, bad] of [["null", null], ["undefined", undefined], ["number", 123], ["plain object", {}]] as const) {
    const err = await consumers.text(bad as never).then(() => null, (e: Error) => e);
    log(`stream/consumers text of ${label}: ${err ? `threw ${err.name}` : "no error"}`);
  }
  const r = Readable.from(["a", "b"]);
  await consumers.text(r);
  log(`stream/consumers drains readable: ${[r.readableEnded, r.destroyed].join()}`);
  const errored = new Readable({ read() { this.destroy(new Error("boom")); } });
  log(`stream/consumers errored readable: ${await consumers.text(errored).then(() => "no error", (e: Error) => `threw ${e.name} ${e.message}`)}`);
  const erroredWeb = new ReadableStream({ start(c) { c.error(new RangeError("web boom")); } });
  log(`stream/consumers errored web: ${await consumers.bytes(erroredWeb).then(() => "no error", (e: Error) => `threw ${e.name} ${e.message}`)}`);
}
