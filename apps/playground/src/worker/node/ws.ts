import { Buffer } from "buffer";
import EventEmitter from "events";
import { Duplex } from "./stream";
import { upgradeRequests, type NodeSocketPeer } from "./serve";
import { IncomingMessage, STATUS_CODES } from "./http";
import { HANDSHAKE, type Handshake } from "../loopbackSocket";
import { extensionFormat, extensionParse, subprotocolParse } from "./wsExtension";

type Any = any;

/** One accepted connection: the `ws` API over the page's socket (a MessagePort, see the runtime's ServerWebSocket). */
class ServerSocket extends EventEmitter {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 1;
  binaryType = "nodebuffer";
  bufferedAmount = 0;
  protocol = "";
  extensions = "";
  #paused = false;
  /** Messages that came while paused, delivered on `resume()`. */
  #held: [Buffer, boolean][] = [];
  constructor(private peer: NodeSocketPeer) {
    super();
  }
  get isPaused() {
    return this.#paused;
  }
  /** As ws's: stops reading; what the client sends waits until `resume()`. */
  pause() {
    if (this.readyState === 0 || this.readyState === 3) return;
    this.#paused = true;
  }
  resume() {
    if (this.readyState === 0 || this.readyState === 3) return;
    this.#paused = false;
    // On a later turn, as a socket reads: not inside the `resume()` call.
    if (this.#held.length) setTimeout(() => this.#drain(), 0);
  }
  #drain() {
    while (this.#held.length && !this.#paused && this.readyState !== 3) this.emit("message", ...this.#held.shift()!);
  }
  /** @internal A message from the page's side. */
  received(data: Buffer, isBinary: boolean) {
    if (this.readyState === 3) return;
    if (this.#paused || this.#held.length) this.#held.push([data, isBinary]);
    else this.emit("message", data, isBinary);
  }
  send(data: string | ArrayBufferView | ArrayBuffer, a?: unknown, b?: unknown) {
    const cb = (typeof a === "function" ? a : b) as ((e?: Error) => void) | undefined;
    if (this.readyState !== 1) {
      const err = new Error("WebSocket is not open: readyState " + this.readyState);
      if (cb) cb(err);
      else throw err;
      return;
    }
    this.peer.send(data);
    cb?.();
  }
  ping() {}
  pong() {}
  close(code?: number, reason?: string) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    this.peer.close(code, reason);
  }
  terminate() {
    this.close(1006);
  }
  /** @internal The page's side closed, or `close` finished. */
  closed(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.#held = [];
    this.emit("close", code, Buffer.from(reason));
  }
}

/** A `ws` server over the playground's sockets: `handleUpgrade` accepts the page's WebSocket (what Vite's HMR uses). */
class WebSocketServer extends EventEmitter {
  clients = new Set<ServerSocket>();
  options: unknown;
  constructor(options?: unknown) {
    super();
    this.options = options;
  }
  handleUpgrade(req: object, socket: Any, head: unknown, cb: (ws: ServerSocket, req: object) => void) {
    let client: ServerSocket | undefined;
    const accepted = upgradeRequests.get(req)?.({
      open: (peer) => {
        client = new ServerSocket(peer);
        this.clients.add(client);
        client.once("close", () => this.clients.delete(client!));
        cb(client, req);
      },
      message: (data) => client?.received(Buffer.from(data as Any), typeof data !== "string"),
      close: (code, reason) => client?.closed(code, reason),
    });
    if (!accepted) socket?.destroy?.();
  }
  shouldHandle() {
    return true;
  }
  close(cb?: (err?: Error) => void) {
    for (const c of this.clients) c.terminate();
    queueMicrotask(() => {
      this.emit("close");
      cb?.();
    });
  }
}

const READY_STATES = ["CONNECTING", "OPEN", "CLOSING", "CLOSED"] as const;
const BINARY_TYPES = ["nodebuffer", "arraybuffer", "fragments", "blob"];
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|.+\.localhost)$/;

