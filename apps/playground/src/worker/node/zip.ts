// node:zlib's ZIP archive API (Bun 1.5, after Node's lib/internal/zip): ZipEntry, ZipBuffer, ZipFile, createZipArchive,
// createZipArchiveSync, zipFiles, getMaxZipContentSize and setMaxZipContentSize. Bun's is bun/src/js/internal/zip.ts over
// Rust (bun/src/runtime/node/node_zip_binding.rs, bun/src/zip); this follows the first and does what the second does in
// JavaScript, with Bun's errors and messages:
//
// - Headers are Bun's (UTF-8 names, Unix modes, an extended timestamp for a time that isn't on two seconds, DOS time in
//   local time), so a stored entry's bytes are the same as native Bun's. Deflate is fflate's and zstd is compress-wasm's,
//   so compressed bytes and sizes can differ; a whole entry under 32 bytes is stored, as Bun stores it.
// - Reading takes store, deflate and zstd, Zip64 archives and data in front of an archive, checks each local header
//   against the central one, and the CRC-32 and size of what it decompresses.
// - A ZipFile works on a file of the VFS through node:fs's descriptors; its asynchronous methods do the same as the
//   synchronous ones.
//
// Not here: encrypted entries and Deflate64 (ERR_ZIP_UNSUPPORTED_FEATURE), writing Zip64 records (65,535 entries or 4 GiB),
// Bun's checks for archives that readers would read in different ways, and symlinks (the VFS has none).
import * as fflate from "fflate";
import { Buffer } from "./buffer";
import { codeError } from "./errors";
import { invalidArgType, validateInteger, validateObject, validateUint32 } from "./validators";
import { inspect } from "./inspect";
import { Readable } from "./stream";
import fs from "./fs";
import process from "./process";
import { zstdCompress, zstdDecompress } from "../compress";

type Binary = ArrayBufferView | ArrayBufferLike;
type Source = (AsyncIterable<Uint8Array> | Iterable<Uint8Array>) & { destroy?(): unknown; return?(): unknown; [Symbol.asyncDispose]?(): unknown };
type Entries = AsyncIterable<ZipEntry> | Iterable<ZipEntry>;
interface EntryOptions {
  comment?: string;
  mode?: number;
  modified?: Date;
  method?: "deflate" | "store" | "zstd";
}
interface ReadOptions {
  verify?: boolean;
  maxSize?: number;
}
type ArchiveOptions = string | { comment?: string | Uint8Array; baseOffset?: number; followSymlinks?: boolean };
interface Handle {
  fd: number;
  closing: boolean;
}
interface Written {
  member?: Member;
}

const kStore = 0;
const kDeflate = 8;
const kZstd = 93;
const kMaxTextLength = 0xffff;
const kReadLength = 1024 * 1024;
const kChunkLength = 64 * 1024;
/** Bun's deflate stores what is shorter. */
const kMinDeflateLength = 32;
const kEmpty = Buffer.alloc(0);
const kToken = Symbol("token");
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const FLAG_ENCRYPTED = 1;
const FLAG_DESCRIPTOR = 8;
const FLAG_UTF8 = 0x800;

let maxContentSize = 256 * 1024 * 1024;
let hasWarned = false;

function warn() {
  if (hasWarned) return;
  hasWarned = true;
  process.emitWarning(Object.assign(new Error("The zlib ZIP archive API is an experimental feature and might change at any time"), { name: "ExperimentalWarning" }));
}

// ───────────────────────────── errors ─────────────────────────────

const json = (name: string) => JSON.stringify(name);
const invalidState = (message: string) => codeError(Error, "ERR_INVALID_STATE", `Invalid state: ${message}`);
const illegalConstructor = () => codeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
const notFound = (name: string) => codeError(Error, "ERR_ZIP_ENTRY_NOT_FOUND", `no such entry ${json(name)} in the archive`);
const notWritable = () => codeError(TypeError, "ERR_ZIP_NOT_WRITABLE", "this archive was not opened for writing");
function invalidArgValue(name: string, value: unknown, reason: string) {
  return codeError(TypeError, "ERR_INVALID_ARG_VALUE", `The ${name.includes(".") ? "property" : "argument"} '${name}' ${reason}. Received ${inspect(value)}`);
}

type Kind = "invalid" | "unsupported" | "corrupt" | "entryTooLarge" | "archiveTooLarge";
const KINDS: Record<Kind, [ErrorConstructor | RangeErrorConstructor, string, string]> = {
  invalid: [Error, "ERR_ZIP_INVALID_ARCHIVE", "invalid ZIP archive"],
  unsupported: [Error, "ERR_ZIP_UNSUPPORTED_FEATURE", "unsupported ZIP feature"],
  corrupt: [Error, "ERR_ZIP_ENTRY_CORRUPT", "ZIP entry is corrupt"],
  entryTooLarge: [RangeError, "ERR_ZIP_ENTRY_TOO_LARGE", "ZIP entry exceeds the allowed size"],
  archiveTooLarge: [RangeError, "ERR_ZIP_ARCHIVE_TOO_LARGE", "ZIP archive structure exceeds the allowed size"],
};
function zipError(kind: Kind, message: string) {
  const [Ctor, code, what] = KINDS[kind];
  return codeError(Ctor as ErrorConstructor, code, `${what}: ${message}`);
}
/** A problem of bun/src/zip/error.rs: its message is the rest of a sentence about the entry, or one of its own. */
type Problem = { kind: Kind; message: string; followsName: boolean };
const problem = (kind: Kind, message: string, followsName = false): Problem => ({ kind, message, followsName });
function problemError(p: Problem, name?: string) {
  const message = name === undefined ? (p.followsName ? `entry ${p.message}` : p.message) : p.followsName ? `entry ${json(name)} ${p.message}` : `${p.message} for entry ${json(name)}`;
  return zipError(p.kind, message);
}
const PROBLEM = {
  noEnd: problem("invalid", "no end of central directory record found"),
  noZip64End: problem("invalid", "Zip64 end of central directory record not found"),
  doesNotFit: problem("invalid", "central directory does not fit inside the archive"),
  centralSignature: problem("invalid", "central directory header signature is invalid"),
  centralOutOfBounds: problem("invalid", "central directory header is out of bounds"),
  unsafeInteger: problem("invalid", "64-bit field exceeds the safe integer range"),
  outOfBounds: problem("invalid", "data is out of bounds", true),
  invalidLocalHeader: problem("invalid", "has an invalid local file header", true),
  methodsDisagree: problem("invalid", "local and central compression methods disagree"),
  encryptionDisagrees: problem("invalid", "local and central encryption flags disagree"),
  sizesDisagree: problem("invalid", "local and central header crc-32 or sizes disagree"),
  namesDisagree: problem("invalid", "local and central file names disagree"),
  multiDisk: problem("unsupported", "multi-disk archives are not supported"),
  encrypted: problem("unsupported", "is encrypted", true),
  wrongCrc32: problem("corrupt", "failed CRC-32 verification", true),
};

function validateString(v: unknown, name: string): asserts v is string {
  if (typeof v !== "string") throw invalidArgType(name, "of type string", v);
}
function validateBoolean(v: unknown, name: string): asserts v is boolean {
  if (typeof v !== "boolean") throw invalidArgType(name, "of type boolean", v);
}
function validateFunction(v: unknown, name: string): asserts v is (...a: unknown[]) => unknown {
  if (typeof v !== "function") throw invalidArgType(name, "of type function", v);
}

function getMaxZipContentSize() {
  warn();
  return maxContentSize;
}

function setMaxZipContentSize(size: number) {
  warn();
  validateInteger(size, "size", 0);
  maxContentSize = size;
}

// ───────────────────────────── bytes ─────────────────────────────

const enc = new TextEncoder();
const utf8 = new TextDecoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";
/** UTF-8 if it is, else code page 437 (appendix D), whatever the flag says. */
function decodeText(b: Uint8Array): string {
  try {
    return utf8Fatal.decode(b);
  } catch {
    return Array.from(b, (x) => (x < 0x80 ? String.fromCharCode(x) : CP437_HIGH[x - 0x80])).join("");
  }
}

