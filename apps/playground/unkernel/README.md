# Real Bun on unkernel

[unkernel](https://github.com/pithings/unkernel) is the Linux kernel compiled to wasm, with an emulated aarch64 CPU
(with a JIT) for user programs. The playground runs the real Bun binary on it, in the tab: "Real Bun in a VM" (beta,
`src/vmBun.ts`, docs: `guides/vm-bun.md`). This folder builds the guest images and holds the probe that came first.

## Files

| File | What it does |
|---|---|
| `build-image.ts` | Builds `dist/runbun-<distro>.erofs`: unkernel's Debian (`--distro debian`, glibc) or Alpine image (musl, plus libstdc++) with Bun at `BUN_VERSION` (`scripts/bun-pins.ts`), `node` and `npx` linked to Bun, and the IPv4 preload for `node:net`. It is staged inside unkernel under Node. `--lzma` packs it on the host with Homebrew's `mkfs.erofs` (Brewfile). Then it splits the image into 1 MiB parts under `dist/__unkernel/` (below). `moon run playground:vm-image` builds both. |
| `routes.ts` | npm without TCP, for the Node scripts here. The guest's plain-HTTP requests to `registry.npmjs.org` go out through the host's `fetch()` over HTTPS (npm sends CORS headers). Tarball URLs in the manifests are rewritten to `http://`. Bun runs with `BUN_CONFIG_REGISTRY=http://registry.npmjs.org/`. The playground does the same in its service worker (`sw.ts` `serveNpm`). |
| `smoke-node.ts` | Node: boots the Alpine image, installs and starts the gallery's `elysia-demo` from a host mount, then requests its routes over vsock (`vm.fetch`). |
| `try-example.ts` | Node: one gallery project on an image (`DISTRO=debian`), its output timestamped, with what listens and runs every 15 s. For a project that hangs or is slow in the playground. |
| `index.html`, `main.ts`, `vite.config.ts`, `run-browser.ts` | The probe: the Elysia steps on a page of their own, in headless Chrome, Firefox or Safari (`open -a`, the page reports back), with the image bytes fetched. |

```sh
cd apps/playground
node unkernel/build-image.ts --distro debian --lzma  # ~30 s; also: --lzma (Alpine), no flag (Alpine, uncompressed, needs only node)
node unkernel/smoke-node.ts
bun scripts/check-vm.ts                             # the playground with ?vm, in headless Chrome; --browser safari
bun unkernel/run-browser.ts chrome image=/runbun-debian.erofs   # the probe page
```

### How the playground serves the image

Static hosts don't answer Range requests for assets (Cloudflare Workers' assets return the whole file) and cap a file
at 25 MiB; the images are 40 and 105 MiB. So `build-image.ts` writes `dist/__unkernel/runbun-<distro>.json` (id, size,
part size) and the image in 1 MiB parts under `parts/<id>/`. The VM asks for `/__unkernel/runbun-<distro>.erofs` with
Range headers; the service worker (`sw.ts` `serveImage`) answers from the parts it spans and keeps each part in Cache
Storage, by image id, so a later visit reads nothing from the network. The dev server serves `dist/__unkernel/` as it
is; builds copy the default image's into `dist/` (`vite.config.ts` `unkernelImages`, `src/vmImage.ts`).

## Findings (2026-12-08, unkernel 0.3.0-261202, Bun 1.4.4, Apple silicon, localhost)

The probe, Alpine image, Elysia demo from page load to served requests:

| | Chrome 158 | Safari 27.2 | Firefox 162 |
|---|---|---|---|
| page load to done | 4.4 s | 4.1 s | 18 s |
| `bun --version`, cold / warm | 0.5 s / 15 ms | 0.5 s / 16 ms | 1.5 s |
| `bun -e` | 0.7 s | 0.7 s | 2.2 s |
| hot loop, 5e7 iterations (native: 50 ms) | 150 ms | 152 ms | 700–860 ms |
| `bun install` of elysia, 17 packages | 0.5–2.3 s | 0.6 s | 2.5 s |
| `bun index.ts` until listening | 1.5 s | 1.6 s | 9 s |
| first request / later requests | 190 ms / 7–15 ms | 190 ms / 8–16 ms | 1.5 s / 35 ms |

- **Safari runs it.** The playground is edit-only in Safari, because Safari has no WebAssembly Memory64. unkernel
  needs JSPI instead, which Safari has, and works without cross-origin isolation (Safari ignores COEP credentialless).
- **Firefox is about 5× slower.** unkernel's JIT is on (275 blocks compiled, none failed), so the cost is in how
  Firefox runs this wasm. Firefox already runs our wasm64 runtime.
- **Image fetched** for that run: Alpine 25.0 MiB (64 ranges; 65.7 MiB uncompressed), Debian 37.5 MiB (89 ranges).
  LZMA decompression adds about 300 ms to Bun's first start. The kernel is 12.8 MiB (`unkernel.wasm`).
