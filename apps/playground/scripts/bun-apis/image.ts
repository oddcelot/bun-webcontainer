// Bun.Image (Bun 1.5): the API's shape, its arguments and errors, metadata(), and pixels. Encoded bytes differ (the
// playground encodes JPEG and WebP with the browser), so outputs are compared decoded: PNG ones exactly, by a small PNG
// reader below, lossy ones by which of four colours each quadrant is. Bun.Image.backend is "bun", as on Linux.
import { inflateSync } from "node:zlib";
import { rmSync } from "node:fs";

type Log = (line: string) => void;
type Img = Bun.Image;
const failure = (e: unknown) => {
  const err = e as Error & { code?: string };
  return `threw ${err?.constructor?.name} ${err?.code ?? "-"} ${err?.message}`;
};

// ───────────── PNG in and out ─────────────

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Uint8Array) => {
  let c = ~0;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return ~c >>> 0;
};
const cat = (parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
}
/** A PNG of any colour type and depth from its filtered-or-not rows (`raw` without filter bytes; filter 0). */
function pngOf(w: number, h: number, depth: number, color: number, rows: Uint8Array[], extra: Uint8Array[] = [], interlaced = false) {
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr.set([depth, color, 0, 0, interlaced ? 1 : 0], 8);
  const raw = cat(rows.map((r) => cat([new Uint8Array([0]), r])));
  const { deflateSync } = require("node:zlib");
  return cat([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), ...extra, chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array())]);
}
const rgbaPng = (w: number, h: number, px: (x: number, y: number) => number[]) =>
  pngOf(w, h, 8, 6, Array.from({ length: h }, (_, y) => new Uint8Array(Array.from({ length: w }, (_, x) => px(x, y)).flat())));

