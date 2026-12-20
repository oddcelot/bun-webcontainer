// `Bun.Image` (Bun 1.5): decode, transform and re-encode images. Bun's is Rust and C++ (bun/src/runtime/image,
// bun/src/jsc/bindings/image_resize.cpp). This is the same API over the browser's codecs, with Bun's arguments,
// coercions, errors and codes:
//
// - The steps between decode and encode are ports of Bun's kernels on RGBA8: EXIF auto-orient, rotate, flip/flop,
//   resize (its filters, weights in 1/16384ths, two passes) and modulate. On the same pixels they give Bun's pixels.
// - PNG is decoded and encoded here (fflate for zlib), as Bun's decoder expands it: an image that was PNG on both
//   sides has Bun's pixels. JPEG, WebP, GIF and BMP are decoded by the browser (createImageBitmap, without colour
//   conversion), so lossy formats come out close to Bun's, not equal. JPEG and WebP are encoded by the browser
//   (OffscreenCanvas.convertToBlob): their bytes differ from Bun's and `quality` is the browser's scale.
// - The headers are read as Bun reads them: metadata(), maxPixels and the errors for a bad or truncated header.
// - HEIC, AVIF and TIFF reject with ERR_IMAGE_FORMAT_UNSUPPORTED, as on Linux; Bun.Image.backend is "bun" there too.
//
// Not here: PNG `palette`/`colors`/`dither` (a PNG is truecolour with alpha; `compressionLevel` is zlib's level) and
// JPEG `progressive`; Bun's JPEG decode at 1/8 steps before a resize; colour profiles are not carried over; an Image
// as a Response body; the clipboard (null, as on Linux).
import * as fflate from "fflate";
import { codeError } from "./node/errors";
import { Buffer } from "./node/buffer";
import { tracked } from "./promises";

type Format = "jpeg" | "png" | "webp" | "heic" | "avif" | "bmp" | "tiff" | "gif";
type Failure = "UnknownFormat" | "DecodeFailed" | "EncodeFailed" | "TooManyPixels" | "UnsupportedOnPlatform";
type LazyBlob = { bytes(): Promise<Uint8Array> };
export type ImageHost = {
  /** A file's bytes, or the fs error that reading it throws. */
  readPath(path: string): Uint8Array;
  /** A Blob whose bytes are read when they are needed (a Bun.file, an S3 file). */
  isLazyBlob(v: unknown): boolean;
  /** Bun.write. */
  write(dest: unknown, data: Uint8Array): Promise<number>;
};

const CODES: Record<Failure, [string, string]> = {
  UnknownFormat: ["ERR_IMAGE_UNKNOWN_FORMAT", "Image: unrecognised format (expected JPEG, PNG, WebP, GIF, BMP, TIFF, HEIC or AVIF)"],
  DecodeFailed: ["ERR_IMAGE_DECODE_FAILED", "Image: decode failed"],
  EncodeFailed: ["ERR_IMAGE_ENCODE_FAILED", "Image: encode failed"],
  TooManyPixels: ["ERR_IMAGE_TOO_MANY_PIXELS", "Image: input exceeds maxPixels limit"],
  UnsupportedOnPlatform: ["ERR_IMAGE_FORMAT_UNSUPPORTED", "Image: format not supported on this machine (HEIC/AVIF/TIFF require the OS codec; AVIF encode needs an AV1 encoder)"],
};
/** A codec failure, thrown inside the pipeline and turned into Bun's error when the promise rejects. */
class Fail {
  constructor(readonly kind: Failure) {}
}
const fail = (kind: Failure): never => {
  throw new Fail(kind);
};
const imageError = (kind: Failure) => codeError(Error, ...CODES[kind]);
const argError = (message: string) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", message);

const MIME: Record<Format, string> = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", avif: "image/avif", bmp: "image/bmp", tiff: "image/tiff", gif: "image/gif" };
const EXT: Record<string, Format> = { jpg: "jpeg", jpeg: "jpeg", png: "png", webp: "webp", heic: "heic", heif: "heic", avif: "avif", bmp: "bmp", gif: "gif", tif: "tiff", tiff: "tiff" };
const FILTERS: Record<string, number> = { box: 0, bilinear: 1, linear: 1, lanczos3: 2, mitchell: 3, nearest: 4, cubic: 5, lanczos2: 6, mks2013: 7, mks2021: 8 };
const FILTER_LIST = "'box', 'bilinear', 'linear', 'lanczos3', 'mitchell', 'nearest', 'cubic', 'lanczos2', 'mks2013' or 'mks2021'";
const DEFAULT_MAX_PIXELS = 0x3fff * 0x3fff;
const MAX_INPUT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_SIDE = 0x3ffff;

// ───────────────────────────── numbers as Bun reads them ─────────────────────────────

/** Bun's `coerce_int`: NaN is `lo`, the rest clamped, then truncated. */
const coerce = (x: number, lo: number, hi: number) => (Number.isNaN(x) ? lo : Math.trunc(Math.min(Math.max(x, lo), hi)));
const isObject = (v: unknown): v is Record<string, unknown> => (typeof v === "object" && v !== null) || typeof v === "function";
/** An option, absent when undefined. */
const opt = (o: Record<string, unknown>, k: string) => (o[k] === undefined ? undefined : { v: o[k] });
function enumOpt<T>(o: Record<string, unknown>, k: string, map: Record<string, T>, list: string): T | undefined {
  const v = o[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw argError(`${k} must be a string`);
  if (!Object.hasOwn(map, v)) throw argError(`${k} must be one of ${list}`);
  return map[v];
}
/** Rust's `f32::round`: halves away from zero. */
const roundAway = (x: number) => Math.sign(x) * Math.round(Math.abs(x));
/** C's `lrint` in the default mode: halves to even. */
function roundEven(x: number) {
  const r = Math.round(x);
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
}
const f32 = Math.fround;

// ───────────────────────────── headers ─────────────────────────────

const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const le16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const le32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

function sniff(b: Uint8Array): Format | undefined {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && ascii(b, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (b[0] === 0x42 && b[1] === 0x4d && b.length >= 2) return "bmp";
  if (b.length >= 4 && (ascii(b, 0, 4) === "II*\0" || ascii(b, 0, 4) === "MM\0*")) return "tiff";
  if (b.length >= 6 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return "gif";
  if (b.length >= 16 && ascii(b, 4, 4) === "ftyp") {
    const end = Math.min(b.length, Math.max(16, be32(b, 0)));
    let miaf = false;
    for (let off = 8; off + 4 <= end; off += 4) {
      if (off === 12) continue;
      const brand = ascii(b, off, 4);
      if (brand === "avif" || brand === "avis") return "avif";
      if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx") return "heic";
      if (brand === "mif1" || brand === "msf1") miaf = true;
    }
    if (miaf) return "heic";
  }
  return undefined;
}

/** A JPEG's size from its frame header. */
function jpegSize(b: Uint8Array): [number, number] {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return fail("DecodeFailed");
    const m = b[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) {
      i += 2;
      continue;
    }
    if (m === 0xd9 || m === 0xda) break;
    const len = be16(b, i + 2);
    if (len < 2) break;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (i + 9 > b.length) break;
      return [be16(b, i + 7), be16(b, i + 5)];
    }
    i += 2 + len;
  }
  return fail("DecodeFailed");
}

function webpSize(b: Uint8Array): [number, number] {
  if (b.length < 30) return fail("DecodeFailed");
  const chunk = ascii(b, 12, 4);
  if (chunk === "VP8 ") {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return fail("DecodeFailed");
    return [le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff];
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) return fail("DecodeFailed");
    return [1 + (b[21] | ((b[22] & 0x3f) << 8)), 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10))];
  }
  if (chunk === "VP8X") return [1 + (b[24] | (b[25] << 8) | (b[26] << 16)), 1 + (b[27] | (b[28] << 8) | (b[29] << 16))];
  return fail("DecodeFailed");
}

