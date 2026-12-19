/**
 * node:stream/consumers, after Bun's src/js/node/stream.consumers.ts: a web ReadableStream is read whole (as Bun's
 * readableStreamTo* do), anything else (a Node Readable, an async or sync iterable) chunk by chunk with `for await`.
 */
import { Buffer } from "./buffer";

const JSONParse = JSON.parse;

const isWebStream = (s: unknown): s is ReadableStream => typeof ReadableStream !== "undefined" && s instanceof ReadableStream;

/** A web stream's chunks, as Bun's readableStreamTo* collect them: a locked stream is refused. */
async function chunksOf(stream: ReadableStream): Promise<unknown[]> {
  if (stream.locked) throw new TypeError("Invalid state: ReadableStream is locked");
  const reader = stream.getReader();
  const chunks: unknown[] = [];
  for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
  reader.releaseLock();
  return chunks;
}

/** A web stream's bytes; Bun takes string, ArrayBuffer and ArrayBufferView chunks only. */
async function bytesOf(stream: ReadableStream, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  const encoder = new TextEncoder();
  for (const chunk of await chunksOf(stream)) {
    if (typeof chunk === "string") parts.push(encoder.encode(chunk));
    else if (chunk instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && chunk instanceof SharedArrayBuffer)) parts.push(new Uint8Array(chunk));
    else if (ArrayBuffer.isView(chunk)) parts.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    else throw new TypeError(message);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const BYTES_MESSAGE = "Expected an ArrayBuffer, ArrayBufferView, or string chunk";
const TEXT_MESSAGE = "Expected text, ArrayBuffer or ArrayBufferView";

async function blob(stream: any): Promise<Blob> {
  if (isWebStream(stream)) return new Blob((await chunksOf(stream)) as BlobPart[]);
  const chunks: BlobPart[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return new Blob(chunks);
}

async function arrayBuffer(stream: any): Promise<ArrayBuffer> {
  if (isWebStream(stream)) return (await bytesOf(stream, BYTES_MESSAGE)).buffer;
  return (await blob(stream)).arrayBuffer();
}

async function bytes(stream: any): Promise<Uint8Array> {
  if (isWebStream(stream)) return bytesOf(stream, BYTES_MESSAGE);
  return new Uint8Array(await (await blob(stream)).arrayBuffer());
}

async function buffer(stream: any): Promise<Buffer> {
  return Buffer.from(await arrayBuffer(stream));
}

async function text(stream: any): Promise<string> {
  if (isWebStream(stream)) return new TextDecoder().decode(await bytesOf(stream, TEXT_MESSAGE));
  const dec = new TextDecoder();
  let str = "";
  for await (const chunk of stream) {
    if (typeof chunk === "string") str += chunk;
    else str += dec.decode(chunk, { stream: true });
  }
  // Flush the streaming TextDecoder so that a pending incomplete multibyte character is handled.
  str += dec.decode(undefined, { stream: false });
  return str;
}

async function json(stream: any): Promise<any> {
  if (isWebStream(stream)) return JSONParse(new TextDecoder().decode(await bytesOf(stream, TEXT_MESSAGE)));
  return JSONParse(await text(stream));
}

export default { arrayBuffer, bytes, text, json, buffer, blob };
