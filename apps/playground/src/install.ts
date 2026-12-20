import type { Semver } from "./semver";
import { githubTarballUrl, githubUnavailable, gunzip, installFromBunLock, installPath, packageFiles, parseBunLock, pruneNodeModules, splitKey, staleInLock, untar } from "./lockfile";
import { extensionsChanged, lockedPackages, resolveProject, writeBunLock, type Manifest, type ResolveHost } from "./lockfileWrite";
import { cacheTarball, fetchPackument, fetchTarball, fetchVersion, setNpmrc } from "./pkgCache";
import { tarballRoot } from "./gitDeps";
import { gitCheckout } from "./gitClone";
import { links } from "./links";
import { parseNpmrc } from "./npmrc";
import { packageDirs, vfsWorkspaces } from "./workspaces";
import { dirname, norm, type VFS } from "@runbun/vfs";
import { blockedMessage, runDependencyScripts, runRootScripts, scriptedPackages, type ScriptRunner } from "./lifecycle";
import { loadResolver, parseData } from "./resolver";
import { releaseAgeOf, type ReleaseAge } from "./releaseAge";

type Log = (level: "log" | "error" | "warn", text: string) => void;

/** True while an install writes bun.lock, so the embed tells its change from the reader's (embed/changes.ts). */
export let installWriting = false;
type Packument = { "dist-tags"?: Record<string, string>; versions: Record<string, Manifest> };

/**
 * The wasm32-wasi binding a napi-rs package leaves out of its per-platform optionalDependencies (oxc-parser does, where
 * rolldown lists it): `[name, range]` from the name and range of a native one, which is all this browser can't load.
 */
export function unlistedWasiBinding(optional: Record<string, string> | undefined): [string, string] | undefined {
  const names = Object.keys(optional ?? {});
  if (names.some((n) => n.endsWith("-wasm32-wasi"))) return;
  const native = names.find((n) => /-(?:darwin|linux|win32)-(?:x64|arm64)(?:-\w+)?$/.test(n));
  return native ? [native.replace(/-(?:darwin|linux|win32)-.*$/, "-wasm32-wasi"), optional![native]] : undefined;
}

