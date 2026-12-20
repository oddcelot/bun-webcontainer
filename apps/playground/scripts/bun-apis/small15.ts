// Bun 1.5's smaller changes to APIs the playground implements in JS: gunzipSync over concatenated members,
// Bun.password's argument types, CompressionStream's `level`, and import() keeping a file URL's query.
export async function small15(log: (line: string) => void) {
  const show = (v: unknown) => (v instanceof Uint8Array ? `${v.constructor.name}(${new TextDecoder().decode(v)})` : JSON.stringify(v));
  const t = async (label: string, f: () => unknown) => {
    try {
      log(`${label}: ${show(await f())}`);
    } catch (e) {
      const err = e as Error & { code?: string };
      log(`${label}: threw ${err.constructor.name} ${err.code} ${err.message}`);
    }
  };
  const cat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
  const gz = (s: string) => Bun.gzipSync(s);
  await t("gunzipSync two members", () => Bun.gunzipSync(cat(gz("a"), gz("bb"))));
  await t("gunzipSync three members", () => Bun.gunzipSync(cat(gz("x"), gz(""), gz("yz"))));
  await t("gunzipSync member and junk", () => Bun.gunzipSync(cat(gz("hello"), new Uint8Array([1, 2, 3]))));
  await t("gunzipSync member and zeros", () => Bun.gunzipSync(cat(gz("x"), new Uint8Array(30))));
  await t("gunzipSync big", () => Bun.gunzipSync(cat(gz("z".repeat(100_000)), gz("!"))).length);
  await t("node gunzipSync two members", () => new Uint8Array(require("node:zlib").gunzipSync(cat(gz("a"), gz("bb")))));

  for (const v of [1, new Blob(["x"]), {}, null, undefined, true, [1]] as unknown[]) {
    const name = Object.prototype.toString.call(v);
    await t(`password.hashSync ${name}`, () => Bun.password.hashSync(v as string, "bcrypt"));
    await t(`password.hash ${name}`, () => Bun.password.hash(v as string, "bcrypt"));
    await t(`password.verifySync ${name}`, () => Bun.password.verifySync(v as string, "$2b$04$abc"));
    await t(`password.verify hash ${name}`, () => Bun.password.verify("x", v as string));
  }
  await t("password.verifySync buffers", () => Bun.password.verifySync(new TextEncoder().encode("pw"), new TextEncoder().encode(Bun.password.hashSync("pw", { algorithm: "bcrypt", cost: 4 }))));

  const Compression = CompressionStream as unknown as new (format: string, options?: unknown) => TransformStream<Uint8Array, Uint8Array>;
  for (const format of ["gzip", "deflate", "deflate-raw", "brotli", "zstd"])
    for (const level of [-1, 0, 1, 9, 10, 11, 12, 22, 23, 1.5, "3", NaN, null, true, {}])
      await t(`CompressionStream ${format} level ${String(level)}`, () => (new Compression(format, { level }), "ok"));
  await t("CompressionStream options null", () => (new Compression("gzip", null), "ok"));
  await t("DecompressionStream level", () => (new (DecompressionStream as unknown as new (f: string, o: unknown) => object)("gzip", { level: 99 }), "ok"));
  const text = "hello world ".repeat(2000) + "abcdefghijklmnopqrstuvwxyz".repeat(50);
  const decode: Record<string, (b: Uint8Array) => Uint8Array> = { gzip: Bun.gunzipSync, deflate: (b) => require("node:zlib").inflateSync(b), "deflate-raw": Bun.inflateSync, brotli: (b) => require("node:zlib").brotliDecompressSync(b), zstd: Bun.zstdDecompressSync };
  for (const [format, levels] of [["gzip", [0, 1, 9]], ["deflate", [0, 9]], ["deflate-raw", [0, 9]], ["brotli", [0, 11]], ["zstd", [1, 19]]] as const) {
    const sizes: number[] = [];
    for (const level of levels) {
      const out = await new Response(new Blob([text]).stream().pipeThrough(new Compression(format, { level }))).bytes();
      sizes.push(out.length);
      await t(`CompressionStream ${format} level ${level} round trip`, () => new TextDecoder().decode(decode[format](out)) === text);
    }
    // Level 0 stores gzip and deflate data; a higher level is smaller than the lowest (zstd's: no larger, the
    // playground's encoder has fewer levels than libzstd).
    await t(`CompressionStream ${format} levels smaller`, () => (format === "zstd" ? sizes[1] <= sizes[0] : sizes.at(-1)! < sizes[0]) && (format.startsWith("gzip") || format.startsWith("deflate") ? sizes[0] > text.length : true));
  }

  const g = globalThis as { queriedLoads?: number };
  const a = await import("./queried.ts?t=1");
  const b = await import("./queried.ts?t=2");
  const c = await import("./queried.ts?t=1");
  const d = await import("./queried.ts");
  const e = await import(new URL("./queried.ts?t=3", import.meta.url).href);
  const f = await import(new URL("./queried.ts#frag", import.meta.url).href);
  await t("import() with a query", () => [a === b, a === c, a === d, e === a, f === d, g.queriedLoads]);
}
