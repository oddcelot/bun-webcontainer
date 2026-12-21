// `Bun.Archive` (Bun 1.5): create and read tar, tar.gz and zip archives, and extract them into the project's files.
// Bun's is Rust (bun/src/tar, bun/src/zip, bun/src/runtime/api/Archive.rs). This is a JS version of what programs
// use, with Bun's options, checks and messages:
//
// - A tarball is written as Bun writes it, byte for byte: ustar headers, a pax header for a long path or one that
//   isn't ASCII, padded to a 10 KiB record. gzip and zip compress with fflate (and Bun's zstd in compress-wasm), so
//   their bytes differ from Bun's; each side reads the other's.
// - A zip archive has Bun's headers (UTF-8 names, Unix modes, an extended timestamp, DOS time in local time), stores
//   a file that compression doesn't make smaller, and stores a first `mimetype` entry as EPUB needs.
// - Reading takes tar (ustar, pax, GNU long names), gzip (also gzipped more than once) and zip (store, deflate, zstd;
//   Zip64), checks each zip entry's CRC-32, and names without the UTF-8 flag in UTF-8, else CP437 or `encoding`.
//
// Not here: encrypted zip entries (`password` is checked, then they reject with ERR_ZIP_UNSUPPORTED_FEATURE), Deflate64,
// code pages other than those TextDecoder knows, Bun's limits on decompressed size, and its checks for zip archives
// that tools read in different ways. The project's files have no permissions or symlinks: `extract()` writes files
// and directories with their modification times and skips symlinks.
import * as fflate from "fflate";
import { codeError } from "./node/errors";
import { Glob } from "./glob";
import { bunZstdCompress, bunZstdDecompress } from "./compress";
import { Buffer } from "./node/buffer";
import nodePath from "./node/path";

type Fs = {
  mkdirSync(p: string, o?: object): unknown;
  writeFileSync(p: string, d: Uint8Array): void;
  statSync(p: string): { isDirectory(): boolean; mode: number; mtimeMs: number };
  utimesSync(p: string, a: number | Date, m: number | Date): void;
  rmSync(p: string, o?: object): void;
  existsSync(p: string): boolean;
};
type BunFileLike = Blob & { name: string; bytes(): Promise<Uint8Array> };
export type ArchiveHost = { fs: () => Fs; isBunFile: (v: unknown) => v is BunFileLike };

const typeError = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", message);
const zipError = (code: string, message: string) => codeError(Error, code, message);
const enc = new TextEncoder();
const isAscii = (b: Uint8Array) => b.every((x) => x < 0x80);

// ───────────────────────────── CRC-32 ─────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ───────────────────────────── entries ─────────────────────────────

/** A file of a new archive. Its contents are read when the archive is made (a Bun.file's each time). */
type NewEntry = { path: string; data: Uint8Array | Blob; mode: number | undefined; lastModified?: number; isDirectory: boolean };

/** A file read from an archive. */
type ReadEntry = { path: string; kind: "file" | "directory" | "symlink" | "other"; mode: number; mtime: number; data: () => Promise<Uint8Array>; size: number; link?: string };

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

// ───────────────────────────── tar: write ─────────────────────────────

const BLOCK = 512;
const RECORD = 10240;
const NAME_LEN = 100;
const PREFIX_LEN = 155;
const USTAR_MTIME_MAX = 2 ** 33 - 1;

/** The first `/` that leaves a name of at most 100 bytes behind a prefix that is not empty. */
function splitPoint(path: Uint8Array): number | undefined {
  const find = (from: number) => {
    const i = path.indexOf(0x2f, from);
    return i < 0 ? undefined : i;
  };
  let at = find(Math.max(0, path.length - (NAME_LEN + 1)));
  if (at === undefined) return undefined;
  if (at === 0) {
    at = find(1);
    if (at === undefined) return undefined;
  }
  return at + 1 < path.length && at <= PREFIX_LEN ? at : undefined;
}

const fitsInUstar = (path: Uint8Array) => path.length <= NAME_LEN || splitPoint(path) !== undefined;

/** A stand-in name for readers that don't know pax. `insert` becomes the last directory. */
function ustarEntryName(src: Uint8Array, insert?: Uint8Array): Uint8Array {
  const insertLength = insert ? insert.length + 2 : 0;
  if (src.length < NAME_LEN && !insert) return src;
  const at = (i: number) => (i >= 0 && i < src.length ? src[i] : 0);
  let needSlash = false;
  let filenameEnd = src.length;
  for (;;) {
    if (filenameEnd > 0 && at(filenameEnd - 1) === 0x2f) filenameEnd--;
    else if (filenameEnd > 1 && at(filenameEnd - 1) === 0x2e && at(filenameEnd - 2) === 0x2f) filenameEnd -= 2;
    else break;
    needSlash = true;
  }
  const out: number[] = [];
  if (filenameEnd === 0) {
    if (insert) out.push(...insert);
    out.push(0x2f);
    return Uint8Array.from(out);
  }
  let suffixLength = NAME_LEN - 2 - (needSlash ? 1 : 0);
  let filename = Math.max(0, filenameEnd - 1);
  while (filename > 0 && at(filename) !== 0x2f) filename--;
  if (at(filename) === 0x2f && filename < filenameEnd - 1) filename++;
  suffixLength = Math.max(0, suffixLength - insertLength);
  filenameEnd = Math.min(filenameEnd, filename + suffixLength);
  suffixLength = Math.max(0, suffixLength - Math.max(0, filenameEnd - filename));
  const directoryEnd = (start: number, limit: number) => {
    let end = Math.max(Math.min(limit, filename), start);
    while (end > start && at(end) !== 0x2f) end--;
    if (end < filename && at(end) === 0x2f) end++;
    return end;
  };
  const prefixEnd = directoryEnd(0, PREFIX_LEN - 1);
  const suffixEnd = directoryEnd(prefixEnd, prefixEnd + suffixLength);
  out.push(...src.subarray(0, suffixEnd));
  if (insert) out.push(...insert, 0x2f);
  out.push(...src.subarray(filename, filenameEnd));
  if (needSlash) out.push(0x2f);
  return Uint8Array.from(out);
}