const view = (bytes: Uint8Array, start: number, length: number) => Buffer.from(bytes.buffer, bytes.byteOffset + start, length);

function toBuffer(value: unknown, name: string): Buffer {
  let buffer: Buffer;
  if (ArrayBuffer.isView(value)) buffer = Buffer.isBuffer(value) ? (value as Buffer) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  else if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)) buffer = Buffer.from(value as ArrayBuffer);
  else throw invalidArgType(name, "an instance of Buffer, TypedArray, DataView, or ArrayBuffer", value);
  const memory = buffer.buffer as ArrayBuffer & { resizable?: boolean };
  return (typeof SharedArrayBuffer !== "undefined" && memory instanceof SharedArrayBuffer) || memory.resizable ? Buffer.from(buffer) : buffer;
}

function concat(parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts as Buffer[]);
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b: Uint8Array, value = 0): number {
  let c = ~value;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** The fields of an extra block: [id, body]. */
function* fields(extra: Uint8Array): Generator<[number, Uint8Array]> {
  for (let at = 0; at + 4 <= extra.length; ) {
    const id = extra[at] | (extra[at + 1] << 8);
    const len = extra[at + 2] | (extra[at + 3] << 8);
    if (at + 4 + len > extra.length) return;
    yield [id, extra.subarray(at + 4, at + 4 + len)];
    at += 4 + len;
  }
}
function field(id: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  out[0] = id & 0xff;
  out[1] = id >> 8;
  out[2] = body.length & 0xff;
  out[3] = body.length >> 8;
  out.set(body, 4);
  return out;
}
const dv = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

// ───────────────────────────── time ─────────────────────────────

const ID_ZIP64 = 0x0001;
const ID_NTFS = 0x000a;
const ID_PKWARE_UNIX = 0x000d;
const ID_EXTENDED_TIMESTAMP = 0x5455;
const ID_INFO_ZIP_UNIX = 0x5855;
const ID_UNICODE_PATH = 0x7075;
const MS_BEFORE_1970 = 11_644_473_600_000n;

type DosTime = { time: number; date: number };

/** What a clock showed at `ms`, clamped to the years 1980 to 2107, to two seconds. */
function dosTime(ms: number): DosTime {
  const d = new Date(ms);
  const year = d.getFullYear();
  if (!(year >= 1980)) return { time: 0, date: (1 << 5) | 1 };
  if (year > 2107) return { time: (23 << 11) | (59 << 5) | 29, date: (127 << 9) | (12 << 5) | 31 };
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
const dosYear = (t: DosTime) => 1980 + (t.date >> 9);
function dosToMs(t: DosTime): number {
  return new Date(dosYear(t), Math.max(1, (t.date >> 5) & 0xf) - 1, Math.max(1, t.date & 0x1f), t.time >> 11, (t.time >> 5) & 0x3f, (t.time & 0x1f) * 2).getTime();
}

/** The extra field for a time that the DOS fields don't hold, or nothing for one that no field can. */
function timeExtra(ms: number): Uint8Array {
  const seconds = Math.floor(ms / 1000);
  if (seconds >= 0 && seconds <= 0x7fffffff) {
    const body = new Uint8Array(5);
    body[0] = 1;
    dv(body).setUint32(1, seconds, true);
    return field(ID_EXTENDED_TIMESTAMP, body);
  }
  const since1601 = BigInt(Math.trunc(ms)) + MS_BEFORE_1970;
  if (since1601 < 0n) return new Uint8Array(0);
  const ticks = since1601 * 10_000n;
  if (ticks >= 1n << 63n) return new Uint8Array(0);
  const body = new Uint8Array(32);
  const v = dv(body);
  v.setUint16(4, 1, true);
  v.setUint16(6, 24, true);
  for (const at of [8, 16, 24]) v.setBigUint64(at, ticks, true);
  return field(ID_NTFS, body);
}

/** From the most precise field there is, in the central extra fields and then the local ones. */
function modifiedOf(dos: DosTime, extras: Uint8Array[]): number {
  const all = extras.flatMap((e) => [...fields(e)]);
  for (const [id, body] of all) {
    if (id !== ID_NTFS || body.length < 4) continue;
    for (const [tag, times] of fields(body.subarray(4))) {
      if (tag !== 1 || times.length < 8) continue;
      const ticks = dv(times).getBigInt64(0, true);
      if (ticks > 0n) return Number(ticks / 10_000n - MS_BEFORE_1970);
    }
  }
  let seconds: number | undefined;
  for (const [id, body] of all)
    if (id === ID_EXTENDED_TIMESTAMP && body.length >= 5 && body[0] & 1) {
      seconds = dv(body).getUint32(1, true);
      break;
    }
  if (seconds === undefined)
    for (const [id, body] of all)
      if ((id === ID_INFO_ZIP_UNIX || id === ID_PKWARE_UNIX) && body.length >= 8) {
        seconds = dv(body).getUint32(4, true);
        break;
      }
  if (seconds === undefined) return dosToMs(dos);
  const clamped = Math.min(Math.max(seconds, 3652 * 86400), 50403 * 86400 - 2);
  const isNear = Math.abs(new Date(clamped * 1000).getUTCFullYear() - dosYear(dos)) <= 1;
  return (isNear ? seconds : seconds | 0) * 1000;
}

// ───────────────────────────── members ─────────────────────────────

/** What is known about an entry: the fields of its central header, and where its contents are. */
interface Member {
  name: Uint8Array;
  extra: Uint8Array;
  comment: Uint8Array;
  /** Of the local header, as it was read (for a new entry, `extra`). */
  localExtra: Uint8Array;
  madeBy: number;
  versionNeeded: number;
  /** Of the central header, and of the local one as it was read. */
  flags: number;
  localFlags: number;
  method: number;
  time: number;
  date: number;
  crc32: number;
  size: number;
  compressedSize: number;
  internal: number;
  external: number;
  localOffset: number;
  dataOffset: number;
  /** Whether the sizes and the CRC-32 follow the contents, rather than being in the local header. */
  descriptor: boolean;
  /** Why the contents can't be read, and the name to say it with. */
  refused?: Problem;
  decodedName: string;
}

const atLeast = (field: number, version: number) => (field & 0xff00) | Math.max(field & 0xff, version & 0xff);
const flagsOut = (m: Member) => (m.descriptor ? m.flags | FLAG_DESCRIPTOR : m.flags & ~FLAG_DESCRIPTOR);
const versionOut = (m: Member) => atLeast(m.versionNeeded, m.method === kZstd ? 63 : 0);
const fromUnix = (m: Member) => m.madeBy >> 8 === 3 || m.madeBy >> 8 === 19;
const unixMode = (m: Member) => (fromUnix(m) ? m.external >>> 16 : 0);
const isSymlinkMember = (m: Member) => ((m.external >>> 16) & S_IFMT) === S_IFLNK && fromUnix(m);
const withoutZip64 = (extra: Uint8Array) => concat([...fields(extra)].filter(([id]) => id !== ID_ZIP64).map(([id, body]) => field(id, body)));

function localExtraOut(m: Member): Uint8Array {
  const local = [...fields(m.localExtra)].filter(([id]) => id !== ID_ZIP64);
  const ids = new Set(local.map(([id]) => id));
  const central = [...fields(m.extra)].filter(([id]) => id !== ID_ZIP64 && !ids.has(id));
  return concat([...local, ...central].map(([id, body]) => field(id, body)));
}

function localHeader(m: Member): Buffer {
  const extra = localExtraOut(m);
  const out = Buffer.alloc(30 + m.name.length + extra.length);
  const v = dv(out);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, versionOut(m), true);
  v.setUint16(6, flagsOut(m), true);
  v.setUint16(8, m.method, true);
  v.setUint16(10, m.time, true);
  v.setUint16(12, m.date, true);
  if (!m.descriptor) {
    v.setUint32(14, m.crc32, true);
    v.setUint32(18, m.compressedSize, true);
    v.setUint32(22, m.size, true);
  }
  v.setUint16(26, m.name.length, true);
  v.setUint16(28, extra.length, true);
  out.set(m.name, 30);
  out.set(extra, 30 + m.name.length);
  return out;
}

function descriptorOf(m: Member): Buffer {
  if (!m.descriptor) return kEmpty;
  const out = Buffer.alloc(16);
  const v = dv(out);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, m.crc32, true);
  v.setUint32(8, m.compressedSize, true);
  v.setUint32(12, m.size, true);
  return out;
}