/** `onPackage`: called as each package's metadata comes in while resolving (how many so far). */
function resolveHost(vfs: VFS, semver: Semver, onPackage?: (n: number) => void): ResolveHost {
  let fetched = 0;
  return {
    semver,
    packument: async (name, range, full) => {
      const doc = (await fetchPackument(name, range, full)) as Packument;
      onPackage?.(++fetched);
      return doc;
    },
    async tarball(url) {
      const bytes = await fetchTarball(url);
      for (const { name, data } of untar(await gunzip(bytes))) {
        if (/^[^/]+\/package\.json$/.test(name)) return { bytes, manifest: JSON.parse(new TextDecoder().decode(data)) };
      }
      throw new Error("no package.json in the tarball");
    },
    folder: (path) => {
      const text = vfs.readText(path ? `${path}/package.json` : "package.json");
      return text === undefined ? undefined : (JSON.parse(text) as Manifest);
    },
    version: async (name, version) => (await fetchVersion(name, version)) as Manifest,
    packageDirs: () => packageDirs(vfs),
    file: (path) => {
      const bytes = vfs.readBytes(path);
      return bytes && new Uint8Array(bytes);
    },
    link: (name) => links(vfs)[name],
    async github(dep) {
      const unavailable = githubUnavailable();
      if (unavailable) throw new Error(unavailable);
      const res = await fetch(githubTarballUrl(dep)).catch((e) => {
        throw new Error(`couldn't reach GitHub through the playground's git proxy: ${e instanceof Error ? e.message : e}`);
      });
      if (!res.ok) throw new Error((await res.text()).trim() || `GitHub answered ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      // Kept as the commit's tarball, which the install fetches next.
      const root = tarballRoot(await gunzip(bytes));
      if (root) await cacheTarball(githubTarballUrl({ ...dep, ref: root.commit }), bytes);
      return bytes;
    },
    async git(dep, name) {
      const { commit, files } = await gitCheckout(dep.clone, dep.ref, name);
      const pkg = files.get("package.json");
      return { commit, manifest: pkg && (JSON.parse(new TextDecoder().decode(pkg)) as Manifest) };
    },
    gunzip,
  };
}

/** The newest version of `name` in `range`, unpacked into `dest`; its version, or undefined if none matches. */
async function installPackage(vfs: VFS, name: string, range: string, dest: string, semver: Semver): Promise<string | undefined> {
  const doc = (await fetchPackument(name, range)) as Packument;
  const version = Object.keys(doc.versions).filter((v) => semver.satisfies(v, range)).sort((a, b) => semver.order(b, a))[0];
  if (!version) return undefined;
  const url = doc.versions[version].dist!.tarball;
  for (const { name: file, data } of packageFiles(await gunzip(await fetchTarball(url)), url)) vfs.write(`${dest}/${file}`, data);
  return version;
}

/** Where Node's lookup from package folder `dir` finds package `name` (its own node_modules, then up), or null. */
function lookupPackage(vfs: VFS, name: string, dir: string): string | null {
  let d = dir;
  for (;;) {
    const base = norm(`${d}/node_modules/${name}`);
    if (vfs.files.has(`${base}/package.json`)) return base;
    if (!d || d === ".") return null;
    d = dirname(d);
    if (d === "node_modules" || d.endsWith("/node_modules")) d = dirname(d);
  }
}

/**
 * The dependencies of `root`, a package outside bun.lock (a binding installWasiBindings added), which bun.lock doesn't
 * place either, and theirs: each that Node's lookup doesn't find goes in `root`'s node_modules. Every folder under
 * `root` that one of them resolves to, installed now or before, goes into `keep`, so the prune leaves it.
 */
async function installUnlockedDeps(vfs: VFS, root: string, semver: Semver, log: Log, keep: Set<string>): Promise<number> {
  let installed = 0;
  const seen = new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const text = vfs.readText(`${dir}/package.json`);
    const deps = text ? (JSON.parse(text) as Manifest).dependencies ?? {} : {};
    for (const [name, range] of Object.entries(deps)) {
      // One the lookup finds stays, whatever its version: napi-rs bindings and @napi-rs/wasm-runtime share
      // @emnapi/core and @emnapi/runtime, which must be one set (a project's 1.x pair, rolldown's, works with a
      // binding that asks for 2.x; a 2.x runtime beside it doesn't).
      let found = lookupPackage(vfs, name, dir);
      if (!found) {
        const dest = `${root}/node_modules/${name}`;
        try {
          const got = await installPackage(vfs, name, range, dest, semver);
          if (!got) {
            log("error", `${dir.replace(/^node_modules\//, "")} needs ${name}@${range}, which has no matching version`);
            continue;
          }
          installed++;
          log("log", `+ ${name}@${got} (for the browser build)`);
          found = dest;
        } catch (e) {
          log("error", `couldn't install ${name}@${range} for ${dir.replace(/^node_modules\//, "")}: ${e instanceof Error ? e.message : e}`);
          continue;
        }
      }
      // Ones bun.lock places are kept and walked by the install itself.
      if (found.startsWith(`${root}/node_modules/`)) {
        keep.add(found);
        await visit(found);
      }
    }
  };
  await visit(root);
  return installed;
}

/**
 * The binding each installed package leaves unlisted (see `unlistedWasiBinding`), next to that package, and what it
 * depends on (installUnlockedDeps), whose folders go into `keep`. Not in bun.lock: native Bun doesn't install it, and
 * doesn't need it.
 */
async function installWasiBindings(vfs: VFS, lockText: string, semver: Semver, log: Log, keep: Set<string>): Promise<number> {
  let installed = 0;
  const lock = parseBunLock(lockText);
  await Promise.all(
    Object.entries(lock.packages).map(async ([key, entry]) => {
      const info = entry.find((e) => e && typeof e === "object" && !Array.isArray(e)) as Manifest | undefined;
      const wasi = unlistedWasiBinding(info?.optionalDependencies);
      if (!wasi) return;
      const [name, range] = wasi;
      const dest = installPath([...splitKey(key).slice(0, -1), name]);
      if (!vfs.files.has(`${dest}/package.json`)) {
        try {
          const version = await installPackage(vfs, name, range, dest, semver);
          if (!version) return;
          installed++;
          log("log", `+ ${name}@${version} (browser build)`);
        } catch {
          // A guessed name: the package may not publish one.
          return;
        }
      }
      installed += await installUnlockedDeps(vfs, dest, semver, log, keep);
    }),
  );
  return installed;
}