/** The header checks of Bun's BMP decoder: 24 or 32 bits, uncompressed or bitfields. */
function bmpSize(b: Uint8Array): [number, number] {
  if (b.length < 54) return fail("DecodeFailed");
  const ih = le32(b, 14);
  if (ih < 40 || 14 + ih > b.length) return fail("DecodeFailed");
  const w = le32(b, 18) | 0;
  const h = le32(b, 22) | 0;
  if (w < 1 || h === 0 || h === -0x80000000) return fail("DecodeFailed");
  const bpp = le16(b, 28);
  const compression = le32(b, 30);
  if ((bpp !== 24 && bpp !== 32) || (compression !== 0 && compression !== 3)) return fail("DecodeFailed");
  return [w, Math.abs(h)];
}

/** A GIF's first image: where it is on the screen and its size. */
function gifFrame(b: Uint8Array): { left: number; top: number; w: number; h: number } | undefined {
  if (b.length < 13) return undefined;
  const gct = b[10] & 0x80 ? 1 << ((b[10] & 7) + 1) : 0;
  let i = 13 + gct * 3;
  while (i < b.length) {
    if (b[i] === 0x3b) return undefined;
    if (b[i] === 0x21) {
      i += 2;
      while (i < b.length) {
        const n = b[i];
        i += 1 + n;
        if (n === 0) break;
      }
      continue;
    }
    if (b[i] === 0x2c) return i + 10 > b.length ? undefined : { left: le16(b, i + 1), top: le16(b, i + 3), w: le16(b, i + 5), h: le16(b, i + 7) };
    return undefined;
  }
  return undefined;
}

/** Bun's `codecs::probe`: the format and size from the header, checked against maxPixels. */
function probe(b: Uint8Array, maxPixels: number): { format: Format; w: number; h: number } {
  const format = sniff(b) ?? fail("UnknownFormat");
  let w: number, h: number;
  switch (format) {
    case "png":
      if (b.length < 24) fail("DecodeFailed");
      [w, h] = [be32(b, 16), be32(b, 20)];
      break;
    case "jpeg":
      [w, h] = jpegSize(b);
      break;
    case "webp":
      [w, h] = webpSize(b);
      break;
    case "bmp":
      [w, h] = bmpSize(b);
      break;
    case "gif": {
      const frame = gifFrame(b);
      if (frame) [w, h] = [frame.w, frame.h];
      else if (b.length < 10) return fail("DecodeFailed");
      else [w, h] = [le16(b, 6), le16(b, 8)];
      break;
    }
    default:
      return fail("UnsupportedOnPlatform");
  }
  if (w === 0 || h === 0 || w > 0x7fffffff || h > 0x7fffffff) fail("DecodeFailed");
  if (w * h > maxPixels) fail("TooManyPixels");
  return { format, w, h };
}

// ───────────────────────────── EXIF orientation ─────────────────────────────

/** Where a JPEG's EXIF Orientation value is, and the value (1 when it has none). */
function exifOrientation(b: Uint8Array): { value: number; at: number; big: boolean } {
  const none = { value: 1, at: -1, big: false };
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return none;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) {
      const skip = b.indexOf(0xff, i);
      if (skip < 0) return none;
      i = skip;
      continue;
    }
    const m = b[i + 1];
    if (m === 0xff) {
      i++;
      continue;
    }
    if (m === 0x00 || (m >= 0xd0 && m <= 0xd8)) {
      i += 2;
      continue;
    }
    if (m === 0xda || m === 0xd9) return none;
    const len = be16(b, i + 2);
    if (len < 2 || i + 2 + len > b.length) return none;
    if (m === 0xe1 && len >= 8 && i + 10 <= b.length && ascii(b, i + 4, 6) === "Exif\0\0") return tiffOrientation(b, i + 10, i + 2 + len) ?? none;
    i += 2 + len;
  }
  return none;
}

function tiffOrientation(b: Uint8Array, start: number, end: number) {
  const t = b.subarray(start, end);
  if (t.length < 8) return undefined;
  const big = ascii(t, 0, 2) === "MM";
  if (!big && ascii(t, 0, 2) !== "II") return undefined;
  const r16 = (o: number) => (o + 2 > t.length ? undefined : big ? be16(t, o) : le16(t, o));
  const r32 = (o: number) => (o + 4 > t.length ? undefined : big ? be32(t, o) : le32(t, o));
  if (r16(2) !== 42) return undefined;
  const ifd = r32(4)!;
  const count = r16(ifd);
  if (count === undefined) return undefined;
  for (let n = 0, e = ifd + 2; n < count; n++, e += 12) {
    const tag = r16(e);
    if (tag === undefined) return undefined;
    if (tag !== 0x0112) continue;
    if (r16(e + 2) !== 3 || r32(e + 4) !== 1) return undefined;
    const value = r16(e + 8);
    return value !== undefined && value >= 1 && value <= 8 ? { value, at: start + e + 8, big } : undefined;
  }
  return undefined;
}

/** Bun's `Orientation::transform`: the mirror, then the rotation. */
const ORIENT: Record<number, [mirror: "h" | "v" | undefined, rotate: number]> = { 1: [undefined, 0], 2: ["h", 0], 3: [undefined, 180], 4: ["v", 0], 5: ["h", 270], 6: [undefined, 90], 7: ["h", 90], 8: [undefined, 270] };

// ───────────────────────────── pixels ─────────────────────────────

type Pixels = { rgba: Uint8Array; w: number; h: number };

function rotate({ rgba, w, h }: Pixels, deg: number): Pixels {
  if (deg === 180) {
    const out = new Uint8Array(rgba.length);
    const px = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
    const o = new Uint32Array(out.buffer);
    for (let i = 0, n = w * h; i < n; i++) o[n - 1 - i] = px[i];
    return { rgba: out, w, h };
  }
  const px = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
  const o = new Uint32Array(w * h);
  // 90 is clockwise: dst[x = h-1-y, y = x]; 270: dst[x = y, y = w-1-x]. dst is h wide.
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) o[deg === 90 ? x * h + (h - 1 - y) : (w - 1 - x) * h + y] = px[y * w + x];
  return { rgba: new Uint8Array(o.buffer), w: h, h: w };
}

function mirror({ rgba, w, h }: Pixels, how: "h" | "v"): Pixels {
  const out = new Uint8Array(rgba.length);
  const row = w * 4;
  if (how === "v") for (let y = 0; y < h; y++) out.set(rgba.subarray((h - 1 - y) * row, (h - y) * row), y * row);
  else {
    const px = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
    const o = new Uint32Array(out.buffer);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) o[y * w + (w - 1 - x)] = px[y * w + x];
  }
  return { rgba: out, w, h };
}

