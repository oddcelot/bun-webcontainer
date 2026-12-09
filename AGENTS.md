# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:1105d646 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


## Build & Test

```bash
git submodule update --init               # apps/playground/examples: the gallery's projects (oddcelot/runbun-examples)
proto install                              # tools pinned in .prototools: moon, bun, node 26 (wasm64 tests need >= 24)
moon run :test                             # build + test every wasm crate (cached; sets up bun/ if missing)
moon run <crate>:build|test                # one crate; config in .moon/ and <crate>/moon.yml
moon run playground:build docs:build       # playground after the wasm crates' builds; docs:check, playground:typecheck
moon run docs:dev                          # docs dev server + playground:dev (like scripts/dev.ts)
moon run root:typecheck-scripts root:typos docs:links  # scripts/ + hook types (tsrs), spelling, the built docs' internal links (typos, lychee: Brewfile)
moon run root:secrets                                  # betterleaks over the git history, as CI does on every push (Brewfile)
moon run astro-demo:check-static                       # a static <Code> page stays HTML + CSS (examples/astro-demo; dev: astro-demo:dev)
moon run connect:test                                  # the local runner end to end (sandbox-exec on macOS; bwrap on Linux)
moon run playground:fmt-examples                       # the gallery's projects (examples/ submodule, demo included) are `bun fmt`-clean
moon run playground:check-examples                     # each of them installs and runs in the playground (headless Chrome)
moon run playground:check-examples-split playground:check-examples-preview  # the same on a content origin, and from a production build
moon run playground:check-release-archive              # the self-hosting archive (hosting/README.md): unpacked, configured by node, run
moon run playground:vm-image playground:check-vm       # "Real Bun in a VM" (beta, src/vmBun.ts): its guest images (unkernel/), then projects on it (headless Chrome)
moon run playground:test-lockfile                      # the bun.lock an install writes = native bun install's (needs npm)
moon run playground:test-sqlite                         # bun:sqlite (SQLite's wasm build) vs native Bun: errors, safeIntegers, as(), deserialize (headless Chrome)
moon run playground:test-processes                     # child processes (Bun.spawn, child_process, Bun.$) vs native Bun (headless Chrome)
moon run playground:test-worker-card               # a shared project's share card: the Worker draws it in wrangler's local runtime (scripts/worker-card.ts)
moon run playground:test-vm                        # node:vm (contexts over a `with` scope) vs native Bun (headless Chrome)
moon run playground:test-bun-apis                  # Bun.FileSystemRouter, Bun.plugin, Bun.stdout.writer() vs native Bun (headless Chrome)
moon run playground:test-node-test-run             # node:test run() and bun test as a child process vs native Bun (headless Chrome)
moon run playground:test-solid-start               # Solid start mode: server rendering, a server function, @solidjs/start-devtools (headless Chrome)
scripts/setup-bun.ts                       # recreate bun/ (pinned commit + patches/bun/ via git am); bun/ is not tracked
scripts/export-bun-patches.ts              # after committing in bun/ on wasm-experiment
scripts/bun-upgrade.ts --check             # newer Bun release? do patches/bun/ still apply? (changes nothing)
scripts/bun-upgrade.ts --check main        # the same against upstream main, ahead of the next release
scripts/bun-upgrade.ts [tag]               # rebase bun/ onto a release (default: latest); on conflict resolve, then --finish
scripts/w64.ts <crate>...                  # wasm64 compile check of bun crates
scripts/vendor-astro-solid.ts --check      # withastro/astro#17891 merged? @astrojs/solid-js v8 on npm? ([sha]: re-vendor)
# The wrapper crates (crates/) are one Cargo workspace (root Cargo.toml, Cargo.lock, rust-toolchain.toml, target/;
# not bun/ or crates/tsrs-ls-wasm). Build one crate per cargo run: built together, features unify (sys-host `imports` into transpile-wasm).
W="-Zbuild-std=std,panic_abort --target wasm64-unknown-unknown --release"
(cd crates/semver-wasm && cargo build $W && node test.ts && node diff.ts)
(cd crates/compress-wasm && cargo build $W && node test.ts)    # zstd + brotli (pure Rust) round-tripped with native Bun (node >= 24)
(cd crates/transpile-wasm && cargo build $W && node test.ts)   # diff vs `bun build --no-bundle` on corpus/
(cd crates/sys-wasm && cargo build $W && node test.ts)         # bun_sys over the VFS (node >= 24; bun lacks Memory64)
(cd crates/resolve-wasm && cargo build $W && node test.ts)     # bun_resolver over the VFS vs bun (node >= 24); the playground resolves with it
(cd crates/tsrs-ls-wasm && cargo build --release --target wasm32-wasip1 && node test.ts)  # TS7 language service (tsrs); own Rust pin
(cd crates/fmt-wasm && cargo build $W && node test.ts)         # `bun fmt` (bun_format) vs native bun fmt on the repo's files (node >= 24)
moon run git-wasm:test playground:test-git                       # `git` (gix, wasm32-wasip1, own nightly pin) vs native git; then over the VFS's WASI host
moon run crypto-wasm:test playground:test-crypto                # node:crypto's ciphers/keys/signatures (RustCrypto, wasm64): the shim vs native Bun and node; then in headless Chrome, jsonwebtoken too
moon run shell-wasm:test playground:test-shell                   # Bun's shell parser (wasm64) vs Bun's parse.test.ts; then src/shell vs bun/test/js/bun/shell
(cd crates/shim-test && cargo +$(bun ../../scripts/bun-pins.ts TOOLCHAIN) test)  # pin from scripts/bun-pins.ts
bun install                                # root bun workspace (playground, docs, packages/*): one bun.lock, isolated
                                           # node_modules per package; shared versions in package.json's catalog
(cd apps/playground && bunx tsrs --noEmit && bun run dev)      # verify in Chrome (Memory64)
(cd apps/docs && bun run check && bun run build)               # docs site; `bun run deploy` publishes docs.runbun.dev
moon run playground:deploy                               # runbun.dev: build, the three example checks, then wrangler deploy
moon run playground:deploy-canary docs:deploy-canary      # canary.runbun.dev + docs-canary.runbun.dev (noindex)
scripts/dev.ts                                           # playground (:5173) + docs (:4321) dev servers; docs embeds need both
(cd apps/playground && bun run swatches)                       # after changing theme families: packages/ui/themes.json (also the swatches), code-themes/
(cd apps/playground && bun run landing-art)                    # after changing the landing page's kitchen props: src/landing/art/*.png
# Cross-links: DOCS_URL / PLAYGROUND_URL (both builds read them; default localhost in dev, runbun.dev in builds)
```

