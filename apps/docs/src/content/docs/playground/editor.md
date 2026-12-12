---
title: Editor and files
description: "The playground's editor and file tree: tabs, auto-save, formatting, TypeScript completions, the Changes diff, the status bar, opening folders and zips, and keyboard shortcuts."
sidebar:
  order: 1
---

The editor is where you write the project's files, with a file tree, tabs and a status bar. It type checks TypeScript as you type and saves to your browser.

- <details>
  <summary><strong>Syntax-highlighted editor</strong> with themes and light/dark mode, and CSS and HTML highlighted inside <code>css</code> and <code>html</code> tagged templates.</summary>

  CSS in a `css` tagged template and HTML in an `html` one (Lit, styled-components) are highlighted as CSS and HTML, and the CSS gets hovers, completions and warnings (an unknown property, an empty rule) as in a stylesheet.

  [ReactiveScript](https://github.com/solidjs/reactivescript) files (`.rx`) are highlighted as TSX (the highlighter has no ReactiveScript lexer, so `component` and `source` blocks get no colors of their own). With type hints on they also get its compiler's errors (a write to an equation, an unhandled failure), TypeScript's type errors, hovers and go to definition, through the same projection to TSX its language server uses; there are no completions in them yet. **Format** works on them too, though `bun fmt` has no parser for the language: the module goes to it disguised as TSX and comes back only if the compiler finds it the same program (same errors, same projection, same comments and styles), else it stays as it is with a line in the console. It keeps the language's style (no semicolons, bare arrow parameters) and opens up one-line handlers and blocks; format on save leaves `.rx` files alone. ReactiveScript support is a language pack: a [self-hosted](/guides/self-hosting/) playground can leave it out with the hosting file's `languages`, and its `.rx` files are then plain files.

  Each file keeps its undo history while the page is open: switching tabs and back, or renaming the file, doesn't lose it. A file changed outside the editor (by your program, or in an opened folder by another editor) starts a fresh history.

  </details>
- <details>
  <summary><strong>File tree</strong> with search and a "New file" button; right-click a file or folder to <strong>rename</strong> or <strong>delete</strong> it, or press <kbd>F2</kbd> or <kbd>Delete</kbd>.</summary>

  Right-click a file or folder (or use its ⋯ button) for its menu:

  - **Rename** and **Delete**; on a folder also **New file here** and **New folder here**.
  - **Duplicate** makes a copy beside a file (`util copy.ts`), open and ready to be named.
  - **Copy path** copies its path in the project.
  - **Make read-only** keeps the editor from changing a file, or everything in a folder. **Hide from the file tree** takes a file or folder out of the tree, the tabs and Go to a file; it stays in the project and still runs. Both are the project's own settings: they are written to its [`runbun.json`](/guides/project-config/) (`readonly`, `hiddenInTree`), so they go with the project when you share it. The same entry undoes each.
  - Where a project hides files, a button under the tree says how many and shows them (marked with a ring) or hides them again. That choice is yours, kept in this browser for every project; **Show hidden files** in Settings is the same switch.
  - The home directory (`home/user`, what `os.homedir()` returns) is hidden that way in every project, once a program has written to it: tools keep their settings and caches there. It's saved with the project in this browser but left out of Share, zips and folders on disk.

  - <kbd>F2</kbd> renames the focused row in place.
  - <kbd>Delete</kbd> (or <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Backspace</kbd>) deletes it after asking.
  - Open tabs follow a rename and close when their file is deleted; with Watch on, either restarts the program.

  **Drag files or folders** from your desktop onto the playground to add them to the project: dropped on a folder in the tree they go into it, anywhere else to the top of the project (the tree shows where). A file with the same path is replaced; `node_modules` and `.git` are skipped. A single dropped file opens in a tab.

  For ten seconds after, **Undo** under the tree (or <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd> in the tree) brings a deleted file or folder back, tabs included, moves a renamed one back, or takes dropped files out again (and puts back the ones they replaced). In an opened folder, all of these reach the folder on disk.

  </details>
- Tabs for open files: close with the × button, <kbd>Delete</kbd>, or <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>W</kbd>
- **Previews** for images and Markdown. An image (PNG, JPEG, GIF, WebP, AVIF, SVG, ICO, BMP) opens as a picture, with its size. A Markdown file opens rendered the way GitHub renders it, by Bun's own Markdown parser: tables, task lists, strikethrough, bare links, heading anchors, alerts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`) and HTML (no scripts), with the project's images in it. SVG and Markdown files have a **Code** button over the corner to edit them, and **Preview** to go back.
- <details>
  <summary><strong>Auto-save</strong> saves your edits a moment after you stop typing (on by default).</summary>

  Switch it off with the save icon next to Run (in an embed, the tab bar's Auto-save switch) to save with <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd> instead.

  Unsaved tabs show a dot, and Run, Install, `bun test` and Share save everything first. The setting applies to every project and every open playground tab.

  </details>
- **Format** (top right of the code while the pointer is over it, or <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd>) formats the open file with `bun fmt`, as one undoable edit (see [Toolchain](/compatibility/toolchain/#formatter-bun-fmt))
- <details>
  <summary><strong>Type errors and completions</strong> for TypeScript files, plus hovers, go to definition (<kbd>F12</kbd>) and parameter hints, from TypeScript 7's checker.</summary>

  Type errors in TypeScript files, a name's type and documentation when the pointer rests on it, and **completions** as you type, come from TypeScript 7's checker (see [Toolchain](/compatibility/toolchain/#type-checking)).

  **Completions**

  - The list opens after `.`, in import paths, and at the first letter of a name; <kbd>↑</kbd>/<kbd>↓</kbd> pick, <kbd>Enter</kbd> or <kbd>Tab</kbd> insert, <kbd>Esc</kbd> closes it.
  - The selected entry's type and docs show under the list.
  - Names exported by the project's other files, installed packages and Bun's and Node's built-in modules (`bun:sqlite`, `node:fs`) are offered too, with the module they come from, and inserting one adds its import.

  **Go to definition**

  <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+click a name (or press <kbd>F12</kbd>) to **go to its definition**, in another file too, or in TypeScript's and Bun's own types (`lib.es5.d.ts`, `bun-types`), which open read-only in a tab with a lock.

  **Parameter hints**

  Typing `(` or `,` in a call shows its **parameter hints** above the line, with the current parameter underlined; <kbd>↑</kbd>/<kbd>↓</kbd> step through overloads and <kbd>Esc</kbd> hides them.

  </details>
- <details>
  <summary><strong>Changes</strong> opens a diff of each file that differs from the project's source, or from the last Git commit once there is one.</summary>

  Once the project has a Git commit, this compares with the last commit instead (see [Git](/playground/git/)).

  - The counter in the status bar shows how many files differ from the project's source (the demo, the example, the shared link, the GitHub repo, or the folder or zip as opened).
  - It opens the Git view (in an embed with Git off, the tab itself), whose **Show all changes** (or, without a repository, **Compare with the project's source**) opens a **Changes** tab with a diff of each one: modified, added and deleted files, updated as you save.
  - **Open** in a file's header edits it.
  - After a reload the comparison still goes back to the source, not to the restored copy; for a GitHub repo the files are fetched again when the tab first opens.
  - `node_modules` and `.git` aren't compared, and binary files are listed without a diff.

  </details>
- Resizable panes
- **Run status** (installing, running, exited) shows as a pill in the status bar, beside the server's port. While something takes a while, it says how far along it is: opening a project (a GitHub repo's files, a clone's download), an install (`Installing · 45 of 210 packages`), starting the [VM](/guides/vm-bun/) (loading and booting the kernel, starting Bun, how much it has downloaded). An embed shows it as a toast over the panes, or in its bar with the [`status`](/reference/embed-api/) option.
- <details>
  <summary><strong>Status bar</strong> along the bottom: pane buttons, what the program is doing and its port, the open file's errors and cursor, format on save, install state and save state. [Zen mode](#zen-mode), the default, keeps only the pane buttons, a dot for what the program is doing (with its text while something is in progress), and Feedback, About and Privacy as icons.</summary>

  **Panes and the program**

  - Buttons show or hide the file tree, the preview, the console and the [debugger](/playground/running-code/#debugger) (with both of those hidden, the editor takes their room).
  - What the program is doing and the port it serves (`:3000`; click to show the preview when it's hidden; with several, `:3000 +1` opens a list of them that picks the one the preview shows).

  **The open file**

  Its error and warning counts (click to go to the next one), the cursor's line and column, and its language (for TypeScript, with the version the type checker follows).

  **Saving and installing**

  - **Format on save** (the wand): saving with <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd> runs `bun fmt` on the file first; saves as you type don't, and a file `bun fmt` can't format saves as it is.
  - Whether the dependencies are installed (how many; **Not installed** installs them; **bun.lock out of date** means `package.json` changed since the lockfile was written, and an install here follows the lockfile, so delete it to install from `package.json`).
  - Whether your edits are saved (to this browser, or to the folder you opened; **Not saved** when another tab has the project open, which saves it instead).
  - On a narrow window the port, format on save, the install state and the save state are left out.

  **Links**

  - The Bun version links to [Bun compatibility](/compatibility/bun/).
  - **Feedback** opens a form that sends a message to us, optionally with an email address to answer, the Bun release and browser, and the open project as a short link (see [Privacy](/privacy/#feedback)).

  </details>
- <details>
  <summary><strong>Open folder</strong> or <strong>Open zip file</strong> loads a project from your computer, skipping <code>node_modules</code> and <code>.git</code>.</summary>

  A zip whose files all sit in one folder, like GitHub's downloads, opens that folder. In Chrome, edits to an opened folder are saved back to it, and changes made to it in another editor show up in the playground.

  </details>
- <details>
  <summary><strong>In Chrome and Edge, an opened folder stays linked:</strong> edits, new files and deletions are saved to it on disk.</summary>

  `node_modules` stays in the browser and the folder's own `node_modules` and `.git` aren't touched. A reload opens it again if the browser still allows access; otherwise pick **Reopen <folder>** in the project gallery, which asks once more. Other browsers open a copy.

  </details>

Large files open and scroll quickly: the editor renders only the lines in view.

## Panels

The file tree, the editor, the preview and the console are panels that tile the window, and the arrangement is yours:

- **Resize:** drag the border between two panels, or the spot where borders meet to move them together. A double click resets a border.
- **Move:** hold <kbd>Alt</kbd> and drag a panel by the grip that appears in its corner. Dropped on a side of another panel it splits that one, on its middle the two trade places, and on an edge of the window it takes the whole edge.
- **Show and hide:** the buttons in the status bar, or the shortcuts below. A hidden panel comes back where it was.
- **Start from an arrangement:** **Settings**, **Panels** shows a few as small pictures (columns, the console below, the console under the editor, the preview on the left, editor and preview only, editor and console only, stacked). Picking one replaces yours.
- **By keyboard:** press <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>K</kbd>, then one key. A hint lists them while it waits.

| Key after <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>K</kbd> | Does |
|---|---|
| <kbd>H</kbd> <kbd>J</kbd> <kbd>K</kbd> <kbd>L</kbd>, or an arrow | Focus the panel on the left, below, above, on the right |
| <kbd>Shift</kbd> with one of those | Move the focused panel that way |
| <kbd>S</kbd> | Turn the panel's split: side by side becomes one over the other |
| <kbd>F</kbd> | Maximize the panel, or restore it |
| <kbd>V</kbd> | Float the panel over the others, or tile it again |
| <kbd>C</kbd> | Hide the panel |
| <kbd>G</kbd>, <kbd>R</kbd> | Grow, shrink the panel |
| <kbd>Esc</kbd> | Leave without doing anything |

The layout is kept in this browser. In a window narrower than 700px the panels stack one over the other and the file tree starts hidden; that layout is kept on its own, and the wide one returns when the window widens. A project's [`runbun.json`](/guides/project-config/) can show or hide panels and set their sizes for as long as it is open. **Tiling: reset the layout** in the command palette brings the first arrangement back.

## Settings

The gear in the header opens **Settings**, a full-window page with its sections in a sidebar. The **Playground** sections hold your own settings, kept in this browser for every project: **Editor** ([zen mode](#zen-mode), auto-save, format on save, whether the project's `runbun.json` shows in the file tree and the tabs; hidden, it still applies; and whether files a project hides show), **Running** (restart on save, the [fast path](/playground/fast-path/)) and **Panels** (the [panels' arrangement](#panels)). The **Project** sections edit the open project's [`runbun.json`](/guides/project-config/) as a form: **Entry & env**, **Files**, **Layout**, **Preview** and **Gallery card**. **Open runbun.json** opens the file itself.

### Zen mode

Zen mode is on by default. It keeps the header and the status bar to what you use while you work: the logo, the project, Run, and Local Bun, Share, Storage, Settings and the theme as icons above; the pane buttons, a dot for what the program is doing (its text in the tooltip; an error, and whatever is in progress, keep it) and **Feedback**, **About** and **Privacy** as icons below. It leaves out:

- the auto-save, restart-on-save and fast-path toggles, and the Debug button (they stay in Settings; the status bar's bug shows the debugger);
- **Docs**, GitHub and the keyboard button (the command palette has **Open the documentation** and **Keyboard shortcuts**), Run's menu (the palette has **Install dependencies**), and the visit's name next to the logo;
- the rest of the status bar: the port, the open file's problems, cursor and language, format on save and the Bun version. Problems still show in the editor.
- the install and save state, except when they need you: dependencies missing or `bun.lock` out of date, or edits not being saved.

Turn it off in **Settings → Editor**, or with **Zen mode** in the command palette (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>).

## Keyboard shortcuts

| Shortcut | Does |
|---|---|
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>P</kbd> | Go to a file: type part of its name or path (`quickOpen`; not in embeds) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>, <kbd>F1</kbd> | Show all commands, with their keys (`commandPalette`; in Go to a file, type <kbd>&gt;</kbd>; not in embeds) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Enter</kbd> | Run |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> | Send the preview's request, from anywhere |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>.</kbd> | Stop the server |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd> | Save the file |
| <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> | Format the file with `bun fmt` (`format`) |
| <kbd>F12</kbd> | Go to the definition of the name at the cursor (`goToDefinition`) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>I</kbd> | Show the type and docs of the name at the cursor (`showHover`); any key closes it |
| <kbd>Ctrl</kbd>+<kbd>Space</kbd> | Show completions at the cursor (`suggest`; <kbd>Ctrl</kbd> on macOS too) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>Space</kbd> | Show the parameters of the call at the cursor (`signatureHelp`) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>W</kbd>, <kbd>Delete</kbd> | Close the focused tab |
| <kbd>F2</kbd> | Rename the focused file or folder in the file tree |
| <kbd>Delete</kbd>, <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Backspace</kbd> | Delete the focused file or folder in the file tree (asks first) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Z</kbd> (in the file tree) | Undo the last rename, delete or drop |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>B</kbd> | Show or hide the file tree |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | Show the Git view in place of the file tree (again: back to the files) |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>J</kbd> | Show or hide the console |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Alt</kbd>+<kbd>B</kbd> | Show or hide the preview |
| <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>K</kbd>, then a key | Move, resize and focus [the panels](#panels) (`tileKeys`; each command can have a chord of its own) |
| <kbd>Esc</kbd> | Leave the expanded preview |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> | Bring [the devtools](/playground/preview/#devtools) forward, in projects with Solid's, Vue's or Nuxt's (`showDevtools`; not in embeds) |
| <kbd>F8</kbd>, <kbd>F10</kbd>, <kbd>F11</kbd>, <kbd>Shift</kbd>+<kbd>F11</kbd> | While the [debugger](/playground/running-code/#debugger) is paused: resume, step over, step into, step out |

They work in the preview page too, and in an embed, where showing or hiding a pane works only for the panes its author didn't turn off (`features="-console"`).

<details>
<summary>Change a shortcut: the keyboard button, <strong>Edit as JSON</strong> and the chord syntax</summary>

**Recording a new key**

- Open **Keyboard shortcuts** from the command palette (or the keyboard button in the header, with [zen mode](#zen-mode) off), click the pencil next to a command and press the new keys (<kbd>Esc</kbd> cancels, **Remove** unbinds it).
- Changed commands are marked **custom** with a button to reset them, a key bound to two commands is flagged on both, and **Save** keeps the changes.
- Keys the browser keeps for itself (<kbd>Cmd</kbd>+<kbd>W</kbd>, <kbd>Ctrl</kbd>+<kbd>T</kbd>) can't be recorded.

**Edit as JSON**

Under **Edit as JSON** the same overrides can be written by hand: a command name to a chord, a list of chords, or `null` to turn it off, e.g. `{ "run": ["Mod+Enter", "Alt+R"], "togglePreview": null }`. `Mod` is <kbd>Cmd</kbd> on macOS and <kbd>Ctrl</kbd> elsewhere; the other modifiers are `Ctrl`, `Alt`, `Shift` and `Meta`, and the space bar is `Space`.

**Where they are kept**

Overrides are kept in this browser for every project, and open playground tabs pick up changes right away.

</details>
