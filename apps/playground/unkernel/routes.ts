// The guest's network without TCP: plain-HTTP requests to registry.npmjs.org are answered with the host's fetch()
// over HTTPS (fetchRoutes), which a page can do because npm sends `Access-Control-Allow-Origin: *`. Bun takes tarball
// URLs from the manifests, so their https://registry.npmjs.org/ prefix is rewritten to http:// on the way back, and the
// guest runs Bun with BUN_CONFIG_REGISTRY=http://registry.npmjs.org/ (REGISTRY_ENV). Nothing else is reachable.
export const NPM_HOST = "registry.npmjs.org";
export const REGISTRY_ENV = { BUN_CONFIG_REGISTRY: `http://${NPM_HOST}/` };

export interface RouteLog {
  (url: string, status: number, ms: number): void;
}

export function npmRoute(log?: RouteLog) {
  return async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    const t = performance.now();
    const res = await fetch(`https://${NPM_HOST}${u.pathname}${u.search}`, {
      headers: { accept: req.headers.get("accept") ?? "*/*" },
    });
    log?.(u.pathname, res.status, performance.now() - t);
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("json")) return res;
    const body = (await res.text()).replaceAll(`https://${NPM_HOST}/`, `http://${NPM_HOST}/`);
    return new Response(body, { status: res.status, headers: { "content-type": type } });
  };
}