function sinc(x: number) {
  if (Math.abs(x) < 1e-8) return 1;
  const px = Math.PI * x;
  return Math.sin(px) / px;
}
function bcCubic(B: number, C: number, x: number) {
  x = Math.abs(x);
  const xx = x * x;
  if (x < 1) return ((12 - 9 * B - 6 * C) * xx * x + (-18 + 12 * B + 6 * C) * xx + (6 - 2 * B)) / 6;
  if (x < 2) return ((-B - 6 * C) * xx * x + (6 * B + 30 * C) * xx + (-12 * B - 48 * C) * x + (8 * B + 24 * C)) / 6;
  return 0;
}
function kernel(kind: number, x: number) {
  switch (kind) {
    case 0:
    case 4:
      return x > -0.5 && x <= 0.5 ? 1 : 0;
    case 1:
      x = Math.abs(x);
      return x < 1 ? 1 - x : 0;
    case 3:
      return bcCubic(1 / 3, 1 / 3, x);
    case 5:
      return bcCubic(0, 0.5, x);
    case 6:
      x = Math.abs(x);
      return x < 2 ? sinc(x) * sinc(x / 2) : 0;
    case 7:
      x = Math.abs(x);
      if (x >= 2.5) return 0;
      if (x >= 1.5) return (-(x - 2.5) * (x - 2.5)) / 8;
      if (x >= 0.5) return (4 * x * x - 11 * x + 7) / 4;
      return 17 / 16 - (7 * x * x) / 4;
    case 8:
      x = Math.abs(x);
      if (x >= 4.5) return 0;
      if (x >= 3.5) return -(4 * x * x - 36 * x + 81) / 1152;
      if (x >= 2.5) return (4 * x * x - 27 * x + 45) / 144;
      if (x >= 1.5) return -(24 * x * x - 113 * x + 130) / 144;
      if (x >= 0.5) return (140 * x * x - 379 * x + 239) / 144;
      return 577 / 576 - (239 * x * x) / 144;
    default:
      x = Math.abs(x);
      return x < 3 ? sinc(x) * sinc(x / 3) : 0;
  }
}
const RADIUS = [0.5, 1, 3, 2, 0.5, 2, 2, 2.5, 4.5];

/** Bun's `buildWeights`: for each output pixel, its first source pixel and the weights in 1/16384ths. */
function weights(kind: number, src: number, dst: number) {
  const scale = dst / src;
  const fscale = kind === 4 || scale >= 1 ? 1 : scale;
  const wstride = Math.min(256, Math.ceil(RADIUS[kind] / (scale < 1 ? scale : 1)) * 2 + 2);
  const support = Math.min(RADIUS[kind] / fscale, 127);
  const starts = new Int32Array(dst);
  const taps: Int16Array[] = [];
  for (let i = 0; i < dst; i++) {
    const center = (i + 0.5) / scale - 0.5;
    const start = Math.max(0, Math.floor(center - support + 0.5));
    const end = Math.min(src - 1, Math.floor(center + support + 0.5));
    const n = Math.min(end - start + 1, wstride);
    const fw = new Float64Array(n);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += fw[k] = kernel(kind, (start + k - center) * fscale);
    const inv = sum !== 0 ? 1 / sum : 0;
    const w = new Int16Array(n);
    let isum = 0;
    let big = 0;
    for (let k = 0; k < n; k++) {
      const q = Math.min(32767, Math.max(-32768, roundEven(fw[k] * inv * 16384)));
      w[k] = q;
      isum += q;
      if (Math.abs(q) > Math.abs(w[big])) big = k;
    }
    w[big] = w[big] + (16384 - isum);
    starts[i] = start;
    taps.push(w);
  }
  return { starts, taps };
}

const clampByte = (acc: number) => {
  acc >>= 14;
  return acc < 0 ? 0 : acc > 255 ? 255 : acc;
};

/** Bun's resize: horizontal pass into a dst_w × src_h buffer of bytes, then vertical. */
function resample({ rgba, w: sw, h: sh }: Pixels, dw: number, dh: number, kind: number): Pixels {
  const xs = weights(kind, sw, dw);
  const ys = weights(kind, sh, dh);
  const tmp = new Uint8Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srow = y * sw * 4;
    const drow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const w = xs.taps[x];
      let r = 8192, g = 8192, b = 8192, a = 8192;
      for (let k = 0, p = srow + xs.starts[x] * 4; k < w.length; k++, p += 4) {
        const wk = w[k];
        r += rgba[p] * wk;
        g += rgba[p + 1] * wk;
        b += rgba[p + 2] * wk;
        a += rgba[p + 3] * wk;
      }
      const d = drow + x * 4;
      tmp[d] = clampByte(r);
      tmp[d + 1] = clampByte(g);
      tmp[d + 2] = clampByte(b);
      tmp[d + 3] = clampByte(a);
    }
  }
  const out = new Uint8Array(dw * dh * 4);
  const row = dw * 4;
  for (let y = 0; y < dh; y++) {
    const w = ys.taps[y];
    const col0 = ys.starts[y] * row;
    for (let i = 0; i < row; i++) {
      let acc = 8192;
      for (let k = 0, p = col0 + i; k < w.length; k++, p += row) acc += tmp[p] * w[k];
      out[y * row + i] = clampByte(acc);
    }
  }
  return { rgba: out, w: dw, h: dh };
}

/** Bun's `ModulateImpl`, in single precision with fused multiply-adds as on arm64 and AVX2. */
function modulate(rgba: Uint8Array, brightness: number, saturation: number) {
  const fma = (a: number, b: number, c: number) => f32(a * b + c);
  const [wr, wg, wb, sat, bri] = [f32(0.299), f32(0.587), f32(0.114), f32(saturation), f32(brightness)];
  const out = (c: number, y: number) => {
    const v = f32(f32(fma(f32(c - y), sat, y) * bri) + 0.5);
    return Math.trunc(Math.min(Math.max(v, 0), 255));
  };
  for (let i = 0; i + 4 <= rgba.length; i += 4) {
    const [r, g, b] = [rgba[i], rgba[i + 1], rgba[i + 2]];
    const y = fma(r, wr, fma(g, wg, f32(b * wb)));
    rgba[i] = out(r, y);
    rgba[i + 1] = out(g, y);
    rgba[i + 2] = out(b, y);
  }
}

// ───────────────────────────── PNG ─────────────────────────────

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function unfilter(type: number, bpp: number, row: Uint8Array, above: Uint8Array) {
  const n = row.length;
  switch (type) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) row[i] += row[i - bpp];
      return;
    case 2:
      for (let i = 0; i < n; i++) row[i] += above[i];
      return;
    case 3:
      for (let i = 0; i < n; i++) row[i] += ((i >= bpp ? row[i - bpp] : 0) + above[i]) >> 1;
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? row[i - bpp] : 0;
        const b = above[i];
        const c = i >= bpp ? above[i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      return;
    default:
      fail("DecodeFailed");
  }
}

