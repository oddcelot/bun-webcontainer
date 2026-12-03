# Changelog

Notable changes per release of `@runbun/embed`. Each release is tagged `embed-v<version>` and has a GitHub Release
with its section. The element talks to the playground deployed at runbun.dev over the embed protocol (version 1),
which only grows, so any release works with the live playground.

## 0.10.1 — 2026-12-03

`runbun-embed check` follows two playground fixes: a program's `console.clear()` now clears the console, and Share
leaves out the home directory. The element is unchanged. Nothing needs action.

- **Fixed** — **`runbun-embed check` reads the console as a reader sees it.** After a `console.clear()`, `console` holds
  only what came after it, and a folder's `home/user` is left out as Share leaves it out.

## 0.10.0 — 2026-12-03

The package's CLI gets `check`, which runs a project in the playground and reports what a reader would see, for agents
and scripts that build reproductions. The element itself is unchanged. Nothing needs action; `check` needs Chrome, Edge
or Chromium and Node 22+ or Bun.

- **Added** — **`runbun-embed check` runs a project and prints what happened.** `npx @runbun/embed check ./repro` (or a
  runbun.dev link) runs it in the playground in headless Chrome and prints JSON: the install's result, the console
  lines, the exit code and the share link.

## 0.9.0 — 2026-11-19

`<bun-playground fast>` runs browser-only projects without an install, and the Run button can stay out of the way
until the reader points at the embed. runbun.dev's `embed.js` gets both with the next deploy. Nothing needs action.

- **Added** — **`<bun-playground fast>` runs browser-only projects without an install.** The embed loads their packages
  from esm.sh through an import map, so the preview shows up sooner.
- **Added** — **`--play-idle-opacity` shows the Run button only on hover or focus.** Set it to `0` to keep the button
  off the poster's code until the pointer is over the embed; touch screens always show it.
- **Fixed** — **The Run button no longer covers a scrollbar.** Over code too wide for the block, the button sat on the
  horizontal scrollbar under it.

## 0.8.0 — 2026-11-16

A host can tell an install's changes from the reader's, and an embed that can't start says so at once. runbun.dev's
`embed.js` has both already. Nothing needs action; a host that re-checks the reader's code on every `change` with
`by: "reader"` stops checking twice on load without any change on its side.

- **Added** — **`change` tells an install's bun.lock apart.** `by` is `"install"` when `bun install` writes bun.lock, so
  a host that checks the reader's code on each change no longer checks again after the install a project runs on load.
- **Fixed** — **A playground that fails to start says so sooner.** When the embed's page loads but its code fails, the
  poster offers "Try again" right away instead of reloading the playground three times and waiting a minute.

## 0.7.0 — 2026-11-16

One row over the code: Run, expand, the status pill and the ⋯ menu move into the editor's tab bar, and an embed can
frame its panes and set the room around them, to sit on a page that styles it. `height="auto"` now fits once and a
handle sizes the embed by hand. runbun.dev's `embed.js` has all of it already. Nothing needs action, but an embed with
`height="auto"` no longer grows with its content after it loads; drag or double-click the handle to fit it again.

- **Added** — **Framed panes.** `vars` takes `--pane-border`, a line around each pane; with `--canvas: transparent`
  the editor and the preview are separate boxes on your page.
- **Added** — **Set the room around the panes.** `--gutter` (default 4px) is the space between the panes and the
  embed's edge; `0px` puts them flush inline, for a page that frames the embed itself. The large view keeps 4px.
- **Changed** — **One row over the code.** Run/Stop, the expand button, the status pill and the ⋯ menu sit in the
  editor's tab bar instead of a bar above it. Embeds with `features="-tabs"` and `mode="result"` keep the bar.
- **Changed** — **Steady heights, and a handle to change them.** With `height="auto"`, the embed fits its content once
  and no longer jumps as you switch tabs; drag the handle under it (or focus it and use the arrow keys) to make it
  taller or shorter, and double-click it to fit again. `features="-resize"` hides the handle; style it with
  `::part(resize)`.
- **Changed** — **The large view keeps its own bar.** Expanded, the controls sit in a bar over a solid background,
  even when `--canvas` is transparent. Inline, the last control's corner follows the pane's radius.
- **Fixed** — **Posters no longer scroll when their content grows.** With `height="auto"`, the box keeps fitting the
  poster when fonts load or page styles change its size before Run.

## 0.6.0 — 2026-11-15

A quieter frame: an embed can drop its Run button, and with it the whole bar, for pages that only show code. Reset
no longer throws away a reader's edits without asking. runbun.dev's `embed.js` has all of it already. Nothing needs
action to upgrade.

- **Added** — **Embeds without a Run button.** The new `run` feature is the bar's Run/Stop button, on in every mode;
  `features="-run"` hides it, and when that leaves only the ⋯ menu the bar goes and the menu moves to the end of the
  editor's tab bar.
- **Changed** — **Reset asks before discarding edits.** The ⋯ menu's Reset asks for confirmation when the reader has
  changed the project; untouched, it resets at once.
