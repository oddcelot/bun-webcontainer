// Bun.serve as its clients see it (scripts/serve.ts): what loopback fetches get from failing handlers and the error
// handler, then a server on port 3000 for the preview page's checks (client.ts). Prints the same lines in native Bun.
const show = async (label: string, r: Response) => {
  const body = await r.text();
  const shown = body.includes("<title>Internal Server Error</title>") ? "<error page>" : JSON.stringify(body);
  console.log(label, r.status, r.headers.get("content-type"), shown);
};
console.log("start");

for (const development of [true, false]) {
  const s = Bun.serve({
    port: 0,
    development,
    routes: { "/route": () => Promise.reject(new Error("route")) },
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/throw") throw new Error("boom");
      if (p === "/reject") return Promise.reject(new Error("rejected"));
      if (p === "/string") return "hi" as never;
      return new Response("ok");
    },
  });
  console.log("development", development, s.development);
  for (const p of ["/throw", "/reject", "/route", "/string", "/"]) await show(`no error handler, ${development ? "dev" : "prod"} ${p}`, await fetch(s.url + p.slice(1)));
  s.stop(true);
}

const handled = Bun.serve({
  port: 0,
  development: false,
  routes: { "/route": () => Promise.reject(new Error("route")) },
  fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/value") throw "a string";
    throw new Error(p.slice(1));
  },
  error(this: unknown, err: unknown) {
    const m = err instanceof Error ? err.message : String(err);
    if (m === "error-throws") throw new Error("from error");
    if (m === "error-returns-string") return "nope" as never;
    if (m === "error-async") return Promise.resolve(new Response(`async ${m}`, { status: 502 }));
    return new Response(`handled ${m} this=${this === handled}`, { status: 418, headers: { "x-handled": "1" } });
  },
});
for (const p of ["/sync", "/route", "/value", "/error-throws", "/error-returns-string", "/error-async"]) await show(`error handler ${p}`, await fetch(handled.url + p.slice(1)));
handled.reload({ fetch: () => Promise.reject(new Error("again")), error: (e: unknown) => new Response(`reloaded ${(e as Error).message}`, { status: 503 }) });
await show("reloaded error handler", await fetch(handled.url));
handled.stop(true);

const limits = Bun.serve({
  port: 0,
  maxRequestBodySize: 10,
  idleTimeout: 0,
  reusePort: true,
  async fetch(req, server) {
    if (new URL(req.url).pathname === "/ip") {
      const ip = server.requestIP(req);
      return Response.json({ address: ip?.address, family: ip?.family, port: typeof ip?.port, timeout: server.timeout(req, 5) ?? null });
    }
    return new Response(`read ${(await req.text()).length}`);
  },
});
for (const n of [10, 11]) {
  const r = await fetch(limits.url, { method: "POST", body: "x".repeat(n) });
  console.log(`maxRequestBodySize 10, body ${n}:`, r.status, JSON.stringify([...r.headers].filter(([k]) => k !== "date" && k !== "content-length")), JSON.stringify(await r.text()));
}
await show("requestIP via localhost", await fetch(limits.url + "ip"));
await show("requestIP via 127.0.0.1", await fetch(`http://127.0.0.1:${limits.port}/ip`));
console.log("requestIP of a request it didn't get", limits.requestIP(new Request("http://localhost/")));
limits.stop(true);
for (const idleTimeout of [-1, 0, 255, 256, 1.5, "5"]) {
  try {
    Bun.serve({ port: 0, idleTimeout: idleTimeout as number, fetch: () => new Response() }).stop(true);
    console.log("idleTimeout", JSON.stringify(idleTimeout), "ok");
  } catch (e) {
    const err = e as Error & { code?: string };
    console.log("idleTimeout", JSON.stringify(idleTimeout), err.name, err.code, err.message);
  }
}
const unix = Bun.serve({ unix: "serve.sock", fetch: (req, server) => Response.json({ url: req.url, ip: server.requestIP(req) }) });
console.log("unix server", unix.port, unix.hostname, String(unix.url));
await show("fetch over unix", await fetch("http://localhost/x?y", { unix: "serve.sock" } as RequestInit));
try {
  await fetch("http://localhost/", { unix: "none.sock" } as RequestInit);
} catch (e) {
  const err = e as Error & { code?: string };
  console.log("fetch over a missing socket", err.name, err.code, err.message);
}
try {
  Bun.serve({ unix: "serve.sock", fetch: () => new Response() });
} catch (e) {
  const err = e as Error & { code?: string };
  console.log("a socket in use", err.code, err.message);
}
unix.stop(true);

