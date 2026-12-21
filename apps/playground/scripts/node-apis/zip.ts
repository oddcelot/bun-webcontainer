// node:zlib's ZIP archive API (Bun 1.5): ZipEntry, ZipBuffer, ZipFile, createZipArchive(Sync), zipFiles. Stored entries
// are compared byte for byte; deflated ones by what reads them back, as the playground's compressor is fflate's.
import zlib from "node:zlib";
import fs from "node:fs";
import type { Case } from "./cases.ts";

const z = zlib as unknown as Record<string, any>;
const when = new Date(1700000000000);
const hex = (chunks: Iterable<Uint8Array>) => Buffer.concat([...chunks]).toString("hex");
const meta = (e: any) => [e.name, e.size, e.method, e.flags, e.crc32, e.mode, e.modified.getTime(), e.isFile, e.isDirectory, e.isSymlink, e.compressed, e.comment, e.nameBuffer.toString("hex")];
// An archive native Bun wrote: a deflated `a` (120 bytes), a stored `s` with a comment and an extended timestamp, a
// directory `d/`, a zstd `z`, and an archive comment.
const NATIVE =
  "504b0304140000080800aab96e572cbc940110000000780000000100000061cb48cdc9c95728cf2fca4951a0271b00504b0304140000080000aab96e5769cc409103000000030000000100090073555405000100f15365626565504b0304140000080000aab96e5700000000000000000000000002000000642f504b03043f0000085d00aab96e578f5d0e5e1100000064000000010000007a28b52ffd206445000010787801003f012c504b01021403140000080800aab96e572cbc94011000000078000000010000000000000000000000a4810000000061504b01021403140000080000aab96e5769cc40910300000003000000010009000500000000000000a4812f00000073555405000100f15365656e747279504b01021403140000080000aab96e57000000000000000000000000020000000000000000001000ed415a000000642f504b01023f033f0000085d00aab96e578f5d0e5e1100000064000000010000000000000000000000a4817a0000007a504b05060000000004000400cb000000aa0000000b006d6164652062792062756e";