- **Changed** — **The Files button sits with the tabs.** In frames too narrow for the file tree, the button that opens
  it is at the start of the editor's tab bar, so an embed without Run has no bar at any width.

## 0.5.0 — 2026-11-15

Projects describe themselves in runbun.json: `pack` reads a project's card from it, and an embed changes layout in
place. runbun.dev's `embed.js` has both already. Nothing needs action to upgrade; `example.json` still works.

- **Added** — **`pack` reads cards from runbun.json.** A project folder can name and describe itself in its
  runbun.json instead of an example.json, which `pack` still reads.
- **Changed** — **Changing `layout` no longer reloads the embed.** The preview moves beside or under the editor in
  place, and `setLayout()` does the same from script.

## 0.4.0 — 2026-11-13

Embeds for teaching: a page can give an embed files of its own that the reader never sees, such as the tests a lesson
checks their code with, learn who changed a file, and get test results per file. A host can also bring its own example
library, and turn on Git. runbun.dev's `embed.js` has all of it already. Nothing needs action to upgrade.

- **Added** — **Embeds take files the page owns: `data-generated`.** Checks a `test()` runs stay out of the reader's
  tree and tabs, aren't saved with `persist`, and are written fresh on every load, so a saved project can't keep an old
  check.
- **Added** — **`test()` says which test files failed, and always settles.** The reply and the `test` event carry
  `results`, failed tests per file. A `test()` sent while a run, test or install is under way waits its turn instead
  of leaving Run busy, and Stop, a test hanging past 30 s or `process.exit` in a test end the run as failed instead of
  hanging or passing.
- **Added** — **`change` events say who changed the file.** `by` is "reader", "program" or "host", so a host can grade
  only the reader's edits, and a write that leaves a file as it was no longer sends one.
- **Added** — **`removeFile(path)` deletes a file from the host.** Its tab closes; a missing file rejects.
- **Added** — **Your own example library in an embed.** Point `library` at a JSON file of your projects (or put it
  inline) and readers get a gallery of just those, switching in place; `npx @runbun/embed pack` builds the file from a
  folder of examples.
- **Added** — **`git` feature.** `features="git"` (on in `full`) turns on the playground's Git panel and the `git`
  command; readers can switch it on from the ⋯ menu (1 MB on first use).

## 0.3.0 — 2026-11-05

Embeds take preset requests to try against their server. runbun.dev's `embed.js` has it already. Nothing needs action to
upgrade.

- **Added** — **List requests for an embed's preview.** `requests="GET /; POST /form {…}"` on `<bun-playground>` opens a
  preview tab per request, the first sent when the server starts and the others when opened.

## 0.2.0 — 2026-11-04

More control over how an embed looks and loads: a stacked layout, parts and a state to style and animate the poster's
switch to the playground, generated files kept out of the tabs, and tabs that close only in `full` mode. runbun.dev's
`embed.js` has all of it already. Nothing needs action to upgrade; an inline example that relied on closable tabs can
turn them back on with `features="close"`.

- **Added** — **Put the preview under the editor.** `layout="stack"` stacks the editor, preview and console in rows
  instead of columns; with `height="auto"` the editor fits its code.
- **Added** — **Animate the switch from poster to playground.** `::part(poster)`, `::part(frame)` and `::part(box)` with
  `bun-playground:state(live)` let a page crossfade the poster into the running embed and ease the height, where the
  poster used to disappear in one step.
- **Added** — **Style the Run button and the spinner from your page.** `bun-playground::part(play)` and
  `::part(spinner)` reach them, for styles the `--play-*` variables can't express.
- **Added** — **Hide generated files from the tabs.** An inline `<script type="text/plain" data-file="package.json"
  data-hidden>` is part of the project but doesn't open in the editor, so an example shows only its own code.
- **Added** — **Tabs close only where it makes sense.** The new `close` feature is on in `full` mode and off elsewhere,
  so an inline example keeps its tabs; `features="close"` or `-close` changes that.
- **Fixed** — **The page stays put under an expanded embed.** Scrolling over the modal's backdrop, or past the end of
  the embed, no longer scrolls the page behind it.

## 0.1.1 — 2026-11-03

A fix for short code blocks: their poster now fits the code, so the Run button sits on the block. runbun.dev's
`embed.js` has it already. Nothing needs action to upgrade.

- **Fixed** — **The Run button stays on a short block.** A one- or two-line block's poster no longer gets a strip of
  empty space below it, with the Run button sitting outside the code.

## 0.1.0 — 2026-11-03

The first release on npm of the `<bun-playground>` element that runbun.dev serves as `embed.js`, with the types of its
API and of the postMessage protocol.

- **Added** — **`<bun-playground>` from npm.** `import "@runbun/embed"` registers `<bun-playground>` and
  `<bun-playground-defaults>`, framing runbun.dev; `define({ src })` from `@runbun/embed/element` frames another
  playground, such as a local dev server. `@runbun/embed/protocol` has the message types for talking to the iframe
  directly.
