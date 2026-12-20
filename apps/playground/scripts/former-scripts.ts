// `bun check`, `bun lint`, `bun fmt` and `bun compile` run the package.json script of that name where there is one, as
// in Bun: whether the console runs the script or the command (src/scripts.ts asksTheCommand) against native Bun, and
// what a spawned `bun <command>` runs (src/worker/processes.ts launchOf).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asksTheCommand, ownCommandArgs } from "../src/scripts";
import { launchOf } from "../src/worker/processes";
import { nativeEnv } from "./native-env";

const COMMANDS = ["check", "lint", "fmt", "compile"];
const ARGS: string[][] = [[], ["src"], ["--no-script"], ["--help"], ["-h"], ["--no-script=false"], ["--", "--no-script"], ["--doctor"], ["--explain", "eqeqeq"], ["--aot"], ["--library"], ["--fix"], ["-v"]];

const dir = mkdtempSync(join(tmpdir(), "former-scripts-"));
let failed = 0;
try {
  const scripts = Object.fromEntries(COMMANDS.map((c) => [c, "echo SCRIPT-RAN"]));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts }));
  writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
  for (const command of COMMANDS) {
    for (const args of ARGS) {
      // Not a run that would wait or write: compile without --library builds; fmt/lint with --doctor and --fix only
      // read or touch a.ts, which is fine in the temp dir.
      const r = Bun.spawnSync(["bun", command, ...args], { cwd: dir, env: nativeEnv(), stdout: "pipe", stderr: "pipe" });
      const native = r.stdout.toString().includes("SCRIPT-RAN") ? "script" : "command";
      const here = asksTheCommand(command, args) ? "command" : "script";
      if (native !== here) failed++;
      console.log(`${native === here ? "same" : "DIFF"}  bun ${[command, ...args].join(" ")}: ${here}${native === here ? "" : ` (native: ${native})`}`);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// The script that is just the command runs the command, with its arguments and the ones after.
const own: [string, string, string[] | undefined][] = [
  ["bun lint", "lint", []],
  ["bun lint src --fix", "lint", ["src", "--fix"]],
  ["  bun fmt . ", "fmt", ["."]],
  ["bun lint && echo done", "lint", undefined],
  ["eslint .", "lint", undefined],
  ["bun linter", "lint", undefined],
];
for (const [script, command, want] of own) {
  const got = ownCommandArgs(script, command);
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (!same) failed++;
  console.log(`${same ? "same" : "DIFF"}  ownCommandArgs(${JSON.stringify(script)}): ${JSON.stringify(got)}`);
}

// A spawned `bun <command>`: the project's script, else (and in that script itself) a clear refusal, never "Module not
// found".
const files: Record<string, string> = { "package.json": JSON.stringify({ scripts: { lint: "bun lint src", fmt: "prettier .", check: "tsc && bun check" } }) };
const has = (p: string) => p in files, read = (p: string) => files[p];
const SPAWNED: [string[], string][] = [
  [["bun", "lint"], `{"error":"bun lint can't run from a spawned process here"}`],
  [["bun", "compile"], `{"error":"bun compile can't run from a spawned process here"}`],
  [["bun", "fmt"], `{"script":"prettier .","args":[]}`],
  [["bun", "fmt", "--no-script"], `{"error":"bun fmt can't run from a spawned process here"}`],
  [["bun", "fmt", "--", "--no-script"], `{"script":"prettier . -- --no-script","args":[]}`],
  [["bun", "check"], `{"error":"bun check can't run from a spawned process here"}`],
];
for (const [argv, want] of SPAWNED) {
  const got = JSON.stringify(launchOf(argv, "/", has, read));
  if (got !== want) failed++;
  console.log(`${got === want ? "same" : "DIFF"}  spawned ${argv.join(" ")}: ${got}`);
}
console.log(failed ? `${failed} differ` : "former scripts: all as in Bun");
process.exit(failed ? 1 : 0);