/** A PNG as Bun's decoder expands it to RGBA8: 16-bit samples keep their high byte, tRNS as in libspng. */
function decodePng(b: Uint8Array, maxPixels: number): Pixels {
  let header: { w: number; h: number; depth: number; color: number; interlaced: boolean } | undefined;
  let palette = new Uint8Array(0);
  let trns: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  for (let off = 8; off + 8 <= b.length; ) {
    const len = be32(b, off);
    const type = ascii(b, off + 4, 4);
    const data = b.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === "IHDR") {
      if (data.length < 13) fail("DecodeFailed");
      const [depth, color, compression, filter, interlace] = data.subarray(8, 13);
      const ok = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[color as 0 | 2 | 3 | 4 | 6];
      if (!ok?.includes(depth) || compression !== 0 || filter !== 0 || interlace > 1) fail("DecodeFailed");
      header = { w: be32(data, 0), h: be32(data, 4), depth, color, interlaced: interlace === 1 };
      if (header.w === 0 || header.h === 0 || header.w > 0x7fffffff || header.h > 0x7fffffff) fail("DecodeFailed");
      if (header.w * header.h > maxPixels) fail("TooManyPixels");
    } else if (type === "PLTE") palette = data.slice();
    else if (type === "tRNS") trns = data.slice();
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
  }
  if (!header || !idat.length) return fail("DecodeFailed");
  const { w, h, depth, color, interlaced } = header;
  let raw: Uint8Array;
  try {
    raw = fflate.unzlibSync(idat.length === 1 ? idat[0] : concat(idat));
  } catch {
    return fail("DecodeFailed");
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color as 0 | 2 | 3 | 4 | 6]!;
  const bits = channels * depth;
  const bpp = Math.max(1, bits >> 3);
  // The color of each sample for palette and gray images of at most 8 bits.
  const table = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) table[i * 4 + 3] = 255;
  if (color === 0 && depth <= 8) {
    const max = 255 >> (8 - depth);
    const transparent = trns?.length === 2 ? trns[1] & max : -1;
    for (let s = 0; s <= max; s++) table.set([s * (255 / max), s * (255 / max), s * (255 / max), s === transparent ? 0 : 255], s * 4);
  } else if (color === 3) {
    for (let i = 0; i * 3 + 2 < palette.length && i < 256; i++) table.set([palette[i * 3], palette[i * 3 + 1], palette[i * 3 + 2], 255], i * 4);
    if (trns) for (let i = 0; i < trns.length && i < 256; i++) table[i * 4 + 3] = trns[i];
  }
  const rgb8Key = color === 2 && depth === 8 && trns?.length === 6 ? [trns[1], trns[3], trns[5]] : undefined;
  const key16 = (color === 2 && depth === 16 && trns?.length === 6) || (color === 0 && depth === 16 && trns?.length === 2) ? trns : undefined;
  const rgba = new Uint8Array(w * h * 4);
  const expand = (row: Uint8Array, out: number, step: number, count: number) => {
    for (let x = 0; x < count; x++, out += step * 4) {
      let px: [number, number, number, number];
      if (depth <= 8 && (color === 0 || color === 3)) {
        const bit = x * depth;
        const s = (row[bit >> 3] >> (8 - depth - (bit & 7))) & (255 >> (8 - depth));
        px = [table[s * 4], table[s * 4 + 1], table[s * 4 + 2], table[s * 4 + 3]];
      } else {
        const p = x * bpp;
        const k = depth === 16 ? 2 : 1;
        const at = (c: number) => row[p + c * k];
        switch (color) {
          case 6:
            px = [at(0), at(1), at(2), at(3)];
            break;
          case 4:
            px = [at(0), at(0), at(0), at(1)];
            break;
          case 2:
            px = [at(0), at(1), at(2), 255];
            if (rgb8Key && px[0] === rgb8Key[0] && px[1] === rgb8Key[1] && px[2] === rgb8Key[2]) px[3] = 0;
            if (key16 && key16.every((v, i) => row[p + i] === v)) px[3] = 0;
            break;
          default:
            px = [at(0), at(0), at(0), 255];
            if (key16 && key16.every((v, i) => row[p + i] === v)) px[3] = 0;
        }
      }
      rgba.set(px, out);
    }
  };
  let pos = 0;
  const passes = interlaced ? ADAM7 : [[0, 0, 1, 1]];
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((w - x0) / dx);
    const ph = Math.ceil((h - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * bits) / 8);
    let above = new Uint8Array(stride);
    for (let y = 0; y < ph; y++) {
      if (pos + 1 + stride > raw.length) return fail("DecodeFailed");
      const type = raw[pos];
      const row = raw.slice(pos + 1, pos + 1 + stride);
      pos += 1 + stride;
      unfilter(type, bpp, row, above);
      expand(row, ((y0 + y * dy) * w + x0) * 4, dx, pw);
      above = row;
    }
  }
  return { rgba, w, h };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(b: Uint8Array) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function concat(parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
}

/** RGBA8 as a truecolour-with-alpha PNG, each row with the filter that leaves the smallest sum, as libpng picks. */
function encodePng({ rgba, w, h }: Pixels, level: number): Uint8Array {
  const stride = w * 4;
  const raw = new Uint8Array(h * (stride + 1));
  const zero = new Uint8Array(stride);
  const cand = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < h; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const above = y ? rgba.subarray((y - 1) * stride, y * stride) : zero;
    let best = 0, bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      const o = cand[t];
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? row[i - 4] : 0, b = above[i], c = i >= 4 ? above[i - 4] : 0;
        const pred = t === 0 ? 0 : t === 1 ? a : t === 2 ? b : t === 3 ? (a + b) >> 1 : (() => {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        })();
        const v = (o[i] = (row[i] - pred) & 0xff);
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) [best, bestSum] = [t, sum];
    }
    raw[y * (stride + 1)] = best;
    raw.set(cand[best], y * (stride + 1) + 1);
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const zlevel = (level < 0 ? 6 : level) as fflate.DeflateOptions["level"];
  return concat([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", fflate.zlibSync(raw, { level: zlevel })), chunk("IEND", new Uint8Array(0))]);
}

// ───────────────────────────── the browser's codecs ─────────────────────────────

/** JPEG, WebP, GIF and BMP through createImageBitmap, without colour conversion. */
async function browserDecode(bytes: Uint8Array, format: Format): Promise<Pixels> {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return fail("UnsupportedOnPlatform");
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: MIME[format] }), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  } catch {
    return fail("DecodeFailed");
  }
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true }) ?? fail("DecodeFailed");
    ctx.drawImage(bitmap, 0, 0);
    const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    return { rgba: new Uint8Array(data.data.buffer), w: data.width, h: data.height };
  } finally {
    bitmap.close();
  }
}