- **Debian is the default** (`src/vmImage.ts`): packages often ship prebuilt binaries for glibc only. Solid's compiler
  has `linux-arm64-gnu` and no musl build; on Alpine it falls back to its wasm32-wasi build, which needs
  `wasi.initialize`, which Bun's `node:wasi` lacks (solid-ssr-dashboard, solid-start-devtools fail there).
- **Native addons** from npm work on Debian: `@node-rs/argon2`, `lightningcss`, `sharp`.
- **Slow cold starts.** Code that runs once stays on the emulator's interpreter: `bunx --bun vite build` 8.5 s against
  0.9 s native, Astro's dev server about 50 s to its first page, Nuxt's about 100 s.

### The playground with the VM (`scripts/check-vm.ts`, Debian image)

- **Chrome 158:** all 24 gallery projects run and serve their preview; small servers 5–13 s from page load, Astro
  about 55 s, Nuxt about 100 s.
- **Firefox 162:** Elysia, Hono and the SQLite starter run, 11–17 s.
- **Safari 27.2:** Elysia, Elysia 2, Hono, Vite, the HTTP and SQLite starters and the Node demo run, 8–13 s each
  (twice, on fresh origins). After dozens of VM starts in one Safari session, Bun stopped making progress before it
  listened (main thread runnable but hardly scheduled, its other threads in futex waits), whatever we changed (JIT off
  with `?vmjit=0`, the kernel on the page's thread with `?vmworker=0`, the image straight from the dev server with
  `?vmdirect`, Alpine), and the probe page hung too; after quitting and reopening Safari it ran again. Safari is also
  the only one of the three where the page isn't cross-origin isolated (no shared memory for unkernel's worker).
- **Streams from the service worker in Safari:** after a few installs, tarballs passed through as a stream arrived cut
  short (`Integrity check failed`); `serveNpm` and `serveImage` answer with the bytes whole.

### canary.runbun.dev (2026-12-09, Chrome 158, headless)

Elysia demo with `?vm`, from page load until running: first visit 8.3 s, with the kernel (12.8 MB) and 54 image
parts (54 MiB) downloaded; repeat visit 3.6 s, one more part. `VM_URL=https://canary.runbun.dev bun
scripts/check-vm.ts` passes there, previews on the content origin included.

## Pitfalls hit

- **erofs compression.** unkernel's kernel traps on lz4 images (`z_erofs_load_lz4_config`). Alpine's `mkfs.erofs` has
  neither zstd nor lzma. Homebrew's has lzma.
- **Block size on macOS.** On Apple silicon `mkfs.erofs` defaults to 16 KiB blocks, which the guest can't mount
  (`blkszbits 14 isn't supported`), hence `-b4096`.
- **A failed mount is silent.** If the kernel refuses the image, the guest boots the base system, where `bun` is a
  shim that downloads Bun and fails without a network. `smoke-node.ts` runs `/usr/local/bin/bun` by path to catch this.
- **Memory option.** It's `memoryMiB`; `mem` is ignored without an error.
- **No Wisp server.** In worker mode the network is a spec; with `servers: []` a connection to anything but the routed
  npm waits out unkernel's 10 s handshake timeout, and Vite's dev server waited with it. `servers: ["none:"]` makes
  `new WebSocket()` throw, so those connections are refused at once.
- **No IPv6.** `/proc/net/tcp6` doesn't exist (`cat` of it fails), and Bun's `node:net` `listen()` without a host tries
  `::` and fails, where Node falls back to `0.0.0.0`. `get-port-please` (Nuxt) does that. The image preloads
  `/usr/local/lib/runbun/ipv4-listen.js` into every run (`BUN_OPTIONS=--preload=…`; `--preload …` with a space breaks
  `bun run`).
- **`node` is a shim.** unkernel's images have `node`, `npm`, `npx` shims that download them on first use. A package's
  `#!/usr/bin/env node` bin found that shim before `bun run`'s own `node`, hence the links to Bun.
- **A bin needs node_modules.** The playground finds a script's bin (`nuxt dev`) in the editor's `node_modules`, which
  a runner keeps on its side; for runners it runs the package.json script instead (`boot.ts` `runnerCommand`).

## Next

- Keep `node_modules` across reloads: a data disk in OPFS (unkernel's `openDataDisk`), or the install cache.
- More CPUs: the SDK boots one; unkernel's page boots several where the page is isolated (`cpus`).
- Host the kernel and the image on runbun.dev and measure first and repeat loads over a real network, and on iPhone.
- An outbound network beyond npm: an allowlisted Wisp proxy, or a stated limit.
- The kernel and the distros' packages are GPL-2.0: pin a version and link to the source.