// Bun 1.5: Blob and Bun.file route values, conditional requests to them, a missing Bun.file's 404, server.fetch(),
// Response.json() of what has no JSON, and *.localhost.
await Bun.write("served.txt", "hello\n");
const heads = (r: Response) =>
  JSON.stringify([...r.headers].filter(([k]) => k !== "date").map(([k, v]) => (k === "last-modified" ? [k, typeof v] : [k, v])));
const statics = Bun.serve({
  port: 0,
  routes: {
    "/blob": new Blob(["blob body"], { type: "text/x-blob" }),
    "/plain-blob": new Blob(["plain"]),
    "/empty-blob": new Blob([]),
    "/file": Bun.file("served.txt"),
    "/sliced": Bun.file("served.txt").slice(1, 3),
    "/later": Bun.file("later.json"),
    "/missing-route": Bun.file("nope.txt"),
    "/response": new Response("x", { status: 201, headers: { "x-a": "1" } }),
    "/ok": new Response("x"),
    "/methods": { GET: new Blob(["get blob"]), POST: Bun.file("served.txt") },
    "/methods-missing": { GET: Bun.file("nope.txt") },
  },
  fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/missing") return new Response(Bun.file("nope.txt"), { status: 201, headers: { "x-a": "1", "content-type": "text/foo" } });
    if (p === "/missing-slice") return new Response(Bun.file("nope.txt").slice(1, 2));
    if (p === "/undefined") return undefined as never;
    if (p === "/string") return "s" as never;
    const me = this === statics;
    if (p === "/echo-sync") return new Response(`fetch ${req.method} ${req.url} this=${me}`);
    return req.text().then((body) => new Response(`fetch ${req.method} ${req.url} ${req.headers.get("x-h")} ${JSON.stringify(body)} this=${me}`));
  },
});
await Bun.write("later.json", "{}");
const etag = '"5c80c09683041123"';
for (const [method, p, headers] of [
  ["GET", "/blob"], ["HEAD", "/blob"], ["POST", "/blob"], ["GET", "/plain-blob"], ["GET", "/empty-blob"], ["GET", "/file"], ["HEAD", "/file"],
  ["DELETE", "/file"], ["GET", "/sliced"], ["GET", "/later"], ["GET", "/missing-route"], ["PUT", "/response"], ["GET", "/methods"],
  ["POST", "/methods"], ["PUT", "/methods"], ["GET", "/methods-missing"], ["GET", "/missing"], ["HEAD", "/missing"], ["GET", "/missing-slice"],
  ["GET", "/ok", { "if-none-match": etag }], ["HEAD", "/ok", { "if-none-match": `W/${etag}, "other"` }], ["GET", "/ok", { "if-none-match": '"other"' }],
  ["GET", "/ok", { "if-none-match": "*" }], ["POST", "/ok", { "if-none-match": etag }], ["GET", "/ok", { "if-match": '"other"' }],
  ["GET", "/ok", { "if-match": etag }], ["GET", "/response", { "if-none-match": etag }], ["GET", "/file", { "if-none-match": "*" }],
  ["GET", "/file", { "if-modified-since": "in a minute" }], ["GET", "/file", { "if-modified-since": "Thu, 01 Jan 1970 00:00:00 GMT" }],
  ["GET", "/file", { "if-unmodified-since": "Thu, 01 Jan 1970 00:00:00 GMT" }],
] as [string, string, Record<string, string>?][]) {
  const sent = headers?.["if-modified-since"] === "in a minute" ? { "if-modified-since": new Date(Date.now() + 60_000).toUTCString() } : headers;
  const r = await fetch(statics.url + p.slice(1), { method, headers: sent });
  console.log("static", method, p, JSON.stringify(headers ?? {}), r.status, heads(r), JSON.stringify((await r.text()).replace(String(statics.port), "<port>")));
}
const fetched = async (label: string, p: Promise<Response>) => {
  try {
    const r = await p;
    if (!(r instanceof Response)) return console.log("server.fetch", label, typeof r, JSON.stringify(r));
    console.log("server.fetch", label, r.status, r.url.replace(String(statics.port), "<port>"), heads(r), JSON.stringify((await r.text()).replace(String(statics.port), "<port>")));
  } catch (e) {
    const err = e as Error & { code?: string };
    console.log("server.fetch", label, "rejects", err.name, err.code, err.message);
  }
};
await fetched("path", statics.fetch("/echo?q=1#h", { method: "PUT", headers: { "x-h": "v" }, body: "b" }));
await fetched("sync", statics.fetch("/echo-sync"));
await fetched("absolute", statics.fetch("http://example.com/x"));
await fetched("URL", statics.fetch(new URL("http://example.com/u")));
await fetched("Request", statics.fetch(new Request("http://example.com/r", { method: "POST", body: "rb" })));
await fetched("a route's path", statics.fetch("/blob"));
await fetched("undefined", statics.fetch("/undefined"));
await fetched("not a Response", statics.fetch("/string"));
await fetched("blank", statics.fetch(""));
await fetched("no input", (statics.fetch as (x?: unknown) => Promise<Response>)());
await fetched("a number", statics.fetch(1 as never));
const routesOnly = Bun.serve({ port: 0, routes: { "/": new Response("r") } });
await fetched("without fetch", routesOnly.fetch("/"));
routesOnly.stop(true);
for (const host of ["app.localhost", "a.b.localhost"]) {
  const r = await fetch(`http://${host}:${statics.port}/ok`);
  console.log("fetch", host, r.status, await r.text());
}
statics.stop(true);
for (const v of [undefined, () => 1, Symbol("x"), { a: 1 }]) {
  try {
    const r = Response.json(v as never);
    console.log("Response.json", typeof v, r.status, JSON.stringify(await r.text()));
  } catch (e) {
    console.log("Response.json", typeof v, (e as Error).name, (e as Error).message);
  }
}