/** JPEG and WebP through OffscreenCanvas.convertToBlob; a browser that can't write the type gives another. */
async function canvasEncode({ rgba, w, h }: Pixels, format: "jpeg" | "webp", quality: number): Promise<Uint8Array> {
  if (typeof OffscreenCanvas !== "function") return fail("UnsupportedOnPlatform");
  let blob: Blob;
  try {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext("2d") ?? fail("EncodeFailed");
    const data = new Uint8ClampedArray(rgba);
    // Bun's JPEG encoder writes the colour as it is; a canvas would blend it with black.
    if (format === "jpeg") for (let i = 3; i < data.length; i += 4) data[i] = 255;
    ctx.putImageData(new ImageData(data, w, h), 0, 0);
    blob = await canvas.convertToBlob({ type: MIME[format], quality });
  } catch (e) {
    return e instanceof Fail ? Promise.reject(e) : fail("EncodeFailed");
  }
  if (blob.type !== MIME[format]) fail("UnsupportedOnPlatform");
  return new Uint8Array(await blob.arrayBuffer());
}

// ───────────────────────────── ThumbHash (Bun's thumbhash.rs) ─────────────────────────────

function dct(chan: Float32Array, w: number, h: number, nx: number, ny: number) {
  const c = { dc: 0, scale: 0, ac: [] as number[] };
  const fx = new Float32Array(100);
  for (let cy = 0; cy < ny; cy++) {
    for (let cx = 0; cx * ny < nx * (ny - cy); cx++) {
      for (let x = 0; x < w; x++) fx[x] = Math.cos(f32(f32(f32(Math.PI / w) * cx) * f32(x + 0.5)));
      let f = 0;
      for (let y = 0; y < h; y++) {
        const fy = f32(Math.cos(f32(f32(f32(Math.PI / h) * cy) * f32(y + 0.5))));
        for (let x = 0; x < w; x++) f = f32(f + f32(f32(chan[x + y * w] * fx[x]) * fy));
      }
      f = f32(f / (w * h));
      if (cx >= w || cy >= h) f = 0;
      if (cx === 0 && cy === 0) c.dc = f;
      else {
        c.ac.push(f);
        c.scale = Math.max(c.scale, Math.abs(f));
      }
    }
  }
  if (c.scale > 0) c.ac = c.ac.map((f) => f32(0.5 + f32(f32(0.5 / c.scale) * f)));
  return c;
}

function thumbHash(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const avg = [0, 0, 0, 0];
  for (let i = 0; i < rgba.length; i += 4) {
    const a = f32(rgba[i + 3] / 255);
    for (let c = 0; c < 3; c++) avg[c] = f32(avg[c] + f32(f32(a / 255) * rgba[i + c]));
    avg[3] = f32(avg[3] + a);
  }
  if (avg[3] > 0) for (let c = 0; c < 3; c++) avg[c] = f32(avg[c] / avg[3]);
  const hasAlpha = avg[3] < w * h;
  const limit = hasAlpha ? 5 : 7;
  const lx = Math.max(1, roundAway(f32(f32(limit * w) / Math.max(w, h))));
  const ly = Math.max(1, roundAway(f32(f32(limit * h) / Math.max(w, h))));
  const n = w * h;
  const [l, p, q, a] = [new Float32Array(n), new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  for (let i = 0, px = 0; i < rgba.length; i += 4, px++) {
    const al = f32(rgba[i + 3] / 255);
    const mix = (c: number) => f32(f32(avg[c] * f32(1 - al)) + f32(f32(al / 255) * rgba[i + c]));
    const [r, g, b] = [mix(0), mix(1), mix(2)];
    l[px] = f32(f32(f32(r + g) + b) / 3);
    p[px] = f32(f32(f32(r + g) / 2) - b);
    q[px] = f32(r - g);
    a[px] = al;
  }
  const lc = dct(l, w, h, Math.max(lx, 3), Math.max(ly, 3));
  const pc = dct(p, w, h, 3, 3);
  const qc = dct(q, w, h, 3, 3);
  const ac = hasAlpha ? dct(a, w, h, 5, 5) : { dc: 1, scale: 1, ac: [] as number[] };
  const u = (x: number) => Math.max(0, roundAway(x));
  const land = w > h;
  const h24 = (u(63 * lc.dc) | (u(31.5 + 31.5 * pc.dc) << 6) | (u(31.5 + 31.5 * qc.dc) << 12) | (u(31 * lc.scale) << 18) | (+hasAlpha << 23)) >>> 0;
  const h16 = ((land ? ly : lx) | (u(63 * pc.scale) << 3) | (u(63 * qc.scale) << 9) | (+land << 15)) & 0xffff;
  const out = [h24 & 255, (h24 >> 8) & 255, (h24 >> 16) & 255, h16 & 255, h16 >> 8];
  if (hasAlpha) out.push((u(15 * ac.dc) | (u(15 * ac.scale) << 4)) & 255);
  let odd = false;
  for (const ch of [lc, pc, qc, ac])
    for (const f of ch.ac) {
      const v = u(15 * f) & 255;
      if (odd) out[out.length - 1] |= (v << 4) & 255;
      else out.push(v);
      odd = !odd;
    }
  return new Uint8Array(out);
}

function thumbHashImage(hash: Uint8Array): Pixels {
  const h24 = hash[0] | (hash[1] << 8) | (hash[2] << 16);
  const h16 = hash[3] | (hash[4] << 8);
  const lDc = f32((h24 & 63) / 63);
  const pDc = f32(f32(((h24 >> 6) & 63) / 31.5) - 1);
  const qDc = f32(f32(((h24 >> 12) & 63) / 31.5) - 1);
  const lScale = f32(((h24 >> 18) & 31) / 31);
  const hasAlpha = h24 >> 23 !== 0;
  const pScale = f32(((h16 >> 3) & 63) / 63);
  const qScale = f32(((h16 >> 9) & 63) / 63);
  const land = h16 >> 15 !== 0;
  const lMax = hasAlpha ? 5 : 7;
  const lx = Math.max(3, land ? lMax : h16 & 7);
  const ly = Math.max(3, land ? h16 & 7 : lMax);
  let aDc = 1, aScale = 1, i = 5, hi = false;
  if (hasAlpha) {
    if (hash.length < 6) fail("DecodeFailed");
    aDc = f32((hash[5] & 15) / 15);
    aScale = f32((hash[5] >> 4) / 15);
    i = 6;
  }
  const channel = (nx: number, ny: number, scale: number) => {
    const out: number[] = [];
    for (let cy = 0; cy < ny; cy++)
      for (let cx = cy > 0 ? 0 : 1; cx * ny < nx * (ny - cy); cx++) {
        if (i >= hash.length) fail("DecodeFailed");
        const v = hi ? hash[i++] >> 4 : hash[i] & 15;
        hi = !hi;
        out.push(f32(f32(f32(v / 7.5) - 1) * scale));
      }
    return out;
  };
  const lAc = channel(lx, ly, lScale);
  const pAc = channel(3, 3, f32(pScale * 1.25));
  const qAc = channel(3, 3, f32(qScale * 1.25));
  const aAc = hasAlpha ? channel(5, 5, aScale) : [];
  const ratio = f32(lx / ly);
  const w = ratio > 1 ? 32 : roundAway(f32(32 * ratio));
  const h = ratio > 1 ? roundAway(f32(32 / ratio)) : 32;
  const rgba = new Uint8Array(w * h * 4);
  const fx = new Float32Array(7);
  const fy = new Float32Array(7);
  const idct = (ac: number[], nx: number, ny: number) => {
    let v = 0, j = 0;
    for (let cy = 0; cy < ny; cy++) {
      const fy2 = f32(fy[cy] * 2);
      for (let cx = cy > 0 ? 0 : 1; cx * ny < nx * (ny - cy); cx++) v = f32(v + f32(f32(ac[j++] * fx[cx]) * fy2));
    }
    return v;
  };
  const clamp8 = (v: number) => Math.trunc(f32(Math.min(Math.max(v, 0), 1) * 255));
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < Math.max(lx, hasAlpha ? 5 : 3); c++) fx[c] = Math.cos(f32(f32(f32(Math.PI / w) * f32(x + 0.5)) * c));
      for (let c = 0; c < Math.max(ly, hasAlpha ? 5 : 3); c++) fy[c] = Math.cos(f32(f32(f32(Math.PI / h) * f32(y + 0.5)) * c));
      const lv = f32(lDc + idct(lAc, lx, ly));
      const pv = f32(pDc + idct(pAc, 3, 3));
      const qv = f32(qDc + idct(qAc, 3, 3));
      const av = hasAlpha ? f32(aDc + idct(aAc, 5, 5)) : aDc;
      const b = f32(lv - f32(f32(2 / 3) * pv));
      const r = f32(f32(f32(f32(3 * lv) - b) + qv) / 2);
      const g = f32(r - qv);
      rgba.set([clamp8(r), clamp8(g), clamp8(b), clamp8(av)], (y * w + x) * 4);
    }
  return { rgba, w, h };
}

