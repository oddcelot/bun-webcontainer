#!/usr/bin/env node
// runbun-embed <command>: `pack` builds an example library (pack.mjs), `check` runs a project in the playground in
// headless Chrome and prints what happened (check.mjs).
const command = process.argv[2];
if (command === "pack") await import("./pack.mjs");
else if (command === "check") await import("./check.mjs");
else {
  console.error(`usage: runbun-embed pack <dir> [--out <file>] [--open <id>]
       runbun-embed check <dir | link> [options]

Run a command with --help for its options.`);
  process.exit(command === undefined || command === "--help" || command === "-h" ? 0 : 2);
}
