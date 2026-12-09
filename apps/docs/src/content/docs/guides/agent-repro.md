---
title: Reproduce a bug with an agent
description: Let a coding agent write a minimal reproduction and hand you a runbun.dev link to post in an issue.
head:
  # The browser tab and search result title; the page heading stays `title`.
  - tag: title
    content: "Reproduce a Bun bug with a coding agent and a share link | Run Bun"
sidebar:
  order: 7
---

A playground link carries the whole project in its URL, so a reproduction is one link: whoever opens it gets the same files, installs the same packages and sees the same output. A coding agent (Claude Code, Codex, Cursor and the like) can write that link for you. It doesn't need an account or an upload, because the files never leave the URL.

## Ask your agent

Paste something like this, with the bug filled in:

```text
Make a minimal reproduction of this bug as a runbun.dev link:
<what happens, and what you expected>

Read https://runbun.dev/llms.txt first: it explains the link format.
Keep it to the fewest files that still show the bug. Log what you
expected next to what you got. Give me the link and the files.
```

The agent writes the files, packs them into a link and gives it back. Open it and press Run: the playground installs the dependencies, runs the entry file, and the console shows the output. If it shows the bug, post the link.

## Let the agent check it

An agent can run the reproduction in the playground before you see it, with one command (it needs Chrome, Edge or Chromium on the machine, and Node 22+ or Bun):

```sh
bunx @runbun/embed check ./repro
```

It packs the folder as the playground's Share does, runs it in headless Chrome and prints JSON:

```json
{
  "ok": true,
  "install": { "ok": true, "console": ["[bun install]", "Resolving dependencies", "Saved bun.lock", "[bun install] 47 packages installed"] },
  "status": "Exited with code 1",
  "state": "error",
  "exitCode": 1,
  "console": ["stories that depend on src/with-query.css", "  expected: [\"withquery--default\"]", "  got:      []  <-- BUG"],
  "link": "https://runbun.dev/#code=…"
}
```

- `console` holds the run's lines; stderr and warnings start with `error: ` and `warn: `. A failed import names the specifier and the file that imports it.
- `exitCode` is the program's (`null` while a server still runs; `state` is then `running`). The command itself exits 0 once it has a result, and 2 if it couldn't check (`ok: false`, `error`).
- `link` is the share link of what ran. A link works as input too: `check "https://runbun.dev/#code=…"`, or `?repo=` and `?example=` links.
- `leftOut` lists files the link can't carry: binary ones, and ones that usually hold secrets (`.env`, `.npmrc`, keys).
- Options: `--entry <file>`, `--no-install`, `--timeout <s>` (120), `--settle <s>` (how long a running server stays quiet before it counts as up, 3), `--origin <url>` (another playground, such as a local dev server).

Add to the prompt:

```text
Check it with `bunx @runbun/embed check <folder>` and read the JSON. If the
console doesn't show the bug, change the files and check again. Give me the
"link" from the last check.
```

### With a browser tool

An agent that drives a browser (such as [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)) can open the link instead. A project from a link waits for Run (`#run`), which installs first. The console is a terminal, so read the page's machine-readable copy rather than its text:

- `<html data-run-state="idle | busy | running | error" data-run-status="Exited with code 1" data-exit-code="1">`: the status bar's state and text, and the last run's exit code (absent while one runs).
- A `runbun:status` event on `window` for each change, with `{ state, text, exitCode }` as its `detail`.
- `#console-lines` (hidden): one `<div data-level="log | error | warn | sys">` per console line, without colors. Lines starting `[run]` and `[exited with code N]` are the playground's own.

Use Chrome, Edge or Firefox; Safari can open the link but not run it (see [Browsers](/compatibility/browsers/)). A project with `Bun.serve` also shows its response in the preview.

## What runs in the playground

The playground runs your code in the browser, so a reproduction that works with Bun on your machine can fail there for reasons that have nothing to do with the bug. Before you hand over a link:

- **Child processes:** use the async `child_process` calls (`execFile`, `spawn`) or `Bun.spawn`. Synchronous ones (`execSync`, `spawnSync`) need a cross-origin isolated page and fail on others.
- **What a child can run:** `bun`, `node`, a `package.json` script, or an installed package's bin by its name (`execFile("storybook", […])`). Not `git` or other programs.
- **Native dependencies:** packages that ship only native binaries (esbuild, better-sqlite3) can't load. `bun install` warns about the project's own; a napi-rs package with a `-wasm32-wasi` binding works.
- **APIs:** check the [compatibility pages](/compatibility/). An API marked Partial, Stub or Missing behaves differently than in Bun.
- **When it can't run here,** the reader can choose **Local** in the header's **Run in** switch to run the same link with Bun on their machine ([Local Bun](/guides/local-bun/)). Say so next to the link.

## The link format

For agents and scripts that build links themselves:

```
https://runbun.dev/#code=<base64url(deflate-raw(JSON))>
```

The JSON is `{ "v": 1, "files": { "<path>": "<text>" } }`, with paths relative to the project root (`index.ts`, `src/db.ts`, `package.json`). In Bun or Node:

```ts
import { deflateRawSync } from "node:zlib";

const files = {
  "index.ts": `console.log(Bun.version);\n`,
};
const hash = deflateRawSync(JSON.stringify({ v: 1, files })).toString("base64url");
console.log(`https://runbun.dev/#code=${hash}`);
```

- **Entry file:** Run starts `package.json`'s `module` or `main`, or the file its `dev` or `start` script runs with `bun`, else the first of `index.ts`, `index.tsx`, `index.js` and `src/index.ts`.
- **Dependencies:** list them in `package.json` (dev ones too); Run installs them from npm first. Leave out `bun.lock` unless the bug depends on exact versions.
- **Text files only.** Binary files can't travel in a link. Leave out secrets: a link is as public as wherever you post it.
- **Length:** some chat apps cut links off past about 32 KB. GitHub issues take longer ones. A project that big is rarely minimal; otherwise put it in a public GitHub repo and link `https://runbun.dev/?repo=<owner>/<repo>` instead.
- **Agent browser tools** often refuse URLs longer than about 2 KB, which most `#code=` links are. Check with `bunx @runbun/embed check <folder or link>` instead, which takes any length. Or open a short page on the same origin (`https://runbun.dev/robots.txt`) and set `location.href` to the link from a script. Share's short link (`/s/<id>`) stores the project on runbun.dev: ask the user before making one.

Before blaming Bun, check the [compatibility pages](/compatibility/): the playground runs your code in the browser's JavaScript engine, so an API marked Partial, Stub or Missing there behaves differently than in Bun itself.
