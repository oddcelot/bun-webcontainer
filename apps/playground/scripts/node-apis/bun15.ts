// Node APIs that Bun 1.5 added: perf_hooks' histograms, crypto.argon2 (its sync form and the other crypto additions
// are in fixtures/crypto/cases.ts), and dns errors' errno.
import { createHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import crypto from "node:crypto";
import dns from "node:dns";
import util from "node:util";
import type { Case } from "./cases.ts";

export async function bun15Cases(t: Case, log: (line: string) => void) {
  const stats = (h: ReturnType<typeof createHistogram>) => [h.count, h.min, h.max, h.mean, h.stddev, h.exceeds, [...h.percentiles]];
  const h = createHistogram();
  t("histogram empty", () => [...stats(h), h.minBigInt, h.countBigInt, h.percentile(50)].map(String).join(" "));
  t("histogram shape", () => [h.constructor.name, Object.getOwnPropertyNames(Object.getPrototypeOf(h)).sort(), Object.getOwnPropertyNames(Object.getPrototypeOf(Object.getPrototypeOf(h))).sort()]);
  for (const v of [1, 2, 3, 100, 1000, 12345]) h.record(v);
  t("histogram", () => stats(h));
  t("histogram percentile", () => [h.percentile(50), h.percentile(99), h.percentile(100), h.percentile(0.001), String(h.percentileBigInt(50)), String(h.maxBigInt)]);
  t("histogram toJSON", () => JSON.stringify(h));
  t("histogram inspect", () => util.inspect(h, { breakLength: Infinity }));
  t("histogram percentilesBigInt", () => [...h.percentilesBigInt].map(([p, v]) => `${p}=${v}n`).join());
  h.record(5n);
  h.record(2n ** 62n);
  t("histogram bigint", () => stats(h));
  const other = createHistogram();
  other.record(7);
  h.add(other);
  t("histogram add", () => stats(h));
  h.add(h);
  t("histogram add itself", () => stats(h));
  h.reset();
  t("histogram reset", () => stats(h));
  for (const [label, f] of [
    ["add other", () => h.add({} as never)],
    ["record string", () => h.record("1" as never)],
    ["record fraction", () => h.record(1.5)],
    ["record 0", () => h.record(0)],
    ["record -1n", () => h.record(-1n)],
    ["record 2^63n", () => h.record(2n ** 63n)],
    ["percentile string", () => h.percentile("1" as never)],
    ["percentile 101", () => h.percentile(101)],
    ["percentile 0", () => h.percentile(0)],
    ["percentile NaN", () => h.percentile(NaN)],
    ["lowest 0", () => createHistogram({ lowest: 0 })],
    ["highest 1", () => createHistogram({ highest: 1 })],
    ["highest below 2 lowest", () => createHistogram({ lowest: 10, highest: 15 })],
    ["highest 15n", () => createHistogram({ lowest: 10, highest: 15n })],
    ["figures 6", () => createHistogram({ figures: 6 })],
    ["too precise", () => createHistogram({ lowest: 2n ** 60n, highest: 2n ** 62n, figures: 5 })],
    ["highest 2^64n", () => createHistogram({ highest: 2n ** 64n })],
    ["lowest 0n", () => createHistogram({ lowest: 0n })],
    ["options null", () => createHistogram(null as never)],
  ] as const)
    t(`histogram ${label}`, f);
  const g = createHistogram({ lowest: 1000, highest: 10n ** 12n, figures: 2 });
  for (const v of [1, 999, 1000, 1001, 123456789, 5e11]) g.record(v);
  t("histogram lowest 1000", () => [...stats(g), g.percentile(10), g.percentile(99.9)]);
  g.record(2e12);
  t("histogram exceeds", () => [g.exceeds, g.count, String(g.exceedsBigInt)]);
  const fine = createHistogram({ figures: 5, highest: 2n ** 62n });
  for (let v = 1; v < 1e15; v = v * 7 + 3) fine.record(v);
  t("histogram 5 figures", () => stats(fine));
  const r = createHistogram();
  r.recordDelta();
  r.recordDelta();
  t("histogram recordDelta", () => r.count);
  const eld = monitorEventLoopDelay({ resolution: 20 });
  t("monitorEventLoopDelay", () => [eld.constructor.name, eld.enable(), eld.enable(), eld.disable(), eld.disable(), String(eld.minBigInt)]);
  t("monitorEventLoopDelay resolution", () => monitorEventLoopDelay({ resolution: 0 }));

  const argon = { message: "password", nonce: Buffer.from("saltsaltsalt"), parallelism: 1, tagLength: 16, memory: 64, passes: 2 };
  log(`argon2: ${await new Promise((resolve) => crypto.argon2("argon2id", argon, (e, key) => resolve(e ? `error ${e.message}` : key.toString("hex"))))}`);
  t("argon2 checks first", () => crypto.argon2("argon2id", { ...argon, passes: 0 }, () => {}));
  t("argon2 no callback", () => crypto.argon2("argon2id", argon, undefined as never));

  const err = await dns.promises.lookup("nonexistent.invalid").catch((e) => e);
  t("dns lookup error", () => [err.name, Object.keys(err), JSON.stringify(err)]);
  log(`dns lookup callback error: ${await new Promise((resolve) => dns.lookup("nonexistent.invalid", (e) => resolve(JSON.stringify(e))))}`);
}
