/**
 * bunfig.toml's `[install] minimumReleaseAge` (seconds, or `"3d"`-style) and `minimumReleaseAgeExcludes`: versions
 * published less than that long ago aren't installed. Ported from bun/src/install/npm.rs (`find_best_version_with_filter`,
 * `search_version_list`, `find_by_dist_tag_with_filter`): a range takes its newest version old enough, stepping further
 * back (up to 7 days past the gate) past a burst of releases until one stood for the gate's length (at most 7 days); a
 * listed version is taken whatever its age; a listed name turns the gate off for the package. Needs the full packuments
 * (`time`), which the install then fetches instead of the abbreviated ones.
 */
import type { Semver } from "./semver";

export type ReleaseAge = {
  /** The gate in milliseconds. */
  ms: number;
  /** `[name, version]`, a version only for that one; `[name, undefined]` for every version. */
  excludes: [string, string | undefined][];
  /** When the install started (Bun's start time). */
  now: number;
};

type Version = { deprecated?: string };
type Packument = { "dist-tags"?: Record<string, string>; versions: Record<string, Version>; time?: Record<string, string> };

const SECONDS: Record<string, number> = { s: 1, sec: 1, secs: 1, second: 1, seconds: 1, m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400, w: 604800, week: 604800, weeks: 604800 };

/** `bun_core::fmt::parse_seconds`: `"3600"`, `"3d"`, `"1.5 hours"`. */
function parseSeconds(s: string): number | undefined {
  let n = /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(s) ? Number(s) : undefined;
  if (n === undefined) {
    const m = s.match(/^([\d.]*)\s*(.*)$/)!;
    const unit = SECONDS[m[2]];
    if (unit === undefined || !/^(\d+\.?\d*|\.\d+)$/.test(m[1])) return;
    n = Number(m[1]) * unit;
  }
  return n >= 0 && Number.isFinite(n) ? n : undefined;
}

/**
 * The gate from bunfig.toml's parsed `[install]` table, or undefined without one (or with 0). `errors`: Bun's for a
 * value it refuses; `warnings`: for an exclusion it drops.
 */
export function releaseAgeOf(install: Record<string, unknown> | undefined, now: number): { age?: ReleaseAge; errors: string[]; warnings: string[] } {
  const errors: string[] = [], warnings: string[] = [];
  const v = install?.minimumReleaseAge;
  if (v === undefined) return { errors, warnings };
  let seconds: number | undefined;
  if (typeof v === "number") {
    if (v >= 0 && Number.isFinite(v)) seconds = v;
    else errors.push("Expected positive number of seconds for minimumReleaseAge");
  } else if (typeof v === "string" && (seconds = parseSeconds(v)) !== undefined) {
    /* a duration */
  } else errors.push("Expected number of seconds for minimumReleaseAge");
  const excludes: ReleaseAge["excludes"] = [];
  const list = install?.minimumReleaseAgeExcludes;
  if (list !== undefined && !Array.isArray(list)) errors.push("Expected array for minimumReleaseAgeExcludes");
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== "string") {
      errors.push("expected string");
      continue;
    }
    // pnpm's grammar: `name` or `name@1.2.3 || 1.2.4`.
    const at = entry.indexOf("@", entry.startsWith("@") ? 1 : 0);
    if (at < 0) {
      excludes.push([entry, undefined]);
      continue;
    }
    const name = entry.slice(0, at);
    const versions = entry.slice(at + 1).split("||").map((s) => s.trim());
    if (versions.some((s) => !/^v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(s))) {
      warnings.push(`ignoring minimumReleaseAgeExcludes entry ${JSON.stringify(entry)}: expected a package name or exact versions, e.g. "${name}@1.2.3" or "${name}@1.2.3 || 1.2.4"`);
      continue;
    }
    for (const s of versions) excludes.push([name, s.replace(/^v/, "").replace(/\+.*$/, "")]);
  }
  if (errors.length || !seconds) return { errors, warnings };
  return { age: { ms: seconds * 1000, excludes, now }, errors, warnings };
}