/** RGBA8 out of a PNG with 8-bit RGBA rows, as Bun's encoder and the playground's write them. */
function readPng(b: Uint8Array) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const [w, h] = [dv.getUint32(16), dv.getUint32(20)];
  if (b[24] !== 8 || b[25] !== 6 || b[28] !== 0) throw new Error(`not RGBA8: depth ${b[24]} color ${b[25]} interlace ${b[28]}`);
  const idat: Uint8Array[] = [];
  for (let o = 8; o < b.length; ) {
    const len = dv.getUint32(o);
    if (String.fromCharCode(...b.subarray(o + 4, o + 8)) === "IDAT") idat.push(b.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = new Uint8Array(inflateSync(cat(idat)));
  const stride = w * 4;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const x = raw[y * (stride + 1) + 1 + i];
      const a = i >= 4 ? out[y * stride + i - 4] : 0;
      const up = y ? out[(y - 1) * stride + i] : 0;
      const c = i >= 4 && y ? out[(y - 1) * stride + i - 4] : 0;
      const p = a + up - c;
      const pred = [0, a, up, (a + up) >> 1, Math.abs(p - a) <= Math.abs(p - up) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - up) <= Math.abs(p - c) ? up : c][f];
      out[y * stride + i] = (x + pred) & 255;
    }
  }
  return { w, h, rgba: out };
}
const fnv = (b: Uint8Array) => {
  let h = 0x811c9dc5;
  for (const x of b) h = Math.imul(h ^ x, 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
};
/** An image's pixels, decoded by Bun.Image itself and re-encoded as PNG: its size and a hash. */
async function pixels(img: Img) {
  const { w, h, rgba } = readPng(await img.png().bytes());
  return `${w}x${h} ${fnv(rgba)}`;
}

// The four colours of the quadrant images, and which one each quadrant of an image is nearest to.
const Q = [
  [220, 40, 40],
  [40, 180, 60],
  [40, 60, 200],
  [240, 220, 60],
];
async function layout(img: Img) {
  const { w, h, rgba } = readPng(await img.png().bytes());
  return [
    [w / 4, h / 4],
    [(3 * w) / 4, h / 4],
    [w / 4, (3 * h) / 4],
    [(3 * w) / 4, (3 * h) / 4],
  ]
    .map(([x, y]) => {
      const o = (Math.floor(y) * w + Math.floor(x)) * 4;
      const d = Q.map((q) => Math.max(...q.map((v, i) => Math.abs(v - rgba[o + i]))));
      const best = d.indexOf(Math.min(...d));
      return d[best] <= 24 ? best : `?${[...rgba.subarray(o, o + 4)]}`;
    })
    .join(",");
}
const quadrants = rgbaPng(48, 32, (x, y) => [...Q[(x < 24 ? 0 : 1) + (y < 16 ? 0 : 2)], 255]);

// Made by native Bun from `quadrants` (JPEG and WebP at quality 90, lossless WebP) and by macOS's sips (GIF).
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const FIXTURES = {
  jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAgADADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDySiiivy8/vAK9Qry+vUK56vQ/jf6RH/Mq/wC43/uIKKKK5z+Nz5vooor/AEjP2gK/XCvyPr9cK/i/6Rv/ADKf+4//ALhPu+F/+X3/AG7/AO3BRRRX8Xn3R//Z",
  webp: "UklGRnoAAABXRUJQVlA4IG4AAABQBQCdASowACAAPikOhUKhh1QGAKEswBdnKC8ANjo4x+AH6zcah2A/Y7O+w4dBtopT1bwA/vOk8bFY5pHPaKVBROQ2clqEOoWkjkZcXtdO4f+5sj/TKkjBady9T7/j/X//ZwKTP+3sRuzhAkwwAA==",
  webpLossless: "UklGRkgAAABXRUJQVlA4TDwAAAAvL8AHAB+gkG0ESGKoB/uCCQSILRFyhUkQCBDCxAoUMf/xbaCGgZq2jaCSLMkj+WbuHNH/CSg0ZtYozAw=",
  gif: "R0lGODdhMAAgAKIAAAAAANwoKCg8yCi0PPDcPP///wAAAAAAACH5BAkAAAYALAAAAAAwACAAAAOCGLrcviPKSat8ONvNs29cSH1kIJ5D+aGi6rGhq8GbjNG17eCWvvMjHwMYFCqIEyMEGVEemSknNKqcCq7YrHaLJXi/4LD4yy2bx+i0ea1Nu8PsuOBNJ8jZ9fd9nXfvz31of2WBgoNbhWOHiIlwi1mNjo9XkWCTXZVel5SZdpudnpegCQA7",
};

/** The JPEG fixture with an EXIF Orientation of `value` after SOI. */
function withOrientation(jpeg: Uint8Array, value: number, big = false) {
  const tiff = big ? [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, value, 0, 0, 0, 0, 0, 0] : [0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, value, 0, 0, 0, 0, 0, 0, 0];
  const seg = [...new TextEncoder().encode("Exif\0\0"), ...tiff];
  return cat([jpeg.subarray(0, 2), new Uint8Array([0xff, 0xe1, (seg.length + 2) >> 8, (seg.length + 2) & 255, ...seg]), jpeg.subarray(2)]);
}

/** A BMP of 24 or 32 bits, bottom-up unless `topDown`, of the quadrant colours. */
function bmp(w: number, h: number, bpp = 24, topDown = false, compression = 0) {
  const stride = Math.ceil((w * bpp) / 32) * 4;
  const out = new Uint8Array(54 + stride * h);
  const dv = new DataView(out.buffer);
  out.set([0x42, 0x4d]);
  dv.setUint32(2, out.length, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, w, true);
  dv.setInt32(22, topDown ? -h : h, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, bpp, true);
  dv.setUint32(30, compression, true);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = Q[(x < w / 2 ? 0 : 1) + (y < h / 2 ? 0 : 2)];
      const row = topDown ? y : h - 1 - y;
      out.set([b, g, r, 255].slice(0, bpp / 8), 54 + row * stride + (x * bpp) / 8);
    }
  return out;
}