// Bun 1.5: one byte range of a Bun.file (a fetch handler's Response, a file route; not a static Response or a Blob),
// a 501 for a method Bun doesn't know, server.fetch() of a missing file.
await Bun.write("ranged.txt", "0123456789abcdefghij");
const ranged = Bun.serve({
  port: 0,
  routes: { "/route": Bun.file("ranged.txt"), "/route-response": new Response(Bun.file("ranged.txt"), { headers: { "x-r": "1" } }), "/static": new Response("0123456789abcdefghij") },
  fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/etag") return new Response(Bun.file("ranged.txt"), { headers: { etag: '"a"', "x-y": "1", "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT" } });
    if (p === "/missing") return new Response(Bun.file("nope.txt"), { headers: { "x-m": "1" } });
    if (p === "/201") return new Response(Bun.file("ranged.txt"), { status: 201 });
    if (p === "/own-range") return new Response(Bun.file("ranged.txt"), { headers: { "content-range": "bytes 0-1/2" } });
    if (p === "/m") return new Response(`fetch ${req.method}`);
    return new Response(Bun.file("ranged.txt"));
  },
});
{
  const lastModified = (await fetch(ranged.url + "route")).headers.get("last-modified")!;
  const show = async (method: string, p: string, headers: Record<string, string>) => {
    const r = await fetch(ranged.url + p.slice(1), { method, headers });
    console.log("range", method, p, JSON.stringify(headers).replace(lastModified, "<last-modified>"), r.status, heads(r), JSON.stringify(await r.text()));
  };
  for (const range of ["bytes=2-5", "bytes=-3", "bytes=15-", "bytes=0-0", "bytes=19-", "bytes=0-100", "bytes=-30", "bytes=20-", "bytes=30-40", "bytes=-0", "bytes=5-2", "bytes=0-1,4-5", "items=0-1", "bytes=a-b", "bytes=-", " Bytes = 2 - 5 "])
    for (const p of ["/file", "/route"]) await show("GET", p, { range });
  for (const p of ["/route-response", "/static", "/201", "/own-range"]) await show("GET", p, { range: "bytes=2-5" });
  await show("HEAD", "/file", { range: "bytes=2-5" });
  await show("HEAD", "/route", { range: "bytes=30-" });
  await show("POST", "/file", { range: "bytes=2-5" });
  await show("POST", "/route", { range: "bytes=2-5" });
  for (const ifRange of ['"a"', 'W/"a"', '"b"', "Wed, 21 Oct 2015 07:28:00 GMT", "Wed, 21 Oct 2015 07:28:01 GMT", "garbage"]) await show("GET", "/etag", { range: "bytes=2-5", "if-range": ifRange });
  await show("GET", "/etag", { range: "bytes=30-" });
  for (const ifRange of [lastModified, `${lastModified} `, '"x"']) await show("GET", "/route", { range: "bytes=2-5", "if-range": ifRange });
  await show("GET", "/route", { range: "bytes=2-5", "if-none-match": "*" });
  await show("GET", "/route", { range: "bytes=2-5", "if-modified-since": lastModified });
  for (const method of ["BREW", "foo", "PROPFIND", "MKADDRESSBOOK", "M-SEARCH", "QUERY"]) {
    const r = await fetch(ranged.url + "m", { method });
    console.log("method", method, r.status, heads(r), JSON.stringify(await r.text()));
  }
  const viaFetch = await ranged.fetch(new Request(ranged.url + "m", { method: "BREW" }));
  console.log("server.fetch BREW", viaFetch.status, await viaFetch.text());
  const missing = await ranged.fetch("/missing");
  console.log("server.fetch a missing file", missing.status, heads(missing), missing.bodyUsed);
  await missing.text().then(
    (t) => console.log("server.fetch a missing file's body", JSON.stringify(t)),
    (e: Error & { code?: string; syscall?: string }) => console.log("server.fetch a missing file's body rejects", e.name, e.code, e.syscall, e.message),
  );
  await show("GET", "/missing", { range: "bytes=2-5" });
  ranged.stop(true);
}

