// APIs new in Bun 1.5 that the playground implements in JS: Promise.allKeyed and Promise.allSettledKeyed,
// Bun.diff, Bun.FetchSession and Bun.Archive. Each line is `label: value`; only what doesn't depend on the clock.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";

type Log = (line: string) => void;
const show = (v: unknown) => (v === undefined ? "undefined" : JSON.stringify(v));
const failure = (e: unknown) => {
  const err = e as Error & { code?: string };
  return `threw ${err?.constructor?.name} ${err?.code ?? "-"} ${err?.message}`;
};

async function keyed(log: Log) {
  const P = Promise as unknown as Record<string, (this: unknown, v?: unknown) => Promise<Record<PropertyKey, unknown>>>;
  log(`keyed shape: ${P.allKeyed.length} ${P.allKeyed.name} ${P.allSettledKeyed.length} ${P.allSettledKeyed.name} ${show(Object.getOwnPropertyDescriptor(Promise, "allKeyed") && { ...Object.getOwnPropertyDescriptor(Promise, "allKeyed"), value: typeof P.allKeyed })}`);
  const s = Symbol("s");
  const r = await P.allKeyed({ a: 1, b: Promise.resolve(2), [s]: 3, c: { then: (f: (v: number) => void) => f(4) } });
  log(`allKeyed: ${show(r)} proto=${Object.getPrototypeOf(r)} keys=${Reflect.ownKeys(r).map(String)} sym=${r[s]}`);
  const settled = await P.allSettledKeyed({ b: 2, a: Promise.reject(new Error("x")) });
  log(`allSettledKeyed: ${Object.keys(settled)} ${show(settled.b)} ${(settled.a as { status: string; reason: Error }).status} ${(settled.a as { reason: Error }).reason.message}`);
  for (const bad of [undefined, null, 1, "abc"]) log(`allKeyed(${show(bad)}): ${await P.allKeyed(bad).then(show, failure)}`);
  log(`allKeyed(array): ${show(await P.allKeyed([1, 2]))} allKeyed(fn): ${show(await P.allKeyed(() => 1))}`);
  log(`allKeyed rejects first: ${await P.allKeyed({ a: Promise.reject(1), b: Promise.reject(2) }).then(show, String)}`);
  const o = Object.create({ inherited: 1 });
  Object.defineProperty(o, "hidden", { value: 2, enumerable: false });
  o.z = 3;
  o[1] = 4;
  log(`allKeyed own enumerable: ${show(await P.allKeyed(o))}`);
  class MyPromise extends Promise<unknown> {}
  const mp = (MyPromise as unknown as typeof P).allKeyed({ a: 1 });
  log(`allKeyed subclass: ${mp instanceof MyPromise}`);
  for (const [label, self] of [
    ["undefined", undefined],
    ["1", 1],
    ["{}", {}],
    ["function", function () {}],
  ] as const)
    try {
      P.allKeyed.call(self, {});
      log(`allKeyed this ${label}: ok`);
    } catch (e) {
      log(`allKeyed this ${label}: ${failure(e)}`);
    }
  const order: string[] = [];
  const proxy = new Proxy(
    { x: 1 },
    {
      ownKeys: (t) => (order.push("ownKeys"), Reflect.ownKeys(t)),
      getOwnPropertyDescriptor: (t, k) => (order.push(`gopd ${String(k)}`), Reflect.getOwnPropertyDescriptor(t, k)),
      get: (t, k) => (order.push(`get ${String(k)}`), Reflect.get(t, k)),
    },
  );
  await P.allKeyed(proxy);
  log(`allKeyed order: ${order}`);
  log(`allKeyed getter throws: ${await P.allKeyed({ get a() { throw new Error("g"); } }).then(show, failure)}`);
}

