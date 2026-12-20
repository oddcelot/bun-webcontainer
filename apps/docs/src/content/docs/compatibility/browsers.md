---
title: Browsers
description: "Running Bun in the browser needs WebAssembly Memory64: Chrome and Edge 133+ and Firefox 134+ run code, as does Safari Technology Preview; Safari and iOS are edit-only. What each browser feature is used for."
head:
  # The browser tab and search result title; the page heading stays `title`.
  - tag: title
    content: "Browser support: running Bun in Chrome, Firefox and Safari | Run Bun"
sidebar:
  order: 1
---

| Browser | Status | Tested |
|---|---|---|
| Chrome / Edge 133+ | ✅ Works | Chrome 156 |
| Firefox 134+ | ✅ Works | Firefox 157 |
| Safari (macOS) | 🟡 Edit only: no WebAssembly Memory64 yet. Runs code with [Real Bun in a VM](/guides/vm-bun/) (beta) | Safari 27.2 |
| Safari Technology Preview | ✅ Works: it has Memory64 | Safari Technology Preview (WebKit 27.0) |
| Any browser on iOS / iPadOS | 🟡 Edit only: all use Safari's engine | |
| Chrome / Firefox on Android | ❔ Untested | |

"Edit only" means you get the editor, examples and sharing, but can't run code. Safari Technology Preview already has Memory64 and runs code (the Elysia example installs and starts), so Safari should work once Memory64 ships there.

Safari 27 runs code today with [Real Bun in a VM](/guides/vm-bun/) (beta): switch it on in Settings, or open the playground with `?vm`. The real Bun then runs in a Linux VM in the tab, which needs WebAssembly JSPI rather than Memory64. Checked in Safari 27.2 with the Elysia, Hono, Vite, Bun.serve and SQLite examples and their previews.

On a Mac, Safari can also run code through [local Bun](/guides/local-bun/): `bunx @runbun/connect --open` serves the playground and runs projects with the Bun installed on your machine. Checked in Safari 27.2 with the Elysia example and its preview.

## What the browser needs

Without these, the playground opens in edit-only mode, with a banner naming what's missing. Run, Install and the preview request bar are disabled.

| Feature | Why | Chrome | Firefox | Safari |
|---|---|---|---|---|
| WebAssembly Memory64 | Bun's crates are compiled to wasm64. | ✅ | ✅ | ❌ (Technology Preview: ✅) |
| Secure context (HTTPS) | Required by service workers. | ✅ | ✅ | ✅ |
| Service workers | Serve your modules (`/__vfs/`) and the preview (`/__preview/`), and keep the playground's own files (the wasm too) so a repeat visit downloads only what changed and the playground opens offline. Private windows may disable them. | ✅ | ✅ | ✅ |
| Module workers | Your code runs in a module Web Worker. | ✅ | ✅ | ✅ |

## Optional features

The playground uses these when the browser has them and works without them.

