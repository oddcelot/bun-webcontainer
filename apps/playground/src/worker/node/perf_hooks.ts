import { codeError } from "./errors";
import { invalidArgType, outOfRange, validateInteger, validateObject } from "./validators";

class PerformanceObserver {
  static supportedEntryTypes: string[] = [];
  constructor(_cb?: unknown) {}
  observe() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

// ---- Histograms: Bun's src/histogram/lib.rs (HdrHistogram's layout and results, as Node's) ----

const I64_MAX = 2n ** 63n - 1n;
const bits = (v: bigint) => (v === 0n ? 0 : v.toString(2).length);

/** The values that one slot stands for: `lowest` up to `lowest + width - 1`. */
type Slot = { lowest: bigint; width: bigint };
const highest = (s: Slot) => s.lowest + s.width - 1n;
const median = (s: Slot) => s.lowest + (s.width >> 1n);

/**
 * Integers counted in slots that keep `figures` significant decimal digits: slot 0 holds `subBucketCount` slots, each
 * as wide as `lowest`'s power of two, and every later bucket the upper half of twice the range at twice the width.
 * So a value is known to within its slot, and every result is an edge or the middle of one.
 */
class Counts {
  #counts = new Map<number, number>();
  count = 0;
  exceeds = 0;
  /** recordDelta()'s last time, in nanoseconds; 0 before the first. */
  previous = 0n;
  #first = Infinity;
  #last = -1;
  constructor(
    readonly highestTrackable: bigint,
    readonly unit: number,
    readonly half: number,
  ) {}

  /** null unless `1 <= lowest`, `2 * lowest <= highest <= i64::MAX`, `1 <= figures <= 5`, and a bucket fits 62 bits. */
  static make(lowest: bigint, highest: bigint, figures: number): Counts | null {
    if (lowest < 1n || highest > I64_MAX || lowest > highest / 2n || figures < 1 || figures > 5) return null;
    let subBucketCount = 1;
    while (subBucketCount < 2 * 10 ** figures) subBucketCount *= 2;
    const half = Math.log2(subBucketCount) - 1;
    const unit = bits(lowest) - 1;
    return unit + half > 61 ? null : new Counts(highest, unit, half);
  }

  record(value: bigint, n = 1) {
    if (value > this.highestTrackable) return void (this.exceeds += n);
    const i = this.#index(value);
    this.#counts.set(i, (this.#counts.get(i) ?? 0) + n);
    this.count += n;
    this.#first = Math.min(this.#first, i);
    this.#last = Math.max(this.#last, i);
  }

  /** Each of `other`'s values as the lowest of its slot there. `other` can be this histogram: its counts double. */
  add(other: Counts) {
    const slots = [...other.slots()];
    this.exceeds += other.exceeds;
    for (const [slot, n] of slots) this.record(slot.lowest, n);
  }

  reset() {
    this.#counts.clear();
    this.count = this.exceeds = 0;
    this.previous = 0n;
    this.#first = Infinity;
    this.#last = -1;
  }

  /** The lowest value of the first slot in use, or i64::MAX if there is none. */
  get min(): bigint {
    return this.count ? this.#slot(this.#first).lowest : I64_MAX;
  }