function diffs(log: Log) {
  const D = Bun.diff as unknown as Record<string, (...a: unknown[]) => unknown>;
  const t = (label: string, f: () => unknown) => {
    try {
      log(`diff ${label}: ${show(f())}`);
    } catch (e) {
      log(`diff ${label}: ${failure(e)}`);
    }
  };
  t("names", () => [Object.keys(D), D.lines.length, D.createPatch.length, D.applyPatch.length]);
  const texts: [string, string][] = [
    ["a\nb\n", "a\nc\n"],
    ["", ""],
    ["abc", "abx"],
    ["one\ntwo", "one\ntwo\n"],
    ["x\r\ny\r\n", "x\ny\n"],
    ["the quick fox", "the slow fox"],
    ["h\u00e9llo w\u00f6rld \u65e5\u672c\u8a9e", "hello w\u00f6rld \u65e5\u672c\u4eba"],
    ["foo_bar baz  qux\n", "foo_baz baz qux\n"],
    ["\ud83d\ude00a", "\ud83d\ude03a"],
    ["a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n", "a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nK\nl\nm\n"],
  ];
  for (const [i, [a, b]] of texts.entries())
    for (const fn of ["lines", "words", "chars", "hunks", "createPatch"]) t(`${fn} ${i}`, () => D[fn](a, b, fn === "createPatch" ? { oldFileName: "f" } : undefined));
  t("arrays", () => D.arrays([1, 2, 3, NaN], [1, 3, 4, NaN]));
  t("maxEditLength 5", () => D.chars("abc", "xyz", { maxEditLength: 5 }));
  t("maxEditLength 6", () => D.chars("abc", "xyz", { maxEditLength: 6 }));
  t("ignoreCase+Whitespace", () => D.lines("a\n", "  A\n", { ignoreCase: true, ignoreWhitespace: true }));
  t("stripTrailingCr", () => D.lines("a\r\nb\r\n", "a\nb\n", { stripTrailingCr: true }));
  t("context 0", () => D.createPatch("a\nb\nc\n", "a\nX\nb\nc\n", { context: 0 }));
  t("names quoted", () => D.createPatch("x", "y", { oldFileName: "a b", newFileName: "\u65e5\t", oldHeader: "h1" }));
  const patch = "--- a\n+++ b\n@@ -1,2 +1,2 @@\n x\n-y\n+z\n";
  t("parsePatch", () => D.parsePatch(patch));
  t("parsePatch git", () => D.parsePatch("diff --git a/x b/y\nsimilarity index 90%\nrename from x\nrename to y\n--- a/x\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n"));
  t("parsePatch trimmed", () => D.parsePatch("--- a\n+++ b\n@@ -1,3 +1,3 @@\n x\n-a\n+b"));
  t("parsePatch text", () => D.parsePatch("hello\n"));
  t("parsePatch bad", () => D.parsePatch("--- a\n+++ b\n@@ -1,2 +1,2 @@\n x\n"));
  t("applyPatch", () => D.applyPatch("x\ny\n", patch));
  t("applyPatch moved", () => D.applyPatch("0\n0\nx\ny\n", patch));
  t("applyPatch crlf", () => D.applyPatch("x\r\ny\r\n", patch));
  t("applyPatch mismatch", () => D.applyPatch("x\nq\n", patch));
  t("applyPatch twice", () => D.applyPatch("x\nz\n", patch));
  t("applyPatch hunks", () => D.applyPatch("a\n", [{ oldStart: 1, lines: ["-a", "+b"] }]));
  t("applyPatch two files", () => D.applyPatch("x\ny\n", patch + "--- c\n+++ d\n@@ -1 +1 @@\n-a\n+b\n"));
  t("applyPatch not a patch", () => D.applyPatch("x", "hello"));
  for (const [label, args] of [
    ["oldText", [1, "a"]],
    ["options", ["a", "b", null]],
    ["timeout", ["a", "b", { timeout: 1 }]],
    ["maxEditLength -1", ["a", "b", { maxEditLength: -1 }]],
    ["ignoreCase type", ["a", "b", { ignoreCase: "x" }]],
  ] as const)
    t(`lines ${label}`, () => D.lines(...args));
  t("arrays ignoreCase", () => D.arrays([1], [2], { ignoreCase: true }));
  t("hunks context 1.5", () => D.hunks("a", "b", { context: 1.5 }));
  t("createPatch header", () => D.createPatch("a", "b", { oldHeader: "h" }));
  t("applyPatch line", () => D.applyPatch("a\n", [{ oldStart: 1, lines: ["xa"] }]));
  t("applyPatch fuzzFactor", () => D.applyPatch("a\n", "@@ -1 +1 @@\n-a\n+b\n", { fuzzFactor: 1 }));
}