// ───────────────────────────── Bun.Image ─────────────────────────────

type Encode = { format: Format; quality: number; lossless: boolean; compressionLevel: number; palette: boolean; colors: number; dither: boolean; progressive: boolean; maxBytes: number | undefined };
type Resize = { w: number; h: number; filter: number; fit: "fill" | "inside"; withoutEnlargement: boolean };
type Source = { kind: "view"; value: ArrayBuffer | ArrayBufferView } | { kind: "owned"; bytes: Uint8Array } | { kind: "path"; path: string } | { kind: "blob"; blob: LazyBlob };
type State = {
  source: Source;
  maxPixels: number;
  autoOrient: boolean;
  rotate: number;
  flip: boolean;
  flop: boolean;
  resize: Resize | undefined;
  modulate: { brightness: number; saturation: number } | undefined;
  output: Encode | undefined;
  width: number;
  height: number;
};
type Kind = { encode: Encode | undefined } | "metadata" | "placeholder";

const defaultEncode = (format: Format): Encode => ({ format, quality: 80, lossless: false, compressionLevel: -1, palette: false, colors: 256, dither: false, progressive: false, maxBytes: undefined });

/** Bun's `resolve_resize`: the output size for a source size. */
function resolveResize(r: Resize, sw: number, sh: number): [number, number] {
  let w = r.w;
  let h = r.h !== 0 ? r.h : Math.min(Math.max(Math.floor((r.w * sh) / sw), 1), MAX_SIDE);
  if (r.fit === "inside") {
    const s = Math.min(w / sw, h / sh);
    w = Math.max(1, roundAway(sw * s));
    h = Math.max(1, roundAway(sh * s));
  }
  if (r.withoutEnlargement && (w > sw || h > sh)) return [sw, sh];
  return [w, h];
}

/** Bun's `encode_within`: the highest quality that fits, else the smallest output tried. */
async function encodeWithin(maxBytes: number, quality: number, at: (q: number) => Promise<Uint8Array>) {
  let best = await at(quality);
  if (best.length <= maxBytes) return best;
  let [low, high] = [1, quality - 1];
  for (let i = 0; i < 5 && low <= high; i++) {
    const middle = (low + high) >> 1;
    const out = await at(middle);
    if (out.length <= maxBytes) {
      low = middle + 1;
      best = out;
    } else {
      high = middle - 1;
      if (out.length < best.length) best = out;
    }
  }
  return best;
}

async function encode(px: Pixels, enc: Encode): Promise<Uint8Array> {
  switch (enc.format) {
    case "png":
      return encodePng(px, enc.compressionLevel);
    case "jpeg": {
      const at = (q: number) => canvasEncode(px, "jpeg", q / 100);
      return enc.maxBytes === undefined ? at(enc.quality) : encodeWithin(enc.maxBytes, enc.quality, at);
    }
    case "webp":
      return canvasEncode(px, "webp", enc.lossless ? 1 : enc.quality / 100);
    default:
      return fail("UnsupportedOnPlatform");
  }
}

/** Decode, auto-orient, then the pipeline in Bun's order: rotate, flip, flop, resize, modulate. */
async function decode(input: Uint8Array, s: State): Promise<{ px: Pixels; format: Format }> {
  const format = sniff(input) ?? fail("UnknownFormat");
  let px: Pixels;
  if (format === "png") px = decodePng(input, s.maxPixels);
  else {
    const head = probe(input, s.maxPixels);
    let bytes = input;
    const orientation = format === "jpeg" ? exifOrientation(input) : undefined;
    // The browser applies the EXIF orientation itself: decode the stored pixels, and apply it as Bun does.
    if (orientation && orientation.at >= 0 && orientation.value !== 1) {
      bytes = input.slice();
      bytes[orientation.at] = orientation.big ? 0 : 1;
      bytes[orientation.at + 1] = orientation.big ? 1 : 0;
    }
    px = await browserDecode(bytes, format);
    if (format === "gif") {
      const frame = gifFrame(input);
      if (frame && (frame.w !== px.w || frame.h !== px.h)) px = crop(px, frame.left, frame.top, head.w, head.h);
      for (let i = 0; i < px.rgba.length; i += 4) if (px.rgba[i + 3] === 0) px.rgba[i] = px.rgba[i + 1] = px.rgba[i + 2] = 0;
    }
    if (s.autoOrient && orientation && orientation.value !== 1) {
      const [how, deg] = ORIENT[orientation.value];
      if (how) px = mirror(px, how);
      if (deg) px = rotate(px, deg);
    }
  }
  return { px, format };
}

function crop({ rgba, w }: Pixels, left: number, top: number, cw: number, ch: number): Pixels {
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const from = ((top + y) * w + left) * 4;
    out.set(rgba.subarray(from, Math.min(from + cw * 4, rgba.length)), y * cw * 4);
  }
  return { rgba: out, w: cw, h: ch };
}