// Bun 1.5: `this` in websocket handlers is undefined; `ws`'s handshake: its `headers` option, 'upgrade' with the 101's
// headers, 'unexpected-response', terminate()'s 1006, and its `extension` and `subprotocol` parsers.
{
  const { default: WS } = await import("ws");
  const http = await import("node:http");
  console.log("ws exports", Object.keys(WS).sort().join());
  console.log("ws extension.parse", JSON.stringify(WS.extension.parse('permessage-deflate; client_max_window_bits, foo; a=1; b="x"; a="2", foo')));
  console.log("ws extension.format", WS.extension.format({ "permessage-deflate": [{ client_max_window_bits: true }, { a: [1, 2] }], foo: {} }));
  console.log("ws subprotocol.parse", JSON.stringify([...WS.subprotocol.parse("a, b,c\t, d")]));
  for (const [kind, text] of [["subprotocol", "a, a"], ["subprotocol", "a,"], ["subprotocol", ",a"], ["extension", "a;;"], ["extension", 'a; b="c'], ["extension", "a; b=c "]] as const) {
    try {
      console.log("ws", kind, JSON.stringify(text), JSON.stringify(kind === "subprotocol" ? [...WS.subprotocol.parse(text)] : WS.extension.parse(text)));
    } catch (e) {
      console.log("ws", kind, JSON.stringify(text), (e as Error).name, (e as Error).message);
    }
  }
  const seen: string[] = [];
  const hs = Bun.serve({
    port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === "/no") return new Response("nope", { status: 403, headers: { "x-r": "1" } });
      seen.push(`handshake x-a=${req.headers.get("x-a")} protocol=${req.headers.get("sec-websocket-protocol")}`);
      return server.upgrade(req, { headers: { "x-up": "2", "set-cookie": "a=1" } }) ? undefined : new Response("x");
    },
    websocket: {
      open(this: unknown) {
        seen.push(`open this=${this}`);
      },
      message(this: unknown, ws, m) {
        seen.push(`message this=${this} ${m}`);
        if (m === "close") ws.close();
      },
      close(this: unknown, _ws, code) {
        seen.push(`close this=${this} ${code}`);
      },
    },
  });
  const url = `ws://localhost:${hs.port}/`;
  const settle = () => Bun.sleep(50);
  const a = new WS(url, ["p1"], { headers: { "x-a": "1" } });
  a.on("upgrade", (res: InstanceType<typeof http.IncomingMessage>) =>
    seen.push(`upgrade ${res.statusCode} ${res.statusMessage} ${Object.keys(res.headers).sort().join()} ${res.headers["x-up"]} ${JSON.stringify(res.headers["set-cookie"])} ${res.headers["sec-websocket-protocol"]} ${res.headers.upgrade} ${res.complete} ${res instanceof http.IncomingMessage}`),
  );
  await new Promise((r) => a.once("open", r));
  a.send("close");
  await new Promise((r) => a.once("close", r));
  await settle();
  console.log("ws handshake:", seen.splice(0).join(" | "));
  const b = new WS(url, { headers: { "x-a": "2" } });
  await new Promise((r) => b.once("open", r));
  b.terminate();
  const bClosed = await new Promise((r) => b.once("close", (code: number) => r(code)));
  await settle();
  console.log("ws terminate:", bClosed, b.readyState, seen.splice(0).join(" | "));
  const c = new WS(url + "no");
  c.on("unexpected-response", (req: { method: string; path: string; host: string; destroy: unknown }, res: InstanceType<typeof http.IncomingMessage>) => {
    let body = "";
    res.on("data", (d: Buffer) => (body += d));
    res.on("end", () =>
      seen.push(`unexpected-response ${res.statusCode} ${res.statusMessage} ${Object.keys(res.headers).sort().join()} ${res.headers["x-r"]} ${req.method} ${req.path} ${req.host} ${typeof req.destroy} ${res instanceof http.IncomingMessage} ${JSON.stringify(body)}`),
    );
  });
  c.on("error", (e: Error) => seen.push(`error ${e.message}`));
  c.on("close", (code: number) => seen.push(`close ${code}`));
  await settle();
  seen.push(`state ${c.readyState}`);
  c.terminate();
  await settle();
  console.log("ws unexpected-response:", seen.splice(0).join(" | "), c.readyState);
  const g = new WebSocket(url, { headers: { "x-a": "global" }, protocols: ["q"] } as never);
  await new Promise((r) => (g.onopen = r));
  g.close();
  await settle();
  console.log("WebSocket headers:", seen.splice(0).join(" | "));
  hs.stop(true);
}

