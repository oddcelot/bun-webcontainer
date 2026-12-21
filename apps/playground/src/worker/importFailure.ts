// The browser reports a failure anywhere in a module's static import graph as "Failed to fetch dynamically imported
// module: <the module imported>", though what failed is usually deeper: a specifier that doesn't resolve, a file that
// isn't there. The module server answers those with a status and a reason (moduleServer.ts), which the browser drops.
// On such an error, walk the graph from the module imported, fetch each served module again (`?__probe`: the page
// doesn't log it a second time) and add the first failing one's reason and importer to the error's message:
//   TypeError: Failed to fetch dynamically imported module: …/dispatcher.js
//     cannot resolve "node:path/win32", imported by node_modules/storybook/dist/_node-chunks/chunk-46XJQDJY.js
import { WORKER_HREF } from "./workerLocation";

const FETCH_FAILED = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/;
/** Modules fetched at most: the walk is only for a run that is failing anyway. */
const MAX_MODULES = 3000;
// Static imports and re-exports as the module server writes them: final URLs in double or single quotes.
const IMPORT = /(?:\bfrom|\bimport)\s*(["'])([^"'\n]+)\1/g;

/** `{ reason, module, importer }` of the first module in `url`'s graph that the server doesn't serve, if there is one. */
async function firstFailure(url: string): Promise<{ reason: string; module: string; importer?: string } | undefined> {
  const queue: [string, string | undefined][] = [[url, undefined]];
  const seen = new Set([url]);
  while (queue.length) {
    const [u, importer] = queue.shift()!;
    const probe = new URL(u);
    probe.searchParams.set("__probe", "");
    let res: Response;
    try {
      res = await fetch(probe);
    } catch (e) {
      return { reason: String(e), module: u, importer };
    }
    const body = await res.text();
    if (!res.ok) return { reason: body.trim().split("\n")[0] || `HTTP ${res.status}`, module: u, importer };
    for (const m of body.matchAll(IMPORT)) {
      if (/^(data:|blob:)/.test(m[2])) continue;
      let next: URL;
      try {
        next = new URL(m[2], u);
      } catch {
        continue;
      }
      next.search = next.search.replace(/[?&]__probe=?/, "");
      if (next.origin !== probe.origin || !next.pathname.includes("/__vfs/") || seen.has(next.href)) continue;
      if (seen.size >= MAX_MODULES) return undefined;
      seen.add(next.href);
      queue.push([next.href, u]);
    }
  }
  return undefined;
}

/** A served module's URL as the project's path (`/__vfs/@<id>/__entry/src/a.ts` → `src/a.ts`). */
const pathOf = (url: string) => {
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/^.*?\/__vfs\/(?:@[^/]+\/)?(?:__entry\/|__cjs\/)?/, "");
  } catch {
    return url;
  }
};

/** `err` from `import(url)`, with the reason a module of its graph failed added to its message when it's a fetch failure. */
export async function explainImportFailure(err: unknown, url: string): Promise<unknown> {
  if (!(err instanceof TypeError) || !FETCH_FAILED.test(err.message)) return err;
  const top = /https?:\/\/\S+/.exec(err.message)?.[0] ?? new URL(url, WORKER_HREF).href;
  let found: Awaited<ReturnType<typeof firstFailure>>;
  try {
    found = await firstFailure(top);
  } catch {
    return err;
  }
  if (!found) return err;
  const detail = `${found.reason}${found.importer ? `, imported by ${pathOf(found.importer)}` : found.module !== top ? ` (${pathOf(found.module)})` : ""}`;
  const message = `${err.message}\n  ${detail}`;
  if (err.stack?.includes(err.message)) err.stack = err.stack.replace(err.message, message);
  err.message = message;
  return err;
}
