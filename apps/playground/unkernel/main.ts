// The browser half of the probe: smoke-node.ts's steps on a page. Boots runbun-alpine.erofs over HTTP (lazily, Range
// requests), installs elysia-demo from npm through the page's fetch (routes.ts), starts it and reaches its Bun.serve
// over vsock. Each step's time goes to the page and to window.__probe, which run-chrome.ts reads.
import { checkSupport, createKernel, fetchRoutes, MemoryFs, openDistroDisk } from "unkernel/web";
import exampleIndex from "../examples/elysia-demo/index.ts?raw";
import examplePackage from "../examples/elysia-demo/package.json?raw";
import { NPM_HOST, npmRoute, REGISTRY_ENV } from "./routes";

type Step = { name: string; ms: number; ok: boolean; out: string };
const probe = { steps: [] as Step[], done: false, error: "", stats: undefined as unknown };
Object.assign(window, { __probe: probe });

const params = new URLSearchParams(location.search);
const logEl = document.getElementById("log")!;
const log = (line: string) => {
  logEl.textContent += line + "\n";
  console.log(line);
};
const t = () => performance.now();
let stale = false;
let disk: { stats?: { requests: number; bytes: number } } | undefined;

function record(name: string, start: number, ok: boolean, out = "") {
  const step = { name, ms: Math.round(t() - start), ok, out: out.trim().split("\n").slice(-8).join("\n") };
  probe.steps.push(step);
  log(`${ok ? "✓" : "✗"} ${name}: ${step.ms} ms${step.out ? "\n    " + step.out.replaceAll("\n", "\n    ") : ""}`);
  return ok;
}

async function main() {
  const run = await (await fetch("/__probe/run")).text();
  if (run && params.get("run") !== run) {
    stale = true;
    throw new Error(`a tab from an earlier run (run=${params.get("run")}, now ${run}): not running`);
  }
  const support = checkSupport();
  log(`support: ${JSON.stringify(support)}`);
  log(`crossOriginIsolated: ${crossOriginIsolated}, UA: ${navigator.userAgent}`);

  const project = new MemoryFs();
  project.writeFile("/index.ts", exampleIndex);
  project.writeFile("/package.json", examplePackage);

  let fetched = 0;
  let s = t();
  // Opened here rather than by URL, for its fetch counters (HttpBaseStats).
  const distro = (disk = await openDistroDisk(params.get("image") ?? "/runbun-alpine.erofs"));
  const vm = await createKernel({
    distro,
    memoryMiB: Number(params.get("mem") ?? 2048),
    net: fetchRoutes(undefined, { [NPM_HOST]: npmRoute(() => fetched++) }),
    mounts: { "/mnt/project": project },
  });
  Object.assign(window, { __vm: vm });
  record("boot", s, true);

  const step = async (name: string, cmd: string) => {
    const s = t();
    const r = await vm.exec("sh", ["-c", cmd], { env: REGISTRY_ENV, user: "root", timeout: 600_000 });
    return record(name, s, r.exitCode === 0, r.stdout + r.stderr);
  };

  if (!(await step("bun --version (cold: reads the binary)", "/usr/local/bin/bun --version"))) return;
  await step("bun --version (warm)", "bun --version");
  await step("bun -e", `bun -e 'console.log(process.arch, process.platform, Bun.version)'`);
  await step(
    "hot loop 5e7",
    `bun -e 'let s=0; const a=performance.now(); for (let i=0;i<5e7;i++) s+=i%7; console.log((performance.now()-a).toFixed(0)+" ms inside")'`,
  );
  await step("copy project", "mkdir -p /root/app && cp -r /mnt/project/. /root/app/");
  if (!(await step("bun install (elysia)", "cd /root/app && bun install"))) return;
  log(`    npm requests through fetch(): ${fetched}`);

  s = t();
  const srv = await vm.spawn("sh", ["-c", "cd /root/app && exec bun index.ts"], {
    pty: false,
    env: REGISTRY_ENV,
    user: "root",
  });
  let err = "";
  void srv.stderr.pipeTo(new WritableStream({ write: (b) => void (err += new TextDecoder().decode(b)) }));
  const reader = srv.stdout.getReader();
  let out = "";
  while (!out.includes("running at")) {
    const { value, done } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  if (!record("bun index.ts until listening", s, out.includes("running at"), out + err)) return;

  for (const path of ["/", "/json", "/user/7"]) {
    s = t();
    const res = await vm.fetch(`http://localhost:3000${path}`);
    record(`GET ${path}`, s, res.ok, `${res.status} ${await res.text()}`);
  }
  srv.kill("TERM");
  probe.stats = vm.stats();
}

main()
  .catch((e) => {
    probe.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    log(`error: ${probe.error}`);
  })
  .finally(() => {
    probe.done = true;
    log("done");
    // What the page fetched of the image (the distro disk's HttpBaseStats), for run-browser.ts.
    const stats = disk?.stats;
    const report = {
      ...probe,
      userAgent: navigator.userAgent,
      pageMs: Math.round(performance.now()),
      image: { size: (disk as any)?.size, requests: stats?.requests ?? 0, bytes: stats?.bytes ?? 0, http: stats },
    };
    if (!stale) void fetch("/__probe/report", { method: "POST", body: JSON.stringify(report) });
  });