async function run(input: Uint8Array, s: State, kind: Kind): Promise<{ meta: { width: number; height: number; format: Format } } | { out: Uint8Array; format: Format; w: number; h: number }> {
  if (kind === "metadata") {
    try {
      const head = probe(input, s.maxPixels);
      let [w, h] = [head.w, head.h];
      if (s.autoOrient && head.format === "jpeg" && [90, 270].includes(ORIENT[exifOrientation(input).value][1])) [w, h] = [h, w];
      return { meta: { width: w, height: h, format: head.format } };
    } catch (e) {
      // HEIC, AVIF and TIFF: a decode says the same.
      if (!(e instanceof Fail && e.kind === "UnsupportedOnPlatform")) throw e;
    }
  }
  let { px, format } = await decode(input, s);
  if (kind === "metadata") return { meta: { width: px.w, height: px.h, format } };
  if (kind === "placeholder") {
    if (px.w > 100 || px.h > 100) {
      const r = f32(px.w / px.h);
      const [w, h] = r > 1 ? [100, Math.max(1, roundAway(f32(100 / r)))] : [Math.max(1, roundAway(f32(100 * r))), 100];
      px = resample(px, w, h, 0);
    }
    const rendered = thumbHashImage(thumbHash(px.rgba, px.w, px.h));
    return { out: encodePng(rendered, -1), format: "png", w: rendered.w, h: rendered.h };
  }
  if (s.rotate) px = rotate(px, s.rotate);
  if (s.flip) px = mirror(px, "v");
  if (s.flop) px = mirror(px, "h");
  if (s.resize) {
    const [w, h] = resolveResize(s.resize, px.w, px.h);
    if (w * h > s.maxPixels || w * px.h > s.maxPixels) fail("TooManyPixels");
    if (w !== px.w || h !== px.h) px = resample(px, w, h, s.resize.filter);
  }
  if (s.modulate) modulate(px.rgba, s.modulate.brightness, s.modulate.saturation);
  const enc = kind.encode ?? defaultEncode(format === "bmp" || format === "tiff" || format === "gif" ? "png" : format);
  return { out: await encode(px, enc), format: enc.format, w: px.w, h: px.h };
}

const toBase64 = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("base64");