/** Whether the gate applies to package `name` at all (a listed name turns it off). */
export const ageApplies = (age: ReleaseAge | undefined, name: string): age is ReleaseAge => !!age && !age.excludes.some(([n, v]) => n === name && v === undefined);

export type AgedPick = { version: string } | { error: "too-recent" | "all-too-recent" } | undefined;

const SEVEN_DAYS = 7 * 24 * 3600 * 1000;

/**
 * The version Bun picks for `range` (a semver range, `*`, an exact version, or a dist-tag: `tag`) under the gate;
 * undefined when nothing matches at all.
 */
export function pickAged(name: string, doc: Packument, range: string, tag: string | undefined, semver: Semver, age: ReleaseAge): AgedPick {
  const published = (v: string) => {
    const t = doc.time?.[v];
    return t ? Date.parse(t) : 0;
  };
  const tooRecent = (v: string) => published(v) > age.now - age.ms;
  const listed = (v: string) => age.excludes.some(([n, ev]) => n === name && ev === v);
  const blocked = (v: string) => tooRecent(v) && !listed(v);
  const deprecated = (v: string) => !!doc.versions[v]?.deprecated;
  const window = Math.min(age.ms, SEVEN_DAYS);
  const all = Object.keys(doc.versions);
  const desc = (list: string[]) => list.sort((a, b) => semver.order(b, a));
  const releases = desc(all.filter((v) => !v.includes("-")));
  const prereleases = desc(all.filter((v) => v.includes("-")));
  const tags = doc["dist-tags"] ?? {};

  if (tag !== undefined) {
    const dv = tags[tag];
    if (!dv || !(dv in doc.versions)) return undefined;
    if (!blocked(dv)) return { version: dv };
    const pre = dv.includes("-");
    const preId = (v: string) => v.replace(/^[^-]*-/, "").split(".")[0];
    let best: string | undefined, dep: string | undefined, prev = dv;
    for (const v of pre ? prereleases : releases) {
      if (semver.order(v, dv) > 0) continue;
      if (pre && preId(v) !== preId(dv)) continue;
      if (deprecated(v)) {
        if (!blocked(v)) dep ??= v;
        continue;
      }
      if (listed(v)) {
        best = v;
        break;
      }
      if (tooRecent(v)) {
        prev = v;
        continue;
      }
      if (published(v) < age.now - (age.ms + SEVEN_DAYS)) return { version: best ?? v };
      if (published(prev) - published(v) >= window) return { version: v };
      best ??= v;
      prev = v;
    }
    const found = best ?? dep;
    return found ? { version: found } : { error: "all-too-recent" };
  }

  const exact = /^=?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]*)?$/.exec(range.trim());
  if (exact) {
    const v = exact[1];
    if (!(v in doc.versions)) return undefined;
    return blocked(v) ? { error: "too-recent" } : { version: v };
  }
  const any = range === "*" || range === "";
  const fits = (v: string) => any || semver.satisfies(v, range);
  const pre = !any && /\d-/.test(range);
  let newestFiltered: string | undefined;
  const latest = tags.latest;
  if (latest && latest in doc.versions && fits(latest)) {
    if (blocked(latest)) newestFiltered = latest;
    if (!newestFiltered && !deprecated(latest) && !pre) return { version: latest };
  }
  let dep: string | undefined;
  for (const list of pre ? [releases, prereleases] : [releases]) {
    let best: string | undefined, prev: string | undefined;
    for (const v of list) {
      if (!fits(v)) continue;
      if (deprecated(v)) {
        if (blocked(v)) newestFiltered ??= v;
        else dep ??= v;
        continue;
      }
      if (listed(v)) {
        best = v;
        break;
      }
      if (tooRecent(v)) {
        newestFiltered ??= v;
        prev = v;
      } else if (prev !== undefined) {
        if (published(v) < age.now - (age.ms + SEVEN_DAYS)) {
          best ??= v;
          break;
        }
        if (published(prev) - published(v) >= window) {
          best = v;
          break;
        }
        best ??= v;
        prev = v;
      } else return { version: v };
    }
    if (best) return { version: best };
  }
  if (dep) return { version: dep };
  return newestFiltered ? { error: "all-too-recent" } : undefined;
}