/** The name of the pax header's own entry: `dir/PaxHeader/file` for `dir/file`. */
function paxAttributeName(src: Uint8Array): Uint8Array {
  if (!src.length) return enc.encode("PaxHeader/blank");
  let end = src.length;
  for (;;) {
    const slash = end > 0 && src[end - 1] === 0x2f;
    const slashDot = end > 1 && src[end - 1] === 0x2e && src[end - 2] === 0x2f;
    if (!slash && !slashDot) break;
    end--;
  }
  if (end === 0) return enc.encode("/PaxHeader/rootdir");
  if (end === 1 && src[0] === 0x2e) return enc.encode("PaxHeader/currentdir");
  return ustarEntryName(src.subarray(0, end), enc.encode("PaxHeader"));
}

/** `<length> <key>=<value>\n`, where the length counts its own digits too. */
function paxRecord(key: string, value: Uint8Array): Uint8Array {
  const without = key.length + value.length + 3;
  let digits = String(without).length;
  if (without + digits >= 10 ** digits) digits++;
  const length = without + digits;
  return concat([enc.encode(`${length} ${key}=`), value, enc.encode("\n")]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function octal(block: Uint8Array, at: number, width: number, value: number) {
  if (value < 0) return block.fill(0x30, at, at + width);
  const s = Math.floor(value).toString(8);
  if (s.length > width) return block.fill(0x37, at, at + width);
  block.set(enc.encode(s.padStart(width, "0")), at);
}

/** A number too long for `digits` overwrites its terminator, and base-256 takes what still won't fit. */
function number(block: Uint8Array, at: number, field: number, digits: number, value: number, strict: boolean) {
  if (strict) return octal(block, at, digits, value);
  if (value >= 0) for (let width = digits; width <= field; width++) if (value < 8 ** width) return octal(block, at, width, value);
  let left = BigInt(Math.floor(value));
  for (let i = field - 1; i >= 0; i--) {
    block[at + i] = Number(left & 0xffn);
    left >>= 8n;
  }
  block[at] |= 0x80;
}

function tarHeader(name: Uint8Array, perm: number, size: number, mtime: number, typeflag: string, strict: boolean): Uint8Array {
  const h = new Uint8Array(BLOCK);
  for (const at of [100, 108, 116, 329, 337]) h.set(enc.encode("000000 "), at);
  h.set(enc.encode("00000000000 "), 124);
  h.set(enc.encode("00000000000 "), 136);
  h.fill(0x20, 148, 156);
  h.set(enc.encode("ustar\u000000"), 257);
  if (name.length <= NAME_LEN) h.set(name, 0);
  else {
    const at = splitPoint(name);
    if (at !== undefined) {
      h.set(name.subarray(0, at), 345);
      h.set(name.subarray(at + 1), 0);
    }
  }
  number(h, 100, 8, 6, perm & 0o7777, strict);
  number(h, 124, 12, 11, size, strict);
  number(h, 136, 11, 11, mtime, strict);
  h[156] = typeflag.charCodeAt(0);
  let sum = 0;
  for (const b of h) sum += b;
  h[154] = 0;
  octal(h, 148, 6, sum);
  return h;
}

const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

/** Bun's tarball: "restricted pax", regular files only, padded to a 10 KiB record. */
function writeTar(files: { path: string; data: Uint8Array; perm: number; mtime: number }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let written = 0;
  const put = (b: Uint8Array) => {
    parts.push(b);
    written += b.length;
  };
  for (const f of files) {
    const path = enc.encode(f.path);
    const isDirectory = path.at(-1) === 0x2f;
    let name: Uint8Array = path;
    let pax: Uint8Array[] = [];
    if (!isAscii(path)) pax.push(paxRecord("hdrcharset", enc.encode("BINARY")));
    if (!isAscii(path) || !fitsInUstar(path)) {
      if (path.includes(0x0a)) {
        // npm's reader doesn't take such a path from a pax header: a GNU header has it.
        pax = [];
        put(tarHeader(enc.encode("././@LongLink"), 0o644, path.length + 1, 0, "L", true));
        put(path);
        put(new Uint8Array(padding(path.length + 1) + 1));
      } else pax.push(paxRecord("path", path));
      let short = ustarEntryName(path);
      if (!isDirectory && short.at(-1) === 0x2f) short = concat([short.subarray(0, -1), enc.encode(".")]);
      name = short;
    }
    if (!(f.mtime >= 0 && f.mtime < USTAR_MTIME_MAX)) pax.push(paxRecord("mtime", enc.encode(String(f.mtime))));
    if (pax.length) {
      const body = concat(pax);
      put(tarHeader(paxAttributeName(name), f.perm & 0o777, body.length, Math.min(Math.max(f.mtime, 0), USTAR_MTIME_MAX), "x", true));
      put(body);
      put(new Uint8Array(padding(body.length)));
    }
    put(tarHeader(name, f.perm, f.data.length, f.mtime, "0", false));
    put(f.data);
    put(new Uint8Array(padding(f.data.length)));
  }
  put(new Uint8Array(2 * BLOCK));
  const over = written % RECORD;
  if (over) put(new Uint8Array(RECORD - over));
  return concat(parts);
}

// ───────────────────────────── tar: read ─────────────────────────────

const cString = (b: Uint8Array) => {
  const end = b.indexOf(0);
  return b.subarray(0, end < 0 ? b.length : end);
};
const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
const utf8 = new TextDecoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function parseNumber(b: Uint8Array): number {
  if (b[0] & 0x80) {
    let v = BigInt(b[0] & 0x7f);
    for (let i = 1; i < b.length; i++) v = (v << 8n) | BigInt(b[i]);
    return Number(v);
  }
  const s = latin1(cString(b)).trim();
  return s ? Number.parseInt(s, 8) || 0 : 0;
}

function tarChecksumOk(h: Uint8Array): boolean {
  const stored = parseNumber(h.subarray(148, 156));
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : h[i];
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  return stored === unsigned || stored === signed;
}

const looksLikeTar = (b: Uint8Array) => b.length >= BLOCK && !b.subarray(0, BLOCK).every((x) => x === 0) && tarChecksumOk(b.subarray(0, BLOCK));

function readTar(b: Uint8Array): ReadEntry[] {
  const out: ReadEntry[] = [];
  let longName: string | undefined;
  let longLink: string | undefined;
  let pax: Record<string, string> = {};
  const truncated = () => new Error("Truncated tar archive detected while skipping data");
  for (let o = 0; o < b.length; ) {
    // A block cut short.
    if (o + BLOCK > b.length) throw truncated();
    const h = b.subarray(o, o + BLOCK);
    if (h.every((x) => x === 0)) break;
    if (!tarChecksumOk(h)) throw new Error("Damaged tar archive (bad header checksum)");
    const type = String.fromCharCode(h[156] || 0x30);
    let size = parseNumber(h.subarray(124, 136));
    if (pax.size !== undefined && type !== "x" && type !== "g") size = Number(pax.size);
    const start = o + BLOCK;
    const end = start + size;
    if (end > b.length) throw truncated();
    const body = b.subarray(start, end);
    o = end + padding(size);
    if (o > b.length) throw truncated();
    if (type === "x" || type === "g") {
      if (type === "x") pax = { ...pax, ...parsePax(body) };
      continue;
    }
    if (type === "L") {
      longName = utf8.decode(cString(body));
      continue;
    }
    if (type === "K") {
      longLink = utf8.decode(cString(body));
      continue;
    }
    const isUstar = latin1(h.subarray(257, 262)) === "ustar";
    const prefix = isUstar ? cString(h.subarray(345, 500)) : new Uint8Array(0);
    const rawName = cString(h.subarray(0, 100));
    const name = pax.path ?? longName ?? utf8.decode(prefix.length ? concat([prefix, enc.encode("/"), rawName]) : rawName);
    const link = pax.linkpath ?? longLink ?? utf8.decode(cString(h.subarray(157, 257)));
    const mtime = pax.mtime !== undefined ? Number(pax.mtime) : parseNumber(h.subarray(136, 148));
    const mode = parseNumber(h.subarray(100, 108));
    const kind = type === "5" || ((type === "0" || type === "7") && name.endsWith("/")) ? "directory" : type === "0" || type === "7" ? "file" : type === "2" ? "symlink" : "other";
    const data = body.slice();
    out.push({ path: name, kind, mode, mtime: mtime * 1000, size: kind === "file" ? data.length : 0, data: async () => data, link });
    longName = longLink = undefined;
    pax = {};
  }
  return out;
}

function parsePax(body: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  let at = 0;
  while (at < body.length) {
    const sp = body.indexOf(0x20, at);
    if (sp < 0) break;
    const length = Number.parseInt(latin1(body.subarray(at, sp)), 10);
    if (!(length > 0)) break;
    const record = body.subarray(sp + 1, at + length - 1);
    const eq = record.indexOf(0x3d);
    if (eq >= 0) out[latin1(record.subarray(0, eq))] = utf8.decode(record.subarray(eq + 1));
    at += length;
  }
  return out;
}

// ───────────────────────────── gzip ─────────────────────────────

const isGzip = (b: Uint8Array) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;

/** gzip with the header Bun writes: no time, no extra flags, an unknown system. */
function gzip(b: Uint8Array, level: number): Uint8Array {
  const out = fflate.gzipSync(b, { level: Math.min(level, 9) as 9, mtime: 0 });
  out.set([0, 0, 0, 0, 0, 0xff], 4);
  return out;
}

/** Each gzip layer off. */
function gunzipAll(b: Uint8Array): Uint8Array {
  while (isGzip(b)) b = fflate.gunzipSync(b);
  return b;
}

// ───────────────────────────── zip: write ─────────────────────────────

/** Bun's path of a zip entry: `/` for `\`, no leading `/`, `.` and `..` resolved, `C_` for a drive. */
function zipPath(key: string): string {
  let p = key.replace(/\\/g, "/");
  const isDirectory = p.endsWith("/");
  if (/^[A-Za-z]:/.test(p)) p = p[0] + "_" + p.slice(2);
  const names: string[] = [];
  for (const n of p.split("/")) {
    if (!n || n === ".") continue;
    if (n === "..") names.pop();
    else names.push(n);
  }
  const joined = names.join("/");
  return isDirectory && joined ? joined + "/" : joined;
}

function dosTime(ms: number): [number, number] {
  const d = new Date(ms);
  const year = d.getFullYear();
  if (year < 1980) return [0, (1 << 5) | 1];
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

type ZipFileIn = { path: string; data: Uint8Array; mode: number; mtime: number; isDirectory: boolean };

async function writeZip(files: ZipFileIn[], method: "deflate" | "store" | "zstd", level: number | undefined): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [i, f] of files.entries()) {
    const name = enc.encode(f.path);
    const crc = f.isDirectory ? 0 : crc32(f.data);
    let stored = f.data;
    let m = 0;
    // EPUB and OpenDocument need a first `mimetype` stored.
    const isMimetype = i === 0 && f.path === "mimetype";
    if (!f.isDirectory && f.data.length && !isMimetype && method !== "store") {
      const packed = method === "zstd" ? new Uint8Array(await bunZstdCompress(f.data, { level: level ?? 3 })) : fflate.deflateSync(f.data, { level: Math.min(level ?? 6, 9) as 9 });
      // A file of up to 1 MiB that would not get smaller is stored.
      if (packed.length < f.data.length || f.data.length > 1 << 20) [stored, m] = [packed, method === "zstd" ? 93 : 8];
    }
    const version = m === 93 ? 63 : 20;
    const [time, date] = dosTime(f.mtime);
    const extra = isMimetype ? new Uint8Array(0) : new Uint8Array(9);
    if (extra.length) {
      const e = new DataView(extra.buffer);
      e.setUint16(0, 0x5455, true);
      e.setUint16(2, 5, true);
      e.setUint8(4, 1);
      e.setUint32(5, Math.max(0, Math.floor(f.mtime / 1000)) >>> 0, true);
    }
    const loc = new Uint8Array(30 + name.length + extra.length);
    const l = new DataView(loc.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(4, version, true);
    l.setUint16(6, 0x800, true);
    l.setUint16(8, m, true);
    l.setUint16(10, time, true);
    l.setUint16(12, date, true);
    l.setUint32(14, crc, true);
    l.setUint32(18, stored.length, true);
    l.setUint32(22, f.data.length, true);
    l.setUint16(26, name.length, true);
    l.setUint16(28, extra.length, true);
    loc.set(name, 30);
    loc.set(extra, 30 + name.length);
    const cen = new Uint8Array(46 + name.length + extra.length);
    const c = new DataView(cen.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 0x300 | version, true);
    c.setUint16(6, version, true);
    c.setUint16(8, 0x800, true);
    c.setUint16(10, m, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, stored.length, true);
    c.setUint32(24, f.data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.length, true);
    c.setUint32(38, ((((f.isDirectory ? S_IFDIR : S_IFREG) | (f.mode & 0o777)) << 16) | (f.isDirectory ? 0x10 : 0)) >>> 0, true);
    c.setUint32(42, offset, true);
    cen.set(name, 46);
    cen.set(extra, 46 + name.length);
    parts.push(loc, stored);
    central.push(cen);
    offset += loc.length + stored.length;
  }
  const cd = concat(central);
  const eocd = new Uint8Array(22);
  const e = new DataView(eocd.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, cd.length, true);
  e.setUint32(16, offset, true);
  return concat([...parts, cd, eocd]);
}

// ───────────────────────────── zip: read ─────────────────────────────

const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
const cp437 = (b: Uint8Array) => Array.from(b, (x) => (x < 0x80 ? String.fromCharCode(x) : CP437_HIGH[x - 0x80])).join("");

const isZip = (b: Uint8Array) => findEocd(b) >= 0;

function findEocd(b: Uint8Array): number {
  for (let at = b.length - 22; at >= Math.max(0, b.length - 22 - 0xffff); at--)
    if (b[at] === 0x50 && b[at + 1] === 0x4b && b[at + 2] === 5 && b[at + 3] === 6) return at;
  return -1;
}

function readZip(b: Uint8Array, opts: ReadOptions): ReadEntry[] {
  const invalid = (why: string) => zipError("ERR_ZIP_INVALID_ARCHIVE", `invalid ZIP archive: ${why}`);
  const eocd = findEocd(b);
  if (eocd < 0) throw invalid("no end of central directory record found");
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);
  // Zip64: its locator is right before the end record.
  if (eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50) {
    const at = Number(dv.getBigUint64(eocd - 12, true));
    if (at + 56 <= b.length && dv.getUint32(at, true) === 0x06064b50) {
      count = Number(dv.getBigUint64(at + 32, true));
      cdSize = Number(dv.getBigUint64(at + 40, true));
      cdOffset = Number(dv.getBigUint64(at + 48, true));
    }
  }
  // Data in front of the archive (a self-extracting executable) moves every offset.
  const shift = Math.max(0, eocd - cdSize - cdOffset);
  const out: ReadEntry[] = [];
  let o = cdOffset + shift;
  for (let i = 0; i < count; i++) {
    if (o + 46 > b.length || dv.getUint32(o, true) !== 0x02014b50) throw invalid("bad central directory entry");
    const madeBy = dv.getUint16(o + 4, true) >> 8;
    const flags = dv.getUint16(o + 8, true);
    const method = dv.getUint16(o + 10, true);
    const time = dv.getUint16(o + 12, true);
    const date = dv.getUint16(o + 14, true);
    const crc = dv.getUint32(o + 16, true);
    let csize = dv.getUint32(o + 20, true);
    let usize = dv.getUint32(o + 24, true);
    const nlen = dv.getUint16(o + 28, true);
    const xlen = dv.getUint16(o + 30, true);
    const commentLength = dv.getUint16(o + 32, true);
    const attrs = dv.getUint32(o + 38, true);
    let local = dv.getUint32(o + 42, true);
    const rawName = b.subarray(o + 46, o + 46 + nlen);
    const extra = b.subarray(o + 46 + nlen, o + 46 + nlen + xlen);
    o += 46 + nlen + xlen + commentLength;
    let mtime: number | undefined;
    let unicodeName: string | undefined;
    for (let x = 0; x + 4 <= extra.length; ) {
      const id = extra[x] | (extra[x + 1] << 8);
      const len = extra[x + 2] | (extra[x + 3] << 8);
      const body = extra.subarray(x + 4, x + 4 + len);
      const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
      if (id === 0x0001) {
        let at = 0;
        if (usize === 0xffffffff && at + 8 <= len) (usize = Number(bv.getBigUint64(at, true))), (at += 8);
        if (csize === 0xffffffff && at + 8 <= len) (csize = Number(bv.getBigUint64(at, true))), (at += 8);
        if (local === 0xffffffff && at + 8 <= len) local = Number(bv.getBigUint64(at, true));
      } else if (id === 0x5455 && len >= 5 && body[0] & 1) mtime = bv.getUint32(1, true) * 1000;
      else if (id === 0x7075 && len >= 5) unicodeName = utf8.decode(body.subarray(5));
      x += 4 + len;
    }
    let name: string;
    if (flags & 0x800) name = utf8.decode(rawName);
    else if (unicodeName !== undefined) name = unicodeName;
    else if (opts.encoding) {
      try {
        name = new TextDecoder(opts.encoding, { fatal: true }).decode(rawName);
      } catch {
        throw codeError(TypeError, "ERR_ENCODING_INVALID_ENCODED_DATA", `The encoded data was not valid for encoding ${opts.encoding}`);
      }
    } else {
      try {
        name = utf8Fatal.decode(rawName);
      } catch {
        name = cp437(rawName);
      }
    }
    if (mtime === undefined) {
      const d = new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
      mtime = d.getTime();
    }
    const unixMode = madeBy === 3 ? attrs >>> 16 : 0;
    const type = unixMode & 0o170000;
    const kind = type === S_IFLNK ? "symlink" : type === S_IFDIR || name.endsWith("/") || (madeBy !== 3 && attrs & 0x10) ? "directory" : "file";
    const at = local + shift;
    const entry: ReadEntry = {
      path: name,
      kind,
      mode: unixMode & 0o7777,
      mtime,
      size: kind === "file" ? usize : 0,
      data: async () => {
        if (at + 30 > b.length || dv.getUint32(at, true) !== 0x04034b50) throw invalid("bad local file header");
        const start = at + 30 + dv.getUint16(at + 26, true) + dv.getUint16(at + 28, true);
        if (start + csize > b.length) throw invalid("an entry goes past the end of the archive");
        if (flags & 1) {
          if (opts.password === undefined) throw zipError("ERR_ZIP_MISSING_PASSWORD", `"${name}" is encrypted, and there is no password`);
          throw zipError("ERR_ZIP_UNSUPPORTED_FEATURE", `"${name}" is encrypted, which the playground can't decrypt`);
        }
        const packed = b.subarray(start, start + csize);
        let data: Uint8Array;
        if (method === 0) data = packed.slice();
        else if (method === 8) data = fflate.inflateSync(packed);
        else if (method === 93) data = new Uint8Array(await bunZstdDecompress(packed));
        else throw zipError("ERR_ZIP_UNSUPPORTED_FEATURE", `"${name}" uses compression method ${method}`);
        if (data.length !== usize || crc32(data) !== crc) throw zipError("ERR_ZIP_ENTRY_CORRUPT", `"${name}" does not match its size or CRC-32`);
        return data;
      },
    };
    if (kind === "symlink") entry.link = "";
    out.push(entry);
  }
  return out;
}

// ───────────────────────────── archive ─────────────────────────────

type ReadOptions = { format?: "tar" | "zip"; password?: unknown; encoding?: string };

type State =
  | { kind: "new"; format: "tar" | "zip"; entries: NewEntry[]; compress?: string; level?: number }
  | { kind: "data"; data: Uint8Array | Blob; read: ReadOptions; compress?: string; level?: number };

const CODE_PAGES = new Set(["cp437", "cp720", "cp737", "cp775", "cp850", "cp852", "cp855", "cp857", "cp862", "cp874", "cp932", "cp936", "cp949", "cp950", "cp1258", "ibm437", "ibm720", "ibm737", "ibm775", "ibm850", "ibm852", "ibm855", "ibm857", "ibm862"]);

const formatSize = (n: number) => {
  if (n === 0) return "0 KB";
  if (n < 512) return `${n} bytes`;
  const mag = Math.min(Math.floor(Math.floor(Math.log2(n)) / 9), 8);
  const v = n / 1000 ** mag;
  if (mag === 0) return `${(v / 1000).toFixed(2)} KB`;
  return `${v.toFixed(Math.abs(v - Math.trunc(v)) <= 0.1 ? 1 : 2)} ${" KMGTPEZY"[mag]}B`;
};

const isBytes = (v: unknown): v is ArrayBufferView | ArrayBufferLike => ArrayBuffer.isView(v) || v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer);
const bytesOf = (v: ArrayBufferView | ArrayBufferLike) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice() : new Uint8Array(v as ArrayBuffer).slice());