function base64Bytes(payload: string): Uint8Array | undefined {
  try {
    const bin = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

export function makeImage(host: ImageHost) {
  const states = new WeakMap<object, State>();
  let backend: "system" | "bun" = "bun";

  const describe = (v: unknown) => (isObject(v) ? `an instance of ${(v as { constructor?: { name?: string } }).constructor?.name ?? "Object"}` : `type ${typeof v}`);
  const state = (self: unknown) => {
    const s = isObject(self) ? states.get(self) : undefined;
    if (!s) throw codeError(TypeError, "ERR_INVALID_THIS", `Expected this to be instanceof Image, but received ${describe(self)}`);
    return s;
  };

  function sourceOf(value: unknown): Source {
    if (typeof value === "string") {
      if (value.startsWith("data:")) {
        const comma = value.indexOf(",");
        if (comma < 0) throw argError("Image(): malformed data: URL (no comma)");
        if (!value.slice(5, comma).includes(";base64")) throw argError("Image(): only base64 data: URLs are supported");
        const bytes = base64Bytes(value.slice(comma + 1));
        if (!bytes) throw argError("Image(): invalid base64 in data: URL");
        return { kind: "owned", bytes };
      }
      if (value.includes("\0"))
        throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", `The argument 'path' must be a string, Uint8Array, or URL without null bytes. Received ${JSON.stringify(value)}`);
      return { kind: "path", path: value };
    }
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value) || (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer)) {
      const buffer = ArrayBuffer.isView(value) ? value.buffer : value;
      if ((typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer) || (buffer as ArrayBuffer & { resizable?: boolean }).resizable)
        throw argError("Image(): resizable / shared ArrayBuffer is not supported; pass a fixed-length view (e.g. buf.slice())");
      return { kind: "view", value: value as ArrayBuffer | ArrayBufferView };
    }
    if (value instanceof Blob) {
      if (host.isLazyBlob(value)) return { kind: "blob", blob: value as Blob as LazyBlob };
      if (value.size > 0) {
        // An in-memory Blob's bytes are copied when the Image is made, as Bun copies them.
        const Reader = (globalThis as { FileReaderSync?: new () => { readAsArrayBuffer(b: Blob): ArrayBuffer } }).FileReaderSync;
        if (Reader) return { kind: "owned", bytes: new Uint8Array(new Reader().readAsArrayBuffer(value)) };
        return { kind: "blob", blob: { bytes: async () => new Uint8Array(await value.arrayBuffer()) } };
      }
    }
    throw argError("Image() input must be a path string, data: URL, ArrayBuffer, TypedArray or Blob");
  }

  function create(source: Source, options: unknown): State {
    const s: State = { source, maxPixels: DEFAULT_MAX_PIXELS, autoOrient: true, rotate: 0, flip: false, flop: false, resize: undefined, modulate: undefined, output: undefined, width: -1, height: -1 };
    if (isObject(options)) {
      const max = opt(options, "maxPixels");
      if (max && typeof max.v === "number") s.maxPixels = coerce(max.v, 0, 1e15);
      const orient = opt(options, "autoOrient");
      if (orient) s.autoOrient = Boolean(orient.v);
    }
    return s;
  }

  /** The bytes a terminal works on, taken when it is called; a Bun.file's are read then. */
  function bytesOf(s: State, kind: Kind): Uint8Array | Promise<Uint8Array> {
    const src = s.source;
    switch (src.kind) {
      case "view": {
        const v = src.value;
        // A detached buffer has no bytes (and V8 won't view it).
        const view = v.byteLength === 0 ? new Uint8Array(0) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
        if (view.length === 0 && kind !== "metadata") throw codeError(Error, "ERR_INVALID_STATE", "Image: source ArrayBuffer was detached");
        return view.slice();
      }
      case "owned":
        return src.bytes;
      case "path": {
        const bytes = host.readPath(src.path);
        if (bytes.length > MAX_INPUT_FILE_BYTES) fail("TooManyPixels");
        return bytes;
      }
      case "blob":
        return src.blob.bytes().then((bytes) => {
          if (bytes.length > MAX_INPUT_FILE_BYTES) fail("TooManyPixels");
          // Later terminals reuse the bytes.
          if (s.source === src) s.source = { kind: "owned", bytes };
          return bytes;
        });
    }
  }

  function terminal<T>(self: unknown, kind: Kind, deliver: (out: Uint8Array, format: Format) => T | Promise<T>) {
    const s = state(self);
    const go = async () => {
      try {
        const r = await run(await bytesOf(s, kind), s, kind);
        if ("meta" in r) {
          [s.width, s.height] = [r.meta.width, r.meta.height];
          return r.meta as T;
        }
        [s.width, s.height] = [r.w, r.h];
        return await deliver(r.out, r.format);
      } catch (e) {
        throw e instanceof Fail ? imageError(e.kind) : e;
      }
    };
    return tracked(go());
  }

  function setFormat(self: unknown, options: unknown, format: Format) {
    const s = state(self);
    const enc: Encode = { ...(s.output ?? defaultEncode(format)), format, maxBytes: undefined };
    if (isObject(options)) {
      const num = (k: string) => {
        const o = opt(options, k);
        return o && typeof o.v === "number" ? o.v : undefined;
      };
      const bool = (k: string) => opt(options, k)?.v;
      const q = num("quality");
      if (q !== undefined) enc.quality = coerce(q, 1, 100);
      if (bool("lossless") !== undefined) enc.lossless = Boolean(bool("lossless"));
      const c = num("compressionLevel");
      if (c !== undefined) enc.compressionLevel = coerce(c, 0, 9);
      if (bool("palette") !== undefined) enc.palette = Boolean(bool("palette"));
      const colors = num("colors");
      if (colors !== undefined) enc.colors = coerce(colors, 2, 256);
      if (bool("dither") !== undefined) enc.dither = Boolean(bool("dither"));
      if (bool("progressive") !== undefined) enc.progressive = Boolean(bool("progressive"));
      const m = opt(options, "maxBytes");
      if (format === "jpeg" && m) {
        if (typeof m.v !== "number" || !(m.v >= 0)) throw argError("jpeg(): options.maxBytes must be a number >= 0");
        enc.maxBytes = coerce(m.v, 0, 1e15);
      }
    }
    s.output = enc;
    return self;
  }

  const Image = function Image(this: object, input: unknown, options: unknown) {
    if (!new.target) throw codeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Image constructor cannot be invoked without 'new'");
    if (input === undefined || input === null) throw argError("Image() expects a path, ArrayBuffer, TypedArray, Blob or data: URL");
    const source = sourceOf(input);
    states.set(this, create(source, options));
  } as unknown as { new (input: unknown, options?: unknown): object; prototype: object };
  Object.defineProperty(Image, "length", { value: 0 });

  const methods: Record<string, (this: unknown, ...args: never[]) => unknown> = {
    avif(options: unknown) {
      return setFormat(this, options, "avif");
    },
    blob() {
      return terminal(this, { encode: state(this).output }, (out, format) => new Blob([out as Uint8Array<ArrayBuffer>], { type: MIME[format] }));
    },
    buffer() {
      return terminal(this, { encode: state(this).output }, (out) => Buffer.from(out.buffer, out.byteOffset, out.byteLength));
    },
    bytes() {
      return terminal(this, { encode: state(this).output }, (out) => out);
    },
    dataurl() {
      return terminal(this, { encode: state(this).output }, (out, format) => `data:${MIME[format]};base64,${toBase64(out)}`);
    },
    flip() {
      state(this).flip = true;
      return this;
    },
    flop() {
      state(this).flop = true;
      return this;
    },
    heic(options: unknown) {
      return setFormat(this, options, "heic");
    },
    jpeg(options: unknown) {
      return setFormat(this, options, "jpeg");
    },
    metadata() {
      return terminal(this, "metadata", () => undefined);
    },
    modulate(options: unknown) {
      const s = state(this);
      const m = { ...(s.modulate ?? { brightness: 1, saturation: 1 }) };
      if (isObject(options))
        for (const k of ["brightness", "saturation"] as const) {
          const o = opt(options, k);
          if (o && typeof o.v === "number") m[k] = Number.isFinite(o.v) ? f32(Math.min(Math.max(o.v, 0), 1e4)) : 1;
        }
      s.modulate = m;
      return this;
    },
    placeholder(format: unknown) {
      state(this);
      if (format !== undefined && format !== null && String(format) !== "dataurl") throw argError('Image.placeholder(): only "dataurl" is supported');
      return terminal(this, "placeholder", (out) => `data:image/png;base64,${toBase64(out)}`);
    },
    png(options: unknown) {
      return setFormat(this, options, "png");
    },
    resize(width: unknown, height: unknown, options: unknown) {
      const s = state(this);
      if (typeof width !== "number") throw argError("image.resize() expects a width in pixels as its first argument: resize(width, height?, options?)");
      const r: Resize = { w: coerce(width, 1, MAX_SIDE), h: typeof height === "number" ? coerce(height, 0, MAX_SIDE) : 0, filter: 2, fit: "fill", withoutEnlargement: false };
      if (isObject(options)) {
        r.filter = enumOpt(options, "filter", FILTERS, FILTER_LIST) ?? r.filter;
        r.fit = enumOpt(options, "fit", { fill: "fill", inside: "inside" } as const, "'fill' or 'inside'") ?? r.fit;
        const wo = opt(options, "withoutEnlargement");
        if (wo) r.withoutEnlargement = Boolean(wo.v);
      }
      s.resize = r;
      return this;
    },
    rotate(degrees: unknown) {
      const s = state(this);
      if (typeof degrees !== "number") throw argError("rotate(degrees) expects 90, 180 or 270");
      const deg = (((coerce(degrees, -1e15, 1e15) % 360) + 360) % 360) as number;
      if (deg % 90 !== 0) throw argError("rotate: only multiples of 90 are supported");
      s.rotate = deg;
      return this;
    },
    toBase64() {
      return terminal(this, { encode: state(this).output }, toBase64);
    },
    toBuffer() {
      return terminal(this, { encode: state(this).output }, (out) => Buffer.from(out.buffer, out.byteOffset, out.byteLength));
    },
    webp(options: unknown) {
      return setFormat(this, options, "webp");
    },
    write(dest: unknown) {
      const s = state(this);
      if (dest === undefined || dest === null) throw argError("Image.write(dest): expected a path, Bun.file, Bun.s3 or fd");
      let output = s.output;
      if (!output && typeof dest === "string") {
        const dot = dest.lastIndexOf(".");
        const f = dot < 0 ? undefined : EXT[dest.slice(dot + 1, dot + 6).toLowerCase()];
        if (f === "jpeg" || f === "png" || f === "webp" || f === "heic" || f === "avif") output = defaultEncode(f);
      }
      return terminal(this, { encode: output }, (out) => host.write(dest, out));
    },
  };
  for (const [name, fn] of Object.entries(methods)) {
    // The terminals' and setters' lengths are Bun's: one for an options object, two for resize, none for the rest.
    const length = { avif: 1, heic: 1, jpeg: 1, png: 1, webp: 1, modulate: 1, rotate: 1, write: 1, resize: 2 }[name] ?? 0;
    Object.defineProperty(fn, "length", { value: length });
    Object.defineProperty(Image.prototype, name, { value: fn, writable: true, enumerable: true, configurable: false });
  }
  for (const side of ["width", "height"] as const)
    Object.defineProperty(Image.prototype, side, {
      get: {
        [side](this: unknown) {
          const s = isObject(this) ? states.get(this) : undefined;
          if (!s) throw new TypeError(`The Image.${side} getter can only be used on instances of Image`);
          return s[side];
        },
      }[side],
      enumerable: true,
      configurable: false,
    });
  Object.defineProperty(Image.prototype, Symbol.toStringTag, { value: "Image", configurable: true });
  Object.defineProperty(Image, "backend", {
    get: () => backend,
    set(v: unknown) {
      if (typeof v !== "string") throw argError("Bun.Image.backend must be a string");
      if (v !== "system" && v !== "bun") throw argError("Bun.Image.backend must be one of 'system' or 'bun'");
      backend = v;
    },
    enumerable: true,
    configurable: false,
  });
  // The clipboard, as on Linux: no image.
  Object.assign(Image, { fromClipboard: () => null, hasClipboardImage: () => false, clipboardChangeCount: () => -1 });

  /** `Blob.prototype.image(options)`: a Bun.Image of the Blob (a Bun.file too). */
  function image(this: unknown, options?: unknown) {
    if (!(this instanceof Blob)) throw codeError(TypeError, "ERR_INVALID_THIS", `Expected this to be instanceof Blob, but received ${describe(this)}`);
    const img = Object.create(Image.prototype) as object;
    const s = create({ kind: "owned", bytes: new Uint8Array(0) }, options);
    s.source = sourceOf(this);
    states.set(img, s);
    return img;
  }
  Object.defineProperty(image, "length", { value: 0 });
  return { Image, image };
}