  /** The highest value of the last slot in use, or 0 if there is none. */
  get max(): bigint {
    return this.count ? highest(this.#slot(this.#last)) : 0n;
  }

  /** NaN if empty: the sum of the slots' middles over the count. */
  get mean(): number {
    let sum = 0n;
    for (const [slot, n] of this.slots()) sum += median(slot) * BigInt(n);
    return Number(sum) / this.count;
  }

  get stddev(): number {
    const mean = this.mean;
    let sum = 0;
    for (const [slot, n] of this.slots()) sum += (Number(median(slot)) - mean) ** 2 * n;
    return Math.sqrt(sum / this.count);
  }

  /** The highest value of the slot at or below which `percentile` percent of the values are; 0 if empty. */
  valueAt(percentile: number): bigint {
    if (!this.count) return 0n;
    const r = (percentile / 100) * this.count + 0.5;
    const rank = r >= this.count ? this.count : Math.max(Math.trunc(r), 1);
    let seen = 0;
    for (const [slot, n] of this.slots()) if ((seen += n) >= rank) return highest(slot);
    return this.max;
  }

  /** The values at 0, 50, 75, 87.5 percent and so on, halving the distance to 100 until the last slot, then at 100. */
  percentiles(): [number, bigint][] {
    const out: [number, bigint][] = [];
    let target = 0;
    let step = 50;
    let seen = 0;
    for (const [slot, n] of this.slots()) {
      seen += n;
      const reached = (100 * seen) / this.count;
      while (target <= reached && target < 100) {
        out.push([target, target === 0 ? slot.lowest : highest(slot)]);
        target += step;
        step /= 2;
        if (seen === this.count) break;
      }
    }
    out.push([100, this.max]);
    return out;
  }

  /** The slots in use and their counts, from the lowest. */
  *slots(): Generator<[Slot, number]> {
    for (const i of [...this.#counts.keys()].sort((a, b) => a - b)) yield [this.#slot(i), this.#counts.get(i)!];
  }

  #index(value: bigint): number {
    const bucket = Math.max(0, bits(value) - (this.unit + this.half + 1));
    return bucket * 2 ** this.half + Number(value >> BigInt(bucket + this.unit));
  }

  #slot(index: number): Slot {
    const halfCount = 2 ** this.half;
    const n = Math.floor(index / halfCount);
    const [bucket, sub] = n === 0 ? [0, index] : [n - 1, (index % halfCount) + halfCount];
    const shift = BigInt(bucket + this.unit);
    return { lowest: BigInt(sub) << shift, width: 1n << shift };
  }
}

const INTERNAL = Symbol("histogram");
const COUNTS = Symbol("counts");
const kInspect = Symbol.for("nodejs.util.inspect.custom");

function checkPercentile(p: unknown): number {
  if (typeof p !== "number") throw invalidArgType("percentile", "of type number", p);
  if (!(p > 0 && p <= 100)) throw outOfRange("percentile", "> 0 && <= 100", p);
  return p;
}

const percentileMap = <T>(c: Counts, f: (v: bigint) => T) => new Map(c.percentiles().map(([p, v]) => [p, f(v)]));

/** perf_hooks' Histogram (Node's lib/internal/histogram.js): read-only views of the counts, numbers or BigInts. */
class Histogram {
  declare [COUNTS]: Counts;
  constructor(token: symbol, counts: Counts) {
    if (token !== INTERNAL) throw codeError(TypeError, "ERR_ILLEGAL_CONSTRUCTOR", "Illegal constructor");
    Object.defineProperty(this, COUNTS, { value: counts });
  }
  get count() {
    return this[COUNTS].count;
  }
  get countBigInt() {
    return BigInt(this[COUNTS].count);
  }
  get min() {
    return Number(this[COUNTS].min);
  }
  get minBigInt() {
    return this[COUNTS].min;
  }
  get max() {
    return Number(this[COUNTS].max);
  }
  get maxBigInt() {
    return this[COUNTS].max;
  }
  get mean() {
    return this[COUNTS].mean;
  }
  get exceeds() {
    return this[COUNTS].exceeds;
  }
  get exceedsBigInt() {
    return BigInt(this[COUNTS].exceeds);
  }
  get stddev() {
    return this[COUNTS].stddev;
  }
  percentile(percentile: number) {
    return Number(this[COUNTS].valueAt(checkPercentile(percentile)));
  }
  percentileBigInt(percentile: number) {
    return this[COUNTS].valueAt(checkPercentile(percentile));
  }
  get percentiles() {
    return percentileMap(this[COUNTS], Number);
  }
  get percentilesBigInt() {
    return percentileMap(this[COUNTS], (v) => v);
  }
  reset() {
    this[COUNTS].reset();
  }
  toJSON() {
    const percentiles: Record<string, number> = {};
    for (const [p, v] of this[COUNTS].percentiles()) percentiles[String(p)] = Number(v);
    return { count: this.count, min: this.min, max: this.max, mean: this.mean, exceeds: this.exceeds, stddev: this.stddev, percentiles };
  }
  [kInspect](depth: number, options: { depth?: number | null }, inspect: (v: unknown, o: object) => string) {
    if (depth < 0) return this;
    const { min, max, mean, exceeds, stddev, count, percentiles } = this;
    return `Histogram ${inspect({ min, max, mean, exceeds, stddev, count, percentiles }, { ...options, depth: options.depth == null ? null : options.depth - 1 })}`;
  }
}

/** Monotonic nanoseconds, as uv_hrtime. */
const hrtime = () => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1e6));