async function fetchSession(log: Log) {
  const F = (Bun as unknown as { FetchSession: new (init?: unknown) => { fetch: typeof fetch; close(): void; [Symbol.dispose](): void } }).FetchSession;
  log(`FetchSession shape: ${typeof F} ${F.name} ${F.length} ${Object.getOwnPropertyNames(F.prototype).sort()} ${Object.prototype.toString.call(new F())}`);
  const t = (label: string, init: unknown) => {
    try {
      new F(init);
      log(`FetchSession ${label}: ok`);
    } catch (e) {
      log(`FetchSession ${label}: ${failure(e)}`);
    }
  };
  try {
    (F as unknown as () => void)();
  } catch (e) {
    log(`FetchSession call: ${failure(e)}`);
  }
  for (const [label, init] of [
    ["undefined", undefined],
    ["null", null],
    ["number", 5],
    ["proxy number", { proxy: 5 }],
    ["proxy {}", { proxy: {} }],
    ["proxy ''", { proxy: "" }],
    ["proxy bad url", { proxy: "not a url" }],
    ["proxy url", { proxy: "http://localhost:1" }],
    ["proxy object", { proxy: { url: "http://localhost:1", headers: { a: "b" } } }],
    ["proxy respectNoProxy", { proxy: { url: "http://x", respectNoProxy: "no" } }],
    ["keepAlive false", { keepAlive: false }],
    ["keepAlive number", { keepAlive: 5 }],
    ["keepAlive idleTimeout 0", { keepAlive: { idleTimeout: 0 } }],
    ["keepAlive maxIdleSockets 0", { keepAlive: { maxIdleSockets: 0 } }],
    ["keepAlive maxIdleSockets 1.5", { keepAlive: { maxIdleSockets: 1.5 } }],
    ["keepAlive maxIdleSockets str", { keepAlive: { maxIdleSockets: "1" } }],
    ["unix ''", { unix: "" }],
    ["unix", { unix: "/tmp/x.sock" }],
    ["tls false", { tls: false }],
    ["tls", { tls: { rejectUnauthorized: false } }],
    ["order", { unix: 5, keepAlive: 5, proxy: 5, tls: 5 }],
  ] as const)
    t(label, init);
  const session = new F({ keepAlive: { idleTimeout: 1 } });
  const bound = session.fetch;
  log(`FetchSession fetch: ${typeof bound} ${bound.name} ${bound === session.fetch} ${session.close()} ${session[Symbol.dispose]()}`);
  const server = Bun.serve({ port: 0, fetch: (req) => new Response(`${new URL(req.url).pathname} ${req.headers.get("x")}`) });
  try {
    log(`FetchSession request: ${await (await session.fetch(`${server.url}a`, { headers: { x: "1" } })).text()}`);
    log(`FetchSession unbound: ${await (await bound(new Request(`${server.url}b`))).text()}`);
    log(`fetch session option: ${await (await fetch(`${server.url}c`, { session } as RequestInit)).text()}`);
    log(`fetch bad session: ${await fetch(server.url, { session: {} } as RequestInit).then(() => "ok", failure)}`);
  } finally {
    server.stop(true);
  }
  try {
    (F.prototype.close as () => void).call({});
  } catch (e) {
    log(`FetchSession close on another: ${failure(e)}`);
  }
}

