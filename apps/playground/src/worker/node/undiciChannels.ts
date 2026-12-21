// What fetch() publishes to node:diagnostics_channel, as Bun 1.5 does after Node, where undici implements fetch
// (bun/src/js/internal/undici_channels.ts): undici:request:create, bodySent, headers, trailers and error. Not the
// undici:client:* channels, nor the body chunks: the playground has no socket to describe, and the browser sends the body.
import { Buffer } from "buffer";
import dc from "./diagnosticsChannel";
import { codeError } from "./errors";
import { isIPv4, isIPv6 } from "./net";
import process from "./process";

const onCreate = dc.channel("undici:request:create");
const onBodySent = dc.channel("undici:request:bodySent");
const onHeaders = dc.channel("undici:request:headers");
const onTrailers = dc.channel("undici:request:trailers");
const onError = dc.channel("undici:request:error");

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const isIP = (s: string) => isIPv4(s) || isIPv6(s);

class UndiciError extends Error {
  code: string;
  constructor(name: string, code: string, message: string) {
    super(message);
    this.name = name;
    this.code = code;
    // What `instanceof` of the classes of the npm package looks for.
    Object.defineProperty(this, Symbol.for("undici.error.UND_ERR"), { value: true });
    Object.defineProperty(this, Symbol.for(`undici.error.${code}`), { value: true });
  }
}

const invalidArgument = (message: string) => new UndiciError("InvalidArgumentError", "UND_ERR_INVALID_ARG", message);

function validateName(key: unknown): string {
  if (typeof key !== "string" || !TOKEN.test(key)) throw invalidArgument("invalid header key");
  return key.toLowerCase();
}

const refusedByAddHeader = /[^\t\x20-\x7e\x80-\xff]/;
const refusedByHeaders = /[\0\n\r]|[^\0-\xff]/;

function validateValue(key: string, value: unknown, refused: RegExp) {
  if (value === null) return "";
  if (typeof value === "object") throw invalidArgument(`invalid ${key} header`);
  const text = `${value}`;
  if (refused.test(text)) throw invalidArgument(`invalid ${key} header`);
  return text;
}

function validateValues(key: string, value: unknown, refused: RegExp): string | string[] {
  return Array.isArray(value) ? value.map((v) => validateValue(key, v, refused)) : validateValue(key, value, refused);
}

function hasCloseToken(value: string) {
  let found = false;
  for (const raw of value.toLowerCase().split(",")) {
    const token = raw.trim();
    if (!TOKEN.test(token)) return undefined;
    if (token === "close") found = true;
  }
  return found;
}

function getHostname(host: string) {
  const colon = host.indexOf(":", host.indexOf("]") + 1);
  const end = colon === -1 ? host.length : colon;
  return host[0] === "[" ? host.slice(1, end - 1) : host.slice(0, end);
}

function getServerName(host: string | null) {
  if (!host) return null;
  const hostname = getHostname(host);
  return hostname === "" || isIP(hostname) ? null : hostname;
}

// Whoever reads this in Node takes the body away from the request.
// eslint-disable-next-line require-yield
async function* unreadableBody() {
  throw codeError(Error, "ERR_INVALID_STATE", "Invalid state: The body of a request is published on undici:request:bodyChunkSent");
}

/** undici's Request, as a subscriber sees it. */
class Request {
  headersTimeout = undefined;
  bodyTimeout = undefined;
  method: string;
  typeOfService = undefined;
  abort = null;
  body: AsyncGenerator | null;
  completed = false;
  aborted = false;
  upgrade: string | null = null;
  path: string;
  origin: string;
  protocol: string;
  idempotent: boolean;
  blocking: boolean;
  reset: boolean | null = null;
  host: string | null = null;
  contentLength: number | null;
  contentType: string | string[] | null = null;
  headers: unknown[] = [];
  expectContinue = false;
  servername: string | null = null;

