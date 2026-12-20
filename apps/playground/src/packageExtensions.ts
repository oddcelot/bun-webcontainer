/**
 * package.json's `packageExtensions`, as Bun 1.4.4+ reads it (bun/src/install/lockfile/package_extensions.rs): rules
 * keyed `name` or `name@range` that add `dependencies`, `optionalDependencies` and `peerDependencies` to the registry
 * packages they match, or make a peer optional (`peerDependenciesMeta`). bun.lock lists what each rule added to a
 * package (`"packageExtensions": { "name@version": { "dependencies": [...] } }`), so an install can take it out again
 * when the rule changes.
 */
import type { Semver } from "./semver";

type Group = "dependencies" | "devDependencies" | "optionalDependencies" | "peerDependencies";
/** The part of a dependency row this module reads and writes (lockfileWrite.ts's `Dep`). */
export type Row = { name: string; range: string; group: Group; optionalPeer: boolean };

type Edge = { name: string; range: string; peer: boolean; optional: boolean };
type Rule = { name: string; range: string; edges: Edge[] };
export type Extensions = { rules: Rule[]; warnings: string[] };
/** What the rules changed in one package: bun.lock's record (`dependencies` holds optional ones too). */
export type Applied = { dependencies: string[]; peerDependencies: string[]; optionalPeers: string[] };

const KINDS = ["dependencies", "peerDependencies", "optionalPeers"] as const;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** `name` and `name@range` (`npm:^1` is the range `^1`); null for one Bun ignores (`name@`, `@scope`, ``). */
function selector(key: string): { name: string; range: string } | null {
  const at = key.indexOf("@", 1);
  const name = at < 0 ? key : key.slice(0, at);
  let range = at < 0 ? "" : key.slice(at + 1);
  if (!name || /^@[^/]*$/.test(name)) return null;
  if (range.startsWith("npm:") && !/^npm:(?:@[^/]+\/)?[a-z]/i.test(range)) range = range.slice(4);
  if (!range && at >= 0) return null;
  return { name, range };
}

/** A registry range or tag, a git repository or a tarball URL: not a path, which would be read against the package. */
const supported = (spec: string) => !!spec.trim() && !/^\s*(?:file:|link:|workspace:|catalog:|portal:|patch:|\.{0,2}\/|~\/)/.test(spec) && !/^[^:]*\.t(?:ar\.)?gz$/.test(spec.trim());

function parseRule(key: string, value: unknown): Rule | string {
  const sel = selector(key);
  if (!sel) return 'expected "name" or "name@range"';
  if (!isObject(value)) return "expected an object";
  const edges: Edge[] = [];
  for (const group of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
    const rows = value[group];
    if (rows === undefined) continue;
    if (!isObject(rows)) return "expected a map of specifiers";
    for (const [name, spec] of Object.entries(rows)) {
      if (typeof spec !== "string") return "expected a map of specifiers";
      if (!name || !supported(spec)) return "expected a version, a tag, a git repository or a tarball URL for every dependency";
      const edge = { name, range: spec, peer: group === "peerDependencies", optional: group === "optionalDependencies" };
      // As in a manifest, `optionalDependencies` overrides `dependencies`.
      const i = edges.findIndex((e) => e.name === name && e.peer === edge.peer);
      if (i >= 0) edges[i] = edge;
      else edges.push(edge);
    }
  }
  const meta = value.peerDependenciesMeta;
  if (isObject(meta)) {
    for (const [name, m] of Object.entries(meta)) {
      if (!isObject(m) || m.optional !== true) continue;
      const peer = edges.find((e) => e.name === name && e.peer);
      if (peer) peer.optional = true;
      else edges.push({ name, range: "*", peer: true, optional: true });
    }
  }
  return { ...sel, edges };
}