function centralHeader(m: Member, localOffset: number): Buffer {
  const extra = withoutZip64(m.extra);
  const out = Buffer.alloc(46 + m.name.length + extra.length + m.comment.length);
  const v = dv(out);
  const version = versionOut(m);
  v.setUint32(0, 0x02014b50, true);
  v.setUint16(4, atLeast(m.madeBy, version), true);
  v.setUint16(6, version, true);
  v.setUint16(8, flagsOut(m), true);
  v.setUint16(10, m.method, true);
  v.setUint16(12, m.time, true);
  v.setUint16(14, m.date, true);
  v.setUint32(16, m.crc32, true);
  v.setUint32(20, m.compressedSize, true);
  v.setUint32(24, m.size, true);
  v.setUint16(28, m.name.length, true);
  v.setUint16(30, extra.length, true);
  v.setUint16(32, m.comment.length, true);
  v.setUint16(36, m.internal, true);
  v.setUint32(38, m.external >>> 0, true);
  v.setUint32(42, localOffset, true);
  out.set(m.name, 46);
  out.set(extra, 46 + m.name.length);
  out.set(m.comment, 46 + m.name.length + extra.length);
  return out;
}

function endRecord(count: number, directoryLength: number, offset: number, comment: Uint8Array): Buffer {
  const out = Buffer.alloc(22 + comment.length);
  const v = dv(out);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, count, true);
  v.setUint16(10, count, true);
  v.setUint32(12, directoryLength, true);
  v.setUint32(16, offset, true);
  v.setUint16(20, comment.length, true);
  out.set(comment, 22);
  return out;
}

/** For one whose compressed bytes go into another archive: the sizes go in the local header. */
function copyOf(m: Member): Member {
  if (m.refused) throw problemError(m.refused, m.decodedName);
  return { ...m, descriptor: false };
}

function createMember(filename: string, comment: string, isSymlink: boolean, mode: number, modified: number): Member {
  const name = enc.encode(filename);
  const commentBytes = enc.encode(comment);
  const extra = modified % 2000 !== 0 ? timeExtra(modified) : new Uint8Array(0);
  const isDirectory = !isSymlink && filename.endsWith("/");
  const fileType = isSymlink ? S_IFLNK : isDirectory ? S_IFDIR : S_IFREG;
  const { time, date } = dosTime(modified);
  return {
    name,
    extra,
    comment: commentBytes,
    localExtra: extra,
    madeBy: 0x0314,
    versionNeeded: 20,
    flags: FLAG_UTF8,
    localFlags: FLAG_UTF8,
    method: kStore,
    time,
    date,
    crc32: 0,
    size: 0,
    compressedSize: 0,
    internal: 0,
    external: ((((fileType | (mode & 0o7777)) << 16) >>> 0) | (isDirectory ? 0x10 : 0)) >>> 0,
    localOffset: 0,
    dataOffset: 0,
    descriptor: false,
    decodedName: filename,
  };
}

/** Bun's: the method wanted, unless it saves nothing. */
function compress(m: Member, data: Uint8Array, method: number): { member: Member; bytes: Uint8Array | null } {
  let packed: Uint8Array | null = null;
  if (method === kDeflate && data.length >= kMinDeflateLength) packed = fflate.deflateSync(data, { level: 6 });
  else if (method === kZstd) packed = zstdCompress(data, 3);
  const used = packed !== null && packed.length < data.length ? method : kStore;
  const bytes = method === kStore ? null : used === kStore ? data : packed;
  const member = { ...m, method: used, crc32: crc32(data), size: data.length, compressedSize: (bytes ?? data).length, flags: m.flags & ~FLAG_DESCRIPTOR, localFlags: m.localFlags & ~FLAG_DESCRIPTOR };
  return { member, bytes };
}