/** A tarball's headers, without the times (and the checksums that count them). */
function tarHeaders(b: Uint8Array): string[] {
  const out: string[] = [];
  const s = (o: number, n: number) => new TextDecoder("latin1").decode(b.subarray(o, o + n)).replace(/\0+$/, "");
  for (let o = 0; o + 512 <= b.length; ) {
    if (b.subarray(o, o + 512).every((x) => x === 0)) {
      o += 512;
      continue;
    }
    const size = parseInt(s(o + 124, 12), 8) || 0;
    out.push([s(o, 100), s(o + 100, 8), s(o + 124, 12), s(o + 156, 1), s(o + 257, 8), s(o + 345, 155)].join("|").replace(/\0/g, "."));
    if (s(o + 156, 1) === "x") out.push(`  ${s(o + 512, size).replace(/\n/g, "\\n")}`);
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return [...out, `length ${b.length}`];
}

/** A zip archive's entries, without the times and compressed sizes (Bun's compressors write other bytes). */
function zipEntries(b: Uint8Array): string[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: string[] = [];
  for (let o = 0; o + 46 <= b.length; o++) {
    if (dv.getUint32(o, true) !== 0x02014b50) continue;
    const nlen = dv.getUint16(o + 28, true);
    const xlen = dv.getUint16(o + 30, true);
    const name = new TextDecoder().decode(b.subarray(o + 46, o + 46 + nlen));
    out.push([name, dv.getUint16(o + 4, true).toString(16), dv.getUint16(o + 6, true), dv.getUint16(o + 8, true).toString(16), dv.getUint16(o + 10, true), dv.getUint32(o + 16, true).toString(16), dv.getUint32(o + 24, true), dv.getUint32(o + 38, true).toString(16), xlen].join("|"));
  }
  return out;
}

function tree(dir: string): string {
  return (readdirSync(dir, { recursive: true }) as string[])
    .sort()
    .map((p) => {
      const st = statSync(`${dir}/${p}`);
      return st.isDirectory() ? `${p}/` : `${p}=${readFileSync(`${dir}/${p}`, "utf8")}`;
    })
    .join(" ");
}

async function archive(log: Log) {
  const A = (Bun as unknown as { Archive: any }).Archive;
  const t = async (label: string, f: () => unknown) => {
    try {
      log(`Archive ${label}: ${show(await f())}`);
    } catch (e) {
      log(`Archive ${label}: ${failure(e)}`);
    }
  };
  log(`Archive shape: ${typeof A} ${A.name} ${A.length} ${A.write.length} ${Object.getOwnPropertyNames(A.prototype).sort()}`);
  await t("call", () => A({}));
  for (const [label, data, options] of [
    ["no data", undefined, undefined],
    ["string", "abc", undefined],
    ["entry data number", { a: { data: 5 } }, undefined],
    ["entry mode", { a: { data: "x", mode: -1 } }, undefined],
    ["directory with contents", { "a/": "x" }, undefined],
    ["options number", {}, 5],
    ["format", {}, { format: "rar" }],
    ["compress", {}, { compress: "zstd" }],
    ["level 0", {}, { compress: "gzip", level: 0 }],
    ["level string", {}, { compress: "gzip", level: "3" }],
    ["zip zstd 23", {}, { format: "zip", compress: "zstd", level: 23 }],
    ["zip gzip", {}, { format: "zip", compress: "gzip" }],
    ["password for files", {}, { password: "x" }],
    ["encoding", new Uint8Array(4), { encoding: "foo" }],
    ["zip compress on data", new Uint8Array(4), { format: "zip", compress: "store" }],
    ["zip same path", { a: "1", "./a": "2" }, { format: "zip" }],
    ["zip file and directory", { a: "1", "a/b": "2" }, { format: "zip" }],
  ] as const)
    await t(`new ${label}`, () => (new A(data, options), "ok"));

  const files = {
    "hello.txt": "Hello",
    "dir/": "",
    "bin/run.sh": { data: "#!/bin/sh\n", mode: 0o755 },
    "b.bin": new Uint8Array([1, 2, 3]),
    "big.txt": "x".repeat(2000),
    ["l/" + "n".repeat(120) + "/f.txt"]: "long",
    ["p".repeat(150)]: "longname",
    "\u65e5\u672c.txt": "u",
    "./dot/../a.txt": "dd",
    "d2/": { data: "", mode: 0o700 },
    x: 5,
    src: null,
    "src2/x.ts": "x",
    "src2/y.test.ts": "y",
  };
  const tarArchive = new A(files);
  log(`Archive inspect: ${Bun.inspect(tarArchive).replace(/\n\s*/g, " ")}`);
  const tar = await tarArchive.bytes();
  log(`Archive bytes: ${tar.constructor.name} ${tar.length}`);
  for (const line of tarHeaders(tar)) log(`Archive tar ${line}`);
  const read = new A(tar);
  log(`Archive read inspect: ${Bun.inspect(read).replace(/\n\s*/g, " ")}`);
  const fileMap: Map<string, File> = await read.files();
  for (const [k, f] of fileMap) log(`Archive tar file ${k}: ${f.name} ${f.size} ${show(await f.text())} ${f.type}`);
  log(`Archive tar glob: ${[...(await read.files(["src2/**", "!**/*.test.ts"])).keys()]} | ${[...(await read.files("a.txt")).keys()]} | ${[...(await read.files("!*.txt")).keys()].length}`);
  await t("files glob number", () => read.files(5));
  await t("files glob [number]", () => read.files([5]));
  rmSync("out", { recursive: true, force: true });
  mkdirSync("out");
  log(`Archive extract: ${await read.extract("out/tar")} ${tree("out/tar")}`);
  log(`Archive extract glob: ${await read.extract("out/glob", { glob: ["src2/**", "!**/*.test.ts"] })} ${tree("out/glob")}`);
  await t("extract no path", () => read.extract());
  await t("extract options", () => read.extract("out/x", 5));
  await t("extract mtime", () => read.extract("out/x", { mtime: 5 }));

  const gz = await new A({ a: "1" }, { compress: "gzip" }).bytes();
  log(`Archive gzip: ${[...gz.subarray(0, 4)]} ${[...gz.subarray(8, 10)]} ${[...(await new A(gz).files()).keys()]} ${[...(await new A(Bun.gzipSync(gz)).files()).keys()]}`);
  log(`Archive gzip existing: ${[...(await new A(tar, { compress: "gzip" }).bytes()).subarray(0, 3)]}`);

  const when = Date.UTC(2020, 0, 2, 3, 4, 6);
  const zipArchive = new A({ mimetype: "application/epub+zip", ...files, "C:/w": "c", "back\\slash": "b", "/abs": "a", stamped: new File(["hi"], "ignored", { lastModified: when }) }, { format: "zip" });
  log(`Archive zip inspect: ${Bun.inspect(zipArchive).replace(/\n\s*/g, " ")}`);
  const zip = await zipArchive.bytes();
  for (const line of zipEntries(zip)) log(`Archive zip ${line}`);
  const zipFiles: Map<string, File> = await new A(zip).files();
  for (const [k, f] of zipFiles) log(`Archive zip file ${k}: ${f.size} ${show((await f.text()).slice(0, 20))}${k === "stamped" ? ` ${f.lastModified === when}` : ""}`);
  log(`Archive zip extract: ${await new A(zip).extract("out/zip")} ${tree("out/zip")}`);
  log(`Archive zip extract mtime: ${statSync("out/zip/stamped").mtimeMs === when}`);
  for (const compress of ["store", "zstd"]) {
    const z = await new A({ a: "x".repeat(100) }, { format: "zip", compress }).bytes();
    log(`Archive zip ${compress}: ${zipEntries(z)} ${show(await (await new A(z).files()).get("a")?.text())}`);
  }
  await t("garbage files", () => new A(new Uint8Array([1, 2, 3])).files());
  await t("garbage bytes", async () => [...(await new A(new Uint8Array([1, 2, 3])).bytes())]);
  await t("zip as tar", () => new A(zip, { format: "tar" }).files());
  await t("tar as zip", () => new A(tar, { format: "zip" }).files());
  await t("truncated tar", () => new A(tar.slice(0, 700)).files());
  await t("truncated zip", () => new A(zip.slice(0, zip.length - 10)).files());
  await t("tar password", () => new A(tar, { password: "x" }).files());
  await t("missing Bun.file", () => new A({ f: Bun.file("out/missing.txt") }).bytes());

  log(`Archive Bun.write: ${await Bun.write("out/w.tar", new A({ a: "1" }))} ${(await Bun.write("out/w.zip", new A({ a: "1" }, { format: "zip" }))) > 0}`);
  await A.write("out/w2.zip", { a: "1" });
  await A.write("out/w3.zip", { a: "1" }, { compress: "gzip" });
  await A.write("out/w4.tgz", new A({ a: "1" }), { compress: "gzip" });
  await A.write("out/w5.tar", tar);
  const head = (p: string) => [...readFileSync(p).subarray(0, 2)].join();
  log(`Archive.write: ${head("out/w2.zip")} ${head("out/w3.zip")} ${head("out/w4.tgz")} ${readFileSync("out/w5.tar").length}`);
  await t("write no path", () => A.write());
  await t("write no data", () => A.write("out/x.tar"));
  rmSync("out", { recursive: true, force: true });
}

export async function bun15(log: Log) {
  await keyed(log);
  diffs(log);
  await fetchSession(log);
  await archive(log);
}