export async function zipCases(t: Case, log: (line: string) => void) {
  const settle = async (label: string, f: () => Promise<unknown>) => {
    try {
      const v = await f();
      t(label, () => v);
    } catch (e) {
      t(label, () => {
        throw e;
      });
    }
  };
  t("zip exports", () => ["ZipEntry", "ZipFile", "ZipBuffer", "createZipArchive", "createZipArchiveSync", "zipFiles", "getMaxZipContentSize", "setMaxZipContentSize"].map((k) => typeof z[k]));
  t("zip protos", () => [Object.getOwnPropertyNames(z.ZipEntry.prototype), Object.getOwnPropertyNames(z.ZipEntry).sort(), Object.getOwnPropertyNames(z.ZipBuffer.prototype), Object.getOwnPropertyNames(z.ZipFile.prototype), Object.getOwnPropertyNames(z.ZipFile).sort()]);
  t("ZipEntry constructor", () => new z.ZipEntry());
  t("getMaxZipContentSize", () => z.getMaxZipContentSize());
  t("setMaxZipContentSize(-1)", () => z.setMaxZipContentSize(-1));

  // New entries: headers byte for byte where nothing is compressed.
  const stored = z.ZipEntry.createSync("a.txt", Buffer.from("hello hello hello hello"), { modified: when });
  t("createSync small", () => meta(stored));
  t("createSync small rawContent", () => stored.rawContent.toString());
  t("createSync small bytes", () => hex(z.createZipArchiveSync([stored])));
  t("createSync precise time", () => hex(z.createZipArchiveSync([z.ZipEntry.createSync("a", Buffer.from("hi"), { modified: new Date(1700000000123) })])));
  t("createSync precise time modified", () => z.ZipEntry.createSync("a", Buffer.from("hi"), { modified: new Date(1700000000123) }).modified.getTime());
  t("createSync old time", () => hex(z.createZipArchiveSync([z.ZipEntry.createSync("a", Buffer.alloc(0), { modified: new Date(-5000) })])));
  t("createSync mode and comment", () => hex(z.createZipArchiveSync([z.ZipEntry.createSync("a", Buffer.from("hi"), { modified: when, comment: "cm", mode: 0o100755 })])));
  t("createSync directory", () => [meta(z.ZipEntry.createSync("d/", Buffer.alloc(0), { modified: when })), hex(z.createZipArchiveSync([z.ZipEntry.createSync("d/", new Uint8Array(0), { modified: when })]))]);
  const link = z.ZipEntry.createSymlink("l", "target", { modified: when });
  t("createSymlink", () => [meta(link), link.contentSync().toString(), hex(z.createZipArchiveSync([link]))]);
  t("createSync store", () => meta(z.ZipEntry.createSync("s", Buffer.alloc(100, 1), { modified: when, method: "store" })));
  t("createSync unicode name", () => hex(z.createZipArchiveSync([z.ZipEntry.createSync("ü/\ud800x", Buffer.from("x"), { modified: when })])));
  t("createSync unicode name keys", () => [...new z.ZipBuffer(Buffer.concat([...z.createZipArchiveSync([z.ZipEntry.createSync("ü/\ud800x", Buffer.from("x"), { modified: when })])])).keys()]);
  // Deflated and zstd entries: what reads them back.
  for (const method of ["deflate", "zstd"]) {
    const data = Buffer.from("hello world ".repeat(1000));
    const e = await z.ZipEntry.create("big", data, { modified: when, method });
    t(`create ${method}`, () => [e.method, e.size, e.crc32, e.compressed, e.compressedSize < data.length, e.contentSync().equals(data)]);
    const again = new z.ZipBuffer(Buffer.concat([...z.createZipArchiveSync([e])])).get("big");
    t(`create ${method} round trip`, () => [meta(again), again.contentSync().equals(data), again.rawContent.length === e.compressedSize]);
  }
  t("empty archive", () => hex(z.createZipArchiveSync([], "hello")));
  t("empty archive baseOffset", () => hex(z.createZipArchiveSync([], { comment: "x", baseOffset: 10 })));

  // Reading what native Bun wrote.
  const native = Buffer.from(NATIVE, "hex");
  t("native archive", () => {
    const b = new z.ZipBuffer(native);
    return [b.size, [...b.keys()], b.comment, b.writable, Object.prototype.toString.call(b), [...b.values()].map((e: any) => [meta(e), e.contentSync().toString().slice(0, 24), e.compressedSize])];
  });
  t("ZipEntry.read", () => [...z.ZipEntry.read(native)].map((e: any) => e.name));
  t("native archive iterate", () => {
    const out: unknown[] = [];
    new z.ZipBuffer(native).forEach(function (this: unknown, e: any, n: string, b: unknown) {
      out.push([n, e.name, b instanceof z.ZipBuffer]);
    });
    return out;
  });
  // A DOS-only entry (no extended timestamp): its time is local time.
  const dosOnly = Buffer.from("504b0304140000080000aab96e57ac2a93d8020000000200000001000000616869504b01021403140000080000aab96e57ac2a93d80200000002000000010000000000000000000000a4810000000061504b050600000000010001002f000000210000000000", "hex");
  t("DOS time entry", () => meta(new z.ZipBuffer(dosOnly).get("a")));
  // A name that isn't UTF-8 is read as code page 437.
  const cp437 = Buffer.from(dosOnly);
  const dosCd = cp437.readUInt32LE(cp437.length - 6);
  cp437[30] = cp437[dosCd + 46] = 0x82;
  cp437[7] = cp437[dosCd + 9] = 0;
  t("CP437 name", () => {
    const b = new z.ZipBuffer(cp437);
    return [[...b.keys()], meta(b.get([...b.keys()][0]))];
  });

  // Streaming reads and entries.
  const big = Buffer.alloc(3 * 1024 * 1024 + 5, 7);
  const bigArchive = new z.ZipBuffer(Buffer.concat([...z.createZipArchiveSync([z.ZipEntry.createSync("big", big, { modified: when, method: "store" })])]));
  log(`contentIterator chunk sizes: ${JSON.stringify((await Array.fromAsync(bigArchive.get("big").contentIterator())).map((c: Buffer) => c.length))}`);
  const streamed = z.ZipEntry.createStream("s", [Buffer.from("abc"), new Uint8Array([100, 101, 102])], { modified: when, method: "store" });
  t("createStream before", () => streamed.size);
  t("createStream sync", () => [...streamed]);
  t("createStream contentSync", () => streamed.contentSync());
  const streamedBytes = Buffer.concat(await Array.fromAsync(z.createZipArchive([streamed])));
  t("createStream store", () => [streamedBytes.toString("hex"), streamed.size, streamed.compressedSize, streamed.crc32, streamed.method, streamed.flags]);
  await settle("createStream again", () => Array.fromAsync(z.createZipArchive([streamed])));
  const deflated = z.ZipEntry.createStream("s", (async function* () {
    yield Buffer.from("abc".repeat(1000));
    yield Buffer.from("def");
  })(), { modified: when });
  const deflatedBytes = Buffer.concat(await Array.fromAsync(z.createZipArchive([deflated])));
  t("createStream deflate", () => {
    const e = new z.ZipBuffer(deflatedBytes).get("s");
    return [meta(e), e.contentSync().toString().length, deflated.size, deflated.crc32, deflated.flags];
  });
  await settle("createStream bad chunk", () => Array.fromAsync(z.createZipArchive([z.ZipEntry.createStream("s", ["x"])])));
  t("createStream directory", () => z.ZipEntry.createStream("d/", []));
  t("createStream not iterable", () => z.ZipEntry.createStream("s", 5));

  // ZipBuffer as a map of entries.
  const wb = new z.ZipBuffer(dosOnly);
  wb.delete("a");
  await wb.add("q", Buffer.from("qq"), { modified: when });
  wb.addSync("r/", Buffer.alloc(0), { modified: when });
  const rewritten = await wb.toBuffer("cmt");
  t("ZipBuffer edit", () => [wb.size, [...wb.keys()], wb.has("q"), wb.has("a"), rewritten.toString("hex"), wb.toBufferSync({ comment: "cmt" }).equals(rewritten)]);
  t("ZipBuffer comment", () => new z.ZipBuffer(rewritten).comment);
  t("ZipBuffer keeps comment", () => new z.ZipBuffer(new z.ZipBuffer(rewritten).toBufferSync()).comment);
  wb.clear();
  t("ZipBuffer clear", () => wb.size);

  // Errors.
  const ok = Buffer.concat([...z.createZipArchiveSync([z.ZipEntry.createSync("a", Buffer.from("hello world ".repeat(10)), { modified: when, method: "store" })])]);
  const cd = ok.readUInt32LE(ok.length - 6);
  const damaged = (f: (b: Buffer) => void) => {
    const b = Buffer.from(ok);
    f(b);
    return b;
  };
  t("not a zip", () => new z.ZipBuffer(Buffer.from("nope")));
  t("ZipBuffer of a string", () => new z.ZipBuffer("x"));
  t("cut at the end", () => new z.ZipBuffer(ok.subarray(0, ok.length - 3)));
  t("cut at the front", () => new z.ZipBuffer(ok.subarray(10)));
  t("data in front", () => [...new z.ZipBuffer(Buffer.concat([Buffer.from("MZ prefix"), ok])).values()].map((e: any) => e.contentSync().length));
  t("bad local header", () => new z.ZipBuffer(damaged((b) => (b[0] = 0))));
  t("local and central crc", () => new z.ZipBuffer(damaged((b) => (b[14] ^= 1))));
  t("local and central method", () => new z.ZipBuffer(damaged((b) => (b[cd + 10] = 8))));
  t("crc mismatch", () => new z.ZipBuffer(damaged((b) => ((b[14] ^= 1), (b[cd + 16] ^= 1)))).get("a").contentSync());
  t("crc mismatch, verify false", () => new z.ZipBuffer(damaged((b) => ((b[14] ^= 1), (b[cd + 16] ^= 1)))).get("a").contentSync({ verify: false }).length);
  t("size mismatch", () => new z.ZipBuffer(damaged((b) => ((b[22] ^= 1), (b[cd + 24] ^= 1)))).get("a").contentSync());
  t("unknown method", () => new z.ZipBuffer(damaged((b) => ((b[8] = 14), (b[cd + 10] = 14)))).get("a").contentSync());
  t("encrypted", () => new z.ZipBuffer(damaged((b) => ((b[6] |= 1), (b[cd + 8] |= 1)))).get("a").contentSync());
  t("maxSize", () => new z.ZipBuffer(ok).get("a").contentSync({ maxSize: 5 }));
  await settle("maxSize async", () => new z.ZipBuffer(ok).get("a").content({ maxSize: 5 }));
  t("no such entry", () => new z.ZipBuffer(ok).get("nope"));
  t("get(5)", () => new z.ZipBuffer(ok).get(5));
  t("forEach(5)", () => new z.ZipBuffer(ok).forEach(5));
  t("empty filename", () => z.ZipEntry.createSync("", Buffer.alloc(0)));
  t("directory with data", () => z.ZipEntry.createSync("d/", Buffer.alloc(1)));
  t("bad method", () => z.ZipEntry.createSync("x", Buffer.alloc(1), { method: "lzma" }));
  t("data string", () => z.ZipEntry.createSync("x", "str"));
  t("bad mode", () => z.ZipEntry.createSync("x", Buffer.alloc(1), { mode: -1 }));
  t("bad modified", () => z.ZipEntry.createSync("x", Buffer.alloc(1), { modified: 5 }));
  t("filename 5", () => z.ZipEntry.createSync(5, Buffer.alloc(1)));
  t("long name", () => z.ZipEntry.createSync("x".repeat(70000), Buffer.alloc(0)));
  t("symlink target 5", () => z.ZipEntry.createSymlink("l", 5));
  t("long archive comment", () => z.createZipArchiveSync([], { comment: "x".repeat(70000) }).next());
  t("archive of 5", () => z.createZipArchiveSync([5]).next());
  t("negative baseOffset", () => z.createZipArchiveSync([], { baseOffset: -1 }).next());

  // ZipFile over the file system.
  fs.writeFileSync("zip-test.zip", ok);
  const f = z.ZipFile.openSync("zip-test.zip");
  t("ZipFile read-only", () => [f.writable, f.size, [...f.keys()], f.comment, Object.prototype.toString.call(f), f.getSync("a").contentSync().length]);
  t("ZipFile addSync read-only", () => f.addSync("b", Buffer.from("x")));
  await settle("ZipFile delete read-only", () => f.delete("a"));
  const held = f.getSync("a");
  f.closeSync();
  t("ZipFile closed", () => f.has("a"));
  await settle("ZipFile closed get", () => f.get("a"));
  t("ZipFile closed entry", () => held.contentSync());
  t("ZipFile closeSync twice", () => f.closeSync());
  t("ZipFile missing", () => z.ZipFile.openSync("nope.zip"));
  await settle("ZipFile missing async", () => z.ZipFile.open("nope.zip"));
  t("ZipFile writable 1", () => z.ZipFile.openSync("zip-test.zip", { writable: 1 }));
  const g = z.ZipFile.openSync("zip-test.zip", { writable: true });
  g.addSync("b", Buffer.from("bee"), { modified: when });
  t("ZipFile addSync", () => [[...g.keys()], fs.readFileSync("zip-test.zip").toString("hex")]);
  await g.add("c", Buffer.from("sea"), { modified: when });
  t("ZipFile add", () => [[...g.keys()], fs.readFileSync("zip-test.zip").toString("hex"), g.getSync("c").contentSync().toString()]);
  t("ZipFile deleteSync", () => [g.deleteSync("a"), g.deleteSync("zz"), [...g.keys()], fs.readFileSync("zip-test.zip").toString("hex")]);
  t("ZipFile reads back", () => [...new z.ZipBuffer(fs.readFileSync("zip-test.zip")).entries()].map(([n, e]: [string, any]) => [n, e.contentSync().toString()]));
  t("ZipFile compactSync", () => g.compactSync("c").toString("hex"));
  log(`ZipFile compact stream: ${Buffer.concat(await Array.fromAsync(g.compact())).toString("hex")}`);
  const names: string[] = [];
  for await (const e of g) names.push(e.name);
  t("ZipFile async iterate", () => [names, [...g.entriesSync()].map(([n, e]: [string, any]) => [n, e.size])]);
  log(`ZipFile stream: ${JSON.stringify((await Array.fromAsync(await g.stream("c"))).map(String))}`);
  await g.close();
  t("ZipFile close twice", () => typeof g.close().then);
  const streamedInto = z.ZipFile.openSync("zip-test.zip", { writable: true });
  const late = z.ZipEntry.createStream("late", [Buffer.from("late")], { modified: when, method: "store" });
  await streamedInto.addEntry(late);
  t("ZipFile addEntry stream", () => [late.size, late.contentSync().toString(), fs.readFileSync("zip-test.zip").toString("hex")]);
  streamedInto.closeSync();
  fs.rmSync("zip-test.zip");

  // zipFiles over a tree.
  fs.mkdirSync("zip-tree/sub", { recursive: true });
  fs.writeFileSync("zip-tree/a.txt", "aaa");
  fs.writeFileSync("zip-tree/sub/b.txt", "b".repeat(64));
  fs.utimesSync("zip-tree/a.txt", 1700000000, 1700000000);
  const tree = Buffer.concat(await Array.fromAsync(z.zipFiles(new Map([["zip-tree/a.txt", "a.txt"], ["zip-tree/sub", "sub"], ["zip-tree/sub/b.txt", "sub/b.txt"]]))));
  t("zipFiles", () => [...new z.ZipBuffer(tree).values()].map((e: any) => [e.name, e.size, e.mode, e.isDirectory, e.method, e.modified.getTime() === when.getTime() || e.name !== "a.txt", e.contentSync().toString().length]));
  await settle("zipFiles missing", () => Array.fromAsync(z.zipFiles([["zip-tree/none", "x"]])));
  t("zipFiles followSymlinks 1", () => z.zipFiles([], { followSymlinks: 1 }));
  fs.rmSync("zip-tree", { recursive: true });
}