/** Where bun.lock's packages go, and the browser's binding next to each that has one (`installWasiBindings`). */
function installedPaths(lock: ReturnType<typeof parseBunLock>): Set<string> {
  const keep = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    const names = splitKey(key);
    keep.add(installPath(names));
    const info = entry.find((e) => e && typeof e === "object" && !Array.isArray(e)) as Manifest | undefined;
    const wasi = unlistedWasiBinding(info?.optionalDependencies);
    if (wasi) keep.add(installPath([...names.slice(0, -1), wasi[0]]));
  }
  return keep;
}

/**
 * bunfig.toml's `[install] minimumReleaseAge` (the project's, as Bun reads the working directory's). A value Bun
 * refuses fails the install as in Bun.
 */
async function releaseAge(vfs: VFS, log: Log): Promise<ReleaseAge | undefined> {
  const text = vfs.readText("bunfig.toml");
  if (!text?.includes("minimumReleaseAge")) return;
  await loadResolver(vfs);
  const config = parseData(text, "toml") as { install?: Record<string, unknown> } | null;
  const { age, errors, warnings } = releaseAgeOf(config?.install, Date.now());
  for (const w of warnings) log("warn", w);
  if (errors.length) throw new Error(`bunfig.toml: ${errors[0]}`);
  return age;
}

/**
 * What the console passes along: `ignoreScripts` (`--ignore-scripts`); `trusted`: the packages `bun pm trust` just
 * trusted, whose scripts run although they are installed already.
 */
export type InstallFlags = { ignoreScripts?: boolean; trusted?: string[] };
/**
 * `run`: how lifecycle scripts run (a worker each, runner.ts `exec`); without one (this browser can't run code) they are
 * skipped. `progress`: what the install is at, for the status (`45 of 210 packages`).
 */
export type InstallOptions = InstallFlags & { run?: ScriptRunner; progress?: (detail: string) => void };

/**
 * `bun install`. With a bun.lock that matches package.json, what it lists. Without one, or with one package.json has
 * moved past, resolves package.json as Bun does (a dependency keeps its locked version while its range fits), writes
 * the bun.lock Bun would (native `bun install` takes it as is), and installs from that. Then the lifecycle scripts
 * (lifecycle.ts) through `run`, unless `ignoreScripts`.
 */