/** The program's global WebSocket as the runtime made it (in-process to its own servers, else the browser's). */
let ClientSocket: typeof globalThis.WebSocket | undefined;
export const setClientWebSocket = (ctor: typeof globalThis.WebSocket) => void (ClientSocket = ctor);

const isValidStatusCode = (code: number) => (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
const notOpen = (state: number) => new Error(`WebSocket is not open: readyState ${state} (${READY_STATES[state]})`);
function toBuffer(data: Any): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

const kTarget = Symbol("kTarget");
const kListener = Symbol("kListener");
const kForOnEventAttribute = Symbol("kIsForOnEventAttribute");
/** `ws`'s own event classes (lib/event-target.js), which its addEventListener hands out. */
class WsEvent {
  [kTarget]: WebSocket | null = null;
  #type: string;
  constructor(type: string) {
    this.#type = type;
  }
  get target() {
    return this[kTarget];
  }
  get type() {
    return this.#type;
  }
}
class WsCloseEvent extends WsEvent {
  #o: { code?: number; reason?: string; wasClean?: boolean };
  constructor(type: string, o: { code?: number; reason?: string; wasClean?: boolean } = {}) {
    super(type);
    this.#o = o;
  }
  get code() {
    return this.#o.code ?? 0;
  }
  get reason() {
    return this.#o.reason ?? "";
  }
  get wasClean() {
    return this.#o.wasClean ?? false;
  }
}
class WsErrorEvent extends WsEvent {
  #o: { error?: unknown; message?: string };
  constructor(type: string, o: { error?: unknown; message?: string } = {}) {
    super(type);
    this.#o = o;
  }
  get error() {
    return this.#o.error ?? null;
  }
  get message() {
    return this.#o.message ?? "";
  }
}
class WsMessageEvent extends WsEvent {
  #data: unknown;
  constructor(type: string, o: { data?: unknown } = {}) {
    super(type);
    this.#data = o.data ?? null;
  }
  get data() {
    return this.#data;
  }
}

type SendCallback = (err?: Error | null) => void;
type ClientOptions = { protocols?: string | string[]; headers?: Record<string, string> | [string, string][] };

/** The handshake's response as an `http.IncomingMessage`: the 101 (read already), or a refused one with its body. */
function response(h: Handshake, upgraded: boolean) {
  const res = new IncomingMessage() as Any;
  res.statusCode = h.status;
  res.statusMessage = h.statusText || STATUS_CODES[h.status] || "";
  for (const [k, v] of h.headers) {
    res.rawHeaders.push(k, v);
    const prev = res.headers[k];
    res.headers[k] = k === "set-cookie" ? [...(prev ?? []), v] : prev === undefined ? v : `${prev}, ${v}`;
  }
  if (upgraded) res.complete = true;
  else if (h.body) res.body = new Uint8Array(h.body);
  return res;
}

/**
 * Bun's `ws` client (a port of ws 8 since Bun 1.4.4) over the program's WebSocket: to the program's own servers
 * in-process, elsewhere the browser's. To its own servers it sends the `headers` option and has the 'upgrade' and
 * 'unexpected-response' events; the browser's can do neither. No pings (`ping()`/`pong()` send nothing), and
 * `fin`/`compress` are ignored. As in Bun, an 'error' without a listener is an uncaught exception, and `close()`
 * without a code sends none (the server reads 1005).
 */
class WebSocket extends EventEmitter {
  declare static readonly CONNECTING: 0;
  declare static readonly OPEN: 1;
  declare static readonly CLOSING: 2;
  declare static readonly CLOSED: 3;
  _binaryType = "nodebuffer";
  _bufferedAmount = 0;
  _closeCode = 1006;
  _closeMessage = Buffer.alloc(0);
  _closeFrameReceived = false;
  _closeFrameSent = false;
  _isServer = false;
  _paused = false;
  _protocol = "";
  _readyState = 0;
  _url: string;
  #socket: globalThis.WebSocket | undefined;
  /** Messages that came while paused. */
  #held: [unknown, boolean][] = [];
  /** The client let go of the connection (an aborted handshake): its socket's events mean nothing now. */
  #detached = false;
  #terminated = false;
  #failure = "";

  constructor(address: string | URL, protocols?: string | string[] | ClientOptions, options?: ClientOptions) {
    super();
    if (protocols === undefined) protocols = options?.protocols ?? [];
    else if (!Array.isArray(protocols)) {
      if (typeof protocols === "object" && protocols !== null) {
        options = protocols as ClientOptions;
        protocols = options.protocols ?? [];
      } else protocols = [protocols];
    }
    const headers = options?.headers;
    const list = ([] as string[]).concat(protocols as string | string[]);
    const text = address instanceof URL ? address.href : String(address);
    if (!URL.canParse(text)) throw new SyntaxError(`Invalid URL: ${text}`);
    const url = new URL(text);
    if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol === "https:") url.protocol = "wss:";
    if (url.protocol !== "ws:" && url.protocol !== "wss:" && url.protocol !== "ws+unix:")
      throw new SyntaxError(`The URL's protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"`);
    if (url.hash) throw new SyntaxError("The URL contains a fragment identifier");
    this._url = url.href;
    let socket: globalThis.WebSocket;
    try {
      if (url.protocol === "ws+unix:") throw new Error("ws+unix: connections are not supported in the playground");
      // The program's WebSocket takes Bun's options (`headers`), and passes only the protocols on to the browser's.
      socket = ClientSocket && headers ? new ClientSocket(url.href, { protocols: list, headers } as never) : new (ClientSocket ?? globalThis.WebSocket)(url.href, list);
    } catch (err) {
      this._readyState = 2;
      queueMicrotask(() => this.#errorAndClose(err as Error));
      return;
    }
    this.#socket = socket;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (this.#detached) return;
      const handshake = (socket as { [HANDSHAKE]?: Handshake })[HANDSHAKE];
      if (handshake && this.listenerCount("upgrade")) this.emit("upgrade", response(handshake, true));
      this._readyState = 1;
      this._protocol = socket.protocol;
      this.emit("open");
    });
    socket.addEventListener("message", (e: MessageEvent) => {
      if (this.#detached || this._readyState === 3) return;
      const isBinary = typeof e.data !== "string";
      const data = isBinary ? this.#binary(Buffer.from(e.data as ArrayBuffer)) : Buffer.from(e.data as string);
      if (this._paused || this.#held.length) this.#held.push([data, isBinary]);
      else this.emit("message", data, isBinary);
    });
    socket.addEventListener("error", (e: Event) => void (this.#failure = (e as ErrorEvent).message ?? ""));
    socket.addEventListener("close", (e: CloseEvent) => {
      if (this.#detached) return;
      this.#detached = true;
      if (this._readyState === 0) {
        // As ws: a listener of 'unexpected-response' takes the refused handshake's response, and ends it itself
        // (terminate()); without one it is an error.
        const handshake = (socket as { [HANDSHAKE]?: Handshake })[HANDSHAKE];
        if (handshake && this.listenerCount("unexpected-response")) {
          const req = Object.assign(new EventEmitter(), { method: "GET", path: url.pathname + url.search, host: url.hostname, protocol: url.protocol === "wss:" ? "https:" : "http:", destroy: () => req, abort() {} });
          this.emit("unexpected-response", req, response(handshake, false));
          return;
        }
        return this.#errorAndClose(this.#connectError(url));
      }
      if (!this.#terminated) {
        this._closeFrameReceived = true;
        this._closeCode = e.code;
        this._closeMessage = Buffer.from(e.reason);
      }
      this.emitClose();
    });
  }

  /** What a failed handshake reports, as far as the browser lets it be known. */
  #connectError(url: URL): Error {
    const status = /Expected 101 status code: (\d+)/.exec(this.#failure)?.[1];
    if (status) return new Error(`Unexpected server response: ${status}`);
    if (LOOPBACK.test(url.hostname)) {
      const port = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
      return Object.assign(new Error(`connect ECONNREFUSED ${url.hostname}:${port}`), { errno: -61, syscall: "connect", port, address: url.hostname, code: "ECONNREFUSED" });
    }
    return new Error(`WebSocket connection to '${url.href}' failed`);
  }

  #binary(buf: Buffer): unknown {
    switch (this._binaryType) {
      case "arraybuffer":
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
      case "fragments":
        return [buf];
      case "blob":
        return new Blob([buf as Uint8Array<ArrayBuffer>]);
      default:
        return buf;
    }
  }

  /** ws's `emitErrorAndClose`: an 'error' without a listener throws, and then there is no 'close'. */
  #errorAndClose(err: Error) {
    this._readyState = 2;
    this.emit("error", err);
    this.emitClose();
  }

  get binaryType() {
    return this._binaryType;
  }
  set binaryType(type: string) {
    if (BINARY_TYPES.includes(type)) this._binaryType = type;
  }
  get bufferedAmount() {
    return this._bufferedAmount + (this.#socket?.bufferedAmount ?? 0);
  }
  get extensions() {
    return "";
  }
  get isPaused() {
    return this._paused;
  }
  get protocol() {
    return this._protocol;
  }
  get readyState() {
    return this._readyState;
  }
  get url() {
    return this._url;
  }

  emitClose() {
    this._readyState = 3;
    this.#held = [];
    this.emit("close", this._closeCode, this._closeMessage);
  }

  /** Closed while connecting: the handshake is abandoned, with ws's error. */
  #abort() {
    this._readyState = 2;
    this.#detached = true;
    this.#socket?.close();
    const err = new Error("WebSocket was closed before the connection was established");
    queueMicrotask(() => this.#errorAndClose(err));
  }

  close(code?: number, data?: string | Uint8Array) {
    if (this._readyState === 3) return;
    if (this._readyState === 0) return this.#abort();
    if (this._readyState === 2) return;
    if (code === undefined) data = undefined;
    else if (typeof code !== "number" || !isValidStatusCode(code)) throw new TypeError("First argument must be a valid error code number");
    else if (data === undefined || !data.length) data = undefined;
    else {
      if (Buffer.byteLength(data as string) > 123) throw new RangeError("The message must not be greater than 123 bytes");
      if (typeof data !== "string") {
        if (!(data instanceof Uint8Array)) throw new TypeError("Second argument must be a string or a Uint8Array");
        data = toBuffer(data).toString();
        if (Buffer.byteLength(data) > 123) throw new RangeError("The message must not be greater than 123 bytes");
      }
    }
    this._closeFrameSent = true;
    this._readyState = 2;
    if (code === undefined) this.#socket!.close();
    else this.#socket!.close(Math.trunc(code), data as string | undefined);
  }

  pause() {
    if (this._readyState === 0 || this._readyState === 3) return;
    this._paused = true;
  }
  resume() {
    if (this._readyState === 0 || this._readyState === 3) return;
    this._paused = false;
    queueMicrotask(() => {
      while (this.#held.length && !this._paused && this._readyState !== 3) this.emit("message", ...this.#held.shift()!);
    });
  }

  send(data: Any, options?: { binary?: boolean; compress?: boolean; fin?: boolean; mask?: boolean } | SendCallback, cb?: SendCallback) {
    if (this._readyState === 0) throw notOpen(0);
    if (typeof options === "function") [cb, options] = [options, undefined];
    if (typeof data === "number") data = data.toString();
    if (this._readyState !== 1) return this.#sendAfterClose(data, cb);
    let binary = typeof data !== "string";
    if (options && typeof options === "object" && "binary" in options) binary = !!options.binary;
    if (!data) data = Buffer.alloc(0);
    let payload: string | Blob | ArrayBuffer;
    if (data instanceof Blob) payload = data;
    else if (binary) {
      const buf = typeof data === "string" ? Buffer.from(data) : toBuffer(data);
      payload = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) as ArrayBuffer;
    } else payload = typeof data === "string" ? data : toBuffer(data).toString();
    this.#socket!.send(payload);
    if (cb) queueMicrotask(() => cb(null));
  }

  #sendAfterClose(data: unknown, cb?: SendCallback) {
    if (data) this._bufferedAmount += data instanceof Blob ? data.size : toBuffer(data).length;
    if (cb) {
      const err = notOpen(this._readyState);
      queueMicrotask(() => cb(err));
    }
  }

  /** Validated as Bun's are; the browser's WebSocket can't send control frames, so nothing goes out. */
  #control(data: unknown, mask: unknown, cb: SendCallback | undefined) {
    if (this._readyState === 0) throw notOpen(0);
    if (typeof data === "function") [cb, data] = [data as SendCallback, undefined];
    else if (typeof mask === "function") cb = mask as SendCallback;
    if (typeof data === "number") data = data.toString();
    if (this._readyState !== 1) return this.#sendAfterClose(data, cb);
    if (data) {
      const length = data instanceof Blob ? data.size : typeof data === "string" ? Buffer.byteLength(data) : toBuffer(data).length;
      if (length > 125) throw new RangeError("The data size must not be greater than 125 bytes");
    }
    if (cb) queueMicrotask(() => cb(null));
  }
  ping(data?: unknown, mask?: boolean | SendCallback, cb?: SendCallback) {
    this.#control(data, mask, cb);
  }
  pong(data?: unknown, mask?: boolean | SendCallback, cb?: SendCallback) {
    this.#control(data, mask, cb);
  }

  terminate() {
    if (this._readyState === 3) return;
    if (this._readyState === 0) return this.#abort();
    if (!this.#socket) return;
    this._readyState = 2;
    this.#terminated = true;
    const s = this.#socket as globalThis.WebSocket & { terminate?: () => void };
    if (s.terminate) s.terminate();
    else s.close();
  }

  addEventListener(type: string, handler: Any, options: { once?: boolean; [kForOnEventAttribute]?: boolean } = {}) {
    for (const l of this.listeners(type) as Any[]) if (!options[kForOnEventAttribute] && l[kListener] === handler && !l[kForOnEventAttribute]) return;
    const call = (ws: WebSocket, event: WsEvent) => {
      event[kTarget] = ws;
      if (typeof handler === "object" && handler?.handleEvent) handler.handleEvent(event);
      else handler.call(ws, event);
    };
    let wrapper: Any;
    if (type === "message")
      wrapper = function (this: WebSocket, data: Any, isBinary: boolean) {
        call(this, new WsMessageEvent("message", { data: isBinary ? data : data.toString() }));
      };
    else if (type === "close")
      wrapper = function (this: WebSocket, code: number, message: Buffer) {
        call(this, new WsCloseEvent("close", { code, reason: message.toString(), wasClean: this._closeFrameReceived && this._closeFrameSent }));
      };
    else if (type === "error")
      wrapper = function (this: WebSocket, error: Error) {
        call(this, new WsErrorEvent("error", { error, message: error.message }));
      };
    else if (type === "open")
      wrapper = function (this: WebSocket) {
        call(this, new WsEvent("open"));
      };
    else if (type === "ping" || type === "pong")
      wrapper = function (this: WebSocket, data: Buffer) {
        call(this, new WsMessageEvent(type, { data }));
      };
    else return;
    wrapper[kForOnEventAttribute] = !!options[kForOnEventAttribute];
    wrapper[kListener] = handler;
    if (options.once) this.once(type, wrapper);
    else this.on(type, wrapper);
  }
  removeEventListener(type: string, handler: unknown) {
    for (const l of this.listeners(type) as Any[])
      if (l[kListener] === handler && !l[kForOnEventAttribute]) {
        this.removeListener(type, l);
        break;
      }
  }
}
READY_STATES.forEach((name, i) => {
  Object.defineProperty(WebSocket, name, { enumerable: true, value: i });
  Object.defineProperty(WebSocket.prototype, name, { enumerable: true, value: i });
});
for (const method of ["open", "error", "close", "message"])
  Object.defineProperty(WebSocket.prototype, `on${method}`, {
    configurable: true,
    enumerable: true,
    get(this: WebSocket) {
      for (const l of this.listeners(method) as Any[]) if (l[kForOnEventAttribute]) return l[kListener];
      return null;
    },
    set(this: WebSocket, handler: unknown) {
      for (const l of this.listeners(method) as Any[])
        if (l[kForOnEventAttribute]) {
          this.removeListener(method, l);
          break;
        }
      if (typeof handler === "function") this.addEventListener(method, handler, { [kForOnEventAttribute]: true });
    },
  });

/** ws's `createWebSocketStream` (lib/stream.js, as in Bun's): a Duplex over a client or server socket. */
function createWebSocketStream(ws: WebSocket, options?: Any) {
  let terminateOnDestroy = true;
  const duplex: Any = new Duplex({ ...options, autoDestroy: false, emitClose: false, objectMode: false, writableObjectMode: false });
  const emitStreamClose = () => duplex.emit("close");
  ws.on("message", (msg: Any, isBinary: boolean) => {
    const data = !isBinary && duplex._readableState.objectMode ? msg.toString() : msg;
    if (!duplex.push(data)) ws.pause();
  });
  ws.once("error", (err: Error) => {
    if (duplex.destroyed) return;
    terminateOnDestroy = false;
    duplex.destroy(err);
  });
  ws.once("close", () => {
    if (!duplex.destroyed) duplex.push(null);
  });
  duplex._destroy = (err: Error | null, callback: (e: Error | null) => void) => {
    if (ws.readyState === 3) {
      callback(err);
      queueMicrotask(emitStreamClose);
      return;
    }
    let called = false;
    ws.once("error", (e: Error) => {
      called = true;
      callback(e);
    });
    ws.once("close", () => {
      if (!called) callback(err);
      queueMicrotask(emitStreamClose);
    });
    if (terminateOnDestroy) ws.terminate();
  };
  duplex._final = (callback: () => void) => {
    if (ws.readyState === 0) return void ws.once("open", () => duplex._final(callback));
    if (ws.readyState === 3) {
      callback();
      if (duplex._readableState.endEmitted) duplex.destroy();
    } else {
      ws.once("close", () => callback());
      ws.close();
    }
  };
  duplex._read = () => {
    if (ws.isPaused) ws.resume();
  };
  duplex._write = (chunk: Any, encoding: string, callback: (e?: Error | null) => void) => {
    if (ws.readyState === 0) return void ws.once("open", () => duplex._write(chunk, encoding, callback));
    ws.send(chunk, callback);
  };
  duplex.on("end", function (this: Any) {
    if (!this.destroyed && this._writableState.finished) this.destroy();
  });
  duplex.on("error", function onError(this: Any, err: Error) {
    this.removeListener("error", onError);
    this.destroy();
    if (this.listenerCount("error") === 0) this.emit("error", err);
  });
  return duplex;
}

class Sender {
  constructor() {
    throw new Error("Not supported yet in Bun");
  }
}
class Receiver {
  constructor() {
    throw new Error("Not supported yet in Bun");
  }
}

// As Bun's: the module is the WebSocket class, with the rest on it.
export default Object.assign(WebSocket, {
  createWebSocketStream,
  extension: { format: extensionFormat, parse: extensionParse },
  Receiver,
  Sender,
  Server: WebSocketServer,
  subprotocol: { parse: subprotocolParse },
  WebSocket,
  WebSocketServer,
});