export function makeArchive(host: ArchiveHost) {
  const states = new WeakMap<object, State>();
  const stateOf = (self: unknown): State => {
    const s = states.get(self as object);
    if (!s) throw codeError(TypeError, "ERR_INVALID_THIS", "Expected this to be instanceof Archive");
    return s;
  };

  /** The entries of `input`, an object of files, as Bun's constructor reads them. */
  function readEntries(input: Record<string, unknown>, format: "tar" | "zip"): NewEntry[] {
    const what = format === "zip" ? "zip archive" : "tarball";
    const entries: NewEntry[] = [];
    // Zip paths: files, and directories (named, or holding a file).
    const files = new Set<string>();
    const named = new Set<string>();
    const dirs = new Set<string>();
    for (const key of Object.keys(input)) {
      let value = input[key];
      let mode: number | undefined;
      const isInit = value !== null && typeof value === "object" && !(value instanceof Blob) && !isBytes(value) && (format === "zip" || (value as { data?: unknown }).data !== undefined);
      if (isInit) {
        const init = value as { data?: unknown; mode?: unknown };
        if (init.mode !== undefined) {
          if (typeof init.mode !== "number" || !Number.isInteger(init.mode) || init.mode < 0 || init.mode > 0o177777) throw typeError("Archive: mode must be an integer between 0 and 0o177777");
          mode = init.mode & 0o777;
        }
        value = init.data;
        if (typeof value !== "string" && !(value instanceof Blob) && !isBytes(value)) throw typeError(`Failed to create ${what}: "${key}" needs a string, a Blob or a buffer for its data`);
      }
      const data = value instanceof Blob ? value : isBytes(value) ? bytesOf(value) : enc.encode(String(value));
      const isDirectory = key.endsWith("/");
      const size = data instanceof Blob ? data.size : data.length;
      if (isDirectory && size) throw typeError(`Failed to create ${what}: "${key}" is a directory and cannot have contents`);
      let path = key;
      if (format === "zip") {
        path = zipPath(key);
        const plain = path.replace(/\/$/, "");
        const clash = (name: string) => typeError(`Failed to create zip archive: more than one key stands for "${name}"`);
        if (files.has(plain) || named.has(plain) || (!isDirectory && dirs.has(plain))) throw clash(plain);
        for (let i = plain.indexOf("/"); i >= 0; i = plain.indexOf("/", i + 1)) {
          const parent = plain.slice(0, i);
          if (files.has(parent)) throw clash(parent);
          dirs.add(parent);
        }
        (isDirectory ? named : files).add(plain);
        if (isDirectory) dirs.add(plain);
      }
      const lastModified = value instanceof File && !host.isBunFile(value as unknown) ? (value as File).lastModified : undefined;
      entries.push({ path, data, mode, lastModified, isDirectory });
    }
    return entries;
  }
  /** The contents of a new archive's entry, read now (a Bun.file rejects if it's missing). */
  async function contents(e: NewEntry): Promise<{ data: Uint8Array; mode: number; mtime: number }> {
    const now = Date.now();
    if (host.isBunFile(e.data)) {
      const data = await e.data.bytes();
      const st = host.fs().statSync("/" + e.data.name);
      return { data, mode: e.mode ?? st.mode & 0o777, mtime: st.mtimeMs };
    }
    const data = e.data instanceof Blob ? new Uint8Array(await e.data.arrayBuffer()) : e.data;
    return { data, mode: e.mode ?? 0o644, mtime: e.lastModified ?? now };
  }

  async function newBytes(s: Extract<State, { kind: "new" }>): Promise<Uint8Array> {
    const files = await Promise.all(s.entries.map(async (e) => ({ e, ...(await contents(e)) })));
    if (s.format === "zip")
      return writeZip(
        files.map(({ e, data, mode, mtime }) => ({ path: e.path, data, mode: e.isDirectory ? (e.mode ?? 0o755) : mode, mtime, isDirectory: e.isDirectory })),
        (s.compress as "deflate" | "store" | "zstd") ?? "deflate",
        s.level,
      );
    const tar = writeTar(files.map(({ e, data, mode, mtime }) => ({ path: e.path, data, perm: mode, mtime: Math.floor(mtime / 1000) })));
    return s.compress === "gzip" ? gzip(tar, s.level ?? 6) : tar;
  }

  /** The archive's bytes, as `bytes()` gives them. */
  async function bytesOfState(s: State): Promise<Uint8Array> {
    if (s.kind === "new") return newBytes(s);
    const data = s.data instanceof Blob ? new Uint8Array(await ((s.data as BunFileLike).bytes?.() ?? s.data.arrayBuffer().then((b) => new Uint8Array(b)))) : s.data;
    if (s.read.format === "tar" && !looksLikeTar(gunzipAll(data))) throw new Error("Unrecognized archive format");
    return s.compress === "gzip" && !isGzip(data) ? gzip(data, s.level ?? 6) : data;
  }

  /** The entries of an existing archive (or of a new one, made first). */
  async function entriesOf(s: State): Promise<ReadEntry[]> {
    const bytes = await bytesOfState(s);
    const read = s.kind === "data" ? s.read : {};
    return readBytes(bytes, read);
  }

  function readBytes(bytes: Uint8Array, read: ReadOptions): ReadEntry[] {
    if (read.format === "zip") {
      if (!isZip(bytes)) throw zipError("ERR_ZIP_INVALID_ARCHIVE", "invalid ZIP archive: no end of central directory record found");
      return readZip(bytes, read);
    }
    // A zip archive starts with one of its signatures: one without its end record is damaged.
    if (read.format !== "tar" && bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && [3, 5, 7].includes(bytes[2]) && bytes[3] === bytes[2] + 1) return readZip(bytes, read);
    const inner = gunzipAll(bytes);
    if (looksLikeTar(inner)) {
      if (read.password !== undefined) throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", "The password option is for zip archives, and this is a tarball");
      if (read.encoding !== undefined) throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", "The encoding option is for zip archives, and this is a tarball");
      return readTar(inner);
    }
    if (read.format !== "tar" && isZip(inner)) return readZip(inner, read);
    throw new Error("Unrecognized archive format");
  }

  /** Where an entry is extracted to, relative to the target: `/a` and `../a` become `a`, `\` is `/`. */
  function extractPath(path: string): string {
    const names: string[] = [];
    for (const n of path.replace(/\\/g, "/").split("/")) {
      if (!n || n === ".") continue;
      if (n === "..") names.pop();
      else names.push(n);
    }
    return names.join("/");
  }

  function globs(glob: unknown, where: string): ((path: string, isDirectory: boolean) => boolean) | undefined {
    if (glob === undefined) return undefined;
    const list = typeof glob === "string" ? [glob] : Array.isArray(glob) ? glob : undefined;
    if (!list) throw typeError(`${where}: glob must be a string or array of strings`);
    if (list.some((p) => typeof p !== "string")) throw typeError(`${where}: glob array must contain only strings`);
    const clean = (p: string) => p.replace(/^(\.\/)+/, "");
    const positive = list.filter((p) => !p.startsWith("!")).map((p) => new Glob(clean(p)));
    const negative = list.filter((p) => p.startsWith("!")).map((p) => new Glob(clean(p.slice(1))));
    return (path, isDirectory) => {
      const test = (g: Glob) => g.match(path) || (isDirectory && g.match(path + "/"));
      if (positive.length && !positive.some(test)) return false;
      return !negative.some(test);
    };
  }

  async function files(this: unknown, glob?: unknown): Promise<Map<string, File>> {
    const s = stateOf(this);
    const select = globs(glob, "Archive.files");
    const out = new Map<string, File>();
    for (const e of await entriesOf(s)) {
      if (e.kind !== "file") continue;
      const target = extractPath(e.path);
      if (select && !select(target, false)) continue;
      // A tarball's keys are its names as they are stored; a zip archive's, the paths it extracts to.
      const key = s.kind === "data" && !isZipState(s) ? e.path : target;
      out.set(key, new File([(await e.data()) as Uint8Array<ArrayBuffer>], key, { lastModified: e.mtime }));
    }
    return out;
  }
  const isZipState = (s: State) => (s.kind === "new" ? s.format === "zip" : s.data instanceof Uint8Array && isZip(gunzipAll(s.data)) && !looksLikeTar(gunzipAll(s.data)));

  async function extract(this: unknown, path?: unknown, options?: unknown): Promise<number> {
    const s = stateOf(this);
    if (typeof path !== "string") throw typeError("Archive.extract requires a path argument");
    if (options !== undefined && (options === null || typeof options !== "object")) throw typeError("Archive.extract: second argument must be an options object");
    const o = (options ?? {}) as { glob?: unknown; mtime?: unknown };
    const select = globs(o.glob, "Archive.extract");
    if (o.mtime !== undefined && typeof o.mtime !== "boolean") throw typeError(`The "mtime" property must be of type boolean, got ${typeof o.mtime}`);
    const keepTimes = o.mtime !== false;
    const fs = host.fs();
    const root = nodePath.resolve(path);
    const entries = await entriesOf(s);
    fs.mkdirSync(root, { recursive: true });
    let count = 0;
    const times: [string, number][] = [];
    for (const e of entries) {
      const rel = extractPath(e.path);
      if (!rel || e.kind === "other" || e.kind === "symlink") continue;
      if (select && !select(rel, e.kind === "directory")) continue;
      const to = nodePath.join(root, rel);
      if (e.kind === "directory") fs.mkdirSync(to, { recursive: true });
      else {
        const data = await e.data();
        fs.mkdirSync(nodePath.dirname(to), { recursive: true });
        try {
          if (fs.existsSync(to) && fs.statSync(to).isDirectory()) continue;
          fs.writeFileSync(to, data);
        } catch (err) {
          throw Object.assign(err as Error, { path: rel });
        }
      }
      times.push([to, e.mtime]);
      count++;
    }
    // Directories last, as writing into them changes their times.
    if (keepTimes) for (const [p, t] of times.reverse()) fs.utimesSync(p, t / 1000, t / 1000);
    return count;
  }

  function checkLevel(level: unknown, max: number) {
    if (level === undefined) return undefined;
    if (typeof level !== "number") throw typeError("Archive: level must be a number");
    if (!(level >= 1 && level <= max)) throw typeError(`Archive: level must be between 1 and ${max}`);
    return Math.trunc(level);
  }

  /** `new Bun.Archive(data, options)`'s state. */
  function create(data: unknown, options: unknown, forWrite = false): State {
    if (options !== undefined && options !== null && typeof options !== "object") throw typeError("Archive: options must be an object");
    const o = (options ?? {}) as { format?: unknown; compress?: unknown; level?: unknown; password?: unknown; encoding?: unknown };
    if (o.format !== undefined && o.format !== "tar" && o.format !== "zip") throw typeError('Archive: format option must be "tar" or "zip"');
    const isZipFormat = o.format === "zip";
    if (isZipFormat) {
      if (o.compress !== undefined && o.compress !== "deflate" && o.compress !== "store" && o.compress !== "zstd") throw typeError('Archive: compress option must be "deflate", "store" or "zstd" when format is "zip"');
    } else if (o.compress !== undefined && o.compress !== "gzip") throw typeError('Archive: compress option must be "gzip", unless format is "zip"');
    const level = checkLevel(o.level, isZipFormat && o.compress === "zstd" ? 22 : 12);
    const isData = data instanceof Blob || isBytes(data);
    if (!isData && (data === null || typeof data !== "object")) throw typeError(forWrite ? "Expected an object, Blob, TypedArray, ArrayBuffer, or Archive" : "Expected an object, Blob, TypedArray, or ArrayBuffer");
    for (const name of ["password", "encoding"] as const)
      if (o[name] !== undefined && (!isData || o.compress !== undefined || o.format === "tar")) throw typeError(`Archive: ${name} option is only for reading an existing zip archive`);
    if (o.encoding !== undefined) {
      const label = String(o.encoding).trim().toLowerCase();
      let ok = CODE_PAGES.has(label);
      if (!ok)
        try {
          const name = new TextDecoder(label).encoding;
          ok = name !== "utf-16le" && name !== "utf-16be" && name !== "iso-2022-jp";
        } catch {}
      if (!ok) throw codeError(RangeError, "ERR_ENCODING_NOT_SUPPORTED", `Unsupported encoding label "${o.encoding}"`);
    }
    if (isData) {
      if (isZipFormat && o.compress !== undefined) throw typeError("Archive: compress option does not apply to an existing zip archive");
      const bytes = data instanceof Blob ? data : bytesOf(data as ArrayBufferView);
      const encoding = o.encoding === undefined ? undefined : CODE_PAGES.has(String(o.encoding).toLowerCase()) && String(o.encoding).toLowerCase().endsWith("437") ? undefined : String(o.encoding);
      return { kind: "data", data: bytes, read: { format: o.format as "tar" | "zip" | undefined, password: o.password, encoding }, compress: o.compress as string | undefined, level };
    }
    const format = isZipFormat ? "zip" : "tar";
    return { kind: "new", format, entries: readEntries(data as Record<string, unknown>, format), compress: o.compress as string | undefined, level };
  }

  // A function rather than a class: called without `new`, it throws Bun's error rather than the browser's.
  function Archive(this: object, ...args: unknown[]) {
    const [data, options] = args;
    if (new.target === undefined) throw codeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Archive constructor cannot be invoked without 'new'");
    states.set(this, create(data, options));
  }
  const methods = {
    async bytes(this: unknown) {
      const b = await bytesOfState(stateOf(this));
      return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
    },
    async blob(this: unknown) {
      return new Blob([(await bytesOfState(stateOf(this))) as Uint8Array<ArrayBuffer>]);
    },
    extract,
    files,
  };
  for (const [name, fn] of Object.entries(methods)) Object.defineProperty(Archive.prototype, name, { value: fn, writable: true, enumerable: false, configurable: true });
  Object.defineProperty(Archive.prototype, Symbol.toStringTag, { value: "Archive", configurable: true });
  // `Archive (10.24 KB) { files: 3 }`, as Bun prints one: the size it knows without reading a file, the files in it.
  Object.defineProperty(Archive.prototype, Symbol.for("nodejs.util.inspect.custom"), {
    value(this: unknown) {
      const s = states.get(this as object);
      if (!s) return "Archive {}";
      let size: number | undefined;
      let count = 0;
      if (s.kind === "new") {
        count = s.entries.filter((e) => !e.isDirectory).length;
        if (s.format === "tar" && !s.compress && s.entries.every((e) => !(e.data instanceof Blob)))
          size = writeTar(s.entries.map((e) => ({ path: e.path, data: e.data as Uint8Array, perm: 0o644, mtime: 0 }))).length;
      } else {
        size = s.data instanceof Blob ? s.data.size : s.data.length;
        if (s.data instanceof Uint8Array)
          try {
            count = readBytes(s.data, s.read).filter((e) => e.kind === "file").length;
          } catch {}
      }
      return `Archive${size === undefined ? "" : ` (${formatSize(size)})`} {\n  files: ${count}\n}`;
    },
  });

  /** `Bun.Archive.write(path, data, options)`. */
  async function write(path: unknown, data: unknown, ...rest: unknown[]): Promise<void> {
    const options = rest[0];
    if (typeof path !== "string") throw typeError("Archive.write: first argument must be a string path");
    let state: State;
    const existing = data !== null && typeof data === "object" ? states.get(data) : undefined;
    if (existing) {
      const o = (options ?? {}) as { compress?: unknown; level?: unknown };
      state = o.compress !== undefined ? { ...existing, compress: o.compress as string, level: checkLevel(o.level, 12) ?? existing.level } : existing;
    } else {
      const o = { ...((options ?? {}) as object) } as { format?: unknown; compress?: unknown };
      // An object of files to a `.zip` path is a zip archive, unless it is to be gzipped.
      const isObject = data !== null && typeof data === "object" && !(data instanceof Blob) && !isBytes(data);
      if (isObject && o.format === undefined && o.compress !== "gzip" && path.toLowerCase().endsWith(".zip")) o.format = "zip";
      state = create(data, o, true);
    }
    const bytes = await bytesOfState(state);
    const fs = host.fs();
    const file = nodePath.resolve(path);
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  Object.defineProperty(Archive, "write", { value: write, writable: true, enumerable: false, configurable: true });

  return {
    Archive,
    /** For `Bun.write(path, archive)`: the archive's bytes, if `value` is one. */
    archiveBytes: (value: unknown): Promise<Uint8Array> | undefined => (value !== null && typeof value === "object" && states.has(value) ? bytesOfState(states.get(value)!) : undefined),
  };
}

