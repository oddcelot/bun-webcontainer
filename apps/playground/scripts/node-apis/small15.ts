// Bun 1.5's smaller node changes: https.Server's class, listen("") and SocketAddress's checks, `encrypted` on a plain
// socket, node-fetch's FetchError, undici's body.bytes()/dump(), fetch() of a missing file.
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import nodeFetch, { FetchError } from "node-fetch";
import { Agent, EnvHttpProxyAgent, interceptors, request } from "undici";
import type { Case } from "./cases.ts";

export async function small15Cases(t: Case) {
  const hs = https.createServer();
  t("https.Server classes", () => [hs instanceof http.Server, hs instanceof tls.Server, hs instanceof net.Server, Object.getPrototypeOf(tls.Server.prototype) === net.Server.prototype, https.Server.name, typeof hs.listen]);
  for (const port of ["", " ", -1, 65536, 1.5])
    for (const [name, make] of [["net", () => net.createServer()], ["http", () => http.createServer()]] as const)
      t(`${name} listen(${JSON.stringify(port)})`, () => {
        const s = make();
        s.listen(port as never);
        s.close();
        return "listening";
      });
  t("listen({ port: '' })", () => net.createServer().listen({ port: "" }));
  t("plain socket encrypted", () => [new net.Socket().encrypted, "encrypted" in new net.Socket()]);

  const SA = (net as unknown as { SocketAddress: new (o?: unknown) => { toJSON(): unknown } & Record<string, unknown> }).SocketAddress;
  for (const o of [undefined, {}, { address: "1.2.3.4", port: 80 }, { address: "::1", family: "ipv6", port: 80, flowlabel: 5 }, { family: "IPv6" }, { family: "IPV4" }, { family: 2 },
    { address: "fe80::1%lo0", family: "ipv6" }, { address: "::FFFF:1.2.3.4", family: "ipv6" }, { address: "1.2.3.4", flowlabel: 9 }, { address: "1.2.3.4", port: 1.5 }, { address: undefined },
    { address: 5 }, { address: null }, { address: "" }, { address: "x" }, { address: "::1" }, { address: "01.2.3.4" }, { address: "1.2.3.4", family: "ipv6" }, { family: "ipv7" }, { family: 7 }, { family: true },
    { port: 70000 }, { port: "80" }, { port: -1 }, { port: NaN }, { port: null }, { flowlabel: -1 }, { flowlabel: 1.5 }, { flowlabel: "1" }, 5, null])
    t(`SocketAddress ${JSON.stringify(o)}`, () => {
      const a = o === undefined ? new SA() : new SA(o);
      return [a.address, a.port, a.family, a.flowlabel, a.toJSON(), Object.prototype.toString.call(a)];
    });
  const S = SA as unknown as { parse(s: string): { toJSON(): unknown } | undefined; isSocketAddress(v: unknown): boolean };
  t("SocketAddress.parse", () => ["1.2.3.4:56", "[::1]:8", "0x.0x.0:1", "1.2.3.4", "[::FFFF:1.2.3.4]:9", "[fe80::1%25lo0]:1", "localhost:1", ":5", "1.2.3.4:99999", "nope"].map((s) => S.parse(s)?.toJSON() ?? null));
  t("SocketAddress.isSocketAddress", () => [S.isSocketAddress(new SA()), S.isSocketAddress({}), S.isSocketAddress(new (class extends SA {})())]);

  // fetch() of a missing file, and node-fetch's FetchError for it.
  const fields = (e: unknown) => {
    const x = e as Error & Record<string, unknown>;
    return [x.constructor.name, x.name, x.message, x.code, x.errno, x.syscall, x.path, x.type, x.erroredSysCall, x instanceof FetchError, Object.prototype.toString.call(x)];
  };
  const settle = async (label: string, f: () => Promise<unknown>) => {
    try {
      await f();
      t(label, () => "resolved");
    } catch (e) {
      t(label, () => fields(e));
    }
  };
  await settle("fetch(file:) missing", () => fetch("file:///nonexist/x"));
  await settle("fetch(file:) missing, escaped", () => fetch("file:///nonexist/a%20b"));
  await settle("node-fetch file: missing", () => nodeFetch("file:///nonexist/x"));
  await settle("node-fetch bad argument", () => nodeFetch(5 as never));
  t("FetchError", () => {
    const e = new FetchError("m", "t", { code: "X", syscall: "s" } as never);
    const named = new FetchError("m", "t");
    named.name = "Y";
    return [fields(e), Object.keys(e), named.name, Object.keys(named)];
  });

  // undici's response body: bytes() and dump().
  const server = http.createServer((req, res) => res.end(req.url === "/big" ? "x".repeat(300_000) : "hello"));
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://localhost:${(server.address() as net.AddressInfo).port}`;
  const bytes = await (await request(`${base}/`)).body.bytes();
  t("undici body.bytes()", () => [bytes.constructor.name, new TextDecoder().decode(bytes)]);
  const dumped = await request(`${base}/`);
  t("undici body.dump()", () => "dump" in dumped.body);
  const r = await dumped.body.dump();
  t("undici body.dump() resolved", () => [r, dumped.body.bodyUsed]);
  const big = await request(`${base}/big`);
  await settle("undici body.dump({ limit })", () => big.body.dump({ limit: 10 }));
  await settle("undici body.dump({ signal: 5 })", async () => (await request(`${base}/`)).body.dump({ signal: 5 as never }));
  server.close();

  // What jsdom reads when it loads and makes a window: undici's decompress interceptor and EnvHttpProxyAgent#compose,
  // and a Buffer without the `buffer` package's TYPED_ARRAY_SUPPORT (@exodus/bytes refuses a polyfill).
  const decompress = (interceptors as Record<string, ((o?: unknown) => unknown) | undefined>).decompress;
  t("undici interceptors.decompress", () => [typeof decompress, typeof decompress?.({ preserveHeaders: true })]);
  const agent = new EnvHttpProxyAgent() as unknown as { compose?: () => unknown };
  t("undici EnvHttpProxyAgent compose", () => [typeof agent.compose, agent.compose?.() === agent, typeof (new Agent() as unknown as { compose?: unknown }).compose]);
  t("Buffer.TYPED_ARRAY_SUPPORT", () => ["TYPED_ARRAY_SUPPORT" in Buffer, typeof SharedArrayBuffer]);
}
