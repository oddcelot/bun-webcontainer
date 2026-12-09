#!/usr/bin/env node
// Runs one gallery project on the VM's image under Node, as vmBun.ts does in the page (npm through routes.ts), and
// prints its output with timestamps: for a project that hangs or is slow in the playground's VM.
//   node unkernel/try-example.ts <example> [seconds to watch, default 120] [command, default: bun run dev|<module>]
//   DISTRO=debian node unkernel/try-example.ts ...   on runbun-debian.erofs (build-image.ts --distro debian)
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createKernel, fetchRoutes, MemoryFs } from "unkernel/node";
import { NPM_HOST, npmRoute, REGISTRY_ENV } from "./routes.ts";

const [name, seconds = "120", ...command] = process.argv.slice(2);
if (!name) {
  console.error("usage: node unkernel/try-example.ts <example> [seconds] [command...]");
  process.exit(1);
}
const dir = new URL(`../examples/${name}/`, import.meta.url).pathname;
const project = new MemoryFs();
const walk = (d: string): void => {
  for (const f of readdirSync(d)) {
    if (f === "node_modules" || f === ".git") continue;
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p);
    else project.writeFile(`/${relative(dir, p)}`, readFileSync(p));
  }
};
walk(dir);
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const argv = command.length ? command : pkg.scripts?.dev ? ["run", "dev"] : [pkg.module ?? "index.ts"];

const t0 = performance.now();
const stamp = () => `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}s`;
const vm = await createKernel({
  distro: new URL(`dist/runbun-${process.env.DISTRO ?? "alpine"}.erofs`, import.meta.url).pathname,
  memoryMiB: 2048,
  net: fetchRoutes(undefined, { [NPM_HOST]: npmRoute() }),
  mounts: { "/mnt/project": project },
});
const env = { ...REGISTRY_ENV, PORT: "3000" };
const install = await vm.exec("sh", ["-c", "mkdir -p ~/app && cp -r /mnt/project/. ~/app/ && cd ~/app && bun install 2>&1 | tail -3"], { env, timeout: 600_000 });
console.log(`${stamp()} install: exit ${install.exitCode}\n${install.stdout}`);
console.log(`${stamp()} bun ${argv.join(" ")}`);
const p = await vm.spawn("sh", ["-c", `cd ~/app && exec bun ${argv.map((a) => `'${a}'`).join(" ")}`], { pty: false, env });
const pump = async (s: ReadableStream<Uint8Array>, tag: string) => {
  const d = new TextDecoder();
  for await (const chunk of s) for (const line of d.decode(chunk).split("\n")) if (line.trim()) console.log(`${stamp()} ${tag} ${line}`);
};
void pump(p.stdout, "out");
void pump(p.stderr, "err");
const watch = setInterval(async () => {
  const ps = await vm.exec("sh", ["-c", "cat /proc/net/tcp 2>/dev/null | awk '$4==\"0A\"{print $2}'; top -bn1 | head -12 | tail -6"]);
  console.log(`${stamp()} [listening/top]\n${ps.stdout}`);
}, 15_000);
await Promise.race([p.ended, new Promise((r) => setTimeout(r, Number(seconds) * 1000))]);
clearInterval(watch);
console.log(`${stamp()} done`);
process.exit(0);