class RecordableHistogram extends Histogram {
  record(val: number | bigint) {
    if (typeof val === "bigint") {
      if (val < 1n || val > I64_MAX) throw codeError(RangeError, "ERR_OUT_OF_RANGE", "value is out of range");
    } else validateInteger(val, "val", 1, Number.MAX_SAFE_INTEGER);
    this[COUNTS].record(BigInt(val));
  }
  /** Records the nanoseconds since the last call (nothing the first time). */
  recordDelta() {
    const now = hrtime();
    const c = this[COUNTS];
    if (c.previous > 0n) c.record(now > c.previous ? now - c.previous : 0n);
    c.previous = now;
  }
  add(other: RecordableHistogram) {
    if (!(other instanceof RecordableHistogram)) throw invalidArgType("other", "an instance of RecordableHistogram", other);
    this[COUNTS].add(other[COUNTS]);
  }
}

/**
 * `monitorEventLoopDelay()`'s histogram. It doesn't sample: the playground's event loop is the browser's, which has no
 * hook for its delays, so it stays empty while enabled.
 */
class ELDHistogram extends Histogram {
  #enabled = false;
  /** Whether it was disabled before. */
  enable() {
    return !this.#enabled && (this.#enabled = true);
  }
  /** Whether it was enabled before. */
  disable() {
    return this.#enabled && !(this.#enabled = false);
  }
  [Symbol.dispose]() {
    this.disable();
  }
}

const invalidValue = (name: string, v: unknown, reason: string, Ctor: ErrorConstructor = TypeError) =>
  codeError(Ctor, "ERR_INVALID_ARG_VALUE", `The property '${name}' ${reason}. Received ${typeof v === "bigint" ? `${v}n` : String(v)}`);

/** Node's checks (lib/internal/histogram.js), as Bun runs them. */
function createHistogram(options: { lowest?: number | bigint; highest?: number | bigint; figures?: number } = {}) {
  validateObject(options, "options");
  const { lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3 } = options;
  if (typeof lowest !== "bigint") validateInteger(lowest, "options.lowest", 1, Number.MAX_SAFE_INTEGER);
  else if (lowest < 1n || lowest > I64_MAX) throw outOfRange("options.lowest", `>= 1n && <= ${I64_MAX}n`, lowest);
  if (typeof highest !== "bigint") validateInteger(highest, "options.highest", 2 * Number(lowest), Number.MAX_SAFE_INTEGER);
  else if (highest < 2n * BigInt(lowest)) throw invalidValue("options.highest", highest, "is invalid", RangeError);
  else if (highest > I64_MAX) throw outOfRange("options.highest", `<= ${I64_MAX}n`, highest);
  validateInteger(figures, "options.figures", 1, 5);
  const counts = Counts.make(BigInt(lowest), BigInt(highest), figures);
  if (!counts) throw invalidValue("options.lowest", lowest, `is too large for ${figures} significant figures`);
  return new RecordableHistogram(INTERNAL, counts);
}

function monitorEventLoopDelay(options: { resolution?: number } = {}) {
  validateObject(options, "options");
  validateInteger(options.resolution ?? 10, "options.resolution", 1);
  return new ELDHistogram(INTERNAL, Counts.make(1000n, I64_MAX, 3)!);
}

export default {
  performance,
  PerformanceObserver: globalThis.PerformanceObserver ?? PerformanceObserver,
  PerformanceEntry: globalThis.PerformanceEntry,
  createHistogram,
  monitorEventLoopDelay,
  constants: {},
};