// `ws`'s client (Bun's own since 1.4.4): to a server of the program, then failures.
{
  const { default: WS, createWebSocketStream } = await import("ws");
  const echo = Bun.serve({
    port: 0,
    fetch: (req, server) => (new URL(req.url).pathname === "/no" ? new Response("nope", { status: 400 }) : server.upgrade(req) ? undefined : new Response("x")),
    websocket: {
      message(ws, m) {
        if (m === "bye") return ws.close(4001, "server bye");
        ws.send(typeof m === "string" ? `echo ${m}` : m);
      },
      // A handshake the client gave up on may or may not have reached the server: not shown.
      close: (_ws, code, reason) => code !== 1006 && console.log("ws: the server sees", code, JSON.stringify(reason)),
    },
  });
  const url = `ws://localhost:${echo.port}`;
  console.log("ws:", typeof WS, WS.WebSocket === WS, WS.OPEN, typeof createWebSocketStream);
  type C = InstanceType<typeof WS>;
  const opened = (ws: C) => new Promise((r) => ws.once("open", r));
  const closed = (ws: C) => new Promise<string>((r) => ws.once("close", (code: number, reason: Buffer) => r(`${code} ${Buffer.isBuffer(reason)} ${JSON.stringify(String(reason))} state ${ws.readyState}`)));
  const next = (ws: C) => new Promise<string>((r) => ws.once("message", (d: Buffer, isBinary: boolean) => r(`${Buffer.isBuffer(d)} ${isBinary} ${isBinary ? [...d].join(",") : String(d)}`)));
  const a = new WS(`${url}/a`, ["chat"]);
  console.log("ws: connecting", a.readyState, a.url.replace(String(echo.port), "<port>"), JSON.stringify(a.protocol), a.binaryType, a.isPaused);
  try {
    a.send("early");
  } catch (e) {
    console.log("ws: send while connecting", (e as Error).message);
  }
  await opened(a);
  console.log("ws: open", a.readyState, JSON.stringify(a.protocol));
  a.send("hi");
  console.log("ws: message", await next(a));
  a.send(new Uint8Array([1, 2, 3]));
  console.log("ws: message", await next(a));
  a.send(42);
  console.log("ws: message", await next(a));
  const events: string[] = [];
  a.onmessage = (e: { data: unknown; type: string; target: unknown }) => events.push(`${e.type} ${typeof e.data} ${e.target === a}`);
  a.send("event");
  await next(a);
  console.log("ws: onmessage", events.join(","));
  a.onmessage = null;
  a.pause();
  console.log("ws: paused", a.isPaused);
  a.send("held");
  const got: string[] = [];
  a.on("message", (d: Buffer) => got.push(String(d)));
  await Bun.sleep(100);
  console.log("ws: while paused", JSON.stringify(got));
  a.resume();
  await Bun.sleep(50);
  console.log("ws: after resume", JSON.stringify(got));
  for (const code of [999, 1005]) {
    try {
      a.close(code);
    } catch (e) {
      console.log("ws: close", code, (e as Error).name, (e as Error).message);
    }
  }
  const aClosed = closed(a);
  a.close();
  console.log("ws: closed without a code", await aClosed);
  a.send("after", (err?: Error | null) => console.log("ws: send after close", err?.message));
  await Bun.sleep(10);
  const b = new WS(`${url}/b`);
  await opened(b);
  const bClosed = closed(b);
  b.send("bye");
  console.log("ws: closed by the server", await bClosed);
  const c = new WS(`${url}/c`);
  await opened(c);
  const cClosed = closed(c);
  c.close(4005, "client bye");
  console.log("ws: closed with a code", await cClosed);
  const d = new WS(`${url}/d`);
  await opened(d);
  const stream = createWebSocketStream(d, { encoding: "utf8" });
  const streamed = new Promise((r) => stream.once("data", r));
  stream.write("via stream");
  console.log("ws: stream", JSON.stringify(await streamed));
  d.close();
  await new Promise((r) => d.once("close", r));
  for (const [label, target] of [["a 400", `${url}/no`], ["refused", "ws://localhost:1/"], ["closed while connecting", `${url}/e`]]) {
    const w = new WS(target);
    w.on("error", (e: Error & { code?: string }) => console.log("ws:", label, "error", e.constructor.name, e.code, e.message));
    if (label === "closed while connecting") w.close();
    console.log("ws:", label, "close", await closed(w));
  }
  for (const target of ["nope", "ftp://x/", "ws://x/#h"]) {
    try {
      new WS(target);
    } catch (e) {
      console.log("ws: new", target, (e as Error).name, (e as Error).message);
    }
  }
  await Bun.sleep(50);
  echo.stop(true);
}