/** The root package.json's rules, and Bun's warning for each it ignores. */
export function extensionsOf(root: { packageExtensions?: unknown }): Extensions {
  const value = root.packageExtensions;
  if (value === undefined) return { rules: [], warnings: [] };
  if (!isObject(value)) return { rules: [], warnings: ['"packageExtensions" expects an object'] };
  const rules: Rule[] = [], warnings: string[] = [];
  for (const [key, v] of Object.entries(value)) {
    const rule = parseRule(key, v);
    if (typeof rule === "string") warnings.push(`Ignored ${JSON.stringify(key)} in "packageExtensions": ${rule}`);
    else rules.push(rule);
  }
  return { rules, warnings };
}

/** An empty range matches every version, and a range matches prereleases too (like yarn). */
function matches(rule: Rule, version: string, semver: Semver): boolean {
  if (!rule.range) return true;
  try {
    return semver.satisfies(version, rule.range) || (version.includes("-") && semver.satisfies(version.replace(/[-+].*$/, ""), rule.range));
  } catch {
    return false;
  }
}

/**
 * The rows of registry package `name@version` with the rules applied, and what they changed (undefined: nothing). The
 * package's own row for a name wins; a rule can only make its peer optional. Added rows go after the package's own.
 */
export function extendRows<R extends Row>(ext: Extensions, name: string, version: string, rows: R[], semver: Semver): { rows: R[]; applied?: Applied } {
  // Like in Yarn, the first rule for a name (and peer or not) wins, but any of them can make a peer optional.
  const wanted: (Edge & { found?: boolean })[] = [];
  for (const rule of ext.rules) {
    if (rule.name !== name || !matches(rule, version, semver)) continue;
    for (const edge of rule.edges) {
      const first = wanted.find((w) => w.name === edge.name && w.peer === edge.peer);
      if (!first) wanted.push({ ...edge });
      else if (edge.peer && edge.optional) first.optional = true;
    }
  }
  if (!wanted.length) return { rows };
  const applied: Applied = { dependencies: [], peerDependencies: [], optionalPeers: [] };
  const out = rows.map((row) => {
    const peer = row.group === "peerDependencies";
    const w = wanted.find((w) => w.name === row.name && w.peer === peer);
    if (!w) return row;
    w.found = true;
    if (peer && w.optional && !row.optionalPeer) {
      applied.optionalPeers.push(row.name);
      return { ...row, optionalPeer: true };
    }
    return row;
  });
  for (const w of wanted) {
    // One row for a name.
    if (w.found || out.some((r) => r.name === w.name)) continue;
    const group: Group = w.peer ? "peerDependencies" : w.optional ? "optionalDependencies" : "dependencies";
    out.push({ name: w.name, range: w.range, group, optionalPeer: w.peer && w.optional } as R);
    (w.peer ? applied.peerDependencies : applied.dependencies).push(w.name);
  }
  return KINDS.some((k) => applied[k].length) ? { rows: out, applied } : { rows };
}

/** A package's rows as bun.lock has them, without what `applied` (its record there) says the rules added. */
export function withoutApplied<R extends Row>(rows: R[], applied: Partial<Applied> | undefined): R[] {
  if (!applied) return rows;
  return rows
    .filter((r) => !(r.group === "peerDependencies" ? applied.peerDependencies : applied.dependencies)?.includes(r.name))
    .map((r) => (r.optionalPeer && applied.optionalPeers?.includes(r.name) ? { ...r, optionalPeer: false } : r));
}

/** bun.lock's `packageExtensions` lines (`"label": { ... },`) for the packages that are in the tree, sorted. */
export function extensionLines(applied: Map<string, Applied>, labels: Iterable<string>): string[] {
  const q = (s: string) => JSON.stringify(s);
  const lines = new Set<string>();
  for (const label of labels) {
    const a = applied.get(label);
    if (!a) continue;
    const parts = KINDS.filter((k) => a[k].length).map((k) => `${q(k)}: [${[...a[k]].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).map(q).join(", ")}]`);
    if (parts.length) lines.add(`${q(label)}: { ${parts.join(", ")} },`);
  }
  return [...lines].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
