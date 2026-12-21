import EventEmitter from "events";
import { Buffer } from "buffer";
import { Duplex } from "./stream";
import fs from "./fs";
import { hold, release } from "../loop";
import dc from "./diagnosticsChannel";

// What Bun 1.5's net publishes (http.Server's listen comes through here too).
const onClientSocket = dc.channel("net.client.socket");
const onServerSocket = dc.channel("net.server.socket");
const onListenStart = dc.channel("tracing:net.server.listen:asyncStart");
const onListenEnd = dc.channel("tracing:net.server.listen:asyncEnd");
const onListenError = dc.channel("tracing:net.server.listen:error");

const v4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const v6 = /^(([0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(([0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::(([0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?)(%\w+)?$/i;
export const isIPv4 = (s: string) => typeof s === "string" && v4.test(s);
export const isIPv6 = (s: string) => typeof s === "string" && v6.test(s);

/** Where a plain `net.Server` listens: a socket path, or a port. */
type Address = string | number;

/**
 * The runtime's side of connections between processes: the page hands a `connect` to a server of another process of
 * the run (runner.ts, "net-connect"), which `accept`s it; `changed` reports this one's servers to the page.
 */
export const netHooks: { connect(address: Address, port: MessagePort): void; changed(): void } = {
  connect: (_address, port) => port.postMessage({ type: "refused" }),
  changed() {},
};

/** This process's plain `net.Server`s, by where they listen. */
const listening = new Map<Address, Server>();
export const netAddresses = () => [...listening.keys()];

/** A connection for `address` from another process: its server's, or refused. */
export function acceptConnection(address: Address, port: MessagePort) {
  const server = listening.get(address);
  if (server) server.accept(port);
  else port.postMessage({ type: "refused" });
}

/** A path, as `listen` and `connect` take one: a string that isn't a port number. */
const pathOf = (a: unknown) => (typeof a === "string" && !/^\d+$/.test(a) ? a : undefined);

/**
 * A stream socket. Connected (`connect`, or accepted by a `net.Server`), its peer is the other end of a MessageChannel:
 * a server of this process, or of another process of the run (a worker_threads thread's, a child's) through the page.
 * Otherwise it never connects (`http`'s requests carry one).
 */
export class Socket extends (Duplex as any) {
  remoteAddress = "127.0.0.1";
  remotePort = 0;
  localAddress = "127.0.0.1";
  localPort = 0;
  /** Only a TLS socket has it (true); a plain one's is undefined, as in Bun 1.5. */
  declare encrypted?: boolean;
  connecting = false;
  #peer?: MessagePort;
  #refed = true;
  _read() {}
  _write(c: Uint8Array | string, enc: BufferEncoding, cb: () => void) {
    if (this.#peer) {
      const data = new Uint8Array(typeof c === "string" ? Buffer.from(c, enc) : c).buffer;
      this.#peer.postMessage({ type: "data", data }, [data]);
    }
    cb();
  }
  _final(cb: () => void) {
    this.#peer?.postMessage({ type: "end" });
    cb();
  }
  _destroy(err: Error | null, cb: (err: Error | null) => void) {
    this.#peer?.postMessage({ type: "close" });
    this.#peer?.close();
    this.#peer = undefined;
    release(this);
    cb(err);
  }
  /** Talks to the other end over `port`; an open connection holds the program, as in Node, until `unref()`. */
  attach(port: MessagePort) {
    this.#peer = port;
    if (this.#refed) hold(this);
    port.onmessage = ({ data }) => {
      if (data.type === "data") this.push(Buffer.from(data.data));
      else if (data.type === "end") this.push(null);
      else if (data.type === "close") this.destroy();
      else if (data.type === "accepted") {
        this.connecting = false;
        this.emit("connect");
        this.emit("ready");
      } else if (data.type === "refused") this.destroy(this.#refused);
    };
  }
  #refused?: Error;
  connect(...args: any[]): this {
    const cb = typeof args[args.length - 1] === "function" ? args.pop() : undefined;
    const o = typeof args[0] === "object" && args[0] !== null ? args[0] : pathOf(args[0]) ? { path: args[0] } : { port: args[0], host: args[1] };
    const address: Address = o.path ?? Number(o.port);
    // Node's errors: no server on a path is ENOENT, none on a port ECONNREFUSED.
    const host = o.host === undefined || o.host === "localhost" ? "127.0.0.1" : o.host;
    const [code, errno, at] = typeof address === "string" ? ["ENOENT", -2, address] : ["ECONNREFUSED", -61, `${host}:${address}`];
    this.#refused = Object.assign(new Error(`connect ${code} ${at}`), { errno, code, syscall: "connect", address: typeof address === "string" ? address : host, ...(typeof address === "number" && { port: address }) });
    if (cb) this.once("connect", cb);
    if (onClientSocket.hasSubscribers) onClientSocket.publish({ socket: this });
    this.connecting = true;
    if (typeof address === "number") this.remotePort = address;
    const { port1, port2 } = new MessageChannel();
    this.attach(port1);
    const server = listening.get(address);
    if (server) queueMicrotask(() => server.accept(port2));
    else netHooks.connect(address, port2);
    return this;
  }
  setTimeout() {
    return this;
  }
  setNoDelay() {
    return this;
  }
  setKeepAlive() {
    return this;
  }
  ref() {
    this.#refed = true;
    if (this.#peer) hold(this);
    return this;
  }
  unref() {
    this.#refed = false;
    release(this);
    return this;
  }
  address() {
    return { address: this.localAddress, family: "IPv4", port: this.localPort };
  }
}

let nextPort = 49152;

/**
 * A listening server. A plain one accepts connections from `connect` (in this process or another of the run);
 * `http.Server` builds on it, and takes the preview's requests and fetches instead.
 */
export class Server extends EventEmitter {
  listening = false;
  #refed = true;
  #at?: Address;
  protected _addr: { address: string; family: string; port: number } | string | null = null;
  maxConnections = 0;
  constructor(opts?: unknown, listener?: (...a: any[]) => void) {
    super();
    const l = typeof opts === "function" ? opts : listener;
    if (l) this.on("connection", l as (...a: any[]) => void);
  }
  /** Binds `port`/`host`; subclasses hook `onListen`/`onClose`. */
  listen(...args: any[]): this {
    const cb = typeof args[args.length - 1] === "function" ? args.pop() : undefined;
    // The options as Bun publishes them (a subscriber may change them): `{}` for none, `{ path }` for a string that
    // isn't a number >= 0 (Node's isPipeName: " " is port 0, and an error).
    const isPipe = (a: unknown) => typeof a === "string" && !(Number(a) >= 0);
    const o =
      typeof args[0] === "object" && args[0] !== null ? args[0] : args.length === 0 ? {} : isPipe(args[0]) ? { path: args[0] } : typeof args[1] === "string" ? { port: args[0], host: args[1] } : { port: args[0] };
    if (onListenStart.hasSubscribers) onListenStart.publish({ server: this, options: o });
    const fail = (err: Error) => {
      if (onListenError.hasSubscribers) onListenError.publish({ server: this, error: err });
      return err;
    };
    // A blank port string, or a number that isn't a port, is an error (Bun 1.5); another string is a path.
    const p = o.path === undefined ? o.port : undefined;
    if ((typeof p === "string" && !p.trim()) || (typeof p === "number" && !(Number.isInteger(p) && p >= 0 && p < 65536)))
      throw fail(Object.assign(new RangeError(`options.port should be >= 0 and < 65536. Received ${p}`), { code: "ERR_SOCKET_BAD_PORT" }));
    if (this.listening) throw fail(Object.assign(new Error("Listen method has been called more than once without closing."), { code: "ERR_SERVER_ALREADY_LISTEN" }));
    const host = o.host ?? "::";
    const path = pathOf(o.path ?? o.port);
    let port: number;
    try {
      // Port 0 (or none) is the subclass's to pick (http.Server: the runtime's), else the next free one.
      const own = this.onListen(Number(o.port) || 0);
      port = own ?? (Number(o.port) || nextPort++);
      if (own === undefined) this.#bind(path ?? port);
    } catch (e) {
      // EADDRINUSE and the like: an "error" event, as Node's listen reports them.
      fail(e as Error);
      queueMicrotask(() => this.emit("error", e));
      return this;
    }
    this._addr = this.#at === path && path ? path : { address: host === "localhost" ? "127.0.0.1" : host, family: host.includes(":") ? "IPv6" : "IPv4", port };
    this.listening = true;
    if (onListenEnd.hasSubscribers) onListenEnd.publish({ server: this });
    if (this.#refed) hold(this);
    if (cb) this.once("listening", cb as () => void);
    queueMicrotask(() => this.emit("listening"));
    return this;
  }
  /** Binds `port` (0: any); returns the port it got, or nothing to leave that to `listen`. Throws if it can't. */
  protected onListen(_port: number): number | void {}
  protected onClose() {}
  /** A plain server takes connections at `at`. A socket path is a file while it listens, as in Node. */
  #bind(at: Address) {
    if (listening.has(at) || (typeof at === "string" && fs.existsSync(at)))
      throw Object.assign(new Error(`listen EADDRINUSE: address already in use ${at}`), { code: "EADDRINUSE", errno: -48, syscall: "listen", address: at });
    if (typeof at === "string") fs.writeFileSync(at, "");
    listening.set(at, this);
    this.#at = at;
    netHooks.changed();
  }
  /** A connection on `port` (see Socket#connect): a socket of its own, as the "connection" event gives it. */
  accept(port: MessagePort) {
    if (!this.listening) return port.postMessage({ type: "refused" });
    const socket = new Socket();
    socket.attach(port);
    port.postMessage({ type: "accepted" });
    try {
      this.emit("connection", socket);
    } finally {
      if (onServerSocket.hasSubscribers) onServerSocket.publish({ socket });
    }
  }
  address() {
    return this._addr;
  }
  close(cb?: (err?: Error) => void): this {
    const was = this.listening;
    if (was) this.onClose();
    if (this.#at !== undefined) {
      listening.delete(this.#at);
      if (typeof this.#at === "string") fs.rmSync(this.#at, { force: true });
      this.#at = undefined;
      netHooks.changed();
    }
    this.listening = false;
    this._addr = null;
    release(this);
    if (cb) this.once("close", (...a: unknown[]) => cb(was ? undefined : Object.assign(new Error("Server is not running."), { code: "ERR_SERVER_NOT_RUNNING" })));
    queueMicrotask(() => this.emit("close"));
    return this;
  }
  getConnections(cb: (err: Error | null, n: number) => void) {
    queueMicrotask(() => cb(null, 0));
    return this;
  }
  /** A listening server holds the program (loop.ts) until `unref()`. */
  ref() {
    this.#refed = true;
    if (this.listening) hold(this);
    return this;
  }
  unref() {
    this.#refed = false;
    release(this);
    return this;
  }
  [Symbol.asyncDispose]() {
    return new Promise<void>((r) => this.close(() => r()));
  }
}

/** Node's "Received …"/"Got …" wording for a value (`determineSpecificType`). */
const specificType = (v: unknown) =>
  v === null
    ? "null"
    : v === undefined
      ? "undefined"
      : typeof v === "function"
        ? `function ${v.name}`
        : typeof v === "object"
          ? `an instance of ${(v as object).constructor?.name ?? "Object"}`
          : `type ${typeof v} (${typeof v === "string" ? `'${v}'` : String(v)})`;
const typeError = (name: string, type: string, v: unknown) => Object.assign(new TypeError(`The "${name}" argument must be of type ${type}. Received ${specificType(v)}`), { code: "ERR_INVALID_ARG_TYPE" });
const familyError = (expected: string, v: unknown) =>
  Object.assign(new TypeError(`The property "options.family" is invalid. Expected ${expected}, received ${specificType(v)}`), { code: "ERR_INVALID_ARG_VALUE" });
/** AF_INET6 as Bun reports it: the host's value (10 on Linux, 30 on macOS). */
const AF_INET6 = 10;

/** `net.SocketAddress` (Bun 1.5's validation, runtime/socket/SocketAddress.rs): an IPv4 or IPv6 address and port. */
class SocketAddress {
  #address: string;
  #family: "ipv4" | "ipv6";
  #port: number;
  #flowlabel: number;
  constructor(options?: unknown) {
    this.#address = "127.0.0.1";
    this.#family = "ipv4";
    this.#port = 0;
    this.#flowlabel = 0;
    if (options === undefined) return;
    if (options === null || typeof options !== "object") throw typeError("options", "object", options);
    const o = options as Record<string, unknown>;
    if (o.address !== undefined && typeof o.address !== "string") throw typeError("options.address", "string", o.address);
    let family: "ipv4" | "ipv6" = "ipv4";
    const f = o.family;
    if (typeof f === "string") {
      if (f.length !== 4 || !/^ipv[46]$/i.test(f)) throw familyError("'ipv4' or 'ipv6'", f);
      family = f.toLowerCase() as "ipv4" | "ipv6";
    } else if (typeof f === "number" && Number.isInteger(f) && f >= 0 && f <= 0xffffffff) {
      if (f !== 2 && f !== AF_INET6) throw familyError("AF_INET or AF_INET6", f);
      family = f === 2 ? "ipv4" : "ipv6";
    } else if (f !== undefined) throw familyError("a string or number", f);
    let port = 0;
    if (o.port !== undefined) {
      const n = typeof o.port === "number" && Number.isFinite(o.port) ? o.port | 0 : -1;
      if (n < 0 || n > 0xffff) throw Object.assign(new RangeError(`The "options.port" argument must be a valid IP port number. Got ${specificType(o.port)}.`), { code: "ERR_SOCKET_BAD_PORT" });
      port = n;
    }
    let flowlabel: number | undefined;
    if (o.flowlabel !== undefined) {
      if (typeof o.flowlabel !== "number") throw typeError("options.flowlabel", "number", o.flowlabel);
      if (!Number.isInteger(o.flowlabel) || o.flowlabel < 0 || o.flowlabel > 0xffffffff)
        throw Object.assign(new RangeError(`The value of "options.flowlabel" is out of range. It must be >= 0 and <= 4294967295. Received ${o.flowlabel}`), { code: "ERR_OUT_OF_RANGE" });
      flowlabel = o.flowlabel;
    }
    let address = family === "ipv4" ? "127.0.0.1" : "::";
    if (typeof o.address === "string") {
      const ok = family === "ipv4" ? isIPv4(o.address) : isIPv6(o.address) || /^[0-9a-f:]*:(\d+\.){3}\d+$/i.test(o.address);
      if (!ok) throw Object.assign(new Error("Invalid socket address"), { code: "ERR_INVALID_ADDRESS" });
      // As written, but a zone (`%lo0`) isn't shown.
      address = o.address.split("%")[0];
    }
    this.#address = address;
    this.#family = family;
    this.#port = port;
    this.#flowlabel = family === "ipv6" ? (flowlabel ?? 0) : 0;
  }
  get address() {
    return this.#address;
  }
  get addrfamily() {
    return this.#family === "ipv4" ? 2 : AF_INET6;
  }
  get family() {
    return this.#family;
  }
  get flowlabel() {
    return this.#flowlabel;
  }
  get port() {
    return this.#port;
  }
  toJSON() {
    return { address: this.#address, family: this.#family, port: this.#port, flowlabel: this.#flowlabel };
  }
  get [Symbol.toStringTag]() {
    return "SocketAddress";
  }
  /** `host[:port]` (an IPv6 host in brackets), or undefined when it isn't an IP address. */
  static parse(input: string): SocketAddress | undefined {
    const url = URL.parse(`http://${input}`);
    if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined;
    const raw = url.hostname.replace(/^\[|\]$/g, "");
    const family = isIPv4(raw) ? "ipv4" : isIPv6(raw) ? "ipv6" : undefined;
    // An IPv4-mapped address shows its IPv4 part dotted, as inet_ntop does (the URL parser gives hex).
    const host = raw.replace(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/, (_, a: string, b: string) => {
      const [x, y] = [Number.parseInt(a, 16), Number.parseInt(b, 16)];
      return `::ffff:${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`;
    });
    return family && new SocketAddress({ address: host, family, port: Number(url.port) || 0 });
  }
  static isSocketAddress(v: unknown): v is SocketAddress {
    return v instanceof SocketAddress && Object.getPrototypeOf(v) === SocketAddress.prototype;
  }
}

/** `tls.Server`: a `net.Server` (Bun 1.5's `https.Server` extends it, not `http.Server`); TLS itself is the page's. */
export const TlsServer = (() => {
  const Base = Server;
  return class Server extends Base {};
})();

const net = {
  isIP: (s: string) => (isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0),
  isIPv4,
  isIPv6,
  Socket,
  Server,
  Stream: Socket,
  createServer: (opts?: unknown, listener?: (...a: any[]) => void) => new Server(opts, listener),
  connect: (...args: any[]) => new Socket().connect(...args),
  createConnection: (...args: any[]) => new Socket().connect(...args),
  setDefaultAutoSelectFamily() {},
  getDefaultAutoSelectFamily: () => true,
  setDefaultAutoSelectFamilyAttemptTimeout() {},
  getDefaultAutoSelectFamilyAttemptTimeout: () => 250,
  BlockList: class BlockList {},
  SocketAddress,
};
export default net;
