import { formatCell, formatLog, setFrameMapper, type Level } from "./inspect";
import { ttyState } from "./node/tty";
import dc from "./node/diagnosticsChannel";

/** `partial`: text without a line end after it (the console keeps it on its row). */
type Emit = (level: Level, text: string, partial?: boolean) => void;

/** What Bun's `console.clear()` writes to a terminal: clear the screen and the scrollback, cursor home. */
export const CLEAR_SCREEN = "\x1b[2J\x1b[3J\x1b[H";

/** Terminal columns a string takes: East Asian wide characters and emoji take two, combining marks none. */
function width(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if ((c >= 0x300 && c <= 0x36f) || c === 0x200d || (c >= 0xfe00 && c <= 0xfe0f)) continue;
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

const isObject = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

/**
 * `console.table`'s box, as Bun draws it: an unlabeled index column, the rows' keys, then `Values` for primitives.
 * Cells are formatted from nesting level `depth` (`Bun.inspect.table` starts at 5, so nested values collapse).
 */
export function table(data: object, properties?: string[], depth = 0): string {
  const cell = (v: unknown) => formatCell(v, depth);
  const rows: [index: string, value: unknown, key?: unknown][] = [];
  if (data instanceof Map) {
    let i = 0;
    for (const [k, v] of data) rows.push([String(i++), v, k]);
  } else if (data instanceof Set) {
    let i = 0;
    for (const v of data) rows.push([String(i++), v]);
  } else for (const k of Object.keys(data)) rows.push([k, (data as Record<string, unknown>)[k]]);
  const isMap = data instanceof Map;
  let columns: string[] = properties ? properties.map(String) : [];
  let values = false;
  if (!properties) {
    const seen = new Set<string>();
    for (const [, v] of rows) {
      if (isMap || !isObject(v)) values = true;
      else for (const k of Object.keys(v)) if (!seen.has(k)) seen.add(k), columns.push(k);
    }
  }
  if (isMap) columns = [];
  const head = ["", ...(isMap ? ["Key"] : []), ...columns, ...(values ? ["Values"] : [])];
  const body = rows.map(([index, v, key]) => {
    const r = [index];
    if (isMap) r.push(cell(key));
    for (const c of columns) r.push(isObject(v) && Object.prototype.hasOwnProperty.call(v, c) ? cell((v as Record<string, unknown>)[c]) : "");
    if (values) r.push(isMap || !isObject(v) ? cell(v) : "");
    return r;
  });
  const widths = head.map((h, i) => Math.max(1, width(h), ...body.map((r) => width(r[i]))));
  const line = (l: string, m: string, r: string) => l + widths.map((w) => "─".repeat(w + 2)).join(m) + r;
  const row = (r: string[]) => "│" + r.map((c, i) => ` ${c}${" ".repeat(widths[i] - width(c))} `).join("│") + "│";
  return [line("┌", "┬", "┐"), row(head), line("├", "┼", "┤"), ...body.map(row), line("└", "┴", "┘")].join("\n");
}

/**
 * Forwards the global console to the playground's console pane (`emit`), keeping the browser's own output. Values
 * print in Bun's format (inspect.ts), without colors since stdout isn't a TTY. Quirks follow Bun's: `group` indents
 * formatted values but not the lines inside a string, and `groupCollapsed` indents as `group` does (Bun 1.5); `table`, `count` and
 * `time*` aren't indented; unknown `countReset`/`timeEnd` labels are ignored.
 * `frame` rewrites a stack frame's location (`console.trace` and printed errors); `source` gives the file text for an
 * error's source preview (see setFrameMapper).
 */
export function installConsole(emit: Emit, frame: (line: string) => string, source?: (path: string) => string | undefined) {
  setFrameMapper(frame, "/", source);
  /**
   * Bun 1.5's `console.<level>` diagnostics channels: the arguments as an array, which a subscriber may change before
   * they print. The other methods publish what Node would print for them, as Bun's do.
   */
  const channels = { log: dc.channel("console.log"), info: dc.channel("console.info"), debug: dc.channel("console.debug"), warn: dc.channel("console.warn"), error: dc.channel("console.error") };
  const publish = (level: keyof typeof channels, args: unknown[]) => {
    if (channels[level].hasSubscribers) channels[level].publish(args);
    return args;
  };
  const c = console as unknown as Record<string, (...args: unknown[]) => void>;
  const orig = (name: string) => (c[name] ?? (() => {})).bind(console);
  let depth = 0;
  /** A message's text inside the current groups: formatted values are indented throughout, strings only where they start. */
  const out = (args: unknown[], level: Level = "log", opts?: { depth?: number; colors?: boolean }) => formatLog(args, level, depth, opts);
  const fmt = (v: unknown) => formatLog([v]);
  const wrap = (name: string, fn: (...args: unknown[]) => void) => {
    const o = orig(name);
    c[name] = (...args: unknown[]) => {
      o(...args);
      fn(...args);
    };
  };

  for (const level of ["log", "info", "warn", "error", "debug"] as const) wrap(level, (...args) => emit(level, out(publish(level, args), level)));
  // As in Bun: the screen clears when stdout is a terminal (the main program's console), and nothing is written to a pipe.
  wrap("clear", () => {
    if (ttyState.on) emit("log", CLEAR_SCREEN, true);
  });
  // `console.dir(value, { depth, colors })`: only the value prints.
  wrap("dir", (...args) => {
    const o = args[1];
    if (args.length < 2 || typeof o !== "object" || o === null) return emit("log", out(args));
    const { depth: d, colors } = o as { depth?: unknown; colors?: unknown };
    const dirDepth = typeof d === "number" ? Math.max(0, Math.trunc(d)) : typeof d === "bigint" ? Number(d) : d === null ? Infinity : undefined;
    emit("log", out([args[0]], "log", { depth: dirDepth, colors: typeof colors === "boolean" ? colors : undefined }));
  });
  wrap("assert", (cond, ...args) => {
    if (!cond) publish("warn", typeof args[0] === "string" ? [`Assertion failed: ${args[0]}`, ...args.slice(1)] : ["Assertion failed", ...args]);
    if (!cond) emit("error", out(args.length ? args : ["Assertion failed"], "error"));
  });
  wrap("table", (...args) => {
    if (!args.length) return;
    const [data, properties] = args;
    if (args.length > 1 && !Array.isArray(properties)) throw new TypeError('The "properties" argument must be an instance of Array.');
    const text = isObject(data) ? table(data, properties as string[] | undefined) : fmt(data);
    publish("log", [text]);
    emit("log", text);
  });

  const counts = new Map<string, number>();
  wrap("count", (label = "default") => {
    const k = String(label);
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    publish("log", [`${k}: ${n}`]);
    emit("log", `${k}: ${n}`);
  });
  wrap("countReset", (label = "default") => void counts.delete(String(label)));

  const timers = new Map<string, number>();
  const elapsed = (k: string, extra: unknown[]) => {
    const ms = performance.now() - timers.get(k)!;
    publish("log", ["%s: %s", k, formatTime(ms), ...extra]);
    emit("log", [`[${ms.toFixed(2)}ms] ${k}`, ...(extra.length ? [formatLog(extra)] : [])].join(" "));
  };
  wrap("time", (label = "default") => {
    const k = String(label);
    if (!timers.has(k)) timers.set(k, performance.now());
  });
  wrap("timeLog", (label = "default", ...extra) => {
    const k = String(label);
    if (timers.has(k)) elapsed(k, extra);
  });
  wrap("timeEnd", (label = "default") => {
    const k = String(label);
    if (timers.has(k)) elapsed(k, []), timers.delete(k);
  });

  wrap("group", (...labels) => {
    publish("log", labels);
    if (labels.length) emit("log", out(labels));
    depth++;
  });
  wrap("groupCollapsed", (...labels) => {
    publish("log", labels);
    if (labels.length) emit("log", out(labels));
    depth++;
  });
  wrap("groupEnd", () => void (depth = Math.max(0, depth - 1)));

  wrap("trace", (...args) => {
    // V8 frames read `    at fn (url:1:2)`, SpiderMonkey/JSC ones `fn@url:1:2`. This function's and the wrapper's
    // are the worker's own, which `frame` hides (as V8's stacks leave them out already: sourceMaps.ts).
    const frames = (new Error().stack ?? "")
      .split("\n")
      .map((l) => (/^\s+at /.test(l) ? l.replace(/^\s+at /, "") : /^(.*)@(.+)$/.test(l) ? l.replace(/^(.*)@(.+)$/, (_, fn, loc) => (fn ? `${fn} (${loc})` : loc)) : ""))
      .filter(Boolean);
    const stack = frames
      .map(frame)
      .filter(Boolean)
      .map((l) => "      at " + l);
    if (channels.error.hasSubscribers) publish("error", [[`Trace${args.length ? `: ${formatLog(args)}` : ""}`, ...stack].join("\n")]);
    emit("log", [...(args.length ? [out(args)] : []), ...stack].join("\n"));
  });
}

/** Node's `formatTime` (internal/util/debuglog), which `console.time*` publish their time in. */
function formatTime(ms: number): string {
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (ms >= 1000) {
    if (ms >= 60_000) {
      if (ms >= 3_600_000) {
        hours = Math.floor(ms / 3_600_000);
        ms %= 3_600_000;
      }
      minutes = Math.floor(ms / 60_000);
      ms %= 60_000;
    }
    seconds = ms / 1000;
  }
  if (hours !== 0 || minutes !== 0) {
    const [s, m] = seconds.toFixed(3).split(".");
    const pad = (n: number | string) => String(n).padStart(2, "0");
    return `${hours !== 0 ? `${hours}:${pad(minutes)}` : minutes}:${pad(s)}.${m} (${hours !== 0 ? "h:m" : ""}m:ss.mmm)`;
  }
  if (seconds !== 0) return `${seconds.toFixed(3)}s`;
  return `${Number(ms.toFixed(3))}ms`;
}