| Feature | Used for | Without it | Chrome | Firefox | Safari |
|---|---|---|---|---|---|
| Origin Private File System | Saves your projects. | Nothing is kept across reloads. | ✅ | ✅ | ✅ |
| File System Access (`showDirectoryPicker`) | Saves edits back to a folder opened from disk. | Opening a folder loads a copy. | ✅ | ❌ | ❌ |
| `FileSystemObserver` | Edits made to an opened folder in another editor show up in the playground. | Reopen the folder to see them. | ✅ | ❌ | ❌ |
| Storage Buckets | Keeps saved projects in their own bucket, which the browser evicts and persists apart from other site data. | Projects share the site's default storage, and the playground trims its caches to keep them small. | ✅ | ❌ | ❌ |
| `navigator.storage.persist()` | Asks the browser not to evict saved projects. | Saved projects can be cleared when disk space runs low. | ✅ | ✅ | ✅ |
| Web Locks | Only one tab saves a project at a time. | Two tabs with the same project overwrite each other's saves. | ✅ | ✅ | ✅ |
| Cross-origin isolation (`COEP: credentialless`) | The site sends `COOP: same-origin` and `COEP: credentialless`. A program can then wait in place: the [debugger](/playground/running-code/#debugger) pauses it this way. | Safari ignores `credentialless` and isn't isolated; the playground still runs, without the Debug button. | ✅ | ✅ | ❌ |

## JavaScript features

Your code runs in the browser's JavaScript engine, not in Bun's JavaScriptCore. Bun 1.5's JavaScriptCore has newer builtins than the oldest supported browsers. Where a browser lacks one, code that uses it throws, unless the playground adds it.

| Builtin | Chrome | Firefox | In the playground |
|---|---|---|---|
| `Temporal` | 144+ | 139+ | Not added. `Bun.TOML.parse` and imported `.toml` files make dates and times `Temporal` values, so a TOML date throws in older browsers. |
| `Error.isError` | 134+ | 138+ | Not added. |
| `Float16Array`, `Math.f16round` | 135+ | ✅ | Not added. |
| `RegExp.escape` | 136+ | ✅ | ✅ Added where missing |
| `Uint8Array.fromBase64`, `fromHex`, `toBase64`, `toHex`, `setFromBase64`, `setFromHex` | 140+ | ✅ | Not added. |
| `DisposableStack`, `AsyncDisposableStack`, `SuppressedError` | 134+ | 141+ | Not added. |
| `Symbol.dispose`, `Symbol.asyncDispose` | ✅ | 141+ | ✅ Added where missing |
| `Math.sumPrecise` | 147+ | 137+ | ✅ Added where missing |
| `Map` and `WeakMap` `getOrInsert`, `getOrInsertComputed` | 145+ | 144+ | ✅ Added where missing |
| `Promise.allKeyed`, `Promise.allSettledKeyed` | ❌ | 155+ | ✅ Added where missing |
| `Iterator.concat` | 146+ | 147+ | Not added. |
| `Iterator.zip`, `Iterator.zipKeyed` | 153+ | 148+ | Not added. |
| `Iterator.prototype.chunks`, `windows` | ❌ | 154+ | Not added. |
| `JSON.rawJSON` | ✅ | 135+ | Not added. |
| `Atomics.pause` | ✅ | 137+ | Not added. |
| `Intl.DurationFormat` | ✅ | 136+ | Not added. |
| `Error.captureStackTrace` | ✅ | 138+ | Not added. |
| `ShadowRealm` | ❌ | ❌ | No browser has it. |

✅ means every supported version has it. The added ones behave as JavaScriptCore's, errors included.

Some syntax is lowered by Bun's transpiler before the browser sees it, as Bun does, so it works in every supported browser: `using` and `await using`, and decorators, both standard ones and TypeScript's `experimentalDecorators`. Other syntax reaches the browser as written; RegExp modifiers (`(?i:…)`) and the `v` flag work in every supported browser.

## Embeds

[Embeds](/guides/embedding/) run in the same browsers, with these differences.

| Case | Status | Notes |
|---|---|---|
| Chrome / Edge 133+, Firefox 134+ | ✅ Works | Every mode, the API, the modal and several embeds on one page; checked in Chrome and Firefox 160 from another origin. |
| Safari and iOS | 🟡 Edit only | The embed shows and edits the code but can't run it, and sends `unsupported`. |
| Vite / Rolldown projects in an iframe | 🟡 Partial | They need cross-origin isolation. It works only if the host page is isolated (`COOP: same-origin`, `COEP: credentialless`) and the iframe has `allow="cross-origin-isolated"`. Otherwise run them on runbun.dev. |
| `Bun.spawnSync`, `execSync`, `execFileSync`, `spawnSync` in an iframe | 🟡 Partial | They block the program until the child ends, which needs cross-origin isolation: only if the host page is isolated and the iframe has `allow="cross-origin-isolated"`. Otherwise they throw a `NotIsolatedError`; the async versions work anywhere. |
| Everything else in an iframe | ✅ Works | No isolation needed. |
| Storage | 🟡 Partial | The service worker and OPFS are partitioned per host site. The first visit on each site downloads the wasm again. |
| Package files | 🟡 Partial | Project code runs on run.runbun.dev. An embed on another site doesn't get cross-origin isolation for that origin, so installed packages' large files stay in memory instead of the package cache. |
| Open preview in a new tab | 🟡 Partial | From an embed on another site it opens the playground instead of a standalone preview. |

## Notes

- **Reload normally.** A hard refresh bypasses the service worker and leaves the page uncontrolled; reload again to recover.
- **Keep the playground tab open.** The preview, including one opened in its own tab, is served by the playground tab. Close it and the preview shows "The playground isn't open".
