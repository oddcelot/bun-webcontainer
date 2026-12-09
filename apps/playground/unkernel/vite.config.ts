// The unkernel probe page (index.html, main.ts): cross-origin isolated (SharedArrayBuffer, the kernel's worker),
// dist/ (build-image.ts) served as the public dir, so /runbun-alpine.erofs is read with Range requests. The page POSTs
// its results to /__probe/report, which prints them as one `__probe__ {json}` line for run-browser.ts: that works in
// browsers no driver controls (Safari without safaridriver's permission).
//   bunx vite --config unkernel/vite.config.ts     (from apps/playground)
import { defineConfig } from "vite";

const isolated = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  root: import.meta.dirname,
  publicDir: "dist",
  cacheDir: "../node_modules/.vite-unkernel",
  server: { port: 5181, strictPort: true, headers: isolated, fs: { allow: ["../../.."] } },
  preview: { port: 5181, strictPort: true, headers: isolated },
  optimizeDeps: { exclude: ["unkernel"] },
  plugins: [
    {
      name: "probe-report",
      configureServer(server) {
        // The run run-browser.ts started (PROBE_RUN): a page with another `?run=` is a tab left open from an earlier
        // run, which Vite's client reloads when the server comes back; it doesn't run. Unset (by hand): any page runs.
        server.middlewares.use("/__probe/run", (_req, res) => res.end(process.env.PROBE_RUN ?? ""));
        server.middlewares.use("/__probe/report", (req, res) => {
          let body = "";
          req.on("data", (c) => (body += c));
          req.on("end", () => {
            process.stdout.write(`__probe__ ${body.replaceAll("\n", " ")}\n`);
            res.end("ok");
          });
        });
      },
    },
  ],
});