const enc = new TextEncoder();
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
const server = Bun.serve({
  port: Number(process.env.SERVE_PORT ?? 3000),
  fetch(req, server) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/throw") throw new Error("preview boom");
    if (p === "/handled") throw new Error("handled");
    if (p === "/ws" && server.upgrade(req, { data: { name: url.searchParams.get("name") } })) return undefined as never;
    if (p === "/nows") return new Response("no upgrade", { status: 400 });
    if (p === "/") return new Response("<!doctype html><title>serve</title>", { headers: { "content-type": "text/html" } });
    if (p === "/late")
      return new Response(
        new ReadableStream({
          async start(c) {
            await later(400);
            c.enqueue(enc.encode("data: late\n\n"));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (p === "/sse")
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode("data: 1\n\n"));
            await later(800);
            c.enqueue(enc.encode("data: 2\n\n"));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    if (p === "/fail-early")
      return new Response(
        new ReadableStream({
          async pull(c) {
            await later(100);
            c.error(new Error("early"));
          },
        }),
      );
    if (p === "/fail-sync") return new Response(new ReadableStream({ start: (c) => c.error(new Error("at once")) }));
    if (p === "/fail-later")
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode("first"));
            await later(100);
            c.error(new Error("later"));
          },
        }),
      );
    return new Response("not found", { status: 404 });
  },
  // Answers for /handled; for /throw it returns nothing, so Bun's default answers: "Something went wrong!", as a server
  // without `development` is a production one in Bun 1.5 (unless run with --hot or --watch).
  error: (err) => ((err as Error).message === "handled" ? new Response("handled by error", { status: 418 }) : undefined) as never,
  websocket: {
    open(ws) {
      const { name } = ws.data as { name: string };
      ws.subscribe("room");
      ws.send(`hello ${name}`);
      ws.publish("room", `${name} joined`);
      if (name === "open-throws") throw new Error("open boom");
    },
    message(ws, m) {
      const { name } = ws.data as { name: string };
      if (m === "close-me") return ws.close(4002, "server bye");
      if (m === "throw") throw new Error("message boom");
      // Bun 1.5: a paused socket isn't read, so what the client sends meanwhile comes after resume().
      if (m === "pause") {
        ws.pause();
        ws.send(`paused ${ws.isPaused}`);
        setTimeout(() => {
          ws.send("resuming");
          ws.resume();
          ws.send(`resumed ${ws.isPaused}`);
        }, 300);
        return;
      }
      if (typeof m === "string") {
        ws.send(`echo ${m}`);
        ws.publish("room", `${name}: ${m}`);
      } else {
        ws.send(new Uint8Array([...m].reverse()));
        server.publish("room", m);
      }
    },
    close(ws, code, reason) {
      const { name } = ws.data as { name: string };
      server.publish("room", `${name} left ${code} ${reason} paused ${ws.isPaused}`);
    },
    // Bun 1.5: what a handler throws comes here, with the socket; `this` is undefined.
    error(this: unknown, err, ws) {
      const { name } = ws.data as { name: string };
      server.publish("room", `error ${(err as Error).message} for ${name} this=${this}`);
    },
  },
});
console.log("listening");
