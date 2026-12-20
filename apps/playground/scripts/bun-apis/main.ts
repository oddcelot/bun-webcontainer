// Bun APIs the playground implements in JS, as one project both native Bun and the playground run (scripts/bun-apis.ts
// compares what they print): Bun.FileSystemRouter, Bun.stdout/stderr.writer(), runtime plugins (Bun.plugin), and
// bunfig.toml's preload (preload.ts registers the plugin that serves this import).
import greeting from "preloaded:greeting";
import { plugins } from "./plugins.ts";
import { router } from "./router.ts";
import { stdout } from "./stdout.ts";
import { using } from "./using.ts";
import { small15 } from "./small15.ts";

const log = (line: string) => console.log(line);
console.log("__start__");
log(`preload: ${(globalThis as { preloaded?: string }).preloaded} ${greeting}`);
log(`entry: ${(globalThis as { entryVia?: string }).entryVia} main=${import.meta.main} ${import.meta.path.slice(import.meta.path.lastIndexOf("/") + 1)} ${Bun.main === import.meta.path}`);
await router(log);
await stdout(log);
await plugins(log);
await using(log);
await small15(log);
console.log("__end__");
