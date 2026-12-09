#!/usr/bin/env node
// Boots dist/runbun-alpine.erofs (build-image.ts) under Node with no TCP (npm through routes.ts only), installs and
// starts the gallery's elysia-demo from a host mount, and reaches its Bun.serve over vsock (vm.fetch).
//   node apps/playground/unkernel/smoke-node.ts
import { readFileSync } from "node:fs";
import { createKernel, fetchRoutes, MemoryFs } from "unkernel/node";
import { NPM_HOST, npmRoute, REGISTRY_ENV } from "./routes.ts";

const image = new URL("dist/runbun-alpine.erofs", import.meta.url).pathname;
const example = new URL("../examples/elysia-demo/", import.meta.url);
const t = () => performance.now();
const ms = (s: number) => `${(t() - s).toFixed(0)} ms`;

const project = new MemoryFs();
for (const f of ["index.ts", "package.json"]) project.writeFile(`/${f}`, readFileSync(new URL(f, example)));

let s = t();
const vm = await createKernel({
  distro: image,
  memoryMiB: 2048,
  net: fetchRoutes(undefined, { [NPM_HOST]: npmRoute() }),
  mounts: { "/mnt/project": project },
});
console.log(`boot: ${ms(s)}`);

let failed = false;
async function step(name: string, cmd: string) {
  const s = t();
  const r = await vm.exec("sh", ["-c", cmd], { env: REGISTRY_ENV, timeout: 600_000 });
  console.log(`${name}: ${ms(s)} exit=${r.exitCode}`);
  const out = (r.stdout + r.stderr).trim();
  if (out) console.log("  " + out.split("\n").slice(-8).join("\n  "));
  if (r.exitCode !== 0) failed = true;
}

// The image's Bun by path: if the image didn't mount (the kernel refused it; see dmesg), the base's `bun` shim would run.
await step("bun --version", "/usr/local/bin/bun --version");
if (failed) process.exit(1);
await step("copy project", "mkdir -p ~/app && cp -r /mnt/project/. ~/app/");
await step("bun install", "cd ~/app && bun install");

s = t();
const srv = await vm.spawn("sh", ["-c", "cd ~/app && exec bun index.ts"], { pty: false, env: REGISTRY_ENV });
srv.stderr.pipeTo(new WritableStream({ write: (b) => void process.stderr.write(b) }));
const reader = srv.stdout.getReader();
let buf = "";
while (!buf.includes("running at")) {
  const { value, done } = await reader.read();
  if (done) break;
  buf += new TextDecoder().decode(value);
}
console.log(`serve: ${ms(s)} ${buf.trim()}`);
for (const path of ["/", "/json", "/user/7"]) {
  s = t();
  const res = await vm.fetch(`http://localhost:3000${path}`);
  console.log(`GET ${path}: ${res.status} ${(await res.text()).trim()} ${ms(s)}`);
  if (!res.ok) failed = true;
}
srv.kill("TERM");
process.exit(failed ? 1 : 0);