export async function image(log: Log) {
  const t = (label: string, f: () => unknown) => {
    try {
      const v = f();
      log(`${label}: ok ${(v as object)?.constructor?.name}`);
    } catch (e) {
      log(`${label}: ${failure(e)}`);
    }
  };
  const at = async (label: string, f: () => unknown) => {
    try {
      const v = await f();
      log(`${label}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
    } catch (e) {
      const err = e as Error & { syscall?: string; path?: string; errno?: number };
      log(`${label}: ${failure(e)}${err?.syscall ? ` ${err.syscall} ${err.path} ${err.errno}` : ""}`);
    }
  };
  const I = Bun.Image;
  I.backend = "bun";

  // The API's shape.
  const proto = Object.getOwnPropertyNames(I.prototype).map((k) => {
    const d = Object.getOwnPropertyDescriptor(I.prototype, k)!;
    return `${k}:${typeof d.value === "function" ? d.value.length : d.get ? "get" : typeof d.value}${d.enumerable ? "e" : ""}${d.writable ? "w" : ""}${d.configurable ? "c" : ""}`;
  });
  log(`image proto: ${proto.sort().join(" ")}`);
  log(`image statics: ${["backend", "fromClipboard", "hasClipboardImage", "clipboardChangeCount"].map((k) => typeof (I as unknown as Record<string, unknown>)[k]).join(" ")} ${I.length} ${I.name}`);
  log(`image backend: ${I.backend} ${I.fromClipboard.length}`);
  const tag = Object.getOwnPropertyDescriptor(I.prototype, Symbol.toStringTag);
  log(`image tag: ${tag?.value} ${tag?.writable} ${tag?.enumerable} ${tag?.configurable} ${String(new I(new Uint8Array([1])))}`);
  log(`image blob.image: ${typeof (Blob.prototype as unknown as { image: unknown }).image} ${(Blob.prototype as unknown as { image: () => void }).image.length} ${typeof Bun.file("x.png").image}`);

  // Arguments.
  for (const [label, input] of [
    ["undefined", undefined],
    ["null", null],
    ["number", 1],
    ["object", {}],
    ["URL", new URL("file:///x.png")],
    ["empty Blob", new Blob([])],
    ["data no comma", "data:image/png;base64"],
    ["data not base64", "data:image/png,abc"],
    ["data bad base64", "data:image/png;base64,@@@"],
    ["NUL", "a\0b"],
    ["SharedArrayBuffer", new SharedArrayBuffer(4)],
    ["resizable", new ArrayBuffer(4, { maxByteLength: 8 })],
    ["DataView", new DataView(new ArrayBuffer(2))],
    ["Buffer", Buffer.from("x")],
  ] as [string, unknown][])
    t(`image new ${label}`, () => new I(input as string));
  t("image no new", () => (I as unknown as (x: string) => unknown)("x"));
  t("image no args", () => new (I as unknown as new () => unknown)());
  const i = new I(new Uint8Array([1, 2, 3]));
  log(`image chain: ${i.flip() === i} ${i.flop() === i} ${i.rotate(90) === i} ${i.resize(1) === i} ${i.png() === i} ${i.modulate({}) === i}`);
  for (const [label, f] of [
    ["resize string", () => i.resize("10" as never)],
    ["resize none", () => (i as unknown as { resize(): void }).resize()],
    ["resize fit", () => i.resize(1, 1, { fit: "cover" as never })],
    ["resize fit number", () => i.resize(1, 1, { fit: 1 as never })],
    ["resize fit null", () => i.resize(1, 1, { fit: null as never })],
    ["resize fit FILL", () => i.resize(1, 1, { fit: "FILL" as never })],
    ["resize filter", () => i.resize(1, 1, { filter: "x" as never })],
    ["resize filter object", () => i.resize(1, 1, { filter: {} as never })],
    ["resize options string", () => i.resize(1, 1, "x" as never)],
    ["rotate 45", () => i.rotate(45)],
    ["rotate string", () => i.rotate("90" as never)],
    ["rotate -90", () => i.rotate(-90)],
    ["rotate 450", () => i.rotate(450)],
    ["rotate 90.5", () => i.rotate(90.5)],
    ["rotate NaN", () => i.rotate(NaN)],
    ["jpeg maxBytes -1", () => i.jpeg({ maxBytes: -1 })],
    ["jpeg maxBytes string", () => i.jpeg({ maxBytes: "1" as never })],
    ["jpeg maxBytes null", () => i.jpeg({ maxBytes: null as never })],
    ["webp maxBytes", () => i.webp({ maxBytes: -1 } as never)],
    ["placeholder x", () => i.placeholder("x" as never)],
    ["placeholder 1", () => i.placeholder(1 as never)],
    ["write undefined", () => (i as unknown as { write(): void }).write()],
    ["write null", () => i.write(null as never)],
    ["backend nope", () => ((I as { backend: string }).backend = "nope")],
    ["backend 1", () => ((I as { backend: unknown }).backend = 1)],
    ["flip this", () => I.prototype.flip.call({})],
    ["bytes this", () => I.prototype.bytes.call({})],
    ["width this", () => Object.getOwnPropertyDescriptor(I.prototype, "width")!.get!.call({})],
    ["blob.image this", () => (Blob.prototype as unknown as { image(): void }).image.call({})],
  ] as [string, () => unknown][])
    t(`image ${label}`, f);
  log(`image backend after: ${I.backend}`);

  // Rejections.
  await at("image junk metadata", () => new I(new Uint8Array([1, 2, 3])).metadata());
  await at("image junk bytes", () => new I(new Uint8Array([1, 2, 3])).bytes());
  await at("image empty metadata", () => new I(new Uint8Array(0)).metadata());
  await at("image empty bytes", () => new I(new Uint8Array(0)).bytes());
  const ab = new ArrayBuffer(8);
  const detached = new I(ab);
  structuredClone(ab, { transfer: [ab] });
  await at("image detached bytes", () => detached.bytes());
  await at("image detached metadata", () => detached.metadata());
  await at("image path missing", () => new I("image-nope.png").metadata());
  await at("image path missing bytes", () => new I("image-nope.png").bytes());
  await at("image Bun.file missing", () => new I(Bun.file("image-nope.png")).metadata());
  await at("image png truncated", () => new I(quadrants.slice(0, 10)).metadata());
  await at("image png header only", () => new I(quadrants.slice(0, 40)).metadata());
  await at("image png header only bytes", () => new I(quadrants.slice(0, 40)).bytes());
  await at("image png cut in IDAT", () => new I(quadrants.slice(0, quadrants.length - 30)).bytes());
  await at("image jpeg truncated", () => new I(new Uint8Array([0xff, 0xd8, 0xff, 0])).metadata());
  await at("image jpeg truncated bytes", () => new I(new Uint8Array([0xff, 0xd8, 0xff, 0])).bytes());
  const ftyp = (brand: string) => cat([new Uint8Array([0, 0, 0, 24]), new TextEncoder().encode(`ftyp${brand}\0\0\0\0mif1${brand}`)]);
  await at("image heic metadata", () => new I(ftyp("heic")).metadata());
  await at("image avif bytes", () => new I(ftyp("avif")).bytes());
  await at("image tiff metadata", () => new I(new TextEncoder().encode("II*\0\x08\0\0\0")).metadata());
  await at("image heic encode", () => new I(quadrants).heic().bytes());
  await at("image avif encode", () => new I(quadrants).avif({ quality: 50 }).bytes());
  await at("image maxPixels metadata", () => new I(quadrants, { maxPixels: 100 }).metadata());
  await at("image maxPixels bytes", () => new I(quadrants, { maxPixels: 100 }).bytes());
  await at("image maxPixels resize", () => new I(quadrants, { maxPixels: 48 * 32 }).resize(100, 100).bytes());
  await at("image maxPixels string", () => new I(quadrants, { maxPixels: "1" } as never).metadata());
  await at("image png zero width", () => {
    const b = quadrants.slice();
    b.set([0, 0, 0, 0], 16);
    return new I(b).metadata();
  });

  // Sources.
  const quadB64 = Buffer.from(quadrants).toString("base64");
  await Bun.write("image-in.png", quadrants);
  for (const [label, make] of [
    ["Uint8Array", () => new I(quadrants)],
    ["ArrayBuffer", () => new I(quadrants.slice().buffer)],
    ["subarray", () => new I(cat([new Uint8Array(5), quadrants]).subarray(5))],
    ["Blob", () => new I(new Blob([quadrants]))],
    ["path", () => new I("image-in.png")],
    ["Bun.file", () => new I(Bun.file("image-in.png"))],
    ["Bun.file image()", () => Bun.file("image-in.png").image()],
    ["Blob image()", () => new Blob([quadrants]).image({ maxPixels: 10 })],
    ["data URL", () => new I(`data:image/png;base64,${quadB64}`)],
    ["data URL no type", () => new I(`data:;base64,${quadB64}`)],
  ] as [string, () => Img][])
    await at(`image source ${label}`, async () => `${JSON.stringify(await make().metadata())} ${await pixels(make())}`);
  const later = new Uint8Array(quadrants.length);
  const lateImage = new I(later);
  later.set(quadrants);
  await at("image source changed after new", () => lateImage.metadata());
  const twice = new I(Bun.file("image-in.png"));
  await at("image Bun.file twice", async () => JSON.stringify(await Promise.all([twice.metadata(), twice.metadata()])));

  // Size before and after a terminal.
  const sized = new I(quadrants).resize(10);
  log(`image size before: ${sized.width} ${sized.height}`);
  await sized.bytes();
  log(`image size after bytes: ${sized.width} ${sized.height}`);
  const meta = new I(quadrants).resize(10);
  await meta.metadata();
  log(`image size after metadata: ${meta.width} ${meta.height}`);

  // PNG through the pipeline: Bun's pixels.
  const varied = rgbaPng(37, 23, (x, y) => [(x * 7 + y * 3) & 255, (x * x + y) & 255, (y * 11) & 255, x % 5 === 0 ? 128 : 255]);
  const filters = ["box", "bilinear", "linear", "lanczos3", "mitchell", "nearest", "cubic", "lanczos2", "mks2013", "mks2021"] as const;
  for (const [label, op] of [
    ["none", (i: Img) => i],
    ["rotate 90", (i: Img) => i.rotate(90)],
    ["rotate 180", (i: Img) => i.rotate(180)],
    ["rotate 270", (i: Img) => i.rotate(-90)],
    ["flip", (i: Img) => i.flip()],
    ["flop", (i: Img) => i.flop()],
    ["resize width", (i: Img) => i.resize(10)],
    ["resize fill", (i: Img) => i.resize(20, 30)],
    ["resize inside", (i: Img) => i.resize(20, 20, { fit: "inside" })],
    ["resize without enlargement", (i: Img) => i.resize(80, 80, { withoutEnlargement: true })],
    ["resize inside without enlargement", (i: Img) => i.resize(80, 20, { fit: "inside", withoutEnlargement: true })],
    ["resize 0", (i: Img) => i.resize(0)],
    ["resize -5 -5", (i: Img) => i.resize(-5, -5)],
    ["resize NaN", (i: Img) => i.resize(NaN, 4)],
    ["resize height string", (i: Img) => i.resize(9, "5" as never)],
    ["resize twice", (i: Img) => i.resize(5).resize(12, 7)],
    ...filters.flatMap((f) => [
      [`down ${f}`, (i: Img) => i.resize(15, 9, { filter: f })],
      [`up ${f}`, (i: Img) => i.resize(61, 40, { filter: f })],
    ]),
    ["modulate", (i: Img) => i.modulate({ brightness: 1.3, saturation: 0.4 })],
    ["modulate grey", (i: Img) => i.modulate({ saturation: 0 })],
    ["modulate boost", (i: Img) => i.modulate({ saturation: 2.5, brightness: Infinity })],
    ["modulate twice", (i: Img) => i.modulate({ brightness: 0.5 }).modulate({ saturation: 3 })],
    ["all", (i: Img) => i.modulate({ brightness: 0.7 }).resize(11).flop().flip().rotate(90)],
  ] as [string, (i: Img) => Img][])
    await at(`image png ${label}`, () => pixels(op(new I(varied))));
  await at("image placeholder", async () => {
    const url = await new I(varied).placeholder();
    return `${url.slice(0, 22)} ${await pixels(new I(url))}`;
  });
  await at("image placeholder big", async () => pixels(new I(await new I(rgbaPng(240, 130, (x, y) => [x & 255, y * 2, (x ^ y) & 255, 255])).placeholder("dataurl"))));

  // PNG files of every colour type and depth, as Bun's decoder expands them.
  const bits = (w: number, depth: number, values: number[]) => {
    const row = new Uint8Array(Math.ceil((w * depth) / 8));
    values.forEach((v, x) => (row[(x * depth) >> 3] |= v << (8 - depth - ((x * depth) & 7))));
    return row;
  };
  const plte = chunk("PLTE", new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 99, 199]));
  for (const [label, png] of [
    ["palette 1", pngOf(9, 2, 1, 3, [bits(9, 1, [0, 1, 0, 1, 1, 0, 0, 1, 1]), bits(9, 1, [1, 1, 1, 0, 0, 0, 1, 0, 1])], [plte])],
    ["palette 2 tRNS", pngOf(5, 2, 2, 3, [bits(5, 2, [0, 1, 2, 3, 0]), bits(5, 2, [3, 2, 1, 0, 3])], [plte, chunk("tRNS", new Uint8Array([0, 128]))])],
    ["palette 4 past the palette", pngOf(3, 1, 4, 3, [bits(3, 4, [1, 7, 15])], [plte])],
    ["palette 8", pngOf(3, 1, 8, 3, [new Uint8Array([3, 2, 1])], [plte])],
    ["grey 1", pngOf(10, 1, 1, 0, [bits(10, 1, [1, 0, 1, 1, 0, 0, 1, 0, 1, 1])])],
    ["grey 2 tRNS", pngOf(4, 1, 2, 0, [bits(4, 2, [0, 1, 2, 3])], [chunk("tRNS", new Uint8Array([0, 2]))])],
    ["grey 4", pngOf(3, 1, 4, 0, [bits(3, 4, [0, 7, 15])])],
    ["grey 8 tRNS", pngOf(3, 1, 8, 0, [new Uint8Array([0, 77, 255])], [chunk("tRNS", new Uint8Array([0, 77]))])],
    ["grey 16 tRNS", pngOf(3, 1, 16, 0, [new Uint8Array([1, 2, 0x80, 0xff, 1, 3])], [chunk("tRNS", new Uint8Array([1, 2]))])],
    ["grey alpha 8", pngOf(2, 1, 8, 4, [new Uint8Array([10, 20, 30, 40])])],
    ["grey alpha 16", pngOf(2, 1, 16, 4, [new Uint8Array([10, 1, 20, 2, 30, 3, 40, 4])])],
    ["rgb 8 tRNS", pngOf(2, 1, 8, 2, [new Uint8Array([1, 2, 3, 4, 5, 6])], [chunk("tRNS", new Uint8Array([0, 4, 0, 5, 0, 6]))])],
    ["rgb 16 tRNS", pngOf(2, 1, 16, 2, [new Uint8Array([1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 7])], [chunk("tRNS", new Uint8Array([1, 2, 3, 4, 5, 6]))])],
    ["rgba 16", pngOf(1, 1, 16, 6, [new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])])],
    ["bad depth", pngOf(1, 1, 3, 2, [new Uint8Array([1])])],
    ["bad colour type", pngOf(1, 1, 8, 5, [new Uint8Array([1])])],
  ] as [string, Uint8Array][])
    await at(`image png ${label}`, async () => `${JSON.stringify(await new I(png).metadata())} ${await pixels(new I(png))}`);
  // Interlaced: Adam7 passes of a 7×5 RGBA image, written out pass by pass.
  const ip = (x: number, y: number) => [x * 30, y * 50, (x * y * 13) & 255, 200 + x];
  const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  const rows: Uint8Array[] = [];
  for (const [x0, y0, dx, dy] of passes)
    for (let y = y0; y < 5; y += dy) {
      const row: number[] = [];
      for (let x = x0; x < 7; x += dx) row.push(...ip(x, y));
      if (row.length) rows.push(new Uint8Array(row));
    }
  const interlaced = pngOf(7, 5, 8, 6, rows, [], true);
  await at("image png interlaced", async () => `${await pixels(new I(interlaced))} ${await pixels(new I(rgbaPng(7, 5, ip)))}`);

  // The browser's codecs on the other side: sizes and which colour is where.
  const jpeg = b64(FIXTURES.jpeg);
  for (const [label, bytes] of [
    ["jpeg", jpeg],
    ["webp", b64(FIXTURES.webp)],
    ["webp lossless", b64(FIXTURES.webpLossless)],
    ["gif", b64(FIXTURES.gif)],
    ["bmp 24", bmp(16, 8)],
    ["bmp 32 top-down", bmp(16, 8, 32, true)],
  ] as [string, Uint8Array][]) {
    await at(`image decode ${label}`, async () => `${JSON.stringify(await new I(bytes).metadata())} ${await layout(new I(bytes))} ${await layout(new I(bytes).rotate(90).flop())}`);
    await at(`image decode ${label} default format`, async () => JSON.stringify(await new I(await new I(bytes).bytes()).metadata()));
  }
  await at("image decode webp lossless pixels", () => pixels(new I(b64(FIXTURES.webpLossless))));
  await at("image decode gif pixels", () => pixels(new I(b64(FIXTURES.gif))));
  await at("image bmp 16", () => new I(bmp(4, 4, 16)).metadata());
  await at("image bmp rle", () => new I(bmp(4, 4, 24, false, 1)).bytes());
  for (const value of [1, 2, 3, 4, 5, 6, 7, 8])
    for (const big of [false, true]) {
      const oriented = withOrientation(jpeg, value, big);
      await at(`image exif ${value}${big ? " MM" : ""}`, async () => `${JSON.stringify(await new I(oriented).metadata())} ${await layout(new I(oriented))}`);
    }
  const turned = withOrientation(jpeg, 6);
  await at("image exif off", async () => `${JSON.stringify(await new I(turned, { autoOrient: false }).metadata())} ${await layout(new I(turned, { autoOrient: false }))}`);
  await at("image exif and rotate", async () => layout(new I(turned).rotate(90).resize(10)));

  // Encoding.
  for (const [label, make] of [
    ["png", () => new I(quadrants).png()],
    ["jpeg", () => new I(quadrants).jpeg()],
    ["jpeg quality", () => new I(quadrants).jpeg({ quality: 40, progressive: true })],
    ["webp", () => new I(quadrants).webp()],
    ["webp lossless", () => new I(quadrants).webp({ lossless: true })],
    ["png options", () => new I(quadrants).png({ compressionLevel: 9 })],
    ["jpeg then png", () => new I(quadrants).jpeg({ quality: 10 }).png()],
    ["png then webp", () => new I(quadrants).png().webp()],
  ] as [string, () => Img][])
    await at(`image encode ${label}`, async () => {
      const out = await make().bytes();
      return `${out.constructor.name} ${JSON.stringify(await new I(out).metadata())} ${await layout(new I(out))}`;
    });
  await at("image encode png exact", async () => (await pixels(new I(await new I(varied).png().bytes()))) === (await pixels(new I(varied))));
  const size = async (img: Img) => (await img.bytes()).length;
  await at("image jpeg quality", async () => (await size(new I(varied).jpeg({ quality: 10 }))) < (await size(new I(varied).jpeg({ quality: 95 }))));
  await at("image webp quality", async () => (await size(new I(varied).webp({ quality: 5 }))) < (await size(new I(varied).webp({ quality: 95 }))));
  await at("image jpeg maxBytes", async () => {
    const big = rgbaPng(64, 64, (x, y) => [(x * 37) ^ (y * 11), (x * y) & 255, (x + y * 5) & 255, 255]);
    const full = await size(new I(big).jpeg({ quality: 95 }));
    const within = await new I(big).jpeg({ quality: 95, maxBytes: full - 1 }).bytes();
    const tiny = await new I(big).jpeg({ quality: 95, maxBytes: 10 }).bytes();
    return `${within.length < full} ${tiny.length > 10} ${tiny[0] === 0xff && tiny[1] === 0xd8} ${tiny.length < within.length}`;
  });
  await at("image blob", async () => {
    const blob = await new I(quadrants).webp().blob();
    return `${blob.constructor.name} ${blob.type} ${JSON.stringify(await new I(new Uint8Array(await blob.arrayBuffer())).metadata())}`;
  });
  await at("image blob default", async () => (await new I(jpeg).blob()).type);
  await at("image buffer", async () => {
    const [a, b] = [await new I(quadrants).buffer(), await new I(quadrants).toBuffer()];
    return `${Buffer.isBuffer(a)} ${Buffer.isBuffer(b)} ${a.constructor.name}`;
  });
  await at("image dataurl", async () => {
    const urls = await Promise.all([new I(quadrants).dataurl(), new I(quadrants).jpeg().dataurl(), new I(quadrants).webp().dataurl(), new I(b64(FIXTURES.gif)).dataurl()]);
    return urls.map((u) => u.slice(0, u.indexOf(",") + 5)).join(" ");
  });
  await at("image toBase64", async () => {
    const s = await new I(quadrants).jpeg().toBase64();
    return `${s.slice(0, 4)} ${JSON.stringify(await new I(b64(s)).metadata())}`;
  });
  for (const [label, dest, make] of [
    ["webp", "image-out.webp", () => new I(quadrants)],
    ["JPG", "image-out.JPG", () => new I(quadrants)],
    ["bmp", "image-out.bmp", () => new I(quadrants)],
    ["no extension", "image-out", () => new I(b64(FIXTURES.webp))],
    ["format first", "image-out2.webp", () => new I(quadrants).jpeg()],
    ["Bun.file", Bun.file("image-out3.jpg"), () => new I(quadrants)],
  ] as [string, string | Bun.BunFile, () => Img][])
    await at(`image write ${label}`, async () => {
      const n = await make().write(dest);
      return `${typeof n} ${n > 0} ${JSON.stringify(await new I(typeof dest === "string" ? dest : dest.name!).metadata())}`;
    });
  await at("image write heic", () => new I(quadrants).write("image-out.heic"));
  for (const f of ["image-in.png", "image-out.webp", "image-out.JPG", "image-out.bmp", "image-out", "image-out2.webp", "image-out3.jpg"]) rmSync(f, { force: true });
}