  constructor(method: string, origin: string, path: string, hasBody: boolean, contentLength: number | null) {
    this.method = method;
    this.body = hasBody ? unreadableBody() : null;
    this.path = path;
    this.origin = origin;
    this.protocol = origin[4] === "s" ? "https:" : "http:";
    this.idempotent = method === "HEAD" || method === "GET" || method === "QUERY";
    this.blocking = method !== "HEAD";
    this.contentLength = contentLength;
  }

  addHeader(key: string, value: unknown) {
    if (value === undefined) return this;
    const name = validateName(key);
    const values = validateValues(key, value, refusedByAddHeader);
    switch (name) {
      case "host":
        if (this.host !== null) throw invalidArgument("duplicate host header");
        if (typeof values !== "string") throw invalidArgument("invalid host header");
        this.host = values;
        break;
      case "content-length":
        if (this.contentLength !== null) throw invalidArgument("duplicate content-length header");
        if (typeof values !== "string" || !/^\d+$/.test(values)) throw invalidArgument("invalid content-length header");
        this.contentLength = Number.parseInt(values, 10);
        break;
      case "transfer-encoding":
      case "keep-alive":
      case "upgrade":
        throw invalidArgument(`invalid ${name} header`);
      case "connection": {
        const closes = typeof values === "string" ? hasCloseToken(values) : undefined;
        if (closes === undefined) throw invalidArgument("invalid connection header");
        if (closes) this.reset = true;
        break;
      }
      case "expect":
        throw new UndiciError("NotSupportedError", "UND_ERR_NOT_SUPPORTED", "expect header not supported");
      default:
        if (name === "content-type") this.contentType ??= values;
        this.headers.push(key, values);
    }
    return this;
  }
}

/** Sorts `fields` into `request`. Returns the ones that are not up to a subscriber. */
function readFields(request: Request, fields: string[]) {
  const fixed: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const key = fields[i];
    const value = fields[i + 1];
    let target: unknown[] = fixed;
    const name = key.toLowerCase();
    switch (name) {
      case "host":
        request.host = value;
        request.servername = getServerName(value);
        continue;
      case "connection":
        if (hasCloseToken(value)) request.reset = true;
        break;
      case "upgrade":
        request.upgrade = value;
        break;
      case "content-length":
      case "transfer-encoding":
        break;
      default:
        if (name === "content-type") request.contentType = value;
        target = request.headers;
    }
    target.push(key, value);
  }
  return fixed;
}

const report = (err: unknown) => process.nextTick(() => globalThis.reportError(err));

function appendField(fields: string[], key: unknown, value: unknown) {
  switch (validateName(key)) {
    case "host":
    case "connection":
    case "upgrade":
    case "content-length":
    case "transfer-encoding":
      throw invalidArgument(`invalid ${key} header`);
  }
  const values = validateValues(key as string, value, refusedByHeaders);
  for (const v of typeof values === "string" ? [values] : values) fields.push(key as string, v);
}

/**
 * The headers to send after a subscriber changed them; one it got wrong is reported, as Bun does, and left out. The
 * fields readFields() kept aside (Host, Connection, Content-Length, ...) are the browser's to send.
 */
function writeFields(headers: unknown) {
  const fields: string[] = [];
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      try {
        appendField(fields, headers[i], headers[i + 1]);
      } catch (err) {
        report(err);
      }
    }
  }
  return fields;
}

const isSameList = (value: unknown, list: unknown[]) => Array.isArray(value) && value.length === list.length && list.every((v, i) => value[i] === v);

function headerPairs(headers: HeadersInit | undefined): string[] {
  if (headers === undefined || headers === null) return [];
  if (headers instanceof Headers) return [...headers].flat();
  if (Array.isArray(headers) || Symbol.iterator in Object(headers)) return [...(headers as Iterable<[string, string]>)].flatMap(([k, v]) => [String(k), String(v)]);
  return Object.entries(headers).flatMap(([k, v]) => [k, String(v)]);
}