Use `cargo +$(bun scripts/bun-pins.ts TOOLCHAIN)` (the nightly pinned in `scripts/bun-pins.ts`) inside `bun/` (don't let its rust-toolchain.toml
auto-install 11 targets). Follow Bun releases, not main: upgrade with `scripts/bun-upgrade.ts`, which also updates
the pins, the wrapper crates' toolchains and the playground's reported version.

## Architecture Overview

See README.md and HANDOFF.md. In short: Bun's JSC-independent Rust crates compile to wasm64; the
playground runs user code in the browser engine with JS shims for `Bun.*`, a VFS, a service worker
(`/__vfs/` modules, `/__preview/` Bun.serve), and Bun's wasm transpiler.

Layout: `apps/` (playground, docs), `examples/` (`astro-demo`: a minimal site on `@runbun/astro`'s defaults), `crates/` (the Rust wrapper crates, one Cargo workspace), `packages/`
(`@runbun/astro`, `@runbun/embed` and `@runbun/connect` (the local runner, see its NOTES.md) on npm; private `@runbun/ui` (tokens, and Solid 2 components in `solid/`, each importing its CSS from `css/` in the `runbun-ui` layer; shipped as source; see its README) and `@runbun/vfs`; `astro-solid` and `astro-solid-renderer`: vendored `@astrojs/solid-js` v8 and its renderer for Solid 2, see the former's README), `patches/` (`bun/`, `npm/`, `bun-codegen/`).

## Git Workflow

These rules override the conservative Beads profile for commits (not for pushes).

- Never work on `main`. Before the first edit, branch off an up-to-date `main`:
  `git switch -c <type>/<slug>` (`feat/`, `fix/`, `probe/`, `docs/`, `chore/`; e.g. `feat/deploy-base`).
  One branch per bead or topic; reuse the current branch if it already matches the task.
- Commit atomically as you go: one logical change per commit, each building and passing its tests
  on its own. Don't mix refactors, formatting, or unrelated fixes into a feature commit; split with
  `git add -p` if needed.
- Subject `area: what` in imperative mood (`playground: serve from any base path`), ≤72 chars; body
  explains why when it isn't obvious.
- Don't push, merge into `main`, rebase shared branches, or force-push without asking.

## Commits and the changelog

The subject says where the code changed; the changelog says what a user gets. Every non-merge commit carries one
`Changelog:` trailer next to `Co-Authored-By` (the commit-msg hook, `scripts/check-changelog-trailer.ts`, refuses one
without it). It names the kind of change and the part it changes, and a commit users should hear about folds its
entry under it on lines indented two spaces:

```
Changelog: Fixed playground  # kind: Added | Changed | Fixed | Removed
  **Shared links open the file you shared.** A link made from a second
  tab opened the entry file instead.
Changelog: skip              # tests, tooling, refactors, docs plumbing, CI
```

The entry is one bullet from the user's side: a bold outcome, then the symptom that is gone or the thing now
possible. `/changelog entry` drafts it from the staged diff.

| Part         | What it covers                                                     | Changelog, heading          |
| ------------ | ------------------------------------------------------------------ | --------------------------- |
| `playground` | the playground UI, sharing, the embed page, previews               | CHANGELOG.md, Playground    |
| `runtime`    | `Bun.*`, `bun:*`, `node:*` in the browser, the VFS, `Bun.serve`    | CHANGELOG.md, Runtime       |
| `toolchain`  | `bun install`, transpiler, resolver, bundler, `bun fmt`            | CHANGELOG.md, Toolchain     |
| `editor`     | the TypeScript language service: completions, hovers, diagnostics  | CHANGELOG.md, Editor        |
| `docs`       | docs.runbun.dev                                                    | CHANGELOG.md, Docs          |
| `astro`      | `@runbun/astro` (`packages/astro`)                                 | packages/astro/CHANGELOG.md |
| `connect`    | `@runbun/connect` (`packages/connect`): the local runner         | packages/connect/CHANGELOG.md |
| `embed`      | `@runbun/embed` (`packages/embed`): `<bun-playground>`, the protocol | packages/embed/CHANGELOG.md |

Four release lines, each a hand-written changelog drafted by git-cliff (Brewfile) from the trailers:

- **runbun** (every part but the packages'): version in the root `package.json`, `CHANGELOG.md`, `v<version>` tags;
  `moon run root:changelog` drafts the next section (`cliff.toml`). Pushing the tag runs
  `.github/workflows/release.yml`, which checks the tag and the section and creates the GitHub Release. Then attach
  the self-hosting archive, built locally (CI can't build the wasm crates): `moon run playground:check-release-archive`,
  then `gh release upload v<version> apps/playground/dist-release/runbun-playground-<version>.tar.gz`
  (`apps/playground/hosting/README.md`). Deploying runbun.dev and docs.runbun.dev stays a separate step.
- **@runbun/astro**, **@runbun/connect** and **@runbun/embed**: `packages/<name>/package.json`, `packages/<name>/CHANGELOG.md`,
  `<name>-v<version>` tags; `moon run <name>:changelog` (`packages/<name>/cliff.toml`). Pushing the tag runs
  `.github/workflows/publish-<name>.yml`, which publishes to npm over trusted publishing and creates the GitHub
  Release. Don't `npm publish` by hand.

The element in `packages/embed` is also what runbun.dev serves as `/embed.js` (`apps/playground/embed-element/`), so
a change to it ships with the next deploy as well as the next `@runbun/embed` release. An element from npm can be
older or newer than the deployed `/embed`: the protocol (`packages/embed/src/protocol.ts`) only grows.

`/changelog release v0.2.0` (or `astro-v0.2.0`, `embed-v0.2.0`) writes the section and bumps the version; the release
commit is `release: runbun 0.2.0` (or `release: @runbun/embed 0.2.0`) with `Changelog: skip`, tagged on `main` after
the merge.
Section headings read `## 0.2.0 — 2026-11-03` (em dash); `scripts/release-notes.ts` finds them by it.

## Conventions & Patterns

- Changes to Bun: commit them in `bun/` on the `wasm-experiment` branch (one logical change per
  commit, subject `crate: what`), then run `scripts/export-bun-patches.ts` and commit `patches/bun/`.
  The pre-commit hook (`scripts/check-bun-patches.ts`) blocks commits while `bun/src` is dirty or
  unexported. Every change is cfg-gated (`target_family = "wasm"`), marked `// wasm-experiment`,
  and leaves native builds unchanged.
- Don't touch `*_jsc` crates.
- The gallery's starters and examples live in [oddcelot/runbun-examples](https://github.com/oddcelot/runbun-examples)
  (a submodule at `apps/playground/examples`; each folder's `example.json` is its card). Change them there, in a pull
  request; its CI runs them with native Bun. To ship a new version here: `git -C apps/playground/examples pull`,
  `moon run playground:check-examples playground:fmt-examples`, then commit the moved submodule (`playground: …`).
  Test-only projects stay in `apps/playground/fixtures/`.
- C/C++ symbol stand-ins belong in the wrapper crates (`crates/wasm-stubs`), not in bun.
- Stop the playground dev server by port (`kill $(lsof -tiTCP:5173 -sTCP:LISTEN)`), never `pkill vite`.
- Keep the docs site in step with the code. When a change adds, removes or changes what users can
  do (a `Bun.*`/`bun:*`/`node:*` API, toolchain or install behavior, a playground feature, browser
  support), update the matching page in `apps/docs/src/content/docs/` (`compatibility/bun.md`, `node.md`,
  `toolchain.md`, `browsers.md`, `frameworks.md`, `guides/features.md`) in the same commit, using
  the status labels from `compatibility/index.md`. Don't deploy the docs without asking.
- Write CSS with native nesting: one block per root class, its states (`&:hover`, `&[data-selected]`), parts
  (`.value`, `> span`) and variants (`&.primary`) inside it, one declaration per line. Don't repeat the root in flat
  one-line rules (`.tabs .tab:hover { … }`). Every supported browser has nesting (Chrome 120, Firefox 117, Safari 17.2),
  so it ships as written. Keep each selector's specificity when converting (nesting `.b` in `.a` is `.a .b`).
  `packages/ui/css/` is all nested; in the apps' CSS, nest what you add or rework.

## Shell Tools

`brew bundle` (Brewfile) installs these; prefer them over sed/python one-offs:

- `sd` for find-and-replace (`sd -F 'old/path' 'new/path' $(git grep -l 'old/path')`). Don't use `sed -i`/`sed -E`:
  macOS's BSD sed differs from GNU (`-i ''`, no `\1` in `-E` patterns). In Claude Code a hook
  (`.claude/hooks/prefer-sd.ts`) refuses in-place `sed`/`perl` edits; read-only `sed` still runs.
- `ast-grep` for structural search/rewrite in Rust/TS/TSX, e.g.
  `ast-grep run -l ts -p 'import { $$$ } from "@runbun/vfs"' apps/` (add `-r '<rewrite>' -U` to apply).
- `rg` always gets an explicit path (`rg -n foo .`): without one and with stdin not a terminal, it waits on stdin.
- `wasm-tools` for the built `.wasm`: `wasm-tools print X.wasm | rg '^\s*\((import|export)'` lists its ABI (check it
  is unchanged after a refactor); `wasm-tools validate --features all`. `twiggy top -n 20 X.wasm` shows what's big.
- `cargo machete` lists unused dependencies of the wrapper crates. Verify before removing one: a crate can be linked
  only for its `#[no_mangle]` symbols (`use bun_sys_host as _;`).
- `hyperfine -N` to time commands; give `rg` a path there too.

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var
