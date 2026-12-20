// Where the program's modules wait at a top-level `await`, for Bun 1.5's warning when nothing is left that could settle
// it: "Warning: Detected unsettled top-level await at <file URL>:<line>", the line and a caret under its `await`, then
// exit code 13. A native `await` tells the playground nothing, so the source pass (src/asyncAwait.ts, given the
// module's URL) marks each top-level one: `__tlaMark` runs once what it awaits is evaluated, just before the module
// suspends, and `__tlaResume` once it goes on. A module that finishes (its `__esmLoaded`) waits nowhere either.
import { hold, release, touch } from "./loop";
import { mapLocation } from "./sourceMaps";
import { XHR } from "./xhr";
import { WORKER_HREF } from "./workerLocation";

/** Each module that waits, by its served URL: which of its marked `await`s. In the order they began to wait. */
const waiting = new Map<string, number>();
let onWait: (() => void) | undefined;

type Restore = <T>(ctx: unknown, value: T) => T;

/**
 * The source pass's globals, and `__tlaDone(path)`, which node/module.ts's `__esmLoaded` calls. `wait` runs whenever a
 * module begins to wait; `root` is where modules are served (absolute).
 */
export function installTopLevelAwait(wait: () => void, root: () => string) {
  onWait = wait;
  const g = globalThis as Record<string, unknown>;
  g.__tlaDone = (path: string) => topLevelDone(root(), path);
  g.__tlaMark = <T>(url: string, n: number, value: T): T => {
    waiting.set(url, n);
    // A module moving on is the program working: an idle check sees it (loop.ts).
    touch();
    onWait?.();
    return value;
  };
  g.__tlaResume = <T>(url: string, ctx: unknown, value: T): T => {
    waiting.delete(url);
    touch();
    return (g.__alsRestore as Restore)(ctx, value);
  };
  // An `import()` holds the program while its modules load, until one of them begins to run (`__esmImporting`, which
  // calls `__tlaEvaluating`): then the import waits as the modules do, if they do.
  g.__tlaHold = whileLoading;
  g.__tlaEvaluating = () => {
    for (const done of loading) done();
  };
}

/** The `import()`s whose modules are loading (`whileLoading`): each lets go of the program. */
const loading = new Set<() => void>();

/** `p`, an `import()`, holding the program while its modules load (not while they run). */
export function whileLoading<T>(p: Promise<T>): Promise<T> {
  const h = {};
  const done = () => {
    loading.delete(done);
    release(h);
  };
  hold(h);
  loading.add(done);
  Promise.prototype.then.call(p, done, done);
  return p;
}

/** The module at `path` (`/a.ts`) has run to its end, as an import of the entry or not. */
function topLevelDone(root: string, path: string) {
  if (!waiting.size) return;
  for (const url of waiting.keys()) {
    const rel = new URL(url, WORKER_HREF).href.slice(root.length).replace(/^__entry\//, "");
    if (`/${rel}` === path) waiting.delete(url);
  }
}

/** A path as Bun names a file in the warning: its `file:` URL. */
function fileUrl(path: string) {
  const u = new URL("file:///");
  u.pathname = path;
  return u.href;
}

/** The served text of a module, as the worker loaded it. */
function served(url: string): string | undefined {
  try {
    const xhr = new XHR();
    xhr.open("GET", url, false);
    xhr.send();
    return xhr.status === 200 ? xhr.responseText : undefined;
  } catch {
    return undefined;
  }
}

/** No more of a line is shown, in UTF-8 bytes. */
const MAX_LINE_LENGTH = 1024;

/** One waiting module's warning, as Bun's `Suspended::write`; with its line and caret where the file has them. */
function warning(root: string, url: string, n: number, read: (path: string) => string | undefined): string {
  const href = new URL(url, WORKER_HREF).href;
  const path = "/" + decodeURIComponent(href.slice(root.length).replace(/[?#].*$/, "").replace(/^__entry\//, ""));
  const head = `Warning: Detected unsettled top-level await at ${fileUrl(path)}`;
  const text = served(href);
  const mark = text?.indexOf(`__tlaMark(${JSON.stringify(url)},${n},`) ?? -1;
  const at = mark < 0 ? -1 : text!.lastIndexOf("await", mark);
  if (at < 0) return `${head}\n\n`;
  const before = text!.slice(0, at);
  const line = before.split("\n").length;
  const column = at - before.lastIndexOf("\n");
  const l = mapLocation(root, href, line, column);
  if (!l || !l.mapped) return `${head}\n\n`;
  const source = read(l.path.slice(1))?.split("\n")[l.line - 1]?.replace(/\r$/, "");
  if (source === undefined) return `${head}\n\n`;
  // A source map can lead to the start of the statement: the `await` is the first one from there.
  const caret = source.indexOf("await", Math.max(l.column, 1) - 1);
  if (caret < 0) return `${head}\n\n`;
  let shown = "";
  let bytes = 0;
  for (const c of source) {
    bytes += new TextEncoder().encode(c).length;
    if (bytes > MAX_LINE_LENGTH) break;
    shown += c;
  }
  if (caret >= shown.length) return `${head}:${l.line}\n${shown}\n\n`;
  const pad = [...source.slice(0, caret)].map((c) => (c === "\t" ? "\t" : " ")).join("");
  return `${head}:${l.line}\n${shown}\n${pad}^\n\n`;
}

/**
 * What Bun prints when the entry never settled (unsettled_top_level_await.rs): a warning for each module that waits at a
 * top-level `await`, or, where none does, that the entry's load never finished.
 */
export function unsettledReport(root: string, main: string, read: (path: string) => string | undefined): string {
  if (!waiting.size) return `Warning: The load of ${fileUrl(main)} never finished, and nothing is left to wait for\n\n`;
  return [...waiting].map(([url, n]) => warning(root, url, n, read)).join("");
}