function bodyInfo(body: BodyInit | null | undefined): { type?: string; length: number | null } {
  if (typeof body === "string") return { length: new TextEncoder().encode(body).byteLength };
  if (body instanceof URLSearchParams) return { type: "application/x-www-form-urlencoded;charset=UTF-8", length: new TextEncoder().encode(body.toString()).byteLength };
  if (body instanceof Blob) return { type: body.type || undefined, length: body.size };
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return { length: body.byteLength };
  return { length: null };
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const anySubscribers = () => onCreate.hasSubscribers || onBodySent.hasSubscribers || onHeaders.hasSubscribers || onTrailers.hasSubscribers || onError.hasSubscribers;

let quiet = false;
/** Calls `fn`; a fetch it starts publishes nothing (node:http's client, which in Bun is not fetch). */
export function untraced<T>(fn: () => T): T {
  const was = quiet;
  quiet = true;
  try {
    return fn();
  } finally {
    quiet = was;
  }
}

/** `fetch`, publishing what Bun's publishes for a request over http or https; nothing while no one subscribes. */
export function tracedFetch(fetch: Fetch, version: string): Fetch {
  return function traced(input, init) {
    if (quiet || !anySubscribers()) return fetch(input, init);
    const href = input instanceof globalThis.Request ? input.url : String(input);
    const url = URL.canParse(href) ? new URL(href) : undefined;
    if (url?.protocol !== "http:" && url?.protocol !== "https:") return fetch(input, init);

    const source = input instanceof globalThis.Request ? input : undefined;
    const rawMethod = String(init?.method ?? source?.method ?? "GET");
    const method = /^(delete|get|head|options|post|put)$/i.test(rawMethod) ? rawMethod.toUpperCase() : rawMethod;
    const hasBody = init?.body !== undefined && init.body !== null ? true : init?.body === undefined && !!source?.body;
    const body = init?.body !== undefined ? bodyInfo(init.body) : { length: null };
    const fields = headerPairs(init?.headers !== undefined ? init.headers : source?.headers);
    const given = new Set(fields.filter((_, i) => i % 2 === 0).map((k) => k.toLowerCase()));
    const added = new Set<string>();
    const add = (k: string, v: string) => given.has(k.toLowerCase()) || (fields.push(k, v), added.add(k));
    if (body.type) add("Content-Type", body.type);
    add("User-Agent", `Bun/${version}`);
    add("Accept", "*/*");
    add("Accept-Encoding", "gzip, deflate, br, zstd");

    const request = new Request(method, url.origin, url.pathname + url.search, hasBody, body.length);
    readFields(request, fields);
    if (onCreate.hasSubscribers) {
      const before = request.headers.slice();
      onCreate.publish({ request });
      if (!isSameList(request.headers, before)) {
        // The headers to send: the program's, and what subscribers added (not the defaults, which the browser sets).
        const sent = writeFields(request.headers);
        const headers = new Headers();
        for (let i = 0; i < sent.length; i += 2) if (!added.has(sent[i])) headers.append(sent[i], sent[i + 1]);
        init = { ...init, headers };
      }
    }

    const publishError = (error: unknown) => {
      if (onError.hasSubscribers) onError.publish({ request, error });
      request.aborted = true;
    };
    return fetch(input, init).then(
      (res) => {
        if (onBodySent.hasSubscribers) onBodySent.publish({ request });
        if (onHeaders.hasSubscribers) {
          const headers = [...res.headers].flatMap(([k, v]) => [Buffer.from(k), Buffer.from(v)]);
          onHeaders.publish({ request, response: { statusCode: res.status, headers, statusText: res.statusText } });
        }
        request.completed = true;
        if (onTrailers.hasSubscribers) onTrailers.publish({ request, trailers: [] });
        return res;
      },
      (error) => {
        // Not at once: a subscriber may be the one to abort, ahead of others that have yet to hear of the request.
        if ((error as Error)?.name === "AbortError") queueMicrotask(() => publishError(error));
        else publishError(error);
        throw error;
      },
    );
  };
}
