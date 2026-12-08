# Probe: native Bun on unkernel

[unkernel](https://github.com/pithings/unkernel) is the Linux kernel compiled to wasm, with an emulated aarch64 CPU
(with a JIT) for user programs. This probe runs the real Bun binary on it, in the browser: no shims, no wasm build of
Bun. It is a spike, not wired into the playground.

## Files

| File | What it does |
|---|---|
| `build-image.ts` | Builds `dist/runbun-alpine.erofs`: unkernel's Alpine image plus libstdc++ and Bun (musl aarch64, `BUN_VERSION` from `scripts/bun-pins.ts`). It runs inside unkernel under Node. `--lzma` packs it on the host with Homebrew's `mkfs.erofs` (Brewfile). Without the flag the image is uncompressed. |
| `routes.ts` | npm without TCP. The guest's plain-HTTP requests to `registry.npmjs.org` go out through the host's `fetch()` over HTTPS (npm sends CORS headers). Tarball URLs in the manifests are rewritten to `http://`. Bun runs with `BUN_CONFIG_REGISTRY=http://registry.npmjs.org/`. |
| `smoke-node.ts` | Node: boots the image, installs and starts the gallery's `elysia-demo` from a host mount, then requests its routes over vsock (`vm.fetch`). |
| `index.html`, `main.ts`, `vite.config.ts` | The same steps on a cross-origin isolated page. The image is read lazily with Range requests. The page POSTs its results to the dev server. |
| `run-browser.ts` | Runs the page and prints the steps: headless Chrome under puppeteer, or Firefox and Safari through `open -a`. Each run has an id, so tabs left open from an earlier run don't run. |

```sh
cd apps/playground
node unkernel/build-image.ts --lzma         # ~15 s; uncompressed without --lzma (needs only node)
node unkernel/smoke-node.ts
bun unkernel/run-browser.ts chrome          # firefox | safari | safari-tp; query after it: image=/x.erofs mem=1024
```

## Findings (2026-12-08, unkernel 0.3.0-261202, Bun 1.4.4, Apple silicon, localhost)

Elysia demo from page load to served requests:

| | Chrome 158 | Safari 27.2 | Firefox 162 |
|---|---|---|---|
| page load to done | 4.4 s | 4.1 s | 18 s |
| `bun --version`, cold / warm | 0.5 s / 15 ms | 0.5 s / 16 ms | 1.5 s |
| `bun -e` | 0.7 s | 0.7 s | 2.2 s |
| hot loop, 5e7 iterations (native: 50 ms) | 150 ms | 152 ms | 700–860 ms |
| `bun install` of elysia, 17 packages | 0.5–2.3 s | 0.6 s | 2.5 s |
| `bun index.ts` until listening | 1.5 s | 1.6 s | 9 s |
| first request / later requests | 190 ms / 7–15 ms | 190 ms / 8–16 ms | 1.5 s / 35 ms |

- **Safari runs it.** The playground is edit-only in Safari today, because Safari has no WebAssembly Memory64.
  unkernel needs JSPI instead, which Safari has.
- **Firefox is about 5× slower.** unkernel's JIT is on (275 blocks compiled, none failed), so the cost is in how
  Firefox runs this wasm. Firefox already runs our wasm64 runtime.
- **Image fetched:** 25.0 MiB in 64 Range requests with LZMA, against 65.7 MiB in 164 requests uncompressed. The
  guest reads 20.7 MiB of the 39.8 MiB LZMA image. Decompression adds about 300 ms to Bun's first start. The kernel
  itself is 12.8 MiB (`unkernel.wasm`).
- **Real Bun:** `bun:sqlite`, `Bun.spawn`, `worker_threads`, `node:vm`, `child_process`, `bun test`, `bun build`, and
  `bunx --bun vite build` all behave as on a server. That last one is 8.5 s against 0.9 s native: code that runs only
  once stays on the emulator's interpreter.

## Pitfalls hit

- **erofs compression.** unkernel's kernel traps on lz4 images (`z_erofs_load_lz4_config`). Alpine's `mkfs.erofs` has
  neither zstd nor lzma. Homebrew's has lzma.
- **Block size on macOS.** On Apple silicon `mkfs.erofs` defaults to 16 KiB blocks, which the guest can't mount
  (`blkszbits 14 isn't supported`), hence `-b4096`.
- **A failed mount is silent.** If the kernel refuses the image, the guest boots the base system, where `bun` is a
  shim that downloads Bun and fails without a network. `smoke-node.ts` runs `/usr/local/bin/bun` by path to catch this.
- **Memory option.** It's `memoryMiB`; `mem` is ignored without an error.

## Next

- A `LocalBun` (`src/localBun.ts`) backed by unkernel, so that `RemoteRunner` runs projects with real Bun in the page:
  `exec`/`spawn` for runs, a mount for the project's files, and `vm.fetch` for previews.
- Host the image and the kernel. Both are large, so they need caching (the service worker; or a data disk in OPFS
  for `node_modules` across reloads).
- The kernel and Alpine's packages are GPL-2.0: pin a version and link to the source.