/** The contents of `packed`, the compressed bytes of `m`. */
function decode(m: Member, packed: Uint8Array, verify: boolean): Buffer {
  const name = m.decodedName;
  if (m.refused) throw problemError(m.refused, name);
  if (m.flags & FLAG_ENCRYPTED) throw problemError(PROBLEM.encrypted, name);
  let out: Uint8Array;
  if (m.method === kStore) out = packed;
  else if (m.method === kDeflate) {
    try {
      out = fflate.inflateSync(packed);
    } catch (e) {
      throw problemError(problem("corrupt", `failed to inflate: ${(e as Error).message}`, true), name);
    }
    if (out.length > m.size) throw problemError(problem("corrupt", `inflates beyond its declared size of ${m.size} bytes`, true), name);
  } else if (m.method === kZstd || m.method === 20) {
    const r = packed.length === 0 ? new Uint8Array(0) : zstdDecompress(packed);
    if (typeof r === "number") throw problemError(problem("corrupt", "failed to decompress: Corrupted block detected", true), name);
    out = r;
    if (out.length > m.size) throw problemError(problem("corrupt", `decompresses beyond its declared size of ${m.size} bytes`, true), name);
  } else throw problemError(problem("unsupported", `uses compression method ${m.method}`, true), name);
  if (out.length !== m.size) throw problemError(problem("corrupt", `produced ${out.length} bytes, expected ${m.size}`, true), name);
  if (verify && crc32(out) !== m.crc32) throw problemError(PROBLEM.wrongCrc32, name);
  return out === packed ? Buffer.from(packed) : Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

// ───────────────────────────── reading ─────────────────────────────

interface Index {
  members: Member[];
  names: string[];
  comment: Uint8Array;
  /** Where the central directory starts, which is where an entry is added. */
  appendOffset: number;
}

function findEnd(b: Uint8Array): number {
  let found = -1;
  for (let at = b.length - 22; at >= Math.max(0, b.length - 22 - 0xffff); at--) {
    if (b[at] !== 0x50 || b[at + 1] !== 0x4b || b[at + 2] !== 5 || b[at + 3] !== 6) continue;
    if (at + 22 + (b[at + 20] | (b[at + 21] << 8)) === b.length) return at;
    if (found < 0) found = at;
  }
  return found;
}

function safe(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw problemError(PROBLEM.unsafeInteger);
  return Number(n);
}

function readIndex(b: Uint8Array): Index {
  const end = findEnd(b);
  if (end < 0) throw problemError(PROBLEM.noEnd);
  const v = dv(b);
  if (v.getUint16(end + 4, true) !== 0 || v.getUint16(end + 6, true) !== 0) throw problemError(PROBLEM.multiDisk);
  let count = v.getUint16(end + 10, true);
  let size = v.getUint32(end + 12, true);
  let offset = v.getUint32(end + 16, true);
  let start = end;
  if (end >= 20 && v.getUint32(end - 20, true) === 0x07064b50) {
    const at = safe(v.getBigUint64(end - 12, true));
    const shiftGuess = Math.max(0, end - 20 - 56 - at);
    const record = at + shiftGuess;
    if (record + 56 > b.length || v.getUint32(record, true) !== 0x06064b50) throw problemError(PROBLEM.noZip64End);
    count = safe(v.getBigUint64(record + 32, true));
    size = safe(v.getBigUint64(record + 40, true));
    offset = safe(v.getBigUint64(record + 48, true));
    start = record;
  }
  // Data in front of the archive (a self-extracting executable) moves every offset.
  const shift = start - size - offset;
  if (shift < 0) throw problemError(PROBLEM.doesNotFit);
  const members: Member[] = [];
  const names: string[] = [];
  let o = offset + shift;
  const directoryEnd = offset + shift + size;
  for (let i = 0; i < count; i++) {
    if (o + 46 > directoryEnd) throw problemError(PROBLEM.centralOutOfBounds);
    if (v.getUint32(o, true) !== 0x02014b50) throw problemError(PROBLEM.centralSignature);
    const nameLength = v.getUint16(o + 28, true);
    const extraLength = v.getUint16(o + 30, true);
    const commentLength = v.getUint16(o + 32, true);
    if (o + 46 + nameLength + extraLength + commentLength > directoryEnd) throw problemError(PROBLEM.centralOutOfBounds);
    const name = b.subarray(o + 46, o + 46 + nameLength);
    const extra = b.subarray(o + 46 + nameLength, o + 46 + nameLength + extraLength);
    const m: Member = {
      name,
      extra,
      comment: b.subarray(o + 46 + nameLength + extraLength, o + 46 + nameLength + extraLength + commentLength),
      localExtra: new Uint8Array(0),
      madeBy: v.getUint16(o + 4, true),
      versionNeeded: v.getUint16(o + 6, true),
      flags: v.getUint16(o + 8, true),
      localFlags: v.getUint16(o + 8, true),
      method: v.getUint16(o + 10, true),
      time: v.getUint16(o + 12, true),
      date: v.getUint16(o + 14, true),
      crc32: v.getUint32(o + 16, true),
      compressedSize: v.getUint32(o + 20, true),
      size: v.getUint32(o + 24, true),
      internal: v.getUint16(o + 36, true),
      external: v.getUint32(o + 38, true),
      localOffset: v.getUint32(o + 42, true),
      dataOffset: 0,
      descriptor: false,
      decodedName: "",
    };
    o += 46 + nameLength + extraLength + commentLength;
    for (const [id, body] of fields(extra)) {
      const bv = dv(body);
      let at = 0;
      const wide = (narrow: number) => {
        if (narrow !== 0xffffffff || at + 8 > body.length) return narrow;
        const value = safe(bv.getBigUint64(at, true));
        at += 8;
        return value;
      };
      if (id === ID_ZIP64) {
        m.size = wide(m.size);
        m.compressedSize = wide(m.compressedSize);
        m.localOffset = wide(m.localOffset);
      } else if (id === ID_UNICODE_PATH && body.length >= 5 && body[0] === 1 && bv.getUint32(1, true) === crc32(name)) m.decodedName = utf8.decode(body.subarray(5));
    }
    m.decodedName ||= decodeText(name);
    m.descriptor = (m.flags & FLAG_DESCRIPTOR) !== 0;
    locate(b, m, shift);
    members.push(m);
    names.push(m.decodedName);
  }
  return { members, names, comment: b.subarray(end + 22, end + 22 + v.getUint16(end + 20, true)), appendOffset: offset + shift };
}

/** Finds the local header, and checks it against the central one. */
function locate(b: Uint8Array, m: Member, shift: number) {
  const at = m.localOffset + shift;
  const v = dv(b);
  if (at + 30 > b.length || v.getUint32(at, true) !== 0x04034b50) return void (m.refused = PROBLEM.invalidLocalHeader);
  const flags = v.getUint16(at + 6, true);
  const nameLength = v.getUint16(at + 26, true);
  const extraLength = v.getUint16(at + 28, true);
  const dataOffset = at + 30 + nameLength + extraLength;
  if (dataOffset > b.length) return void (m.refused = PROBLEM.invalidLocalHeader);
  m.localFlags = flags;
  m.localExtra = b.subarray(at + 30 + nameLength, dataOffset);
  m.dataOffset = dataOffset;
  const crc = v.getUint32(at + 14, true);
  const compressedSize = v.getUint32(at + 18, true);
  const size = v.getUint32(at + 22, true);
  const localName = b.subarray(at + 30, at + 30 + nameLength);
  if (localName.length !== m.name.length || localName.some((x, i) => x !== m.name[i])) m.refused = PROBLEM.namesDisagree;
  else if (v.getUint16(at + 8, true) !== m.method) m.refused = PROBLEM.methodsDisagree;
  else if ((flags ^ m.flags) & FLAG_ENCRYPTED) m.refused = PROBLEM.encryptionDisagrees;
  else if (!(flags & FLAG_DESCRIPTOR) && (crc !== m.crc32 || (compressedSize !== 0xffffffff && compressedSize !== m.compressedSize) || (size !== 0xffffffff && size !== m.size))) m.refused = PROBLEM.sizesDisagree;
  else if (dataOffset + m.compressedSize > b.length) m.refused = PROBLEM.outOfBounds;
}

function check(index: Index) {
  for (const m of index.members) if (m.refused) throw problemError(m.refused, m.decodedName);
}

function readAt(handle: Handle, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = descriptorOfHandle(handle);
  for (let done = 0, read; done < length; done += read) {
    read = fs.readSync(fd, buffer, done, length - done, position + done) as number;
    if (read === 0) throw zipError("invalid", "unexpected end of file");
  }
  return buffer;
}

function descriptorOfHandle(handle: Handle) {
  if (handle.closing) throw invalidState("cannot read a ZipEntry after its backing ZipFile has been closed");
  return handle.fd;
}

function methodOf(options: EntryOptions | undefined) {
  const method = options?.method;
  if (method === undefined || method === "deflate") return kDeflate;
  if (method === "store") return kStore;
  if (method === "zstd") return kZstd;
  throw invalidArgValue("options.method", method, "must be 'deflate', 'store', or 'zstd'");
}

const isDirectoryName = (name: string) => name.endsWith("/");
const isTooLong = (text: string) => text.length * 3 > kMaxTextLength && enc.encode(text).length > kMaxTextLength;

/** The compressed bytes of what `source` gives, as they come. */
async function* encode(source: Source, method: number, sum: { crc32: number; size: number }): AsyncGenerator<Uint8Array> {
  const out: Uint8Array[] = [];
  const deflate = method === kDeflate ? new fflate.Deflate({ level: 6 }, (chunk) => void out.push(chunk)) : undefined;
  const held: Uint8Array[] = [];
  for await (const chunk of source as AsyncIterable<unknown>) {
    if (!(chunk instanceof Uint8Array)) throw invalidArgType("chunk", "an instance of Uint8Array", chunk);
    sum.crc32 = crc32(chunk, sum.crc32);
    sum.size += chunk.length;
    if (method === kStore) yield Buffer.from(chunk);
    else if (deflate) {
      deflate.push(chunk.slice(), false);
      while (out.length) yield out.shift()!;
    } else held.push(chunk.slice());
  }
  if (deflate) {
    deflate.push(new Uint8Array(0), true);
    while (out.length) yield out.shift()!;
  } else if (method === kZstd) yield zstdCompress(concat(held), 3);
}

// ───────────────────────────── ZipEntry ─────────────────────────────

let isEntry: (value: unknown) => value is ZipEntry;
let nameOf: (entry: ZipEntry) => string;
let newEntry: (name: string, options: EntryOptions | undefined, isSymlink: boolean) => ZipEntry;
let fill: (entry: ZipEntry, data: Buffer, method: number) => ZipEntry;
let stream: (entry: ZipEntry, source: Source, method: number) => ZipEntry;
let serialize: (entry: ZipEntry, written: Written) => AsyncGenerator<Buffer>;
let serializeSync: (entry: ZipEntry, written: Written) => Generator<Buffer>;
let isSmall: (entry: ZipEntry) => boolean;
let addSmall: (entry: ZipEntry, writer: Writer, position: number) => number;
let promote: (entry: ZipEntry, member: Member, handle: Handle) => void;
let dispose: (entry: unknown) => Promise<void>;

class ZipEntry {
  #member: Member;
  #name: string;
  /** What the compressed bytes are a part of. */
  #archive: Buffer | null;
  #content: Buffer | null = null;
  #handle: Handle | null;
  /** As it was given, which can be more than the headers hold. */
  #modified: number | undefined;
  #source: Source | null = null;
  #isPending = false;
  #isSpent = false;

  constructor(token: symbol, member: Member, name: string, archive: Buffer | null, handle: Handle | null) {
    if (token !== kToken) throw illegalConstructor();
    this.#member = member;
    this.#name = name;
    this.#archive = archive;
    this.#handle = handle;
  }

  get compressed() {
    return this.#member.method !== kStore;
  }
  get rawContent() {
    return this.#rawContent();
  }
  get method() {
    return this.#member.method;
  }
  get flags() {
    const m = this.#member;
    return m.refused ? m.flags : m.descriptor ? m.localFlags | FLAG_DESCRIPTOR : m.localFlags;
  }
  get crc32() {
    return this.#finished().crc32;
  }
  get name() {
    return this.#name;
  }
  get nameBuffer() {
    return Buffer.from(this.#member.name);
  }
  get comment() {
    return decodeText(this.#member.comment);
  }
  get size() {
    return this.#finished().size;
  }
  get compressedSize() {
    return this.#finished().compressedSize;
  }
  get modified() {
    const m = this.#member;
    return new Date(this.#modified ?? modifiedOf({ time: m.time, date: m.date }, [m.extra, m.localExtra]));
  }
  get mode() {
    return unixMode(this.#member) & 0o7777;
  }
  get isSymlink() {
    return isSymlinkMember(this.#member);
  }
  get isFile() {
    return !isDirectoryName(this.#name) && !this.isSymlink;
  }
  get isDirectory() {
    return isDirectoryName(this.#name);
  }

  #finished() {
    if (this.#isPending) throw invalidState("this streaming entry has not finished serializing yet");
    return this.#member;
  }

  #rawContent() {
    const archive = this.#archive;
    if (archive !== null) {
      const m = this.#member;
      this.#content = m.refused ? null : view(archive, m.dataOffset, Math.min(m.compressedSize, archive.length - m.dataOffset));
      this.#archive = null;
    }
    return this.#content;
  }

  #inMemory() {
    if (this.#member.refused) throw problemError(this.#member.refused, this.#member.decodedName);
    const content = this.#rawContent();
    if (content === null) throw invalidState("the content of a streaming entry is not available for reading");
    if (content.length !== this.#member.compressedSize) throw zipError("invalid", "unexpected end of file");
    return content;
  }

  #assertWithin(maxSize: number) {
    const { size } = this.#finished();
    if (!(size <= maxSize)) throw zipError("entryTooLarge", `entry ${json(this.#name)} declares ${size} bytes, exceeding the ${maxSize} byte limit`);
  }

  #toBeBuffered(options: ReadOptions | undefined) {
    this.#assertWithin(options?.maxSize ?? maxContentSize);
    const { size } = this.#member;
    if (size > 2 ** 32) throw zipError("entryTooLarge", `entry ${json(this.#name)} is too large to buffer (${size} bytes); use contentIterator() instead`);
    return this.#member;
  }

  #toBeWritten() {
    if (Number.isNaN(this.#modified)) throw invalidArgValue("modified", new Date(Number.NaN), "must be a valid Date");
    return this.#member;
  }

  #toBeCopied() {
    this.#finished();
    if (this.#isSpent) throw invalidState("a streaming entry can only be serialized once");
    return this.#toBeWritten();
  }

  #packed(member: Member): Uint8Array {
    const handle = this.#handle;
    if (handle === null) return this.#inMemory();
    if (member.refused) throw problemError(member.refused, member.decodedName);
    return readAt(handle, member.dataOffset, member.compressedSize);
  }

  async content(options?: ReadOptions): Promise<Buffer> {
    return this.contentSync(options);
  }

  contentSync(options?: ReadOptions): Buffer {
    const member = this.#toBeBuffered(options);
    return decode(member, this.#packed(member), options?.verify !== false);
  }

  contentIterator(options?: ReadOptions) {
    if (this.#handle === null) this.#inMemory();
    return this.#decode(options);
  }

  async *#decode(options: ReadOptions | undefined): AsyncGenerator<Buffer> {
    this.#assertWithin(options?.maxSize ?? Infinity);
    const member = this.#member;
    const content = decode(member, this.#packed(member), options?.verify !== false);
    for (let at = 0; at < content.length; at += kReadLength) yield content.subarray(at, Math.min(content.length, at + kReadLength));
  }

  [Symbol.iterator]() {
    return this.#serializeSync({});
  }

  [Symbol.asyncIterator]() {
    return this.#serialize({});
  }

  *#serializeSync(written: Written): Generator<Buffer> {
    if (this.#source !== null) throw invalidState("a streaming entry cannot be serialized synchronously");
    const member = (written.member = copyOf(this.#toBeCopied()));
    const handle = this.#handle;
    yield localHeader(member);
    if (handle === null) {
      if (member.compressedSize !== 0) yield this.#inMemory();
    } else {
      for (let done = 0; done < member.compressedSize; done += kReadLength) yield readAt(handle, member.dataOffset + done, Math.min(kReadLength, member.compressedSize - done));
    }
    const descriptor = descriptorOf(member);
    if (descriptor.length !== 0) yield descriptor;
  }

  async *#serialize(written: Written): AsyncGenerator<Buffer> {
    if (this.#source !== null && !this.#isSpent) return yield* this.#drain(this.#source, written);
    if (this.#source !== null) throw invalidState("a streaming entry can only be serialized once");
    yield* this.#serializeSync(written);
  }

  async *#drain(source: Source, written: Written): AsyncGenerator<Buffer> {
    this.#isSpent = true;
    let hasBegun = false;
    try {
      yield localHeader(this.#toBeWritten());
      hasBegun = true;
      let compressedSize = 0;
      const sum = { crc32: 0, size: 0 };
      for await (const chunk of encode(source, this.#member.method, sum)) {
        if (chunk.length === 0) continue;
        compressedSize += chunk.length;
        yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
      if (this.#source === null) throw invalidState("the streaming entry was disposed while it was serialized");
      this.#member = written.member = { ...this.#member, crc32: sum.crc32, size: sum.size, compressedSize };
      this.#isPending = false;
    } finally {
      if (hasBegun) this.#source = null;
      else await this.#disposeAsync();
    }
    yield descriptorOf(this.#member);
  }

  #releaseSource() {
    const source = this.#source;
    if (source !== null) this.#isSpent = true;
    this.#source = null;
    return source;
  }

  async #disposeAsync() {
    const source = this.#releaseSource();
    if (typeof source?.[Symbol.asyncDispose] === "function") await source[Symbol.asyncDispose]!();
    else if (typeof source?.destroy === "function") source.destroy();
    else if (typeof source?.return === "function") await source.return();
  }

  [Symbol.dispose]() {
    const source = this.#releaseSource();
    if (typeof source?.destroy === "function") source.destroy();
    else if (typeof source?.return === "function") Promise.resolve(source.return()).catch(() => {});
  }

  async [Symbol.asyncDispose]() {
    await this.#disposeAsync();
  }

  #adopt(member: Member, bytes: Uint8Array | null, data: Buffer) {
    this.#member = member;
    this.#content = bytes === null ? data : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return this;
  }

  static #prepare(filename: string, data: Binary, options: EntryOptions | undefined) {
    const entry = newEntry(filename, options, false);
    const method = methodOf(options);
    const content = toBuffer(data, "data");
    if (isDirectoryName(filename) && content.length !== 0) throw invalidArgValue("data", data, "must be empty for a directory entry");
    return { entry, method, content };
  }

  static read(buffer: Binary) {
    warn();
    return readEntries(buffer);
  }

  static async create(filename: string, data: Binary, options?: EntryOptions) {
    warn();
    const { entry, method, content } = ZipEntry.#prepare(filename, data, options);
    return fill(entry, content, method);
  }

  static createSync(filename: string, data: Binary, options?: EntryOptions) {
    warn();
    const { entry, method, content } = ZipEntry.#prepare(filename, data, options);
    return fill(entry, content, method);
  }

  static createStream(filename: string, source: Source, options?: EntryOptions) {
    warn();
    const s = source as { [Symbol.asyncIterator]?: unknown; [Symbol.iterator]?: unknown } | null | undefined;
    if (typeof (s?.[Symbol.asyncIterator] ?? s?.[Symbol.iterator]) !== "function") throw invalidArgType("source", "an instance of AsyncIterable or Iterable", source);
    return stream(newEntry(filename, options, false), source, methodOf(options));
  }

  static createSymlink(filename: string, target: string, options?: EntryOptions) {
    warn();
    validateString(target, "target");
    const entry = newEntry(filename, options, true);
    return fill(entry, Buffer.from(target), kStore);
  }

  static {
    isEntry = (value): value is ZipEntry => typeof value === "object" && value !== null && #member in value;
    nameOf = (entry) => entry.#name;

    newEntry = (filename, options, isSymlink) => {
      validateString(filename, "filename");
      if (filename.length === 0) throw invalidArgValue("filename", filename, "must not be empty");
      if (isTooLong(filename)) throw zipError("entryTooLarge", "the entry name must not exceed 65535 bytes when encoded as UTF-8");
      let comment = options?.comment;
      if (comment === undefined) comment = "";
      validateString(comment, "options.comment");
      if (isTooLong(comment)) throw zipError("entryTooLarge", "the entry comment must not exceed 65535 bytes when encoded as UTF-8");
      const mode = options?.mode ?? (isSymlink ? 0o777 : isDirectoryName(filename) ? 0o755 : 0o644);
      validateUint32(mode, "options.mode");
      const date = options?.modified;
      let modified: number;
      if (date === undefined || date === null) modified = Math.floor(Date.now() / 2000) * 2000;
      else if (date instanceof Date) modified = date.getTime();
      else throw invalidArgType("options.modified", "an instance of Date", date);
      const member = createMember(filename, comment, isSymlink, mode, modified);
      const entry = new ZipEntry(kToken, member, (filename as string & { toWellFormed(): string }).toWellFormed(), null, null);
      entry.#modified = modified;
      return entry;
    };

    fill = (entry, data, method) => {
      const { member, bytes } = compress(entry.#member, data, method);
      return entry.#adopt(member, bytes, data);
    };

    stream = (entry, source, method) => {
      if (isDirectoryName(entry.#name)) throw invalidArgValue("filename", entry.#name, "a directory entry cannot be streamed");
      entry.#member = { ...entry.#member, method, crc32: 0, size: 0, compressedSize: 0, descriptor: true, localFlags: entry.#member.localFlags | FLAG_DESCRIPTOR };
      entry.#source = source;
      entry.#isPending = true;
      return entry;
    };

    serialize = (entry, written) => entry.#serialize(written);
    serializeSync = (entry, written) => entry.#serializeSync(written);

    isSmall = (entry) => !entry.#isPending && entry.#member.compressedSize < kChunkLength;

    addSmall = (entry, writer, position) => {
      const member = copyOf(entry.#toBeCopied());
      const handle = entry.#handle;
      const content = handle === null ? entry.#inMemory() : readAt(handle, member.dataOffset, member.compressedSize);
      return writer.addCopy(member, content, position);
    };

    promote = (entry, member, handle) => {
      if (!entry.#isSpent) return;
      entry.#member = member;
      entry.#handle = handle;
      entry.#isSpent = false;
    };

    dispose = async (entry) => {
      if (isEntry(entry)) await entry.#disposeAsync();
    };
  }
}

function* readEntries(buffer: Binary) {
  const archive = toBuffer(buffer, "buffer");
  const index = readIndex(archive);
  check(index);
  for (let i = 0; i < index.members.length; i++) yield new ZipEntry(kToken, index.members[i], index.names[i], archive, null);
}

function validateEntry(entry: unknown): asserts entry is ZipEntry {
  if (!isEntry(entry)) throw invalidArgType("entry", "an instance of ZipEntry", entry);
}

// ───────────────────────────── writing ─────────────────────────────

/** The central directory in the making, and the small entries that wait to be passed on together. */
class Writer {
  #headers: Buffer[] = [];
  #pending: Buffer[] = [];

  add(member: Member, localOffset: number) {
    this.#headers.push(centralHeader(member, localOffset));
  }
  addCopy(member: Member, content: Uint8Array, localOffset: number) {
    const parts = [localHeader(member), Buffer.from(content.buffer, content.byteOffset, member.compressedSize), descriptorOf(member)];
    this.#pending.push(...parts);
    this.add(member, localOffset);
    return parts.reduce((n, p) => n + p.length, 0);
  }
  take(): Buffer {
    const taken = concat(this.#pending);
    this.#pending = [];
    return taken;
  }
  finish(offset: number, comment: Uint8Array): Buffer {
    const directory = concat(this.#headers);
    return concat([directory, endRecord(this.#headers.length, directory.length, offset, comment)]);
  }
}

function normalizeArchiveOptions(options: ArchiveOptions | undefined) {
  if (options === undefined) return { comment: undefined, baseOffset: 0 };
  if (typeof options === "string") return { comment: options, baseOffset: 0 };
  validateObject(options, "options");
  const { comment, baseOffset = 0 } = options;
  if (comment !== undefined && !(comment instanceof Uint8Array)) validateString(comment, "options.comment");
  validateInteger(baseOffset, "options.baseOffset", 0, Number.MAX_SAFE_INTEGER);
  return { comment, baseOffset };
}

function commentBytes(comment: string | Uint8Array = kEmpty) {
  const bytes = typeof comment === "string" ? Buffer.from(comment) : comment;
  if (bytes.length > kMaxTextLength) throw zipError("archiveTooLarge", "the archive comment must not exceed 65535 bytes when encoded as UTF-8");
  return bytes;
}

function iteratorOf(entries: Entries, mayBeAsync: boolean): { iterator: Iterator<unknown> | AsyncIterator<unknown>; isAsync: boolean } {
  const e = entries as { [Symbol.asyncIterator]?: () => AsyncIterator<unknown>; [Symbol.iterator]?: () => Iterator<unknown> };
  const isAsync = mayBeAsync && e?.[Symbol.asyncIterator] !== undefined;
  return { iterator: isAsync ? e[Symbol.asyncIterator]!() : e[Symbol.iterator]!(), isAsync };
}

async function* generateArchive(entries: Entries, options: ArchiveOptions | undefined): AsyncGenerator<Buffer> {
  const writer = new Writer();
  let current: unknown;
  let isComplete = false;
  try {
    const { comment, baseOffset } = normalizeArchiveOptions(options);
    const bytesOfComment = commentBytes(comment);
    const { iterator, isAsync } = iteratorOf(entries, true);
    let position = baseOffset;
    let taken = position;
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      const entry = (current = next.value);
      validateEntry(entry);
      if (isSmall(entry)) {
        position += addSmall(entry, writer, position);
        if (position - taken < kChunkLength && !isAsync) continue;
        yield writer.take();
      } else {
        if (position !== taken) yield writer.take();
        const start = position;
        const written: Written = {};
        for await (const chunk of serialize(entry, written)) {
          position += chunk.length;
          yield chunk;
        }
        writer.add(written.member!, start);
      }
      taken = position;
    }
    if (position !== taken) yield writer.take();
    isComplete = true;
    yield writer.finish(position, bytesOfComment);
  } finally {
    if (!isComplete) await dispose(current);
  }
}

function createZipArchive(entries: Entries, options?: ArchiveOptions) {
  warn();
  return Readable.from(generateArchive(entries, options), { objectMode: false });
}

function* generateArchiveSync(entries: Iterable<ZipEntry>, options: ArchiveOptions | undefined): Generator<Buffer> {
  const writer = new Writer();
  let current: unknown;
  let isComplete = false;
  try {
    const { comment, baseOffset } = normalizeArchiveOptions(options);
    const bytesOfComment = commentBytes(comment);
    const iterator = iteratorOf(entries, false).iterator as Iterator<unknown>;
    let position = baseOffset;
    let taken = position;
    while (true) {
      const next = iterator.next();
      if (next.done) break;
      const entry = (current = next.value);
      validateEntry(entry);
      if (isSmall(entry)) {
        position += addSmall(entry, writer, position);
        if (position - taken < kChunkLength) continue;
        yield writer.take();
      } else {
        if (position !== taken) yield writer.take();
        const start = position;
        const written: Written = {};
        for (const chunk of serializeSync(entry, written)) {
          position += chunk.length;
          yield chunk;
        }
        writer.add(written.member!, start);
      }
      taken = position;
    }
    if (position !== taken) yield writer.take();
    isComplete = true;
    yield writer.finish(position, bytesOfComment);
  } finally {
    if (!isComplete && isEntry(current)) current[Symbol.dispose]();
  }
}

function createZipArchiveSync(entries: Iterable<ZipEntry>, options?: ArchiveOptions) {
  warn();
  return generateArchiveSync(entries, options);
}

const concatArchiveSync = (entries: Iterable<ZipEntry>, options: ArchiveOptions) => concat([...createZipArchiveSync(entries, options)]);

function* chunksOf(data: Uint8Array) {
  for (let at = 0; at < data.length; at += kReadLength) yield data.subarray(at, at + kReadLength);
}

async function entryOfFile(pair: [string, string], followSymlinks: boolean) {
  const sourcePath = pair[0];
  const name = pair[1];
  validateString(sourcePath, "sourcePath");
  validateString(name, "name");
  const stats = (followSymlinks ? fs.statSync(sourcePath) : fs.lstatSync(sourcePath)) as { isDirectory(): boolean; isFile(): boolean; mode: number; mtimeMs: number; size: number };
  const options = { comment: "", mode: stats.mode, modified: new Date(Math.floor(stats.mtimeMs)) };
  if (stats.isDirectory()) return fill(newEntry(isDirectoryName(name) ? name : `${name}/`, options, false), kEmpty, kStore);
  if (!stats.isFile()) throw zipError("unsupported", `cannot archive ${json(sourcePath)}: not a regular file`);
  const entry = newEntry(name, options, false);
  if (isDirectoryName(name)) throw invalidArgValue("filename", name, "a directory entry cannot be streamed");
  const data = fs.readFileSync(sourcePath) as Buffer;
  if (data.length > kReadLength) return stream(entry, chunksOf(data), kDeflate);
  return fill(entry, data, kDeflate);
}

async function* entriesOfFiles(files: Iterable<[string, string]> | AsyncIterable<[string, string]>, followSymlinks: boolean) {
  for await (const pair of files) yield await entryOfFile(pair, followSymlinks);
}

function zipFiles(files: Iterable<[string, string]>, options?: ArchiveOptions) {
  warn();
  const followSymlinks = (options as { followSymlinks?: boolean } | undefined)?.followSymlinks ?? true;
  validateBoolean(followSymlinks, "options.followSymlinks");
  return createZipArchive(entriesOfFiles(files, followSymlinks) as AsyncIterable<ZipEntry>, options);
}

// ───────────────────────────── ZipBuffer ─────────────────────────────

type Visitor<Value, Archive> = (this: unknown, value: Value, name: string, archive: Archive) => void;

class ZipBuffer {
  /** A number is the index of an entry that nobody has asked for. */
  #entries = new Map<string, ZipEntry | number>();
  #archive: Buffer;
  #index: Index;

  constructor(buffer: Binary) {
    warn();
    this.#archive = toBuffer(buffer, "buffer");
    this.#index = readIndex(this.#archive);
    check(this.#index);
    this.#index.names.forEach((name, i) => this.#entries.set(name, i));
  }

  get writable() {
    return true;
  }
  get comment() {
    return decodeText(this.#index.comment);
  }
  has(name: string) {
    validateString(name, "name");
    return this.#entries.has(name);
  }
  get(name: string) {
    validateString(name, "name");
    return this.#get(name);
  }
  #get(name: string) {
    let entry = this.#entries.get(name);
    if (entry === undefined) throw notFound(name);
    if (typeof entry === "number") {
      entry = new ZipEntry(kToken, this.#index.members[entry], name, this.#archive, null);
      this.#entries.set(name, entry);
    }
    return entry;
  }
  addEntry(entry: ZipEntry) {
    validateEntry(entry);
    this.#entries.set(nameOf(entry), entry);
    return entry;
  }
  async add(filename: string, data: Binary, options?: EntryOptions) {
    return this.addEntry(await ZipEntry.create(filename, data, options));
  }
  addSync(filename: string, data: Binary, options?: EntryOptions) {
    return this.addEntry(ZipEntry.createSync(filename, data, options));
  }
  delete(name: string) {
    validateString(name, "name");
    return this.#entries.delete(name);
  }
  clear() {
    this.#entries.clear();
    this.#archive = kEmpty;
  }
  keys() {
    return this.#entries.keys();
  }
  *values() {
    for (const name of this.#entries.keys()) yield this.#get(name);
  }
  *entries(): Generator<[string, ZipEntry]> {
    for (const name of this.#entries.keys()) yield [name, this.#get(name)];
  }
  get size() {
    return this.#entries.size;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  get [Symbol.toStringTag]() {
    return "ZipBuffer";
  }
  forEach(callback: Visitor<ZipEntry, ZipBuffer>, thisArg?: unknown) {
    validateFunction(callback, "callback");
    for (const name of this.#entries.keys()) callback.call(thisArg === undefined ? this : thisArg, this.#get(name), name, this);
  }
  #withComment(options: ArchiveOptions | undefined) {
    const { comment, baseOffset } = normalizeArchiveOptions(options);
    return { comment: comment ?? this.#index.comment, baseOffset };
  }
  async toBuffer(options?: ArchiveOptions) {
    const chunks: Buffer[] = [];
    for await (const chunk of generateArchive(this.values(), this.#withComment(options))) chunks.push(chunk);
    return concat(chunks);
  }
  toBufferSync(options?: ArchiveOptions) {
    return concatArchiveSync(this.values(), this.#withComment(options));
  }
  [Symbol.dispose]() {
    this.#entries.clear();
    this.#archive = kEmpty;
  }
}

// ───────────────────────────── ZipFile ─────────────────────────────

interface Listed {
  member: Member;
  entry: ZipEntry | undefined;
}

function readWhole(fd: number): Buffer {
  const size = (fs.fstatSync(fd) as { size: number }).size;
  const buffer = Buffer.alloc(size);
  for (let done = 0, read; done < size; done += read) {
    read = fs.readSync(fd, buffer, done, size - done, done) as number;
    if (read === 0) return buffer.subarray(0, done);
  }
  return buffer;
}

function writeAll(fd: number, bytes: Uint8Array, position: number) {
  for (let done = 0, written; done < bytes.length; done += written) {
    written = fs.writeSync(fd, bytes, done, bytes.length - done, position + done) as number;
    if (written <= 0) throw invalidState("a write to the archive made no progress");
  }
  return bytes.length;
}

class ZipFile {
  #handle: Handle;
  #index: Index;
  /** A number is the index of an entry that nobody has asked for. */
  #entries = new Map<string, Listed | number>();
  #writable: boolean;
  #directoryOffset: number;
  #closed: Promise<void> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #pendingOperations = 0;

  constructor(token: symbol, fd: number, index: Index, writable: boolean) {
    if (token !== kToken) throw illegalConstructor();
    index.names.forEach((name, i) => this.#entries.set(name, i));
    this.#index = index;
    this.#writable = writable;
    this.#directoryOffset = index.appendOffset;
    this.#handle = { fd, closing: false };
  }

  get writable() {
    return this.#writable;
  }
  get comment() {
    return decodeText(this.#index.comment);
  }

  #assertWritable() {
    if (!this.#writable) throw notWritable();
  }
  #isClosed() {
    return this.#closed !== undefined || this.#handle.closing;
  }
  #assertOpen() {
    if (this.#isClosed()) throw invalidState("the ZipFile has been closed");
  }
  #assertNotBusy() {
    if (this.#pendingOperations > 0) throw invalidState("cannot call a synchronous ZipFile method while an asynchronous add(), addEntry(), delete(), or close() call has not settled yet");
  }
  #enqueue<T>(operation: () => T | Promise<T>) {
    this.#pendingOperations++;
    const result = this.#queue.then(async () => {
      try {
        return await operation();
      } finally {
        this.#pendingOperations--;
      }
    });
    this.#queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  #listed(name: string) {
    let listed = this.#entries.get(name);
    if (listed === undefined) throw notFound(name);
    if (typeof listed === "number") {
      listed = { member: this.#index.members[listed], entry: undefined };
      this.#entries.set(name, listed);
    }
    return listed;
  }
  #get(name: string) {
    const listed = this.#listed(name);
    return (listed.entry ??= new ZipEntry(kToken, listed.member, name, null, this.#handle));
  }

  has(name: string) {
    this.#assertOpen();
    validateString(name, "name");
    return this.#entries.has(name);
  }
  async get(name: string) {
    this.#assertOpen();
    validateString(name, "name");
    return this.#get(name);
  }
  getSync(name: string) {
    this.#assertOpen();
    this.#assertNotBusy();
    validateString(name, "name");
    return this.#get(name);
  }
  async stream(name: string, options?: ReadOptions) {
    const entry = await this.get(name);
    return Readable.from(entry.contentIterator(options), { objectMode: false });
  }

  /** The central directory and its end, with `member` in the place of what has its name (or behind the rest). */
  #end(offset: number, name?: string, member?: Member): Buffer {
    const writer = new Writer();
    for (const other of this.#entries.keys()) {
      if (other !== name) {
        const m = this.#listed(other).member;
        writer.add(m, m.localOffset);
      } else if (member !== undefined) writer.add(member, member.localOffset);
    }
    if (member !== undefined && !this.#entries.has(name!)) writer.add(member, member.localOffset);
    return writer.finish(offset, this.#index.comment);
  }
  #writeEnd(offset: number, bytes: Buffer) {
    writeAll(this.#handle.fd, bytes, offset);
    fs.ftruncateSync(this.#handle.fd, offset + bytes.length);
    this.#directoryOffset = offset;
  }
  #adopt(entry: ZipEntry, member: Member) {
    this.#entries.set(nameOf(entry), { member, entry: undefined });
    promote(entry, member, this.#handle);
    return entry;
  }
  #placed(written: Written, start: number, dataOffset: number): Member {
    return { ...written.member!, localOffset: start, dataOffset, localFlags: flagsOut(written.member!), localExtra: localExtraOut(written.member!) };
  }

  async addEntry(entry: ZipEntry) {
    this.#assertWritable();
    this.#assertOpen();
    validateEntry(entry);
    return this.#enqueue(() => this.#add(entry));
  }
  async add(filename: string, data: Binary, options?: EntryOptions) {
    this.#assertWritable();
    this.#assertOpen();
    return this.#enqueue(async () => this.#add(await ZipEntry.create(filename, data, options)));
  }
  async #add(entry: ZipEntry) {
    const start = this.#directoryOffset;
    const written: Written = {};
    let position = start;
    let dataOffset: number | undefined;
    try {
      for await (const chunk of serialize(entry, written)) {
        dataOffset ??= start + chunk.length;
        position += writeAll(this.#handle.fd, chunk, position);
      }
      const member = this.#placed(written, start, dataOffset!);
      this.#writeEnd(position, this.#end(position, nameOf(entry), member));
      return this.#adopt(entry, member);
    } catch (error) {
      if (dataOffset !== undefined) this.#restore();
      throw error;
    }
  }
  #restore() {
    try {
      this.#writeEnd(this.#directoryOffset, this.#end(this.#directoryOffset));
    } catch {}
  }
  addEntrySync(entry: ZipEntry) {
    this.#assertWritable();
    this.#assertOpen();
    this.#assertNotBusy();
    validateEntry(entry);
    const start = this.#directoryOffset;
    const written: Written = {};
    let position = start;
    let dataOffset: number | undefined;
    try {
      for (const chunk of serializeSync(entry, written)) {
        dataOffset ??= start + chunk.length;
        position += writeAll(this.#handle.fd, chunk, position);
      }
      const member = this.#placed(written, start, dataOffset!);
      this.#writeEnd(position, this.#end(position, nameOf(entry), member));
      return this.#adopt(entry, member);
    } catch (error) {
      if (dataOffset !== undefined) this.#restore();
      throw error;
    }
  }
  addSync(filename: string, data: Binary, options?: EntryOptions) {
    this.#assertWritable();
    return this.addEntrySync(ZipEntry.createSync(filename, data, options));
  }

  async delete(name: string) {
    this.#assertWritable();
    this.#assertOpen();
    validateString(name, "name");
    return this.#enqueue(() => this.#delete(name));
  }
  deleteSync(name: string) {
    this.#assertWritable();
    this.#assertOpen();
    this.#assertNotBusy();
    validateString(name, "name");
    return this.#delete(name);
  }
  #delete(name: string) {
    if (!this.#entries.has(name)) return false;
    const end = this.#end(this.#directoryOffset, name);
    try {
      this.#writeEnd(this.#directoryOffset, end);
    } catch (error) {
      this.#restore();
      throw error;
    }
    return this.#entries.delete(name);
  }

  #snapshot() {
    return [...this.#entries.keys()].map((name) => this.#get(name));
  }
  #withComment(comment: string | undefined) {
    return { comment: comment ?? this.#index.comment, baseOffset: 0 };
  }
  compact(comment?: string) {
    this.#assertOpen();
    return createZipArchive(this.#snapshot(), this.#withComment(comment));
  }
  compactSync(comment?: string) {
    this.#assertOpen();
    this.#assertNotBusy();
    return concatArchiveSync(this.#snapshot(), this.#withComment(comment));
  }

  keys() {
    this.#assertOpen();
    return this.#entries.keys();
  }
  *values() {
    for (const name of this.keys()) yield this.get(name);
  }
  *valuesSync() {
    for (const name of this.keys()) yield this.getSync(name);
  }
  *entries(): Generator<[string, Promise<ZipEntry>]> {
    for (const name of this.keys()) yield [name, this.get(name)];
  }
  *entriesSync(): Generator<[string, ZipEntry]> {
    for (const name of this.keys()) yield [name, this.getSync(name)];
  }
  async *[Symbol.asyncIterator]() {
    for (const promise of this.values()) yield await promise;
  }
  get size() {
    this.#assertOpen();
    return this.#entries.size;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  get [Symbol.toStringTag]() {
    return "ZipFile";
  }
  forEach(callback: Visitor<Promise<ZipEntry>, ZipFile>, thisArg?: unknown) {
    validateFunction(callback, "callback");
    for (const name of this.keys()) callback.call(thisArg === undefined ? this : thisArg, this.get(name), name, this);
  }
  forEachSync(callback: Visitor<ZipEntry, ZipFile>, thisArg?: unknown) {
    validateFunction(callback, "callback");
    for (const name of this.keys()) callback.call(thisArg === undefined ? this : thisArg, this.getSync(name), name, this);
  }

  #release() {
    this.#entries.clear();
    return this.#handle.fd;
  }
  close() {
    const handle = this.#handle;
    if (this.#isClosed()) return this.#closed ?? Promise.resolve();
    handle.closing = this.#pendingOperations === 0;
    return (this.#closed = this.#enqueue(async () => {
      handle.closing = true;
      fs.closeSync(this.#release());
    }));
  }
  closeSync() {
    if (this.#isClosed()) return;
    this.#assertNotBusy();
    this.#handle.closing = true;
    fs.closeSync(this.#release());
  }
  async [Symbol.asyncDispose]() {
    await this.close();
  }
  [Symbol.dispose]() {
    this.closeSync();
  }

  static async open(filename: string, options?: { writable?: boolean }) {
    return ZipFile.openSync(filename, options);
  }
  static openSync(filename: string, options?: { writable?: boolean }) {
    warn();
    const writable = isToBeWritable(filename, options);
    const fd = fs.openSync(filename, writable ? "r+" : "r") as number;
    try {
      return new ZipFile(kToken, fd, readIndex(readWhole(fd)), writable);
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }
}

function isToBeWritable(filename: string, options: { writable?: boolean } | undefined) {
  validateString(filename, "filename");
  const writable = options?.writable ?? false;
  validateBoolean(writable, "options.writable");
  return writable;
}

export default {
  ZipEntry,
  ZipFile,
  ZipBuffer,
  createZipArchive,
  createZipArchiveSync,
  zipFiles,
  getMaxZipContentSize,
  setMaxZipContentSize,
};