export async function bunInstall(vfs: VFS, semver: Semver, log: Log, { run, ignoreScripts, trusted = [], progress }: InstallOptions = {}): Promise<number> {
  // The registries and credentials of the project's .npmrc, for every fetch below.
  const npmrc = parseNpmrc(vfs.readText(".npmrc"));
  for (const w of npmrc.warnings) log("error", w);
  setNpmrc(npmrc);
  const age = await releaseAge(vfs, log);
  let lock = vfs.readText("bun.lock");
  const text = vfs.readText("package.json");
  const pkg = text === undefined ? undefined : (JSON.parse(text) as Manifest);
  const old = lock === undefined ? undefined : parseBunLock(lock);
  const stale = old && pkg ? staleInLock(old, pkg, vfsWorkspaces(vfs, pkg)) : [];
  if (old && pkg && extensionsChanged(old.packages, old.packageExtensions, pkg, semver)) stale.push("packageExtensions");
  // Packages the lockfile no longer places are removed only once it holds every dependency.
  let complete = true;
  if (lock !== undefined && !stale.length) log("log", "Installing locked versions from bun.lock");
  else {
    if (!pkg) throw new Error("no package.json");
    log("log", stale.length ? `package.json changed ${stale.join(", ")}. Updating bun.lock` : "Resolving dependencies");
    const lockedRoot = old?.workspaces?.[""] as Record<string, Record<string, string> | undefined> | undefined;
    const lockedRanges = { ...lockedRoot?.devDependencies, ...lockedRoot?.optionalDependencies, ...lockedRoot?.dependencies };
    progress?.("resolving");
    const host = resolveHost(vfs, semver, (n) => progress?.(`resolving · ${n} package${n === 1 ? "" : "s"}`));
    const resolved = await resolveProject(pkg, host, old ? lockedPackages(old.packages, old.packageExtensions) : [], lockedRanges, { age });
    for (const w of resolved.warnings) log("warn", w);
    for (const p of resolved.problems) log("error", p);
    lock = writeBunLock(resolved);
    // A bun.lock without some of the dependencies would be wrong for native Bun too.
    complete = !resolved.problems.length;
    if (!complete) log("error", `couldn't ${old ? "update" : "save"} bun.lock, some dependencies didn't resolve`);
    else {
      installWriting = true;
      try {
        vfs.write("bun.lock", lock);
      } finally {
        installWriting = false;
      }
      log("log", "Saved bun.lock");
    }
  }
  const scripts = ignoreScripts ? undefined : run;
  // The root's preinstall comes first, as in Bun; one that fails stops the install.
  if (scripts && !(await runRootScripts(scripts, vfs, "before", log))) return 0;
  // A dependency's scripts run when it is installed, not again for one that already was.
  const placed = installedPaths(parseBunLock(lock));
  const before = new Set([...placed].filter((dir) => vfs.files.has(`${dir}/package.json`)));
  const n = await installFromBunLock(vfs, lock, log, (done, of) => progress?.(`${done} of ${of} packages`));
  const total = n + (await installWasiBindings(vfs, lock, semver, log, placed));
  if (complete) for (const dir of pruneNodeModules(vfs, placed)) log("log", `- ${dir.replace(/^node_modules\//, "").replaceAll("/node_modules/", "/")}`);
  if (scripts) {
    progress?.("lifecycle scripts");
    const { ok, blocked } = await runDependencyScripts(scripts, vfs, lock, new Set([...placed].filter((dir) => !before.has(dir) || trusted.includes(dir.split("node_modules/").pop()!))), log);
    if (ok) await runRootScripts(scripts, vfs, "after", log);
    if (blocked) log("log", blockedMessage(blocked));
  } else if (!ignoreScripts && scriptedPackages(vfs, lock).length) log("error", "lifecycle scripts skipped: this browser can't run code");
  if (pkg) for (const name of nativeOnly(vfs, pkg)) log("warn", `${name} ships native binaries only, which can't load in the browser: code that loads it fails here. Run in VM (real Bun in a Linux VM in this tab) or Local (Bun on this machine) runs it.`);
  return total;
}

/** Platform packages of native binaries: `@esbuild/darwin-arm64`, `lightningcss-linux-x64-gnu`, `@swc/core-win32-x64-msvc`. */
const PLATFORM_PACKAGE = /(?:^|[-/])(?:darwin|linux|win32|freebsd|openbsd|android|sunos|aix|netbsd)-/;
/** Packages the playground supplies itself (worker/hostPackages.ts), whatever node_modules has. */
const HOST_PROVIDED = new Set(["rolldown"]);

/**
 * The project's own dependencies (not theirs: Vite brings lightningcss, which loads only if configured) that can't run
 * in the browser: ones whose builds are per-platform native packages with no wasm32-wasi binding installed next to
 * them (esbuild), and ones that compile an addon with node-gyp (`gypfile`, binding.gyp).
 */
export function nativeOnly(vfs: VFS, pkg: Manifest): string[] {
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies });
  return names.filter((name) => {
    if (HOST_PROVIDED.has(name)) return false;
    const text = vfs.readText(`node_modules/${name}/package.json`);
    if (text === undefined) return false;
    let m: Manifest & { gypfile?: boolean };
    try {
      m = JSON.parse(text);
    } catch {
      return false;
    }
    if (m.gypfile || vfs.files.has(`node_modules/${name}/binding.gyp`)) return true;
    const optional = Object.keys(m.optionalDependencies ?? {});
    const platforms = optional.filter((n) => PLATFORM_PACKAGE.test(n));
    if (!platforms.length || optional.some((n) => /wasm/.test(n))) return false;
    const wasi = unlistedWasiBinding(m.optionalDependencies);
    return !(wasi && vfs.files.has(`node_modules/${wasi[0]}/package.json`));
  });
}
