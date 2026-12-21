import { blake2b, blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { md5, ripemd160, sha1 } from "@noble/hashes/legacy.js";
import { pbkdf2 as nobleP, pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { scrypt as nobleS, scryptAsync } from "@noble/hashes/scrypt.js";
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from "@noble/hashes/sha2.js";
import { sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256 } from "@noble/hashes/sha3.js";
import { argon2d, argon2dAsync, argon2i, argon2iAsync, argon2id, argon2idAsync } from "@noble/hashes/argon2.js";
import { Buffer } from "buffer";
import { bytes, encode, type Data } from "./cryptoBytes";
import { createCipheriv, createDecipheriv, Cipheriv, Decipheriv, getCiphers } from "./cryptoCipher";
import { constants, createPrivateKey, createPublicKey, createSecretKey, createSign, createVerify, generateKey, generateKeyPair, generateKeyPairSync, generateKeySync, getCurves, KeyObject, privateDecrypt, privateEncrypt, publicDecrypt, publicEncrypt, secretBytes, Sign, sign, Verify, verify } from "./cryptoKeys";
import { codeError } from "./errors";
import Stream from "./stream";
import { invalidArgType, validateInteger, validateObject, validateUint32 } from "./validators";

type Algo = any;
type Hasher = { update(d: Uint8Array): unknown; digest(): Uint8Array; clone(): Hasher };

/** MD4 (RFC 1320), which Bun lists and @noble/hashes doesn't have. It keeps the message and hashes it at the end. */
class Md4 {
  #parts: Uint8Array[] = [];
  update(d: Uint8Array) {
    this.#parts.push(d.slice());
    return this;
  }
  clone() {
    const c = new Md4();
    c.#parts = [...this.#parts];
    return c;
  }
  digest(): Uint8Array {
    const n = this.#parts.reduce((a, p) => a + p.length, 0);
    const m = new Uint8Array((((n + 8) >> 6) + 1) << 6);
    let o = 0;
    for (const p of this.#parts) (m.set(p, o), (o += p.length));
    m[n] = 0x80;
    const v = new DataView(m.buffer);
    v.setUint32(m.length - 8, n * 8, true);
    v.setUint32(m.length - 4, Math.floor(n / 2 ** 29), true);
    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    const rotl = (x: number, s: number) => (x << s) | (x >>> (32 - s));
    const R2 = [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15];
    const R3 = [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15];
    for (let i = 0; i < m.length; i += 64) {
      const x = Array.from({ length: 16 }, (_, j) => v.getUint32(i + 4 * j, true));
      let [a, b, c, d] = h;
      const round = (f: (b: number, c: number, d: number) => number, k: number[], add: number, s: number[]) => {
        for (let j = 0; j < 16; j++) {
          const t = rotl((a + f(b, c, d) + x[k[j]] + add) | 0, s[j % 4]);
          [a, b, c, d] = [d, t, b, c];
        }
      };
      round((b, c, d) => (b & c) | (~b & d), [...Array(16).keys()], 0, [3, 7, 11, 19]);
      round((b, c, d) => (b & c) | (b & d) | (c & d), R2, 0x5a827999, [3, 5, 9, 13]);
      round((b, c, d) => b ^ c ^ d, R3, 0x6ed9eba1, [3, 9, 11, 15]);
      h[0] = (h[0] + a) | 0;
      h[1] = (h[1] + b) | 0;
      h[2] = (h[2] + c) | 0;
      h[3] = (h[3] + d) | 0;
    }
    const out = new Uint8Array(16);
    h.forEach((w, i) => new DataView(out.buffer).setUint32(4 * i, w, true));
    return out;
  }
}

/** OpenSSL's md5-sha1: both digests, one after the other (TLS 1.0's). */
const both = (a: Hasher, b: Hasher): Hasher => ({
  update: (d) => (a.update(d), b.update(d)),
  digest: () => new Uint8Array([...a.digest(), ...b.digest()]),
  clone: () => both(a.clone(), b.clone()),
});

/** The digests, under OpenSSL's short names. `xof` ones take an output length (16 and 32 bytes by default). */
const HASHES: Record<string, Algo> = {
  md4: { outputLen: 16, blockLen: 64, create: () => new Md4() },
  md5,
  "md5-sha1": { outputLen: 36, blockLen: 64, create: () => both(md5.create(), sha1.create()) },
  ripemd160,
  sha1,
  sha224,
  sha256,
  sha384,
  sha512,
  "sha512-224": sha512_224,
  "sha512-256": sha512_256,
  "sha3-224": sha3_224,
  "sha3-256": sha3_256,
  "sha3-384": sha3_384,
  "sha3-512": sha3_512,
  shake128: { outputLen: 16, xof: true, create: (dkLen = 16) => shake128.create({ dkLen }) },
  shake256: { outputLen: 32, xof: true, create: (dkLen = 32) => shake256.create({ dkLen }) },
  blake2b256: { ...blake2b, outputLen: 32, create: () => blake2b.create({ dkLen: 32 }) },
  blake2b512: blake2b,
  blake2s256: blake2s,
};

/** `crypto.getHashes()`: Bun 1.5's list, which names each digest several ways and leaves out the XOFs and BLAKE2s. */
const HASH_LIST = (
  "RSA-MD5 RSA-RIPEMD160 RSA-SHA1 RSA-SHA1-2 RSA-SHA224 RSA-SHA256 RSA-SHA3-224 RSA-SHA3-256 RSA-SHA3-384 RSA-SHA3-512 RSA-SHA384 RSA-SHA512 " +
  "RSA-SHA512/224 RSA-SHA512/256 blake2b-512 blake2b512 id-rsassa-pkcs1-v1_5-with-sha3-224 id-rsassa-pkcs1-v1_5-with-sha3-256 " +
  "id-rsassa-pkcs1-v1_5-with-sha3-384 id-rsassa-pkcs1-v1_5-with-sha3-512 md4 md5 md5-sha1 md5WithRSAEncryption ripemd ripemd-160 ripemd160 " +
  "ripemd160WithRSA rmd160 sha-1 sha-224 sha-256 sha-384 sha-512 sha-512/224 sha-512/256 sha1 sha1WithRSAEncryption sha2-224 sha2-256 sha2-384 " +
  "sha2-512 sha2-512/224 sha2-512/256 sha224 sha224WithRSAEncryption sha256 sha256WithRSAEncryption sha3-224 sha3-256 sha3-384 sha3-512 sha384 " +
  "sha384WithRSAEncryption sha512 sha512-224 sha512-224WithRSAEncryption sha512-256 sha512-256WithRSAEncryption sha512WithRSAEncryption ssl3-md5 ssl3-sha1"
).split(" ");

/** A name from HASH_LIST (any case) as HASHES' key: `RSA-SHA512/224` and `sha2-512/224` are `sha512-224`. */
function shortName(name: string): string {
  const n = name
    .toLowerCase()
    .replace(/^(rsa-|ssl3-|id-rsassa-pkcs1-v1_5-with-)/, "")
    .replace(/with(rsaencryption|rsa)$/, "")
    .replace(/^sha2?-(\d)/, "sha$1")
    .replace("/", "-");
  return { "sha1-2": "sha1", ripemd: "ripemd160", "ripemd-160": "ripemd160", rmd160: "ripemd160", "blake2b-512": "blake2b512" }[n] ?? n;
}

function algo(name: string): Algo {
  const a = HASHES[shortName(name)];
  if (!a) throw new Error("Digest method not supported");
  return a;
}

/** A digest's running state, as Bun.CryptoHasher and node:crypto's Hash and Hmac share it. */
class Digest {
  private done = false;
  private h: Hasher;
  /** An XOF's default output length, which a copy goes back to unless it's given another (as Node's). */
  readonly xofLength?: number;
  constructor(h: Hasher, xofLength?: number) {
    this.h = h;
    this.xofLength = xofLength;
  }
  update(data: Data, enc?: string) {
    if (this.done) throw codeError(Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
    this.h.update(bytes(data, enc));
    return this;
  }
  digest(enc?: string) {
    if (this.done) throw codeError(Error, "ERR_CRYPTO_HASH_FINALIZED", "Digest already called");
    this.done = true;
    return encode(this.h.digest(), enc);
  }
  copy(outputLength?: number) {
    const h = this.h.clone();
    if (this.xofLength !== undefined) Object.assign(h, { outputLen: outputLength ?? this.xofLength });
    return new Digest(h, this.xofLength);
  }
}

/** `options.outputLength`, checked; undefined without one. */
function outputLength(options: unknown): number | undefined {
  const n = (options as { outputLength?: unknown } | undefined)?.outputLength;
  if (n === undefined) return undefined;
  if (typeof n !== "number") throw invalidArgType("outputLength", "of type number", n);
  validateUint32(n, "outputLength");
  return n;
}

/** An XOF's hasher of `n` bytes; for 0 bytes, one that gives nothing. */
function xof(a: Algo, n: number | undefined): Hasher {
  if (n !== 0) return a.create(n);
  const h: Hasher = { update: () => h, digest: () => new Uint8Array(0), clone: () => h };
  return h;
}

function hasher(alg: string, options: unknown): Hasher {
  const a = algo(alg);
  const n = outputLength(options);
  if (a.xof) return xof(a, n);
  if (n !== undefined && n !== a.outputLen) {
    const e = codeError(Error, "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH", "error:06000087:public key routines:OPENSSL_internal:NOT_XOF_OR_INVALID_LENGTH");
    throw Object.assign(e, { library: "public key routines", reason: "NOT_XOF_OR_INVALID_LENGTH" });
  }
  return a.create() as Hasher;
}

const kDigest = Symbol("digest");
const Transform = Stream.Transform as unknown as { call(self: object, options?: unknown): void; prototype: object };
type Node = { [kDigest]: Digest; push(b: unknown): void };

/**
 * `crypto.Hash` and `crypto.Hmac`: Transform streams, and functions as Node's are, so `new` is optional and a
 * subclass made with `util.inherits` can call them on its `this`.
 */
function Hash(this: unknown, algorithm: string, options?: object): Node {
  if (!(this instanceof Hash)) return new (Hash as any)(algorithm, options);
  Transform.call(this, options);
  // createHash's copy() passes the copied state.
  const from = arguments[2];
  (this as Node)[kDigest] = from instanceof Digest ? from : new Digest(hasher(algorithm, options), algo(algorithm).xof ? algo(algorithm).outputLen : undefined);
  return this as Node;
}

function Hmac(this: unknown, hmacName: string, key: Data | KeyObject, options?: object): Node {
  if (!(this instanceof Hmac)) return new (Hmac as any)(hmacName, key, options);
  Transform.call(this, options);
  const a = algo(hmacName);
  if (a.xof) throw codeError(TypeError, "ERR_CRYPTO_INVALID_DIGEST", `Invalid digest: ${hmacName}`);
  (this as Node)[kDigest] = new Digest(hmac.create(a, key instanceof KeyObject ? secretBytes(key) : bytes(key)) as Hasher);
  return this as Node;
}

const streamMethods = {
  update(this: Node, data: Data, enc?: string) {
    this[kDigest].update(data, enc);
    return this;
  },
  digest(this: Node, enc?: string) {
    return this[kDigest].digest(enc);
  },
  _transform(this: Node, chunk: Data, enc: string, callback: (e?: Error | null) => void) {
    try {
      this[kDigest].update(chunk, enc === "buffer" ? undefined : enc);
      callback();
    } catch (e) {
      callback(e as Error);
    }
  },
  _flush(this: Node, callback: (e?: Error | null) => void) {
    this.push(this[kDigest].digest());
    callback();
  },
};
for (const C of [Hash, Hmac]) Object.setPrototypeOf(Object.assign(C.prototype, streamMethods), Transform.prototype);
Object.assign(Hash.prototype, {
  copy(this: Node, options?: object) {
    return new (Hash as any)(undefined, options, this[kDigest].copy(outputLength(options)));
  },
});

const createHash = (alg: string, options?: object) => new (Hash as any)(alg, options);
const createHmac = (alg: string, key: Data | KeyObject, options?: object) => new (Hmac as any)(alg, key, options);

const ENCODINGS = ["hex", "base64", "base64url", "latin1", "binary", "utf8", "utf-8", "ucs2", "ucs-2", "utf16le", "utf-16le", "ascii", "buffer"];

/** `crypto.hash(algorithm, data[, outputEncoding | { outputEncoding, outputLength }])`. */
function hash(alg: string, data: Data, options: unknown = "hex") {
  let enc: unknown = options;
  let n: number | undefined;
  if (typeof options !== "string") {
    validateObject(options, "options");
    enc = options.outputEncoding ?? "hex";
    n = outputLength(options);
  }
  if (typeof enc !== "string" || !ENCODINGS.includes(enc.toLowerCase())) throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", `The argument 'outputEncoding' is invalid. Received ${typeof enc === "string" ? `'${enc}'` : String(enc)}`);
  const a = HASHES[shortName(alg)];
  if (!a) throw new Error(`Digest method ${alg} is not supported`);
  if (!a.xof && n !== undefined && n !== a.outputLen) throw new Error(`Output length ${n} is invalid for ${alg}, which does not support XOF`);
  const h: Hasher = a.xof ? xof(a, n) : a.create();
  h.update(bytes(data));
  return encode(h.digest(), enc.toLowerCase());
}

const ARGON2 = { argon2d: [argon2d, argon2dAsync], argon2i: [argon2i, argon2iAsync], argon2id: [argon2id, argon2idAsync] } as const;
type Argon2Parameters = { message: Data; nonce: Data; parallelism: number; tagLength: number; memory: number; passes: number; secret?: Data; associatedData?: Data };

/** A message, nonce, secret or associated data: a string's UTF-8 or a buffer's bytes. */
function argon2Bytes(v: unknown, name: string): Uint8Array {
  if (typeof v === "string") return new TextEncoder().encode(v);
  if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) || ArrayBuffer.isView(v)) return bytes(v as Data);
  throw invalidArgType(name, "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", v);
}

/** Node's `check()` (lib/internal/crypto/argon2.js), as Bun runs it; returns the key derivation (@noble/hashes), done now or in steps. */
function argon2Check(algorithm: string, parameters: Argon2Parameters): { sync(): Buffer; async(): Promise<Uint8Array> } {
  if (typeof algorithm !== "string") throw invalidArgType("algorithm", "of type string", algorithm);
  if (!(algorithm in ARGON2)) throw codeError(TypeError, "ERR_INVALID_ARG_VALUE", `The argument 'algorithm' must be one of: 'argon2d', 'argon2i', 'argon2id'. Received '${algorithm}'`);
  validateObject(parameters, "parameters");
  const { parallelism, tagLength, memory, passes } = parameters;
  const message = argon2Bytes(parameters.message, "parameters.message");
  const nonce = argon2Bytes(parameters.nonce, "parameters.nonce");
  validateInteger(nonce.byteLength, "parameters.nonce.byteLength", 8, 2 ** 32 - 1);
  validateInteger(parallelism, "parameters.parallelism", 1, 2 ** 24 - 1);
  validateInteger(tagLength, "parameters.tagLength", 4, 2 ** 32 - 1);
  validateInteger(memory, "parameters.memory", 8 * parallelism, 2 ** 32 - 1);
  validateUint32(passes, "parameters.passes", true);
  const secret = parameters.secret === undefined ? undefined : argon2Bytes(parameters.secret, "parameters.secret");
  const ad = parameters.associatedData === undefined ? undefined : argon2Bytes(parameters.associatedData, "parameters.associatedData");
  const [sync, async] = ARGON2[algorithm as keyof typeof ARGON2];
  const opts = { t: passes, m: memory, p: parallelism, dkLen: tagLength, key: secret, personalization: ad, maxmem: 2 ** 32 - 1 };
  return { sync: () => Buffer.from(sync(message, nonce, opts)), async: () => async(message, nonce, opts) };
}

function getRandomValues<T extends ArrayBufferView>(a: T): T {
  const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  for (let i = 0; i < u.length; i += 65536) crypto.getRandomValues(u.subarray(i, i + 65536) as Uint8Array<ArrayBuffer>);
  return a;
}

function randomBytes(n: number, cb?: (err: Error | null, b: Buffer) => void) {
  const b = getRandomValues(Buffer.alloc(n));
  if (cb) queueMicrotask(() => cb(null, b));
  else return b;
}

type Callback = (err: Error | null, key?: Buffer) => void;
type ScryptOptions = { N?: number; cost?: number; r?: number; blockSize?: number; p?: number; parallelization?: number; maxmem?: number };
const scryptOpts = (keylen: number, o: ScryptOptions = {}) => ({ N: o.N ?? o.cost ?? 16384, r: o.r ?? o.blockSize ?? 8, p: o.p ?? o.parallelization ?? 1, dkLen: keylen, maxmem: o.maxmem ?? 2 ** 32 });
const settle = (p: Promise<Uint8Array>, cb: Callback) => p.then((k) => cb(null, Buffer.from(k)), (e) => cb(e));

type Encoding = "hex" | "base64" | "base64url" | "latin1" | "binary" | "buffer";

/** `Bun.CryptoHasher`: incremental hashing, or HMAC with a key. `digest()` without an encoding returns a Buffer. */
export class CryptoHasher {
  /** Bun's list, which isn't getHashes()'. */
  static readonly algorithms = ["blake2b256", "blake2b512", "blake2s256", "md4", "md5", "ripemd160", "sha1", "sha224", "sha256", "sha384", "sha512", "sha512-224", "sha512-256", "sha3-224", "sha3-256", "sha3-384", "sha3-512", "shake128", "shake256"];
  static hash(alg: string, data: Data, enc?: Encoding) {
    return new CryptoHasher(alg).update(data).digest(enc);
  }
  readonly algorithm: string;
  readonly byteLength: number;
  #h: Digest;
  constructor(alg: string, key?: Data | Digest) {
    this.algorithm = alg.toLowerCase();
    const a = algo(alg);
    this.byteLength = a.outputLen;
    this.#h = key instanceof Digest ? key : new Digest(key === undefined ? (a.create() as Hasher) : (hmac.create(a, bytes(key)) as Hasher));
  }
  update(data: Data, enc?: string) {
    this.#h.update(data, enc);
    return this;
  }
  digest(enc?: Encoding | Uint8Array) {
    const out = this.#h.digest() as Buffer;
    if (enc instanceof Uint8Array) return (enc.set(out), enc);
    return enc ? encode(out, enc) : out;
  }
  copy() {
    return new CryptoHasher(this.algorithm, this.#h.copy());
  }
}

export default {
  constants,
  KeyObject,
  Cipheriv,
  Decipheriv,
  Sign,
  Verify,
  createCipheriv,
  createDecipheriv,
  getCiphers,
  getCurves,
  createSecretKey,
  createPublicKey,
  createPrivateKey,
  generateKeyPair,
  generateKeyPairSync,
  generateKey,
  generateKeySync,
  sign,
  verify,
  createSign,
  createVerify,
  publicEncrypt,
  privateDecrypt,
  privateEncrypt,
  publicDecrypt,
  Hash,
  Hmac,
  createHash,
  createHmac,
  hash,
  getHashes: () => [...HASH_LIST],
  argon2Sync: (algorithm: string, parameters: Argon2Parameters) => argon2Check(algorithm, parameters).sync(),
  argon2(algorithm: string, parameters: Argon2Parameters, callback: Callback) {
    // The checks throw here, as Bun's; the derivation reports to the callback, later.
    const derive = argon2Check(algorithm, parameters);
    if (typeof callback !== "function") throw invalidArgType("callback", "of type function", callback);
    void settle(derive.async(), callback);
  },
  pbkdf2Sync: (password: Data, salt: Data, iterations: number, keylen: number, digest: string) => Buffer.from(nobleP(algo(digest), bytes(password), bytes(salt), { c: iterations, dkLen: keylen })),
  pbkdf2(password: Data, salt: Data, iterations: number, keylen: number, digest: string, cb: Callback) {
    settle(pbkdf2Async(algo(digest), bytes(password), bytes(salt), { c: iterations, dkLen: keylen }), cb);
  },
  scryptSync: (password: Data, salt: Data, keylen: number, opts?: ScryptOptions) => Buffer.from(nobleS(bytes(password), bytes(salt), scryptOpts(keylen, opts))),
  scrypt(password: Data, salt: Data, keylen: number, opts: ScryptOptions | Callback, cb?: Callback) {
    if (typeof opts === "function") [opts, cb] = [{}, opts];
    settle(scryptAsync(bytes(password), bytes(salt), scryptOpts(keylen, opts)), cb!);
  },
  randomBytes,
  randomFillSync: <T extends ArrayBufferView>(b: T) => getRandomValues(b),
  randomUUID: () => crypto.randomUUID(),
  randomInt(min: number, max?: number, cb?: (err: Error | null, n: number) => void) {
    if (max === undefined || typeof max === "function") [min, max, cb] = [0, min, max as unknown as typeof cb];
    const n = min + Math.floor((getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * (max - min));
    if (cb) queueMicrotask(() => cb!(null, n));
    else return n;
  },
  getRandomValues,
  webcrypto: crypto,
  subtle: crypto.subtle,
  timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView) {
    const x = bytes(a);
    const y = bytes(b);
    if (x.length !== y.length) throw codeError(RangeError, "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH", "Input buffers must have the same byte length");
    let r = 0;
    for (let i = 0; i < x.length; i++) r |= x[i] ^ y[i];
    return r === 0;
  },
};
