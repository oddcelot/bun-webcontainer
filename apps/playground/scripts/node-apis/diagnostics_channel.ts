// node:diagnostics_channel: channels, tracing channels, stores, and the channels Bun publishes itself (http client and
// server, console, child_process, worker_threads).
import dc from "node:diagnostics_channel";
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import net from "node:net";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { Database as BunDatabase } from "bun:sqlite";
import type { Case } from "./cases.ts";

export async function diagnosticsChannel(t: Case, log: (line: string) => void) {
  t("dc exports", () => Object.keys(dc).sort().join());
  t("dc same channel", () => dc.channel("a") === dc.channel("a"));
  t("dc hasSubscribers before", () => [dc.channel("b").hasSubscribers, dc.hasSubscribers("b"), dc.hasSubscribers("never")].join());
  t("dc publish", () => {
    const seen: string[] = [];
    const ch = dc.channel("c");
    const fn = (m: unknown, name: string | symbol) => seen.push(`${JSON.stringify(m)}@${String(name)}`);
    ch.subscribe(fn);
    ch.publish({ x: 1 });
    const has = ch.hasSubscribers;
    const off = ch.unsubscribe(fn);
    ch.publish({ x: 2 });
    return [seen.join(" "), has, off, ch.unsubscribe(fn), ch.hasSubscribers].join("|");
  });
  t("dc module subscribe", () => {
    const seen: unknown[] = [];
    const fn = (m: unknown) => seen.push(m);
    dc.subscribe("d", fn);
    dc.channel("d").publish(5);
    return [seen.join(), dc.hasSubscribers("d"), dc.unsubscribe("d", fn), dc.hasSubscribers("d")].join();
  });
  t("dc symbol name", () => {
    const s = Symbol("sym");
    let got = "";
    dc.subscribe(s, (_m, name) => (got = String(name)));
    dc.channel(s).publish(1);
    return got;
  });
  t("dc bad name", () => dc.channel(1 as never));
  t("dc bad subscriber", () => dc.channel("e").subscribe(1 as never));
  t("dc instanceof", () => [dc.channel("f") instanceof dc.Channel, {} instanceof dc.Channel].join());
  t("dc active instanceof", () => {
    const ch = dc.channel("g");
    const fn = () => {};
    ch.subscribe(fn);
    const r = ch instanceof dc.Channel;
    ch.unsubscribe(fn);
    return r;
  });
  t("dc proto names", () => {
    const ch = dc.channel("h");
    const fn = () => {};
    ch.subscribe(fn);
    const active = Object.getPrototypeOf(ch).constructor.name;
    ch.unsubscribe(fn);
    return [active, Object.getPrototypeOf(ch).constructor.name].join();
  });
  t("dc unsubscribe inactive", () => dc.channel("i").unsubscribe(() => {}));
  t("dc runStores", () => {
    const als = new AsyncLocalStorage<string>();
    const ch = dc.channel("j");
    const seen: string[] = [];
    ch.bindStore(als, (d) => `T(${String(d)})`);
    ch.subscribe((m) => seen.push(`sub ${String(m)} store=${als.getStore()}`));
    const r = ch.runStores("data", function (this: unknown, a: number, b: number) {
      seen.push(`fn this=${String(this)} store=${als.getStore()}`);
      return a + b;
    }, "self", 2, 3);
    return [r, seen.join(" / "), als.getStore(), ch.unbindStore(als), ch.unbindStore(als)].join("|");
  });
  t("dc runStores no transform", () => {
    const als = new AsyncLocalStorage<unknown>();
    const ch = dc.channel("k");
    ch.bindStore(als);
    return ch.runStores({ v: 1 }, () => JSON.stringify(als.getStore()));
  });
  t("dc runStores inactive", () => dc.channel("l").runStores(1, (a: number) => a * 2, undefined, 21));

  const traced = (name: string) => {
    const seen: string[] = [];
    const tc = dc.tracingChannel(name);
    const handlers = Object.fromEntries(
      (["start", "end", "asyncStart", "asyncEnd", "error"] as const).map((k) => [k, (m: Record<string, unknown>) => seen.push(`${k}(${["result", "error"].filter((p) => p in m).map((p) => `${p}=${m[p] instanceof Error ? (m[p] as Error).message : String(m[p])}`).join(",")})`)]),
    );
    tc.subscribe(handlers as never);
    return { tc, seen, off: () => tc.unsubscribe(handlers as never) };
  };
  t("tc channel names", () => {
    const tc = dc.tracingChannel("nm");
    return [tc.start.name, tc.end.name, tc.asyncStart.name, tc.asyncEnd.name, tc.error.name, tc.start === dc.channel("tracing:nm:start")].join();
  });
  t("tc hasSubscribers", () => {
    const tc = dc.tracingChannel("hs") as unknown as { hasSubscribers?: boolean };
    return String(tc.hasSubscribers);
  });
  t("tc traceSync", () => {
    const { tc, seen, off } = traced("sync");
    const ctx: Record<string, unknown> = { id: 1 };
    const r = tc.traceSync((a: number) => a * 2, ctx, undefined, 4);
    return [r, seen.join(" "), JSON.stringify(ctx), off(), off()].join("|");
  });
  t("tc traceSync throws", () => {
    const { tc, seen, off } = traced("syncerr");
    let caught = "";
    try {
      tc.traceSync(() => {
        throw new Error("boom");
      });
    } catch (e) {
      caught = (e as Error).message;
    }
    off();
    return [caught, seen.join(" ")].join("|");
  });
  {
    const { tc, seen, off } = traced("promise");
    const p = tc.tracePromise(async (a: number) => a + 1, {}, undefined, 1);
    const sync = seen.join(" ");
    const r = await p;
    log(`tc tracePromise: ${[r, sync, seen.join(" ")].join("|")}`);
    off();
  }
  {
    const { tc, seen, off } = traced("promiseerr");
    const r = await tc.tracePromise(async () => Promise.reject(new Error("nope"))).catch((e: Error) => `caught ${e.message}`);
    log(`tc tracePromise rejects: ${[r, seen.join(" ")].join("|")}`);
    off();
  }
  {
    const { tc, seen, off } = traced("thenable");
    const r = await tc.tracePromise(() => 7 as never);
    log(`tc tracePromise value: ${[r, seen.join(" ")].join("|")}`);
    off();
  }
  {
    const { tc, seen, off } = traced("cb");
    const r = await new Promise((resolve) => {
      const ret = tc.traceCallback(
        (a: number, cb: (e: unknown, v?: number) => void) => {
          setTimeout(() => cb(null, a * 3), 1);
          return "ret";
        },
        -1,
        {},
        undefined,
        5,
        (e: unknown, v: number) => resolve(`${ret} cb(${e},${v})`),
      );
    });
    log(`tc traceCallback: ${[r, seen.join(" ")].join("|")}`);
    off();
  }
  {
    const { tc, seen, off } = traced("cberr");
    const r = await new Promise((resolve) => tc.traceCallback((cb: (e: unknown) => void) => queueMicrotask(() => cb(new Error("bad"))), 0, {}, undefined, (e: Error) => resolve(e.message)));
    log(`tc traceCallback error: ${[r, seen.join(" ")].join("|")}`);
    off();
  }
  t("tc traceCallback no callback", () => dc.tracingChannel("nocb").traceCallback(() => 1, -1, {}, undefined, 1));
  t("tc from channels", () => {
    const tc = dc.tracingChannel({ start: dc.channel("s1"), end: dc.channel("s2"), asyncStart: dc.channel("s3"), asyncEnd: dc.channel("s4"), error: dc.channel("s5") });
    return [tc.start.name, tc.error.name].join();
  });
  t("tc bad channels", () => dc.tracingChannel({ start: 1 } as never));
  t("tc bad arg", () => dc.tracingChannel(5 as never));
  t("tc store", () => {
    const als = new AsyncLocalStorage<string>();
    const tc = dc.tracingChannel("store");
    tc.start.bindStore(als, () => "in-span");
    const r = tc.traceSync(() => als.getStore());
    tc.start.unbindStore(als);
    return [r, als.getStore()].join();
  });
  {
    const errs: string[] = [];
    const prev = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");
    const onErr = (e: Error) => errs.push(e.message);
    process.on("uncaughtException", onErr);
    const ch = dc.channel("throws");
    const after: string[] = [];
    ch.subscribe(() => {
      throw new Error("subscriber failed");
    });
    ch.subscribe(() => after.push("second ran"));
    ch.publish(1);
    const sync = errs.length;
    await new Promise((r) => setTimeout(r, 20));
    process.off("uncaughtException", onErr);
    for (const l of prev) process.on("uncaughtException", l as never);
    log(`dc subscriber throws: ${[after.join(), sync, errs.join()].join("|")}`);
  }

  // The channels Bun's http client and fetch publish (the server's: below).
  {
    const seen: string[] = [];
    const names = ["http.client.request.created", "http.client.request.start", "http.client.request.error", "http.client.response.finish", "http.server.request.start", "http.server.response.finish", "undici:request:create", "undici:request:bodySent", "undici:request:headers", "undici:request:trailers"];
    const subs = names.map((n) => {
      const fn = (m: Record<string, unknown>) => seen.push(`${n}[${Object.keys(m).join()}]${m.request instanceof http.ClientRequest ? " req" : ""}${m.response instanceof http.IncomingMessage ? " res" : ""}${m.error ? ` ${(m.error as { code?: string }).code}` : ""}`);
      dc.subscribe(n, fn as never);
      return () => dc.unsubscribe(n, fn as never);
    });
    // Bun.serve: the playground's http.Server isn't reachable from its own http client.
    const server = Bun.serve({ port: 0, fetch: () => new Response("hi") });
    const port = server.port;
    await new Promise((r) => http.get(`http://localhost:${port}/x`, (res) => (res.resume(), res.on("end", r))));
    log(`http channels get: ${seen.splice(0).join(" ")}`);
    await fetch(`http://localhost:${port}/y`).then((r) => r.text());
    log(`http channels fetch: ${seen.splice(0).join(" ")}`);
    await new Promise((r) => http.get(`http://localhost:1/x`).on("error", r));
    log(`http channels error: ${seen.splice(0).join(" ")}`);
    server.stop(true);
    subs.forEach((off) => off());
  }

  // Bun 1.5: what the built-in publishers hand over, as `name[keys] classes`.
  const shape = (n: string, m: unknown) =>
    `${n}[${m && typeof m === "object" ? Object.entries(m).map(([k, v]) => `${k}:${Array.isArray(v) ? "Array" : ((v as object)?.constructor?.name ?? typeof v)}`).join() : typeof m}]`;
  const watch = (names: string[], seen: string[], fmt = shape) => {
    const subs = names.map((n) => {
      const fn = (m: unknown) => seen.push(fmt(n, m));
      dc.subscribe(n, fn);
      return () => dc.unsubscribe(n, fn);
    });
    return () => subs.forEach((off) => off());
  };
  {
    const seen: string[] = [];
    const off = watch(["net.server.socket", "http.server.response.created", "http.server.request.start", "http.server.response.finish"], seen);
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as { port: number }).port;
    const body = await fetch(`http://localhost:${port}/x`).then((r) => r.text());
    log(`http server channels: ${body} ${seen.join(" ")}`);
    off();
    await new Promise((r) => server.close(r));
  }
  {
    const seen: string[] = [];
    const off = watch(["console.log", "console.info", "console.debug", "console.warn", "console.error"], seen, (n, m) => `${n}${JSON.stringify((m as unknown[]).map((x) => (typeof x === "string" ? x.split("\n")[0] : typeof x)))}`);
    console.log("dc console", 1, { a: 1 });
    console.info("dc info");
    console.debug("dc debug");
    console.warn("dc warn");
    console.error("dc error");
    console.assert(false, "dc %s", "assert");
    console.assert(false, 2);
    console.assert(true, "not shown");
    console.count("dc count");
    console.table([{ a: 1 }]);
    console.group("dc group");
    console.groupEnd();
    const change = (m: unknown) => ((m as unknown[])[0] = "dc changed by a subscriber");
    dc.subscribe("console.log", change);
    console.log("dc original");
    dc.unsubscribe("console.log", change);
    off();
    log(`console channels: ${seen.join(" ")}`);
  }
  {
    const seen: string[] = [];
    const off = watch(["child_process", "tracing:child_process.spawn:start", "tracing:child_process.spawn:end", "worker_threads"], seen, (n, m) => {
      const o = m as { options?: { file?: string; args?: string[]; envPairs?: unknown } };
      return `${shape(n, m)}${o.options ? ` ${o.options.file} ${JSON.stringify(o.options.args)} ${Array.isArray(o.options.envPairs)}` : ""}`;
    });
    const child = spawn("echo", ["dc child"], { stdio: "ignore" });
    await new Promise((r) => child.on("close", r));
    const worker = new Worker("require('node:worker_threads').parentPort.postMessage(1)", { eval: true });
    await new Promise((r) => worker.on("exit", r));
    off();
    log(`process channels: ${seen.join(" ")}`);
  }

  // Bun 1.5's net channels: a client socket as it connects, a plain server's socket after 'connection', listen()'s
  // tracing (a subscriber to asyncStart can change the options).
  {
    const seen: string[] = [];
    const off = watch(["net.client.socket", "net.server.socket", "tracing:net.server.listen:asyncStart", "tracing:net.server.listen:asyncEnd", "tracing:net.server.listen:error"], seen, (n, m) => {
      const o = m as { options?: object; error?: { code?: string } };
      return `${shape(n, m)}${o.options ? JSON.stringify(o.options) : ""}${o.error ? ` ${o.error.code}` : ""}`;
    });
    for (const [kind, make] of [["net", () => net.createServer((s) => s.end("hi"))], ["http", () => http.createServer((_q, r) => r.end("x"))]] as const) {
      const server = make();
      server.listen(0);
      seen.push("listen returned");
      await new Promise((r) => server.once("listening", r));
      seen.push("listening");
      const port = (server.address() as { port: number }).port;
      log(`net channels ${kind} listen: ${seen.splice(0).join(" ")}`);
      const busy = make();
      busy.on("error", (e: Error & { code?: string }) => seen.push(`error event ${e.code}`));
      busy.listen(port);
      await new Promise((r) => setTimeout(r, 30));
      log(`net channels ${kind} busy: ${seen.splice(0).join(" ").replaceAll(String(port), "<port>")}`);
      try {
        make().listen(70000);
      } catch (e) {
        seen.push(`threw ${(e as { code?: string }).code}`);
      }
      log(`net channels ${kind} bad port: ${seen.splice(0).join(" ")}`);
      const shapes = [make(), make(), make()];
      shapes[0].listen();
      shapes[1].listen({ port: 0, host: "127.0.0.1" });
      shapes[2].listen(0, () => {});
      await Promise.all(shapes.map((s) => new Promise((r) => s.once("listening", r))));
      log(`net channels ${kind} options: ${seen.splice(0).join(" ")}`);
      const change = (m: unknown) => {
        const o = (m as { options?: { port?: number } }).options;
        if (o) o.port = port;
      };
      dc.subscribe("tracing:net.server.listen:asyncStart", change);
      const changed = make();
      changed.on("error", (e: Error & { code?: string }) => seen.push(`error event ${e.code}`));
      changed.listen(0);
      dc.unsubscribe("tracing:net.server.listen:asyncStart", change);
      await new Promise((r) => setTimeout(r, 30));
      log(`net channels ${kind} changed options: ${seen.splice(0).join(" ")}`);
      if (kind === "net") {
        const client = net.connect(port);
        seen.push("connect returned");
        await new Promise((r) => client.on("data", r));
        client.destroy();
        log(`net channels connect: ${seen.splice(0).join(" ")}`);
      }
      await Promise.all([server, ...shapes].map((s) => new Promise((r) => s.close(r))));
      seen.length = 0;
    }
    off();
  }

  // Bun 1.5's module.require and module.import tracing, for require() and import() of a computed specifier.
  {
    const seen: string[] = [];
    const base = (s: unknown) => (typeof s === "string" ? s.slice(s.lastIndexOf("/") + 1) : String(s));
    const subs: (() => void)[] = [];
    for (const kind of ["require", "import"])
      for (const event of ["start", "end", "asyncStart", "asyncEnd", "error"]) {
        const n = `tracing:module.${kind}:${event}`;
        const fn = (m: unknown) => {
          const o = m as Record<string, unknown>;
          seen.push(`${kind}.${event}{${Object.keys(o).join()}} ${o.id ?? o.url} ${base(o.parentFilename ?? o.parentURL)} ${Object.getPrototypeOf(o) === null}${"result" in o ? ` result=${typeof o.result}` : ""}`);
        };
        dc.subscribe(n, fn);
        subs.push(() => dc.unsubscribe(n, fn));
      }
    const req = createRequire(import.meta.url);
    for (const id of ["./dc-dep.cjs", "node:path", "./dc-nope.cjs"]) {
      try {
        req(id);
      } catch {}
    }
    log(`module.require tracing: ${seen.splice(0).join(" | ")}`);
    for (const spec of ["./dc-dep.mjs", "node:os", "./dc-nope.mjs"]) await import(spec).catch(() => {});
    log(`module.import tracing: ${seen.splice(0).join(" | ")}`);
    subs.forEach((off) => off());
  }

  // Bun 1.5's sqlite.db.query: node:sqlite's statements once each is done (bun:sqlite's aren't published).
  {
    const seen: string[] = [];
    const off = watch(["sqlite.db.query"], seen, (_n, m) => {
      const o = m as { sql: string; database: object; duration: number };
      return `${JSON.stringify(o.sql)} ${o.database?.constructor?.name} ${typeof o.duration} ${o.duration >= 0} ${Object.getPrototypeOf(o) === null} ${Object.keys(o).join()}`;
    });
    const db = new DatabaseSync(":memory:");
    db.exec("create table t(a unique, b); insert into t values (1, 'x')");
    const st = db.prepare("select * from t where a = ?");
    st.get(1);
    st.all(1);
    st.run(2);
    [...st.iterate(1)];
    db.prepare("insert into t values (?, ?)").run(5, "y");
    try {
      db.prepare("insert into t values (?, ?)").run(5, "y");
    } catch (e) {
      seen.push(`threw ${(e as Error).message}`);
    }
    try {
      db.exec("select 1; select nope");
    } catch {
      seen.push("exec threw");
    }
    const it = db.prepare("select a from t").iterate();
    it.next();
    seen.push("after next");
    it.return!();
    seen.push("after return");
    db.prepare("select :a as v").get({ a: "it's" });
    for (const v of [10n, null, new Uint8Array([1, 2]), 1.5]) db.prepare("select ? as v").get(v);
    new BunDatabase(":memory:").query("select 1").get();
    db.close();
    off();
    log(`sqlite.db.query: ${seen.join(" | ")}`);
  }
}
