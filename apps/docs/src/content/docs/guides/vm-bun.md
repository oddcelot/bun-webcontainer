---
title: Real Bun in a VM (beta)
description: "Run playground projects with the real Bun, in a Linux VM inside your browser tab: child processes, native addons and Bun's exact behavior, in Chrome, Firefox and Safari, with nothing to install."
head:
  # The browser tab and search result title; the page heading stays `title`.
  - tag: title
    content: "Run the real Bun in a Linux VM in your browser | Run Bun"
sidebar:
  order: 3.6
  badge:
    text: Beta
    variant: caution
---

The playground normally runs Bun's APIs in your browser's own JavaScript engine. **Real Bun in a VM** runs the actual Bun instead: the Linux build of Bun on a Linux kernel compiled to WebAssembly ([unkernel](https://github.com/pithings/unkernel)), in a worker of your tab. Nothing is installed and nothing leaves your machine, and what your code does is what Bun does on a Linux server:

- Child processes, `Bun.spawn`, `node:child_process` and package scripts are real processes.
- `bun:sqlite`, `worker_threads`, `node:vm` and `node:net` servers work as on Linux, and so do native addons published to npm for Linux on arm64 (`@node-rs/*`, `lightningcss`, sharp).
- `bun install`, `bun test` (with `-u` and `--coverage`) and `bun build` are Bun's own.
- Safari can run code. Without the VM it can only edit, because it has no WebAssembly Memory64.

It is in beta: slower to start than the in-browser runtime, and its network reaches npm only.

## Turn it on

Choose **VM** in the header's **Run in** switch (**Browser · Fast · VM · Local**). Or switch on **Real Bun in a VM** in **Settings → Running**, or open the playground with `?vm` in its address, `https://runbun.dev/?vm`. The VM starts, and runs move to it: Run, `bun install` and `bun test` go to Bun in the VM, the console says `[vm] running on Bun … in a Linux VM in this tab`, and the preview shows the program's server.

Choosing **Browser** or **Fast** moves runs back to the in-browser runtime and keeps the VM running, so going back to **VM** is quick. A running program starts again on the side you choose.

Switching the setting off stops the VM. In Safari the page reloads when you switch it, since without the VM it can't run code at all.

## What it downloads

The first start downloads the kernel (13 MB) and reads Bun and the Linux system it runs on from a disk image, in 1 MB pieces, as they are needed. Running an Elysia server downloaded 54 MB of the image, so about 67 MB in all, and took 8 seconds until it served. The service worker keeps what was downloaded: the next visit fetched 1 MB and served in under 4 seconds. A project's `node_modules` is not kept: each visit installs again.

## Speed

| | In the VM | Native Bun on the same Mac |
|---|---|---|
| Start, `bun --version` | 0.5 s cold, 15 ms warm | 5 ms |
| A hot loop, 50 million iterations | 150 ms | 50 ms |
| `bun install` of Elysia (17 packages) | 0.5–2 s | 0.3 s |
| Elysia, from Run until it serves | about 10 s with the install | 1 s |
| Nuxt's dev server, until its first page | about 100 s | 5 s |

Code that runs often is compiled and runs a few times slower than native. Code that runs once, such as a large dev server starting up, stays on an interpreter and is ten or more times slower: small servers start in seconds, Nuxt takes minutes. Firefox runs the VM about five times slower than Chrome and Safari.

## Network

Programs in the VM reach npm and nothing else. `bun install`, `bunx` and auto-install fetch packages from registry.npmjs.org through the page. Any other connection, `fetch("https://api.example.com")` included, is refused at once. The preview reaches the program's server inside the VM, as it does for the in-browser runtime.

## Browsers

| Browser | Status |
|---|---|
| Chrome / Edge 137+ | ✅ Works |
| Safari 27+ (macOS) | ✅ Works |
| Firefox 153+ | 🟡 Works, about five times slower |

The VM needs WebAssembly JSPI. Without it, the setting isn't offered.

## Known limits

- **No other network than npm.** See above.
- **Nothing kept between visits** but the downloaded image: `node_modules` and files a program writes outside the project are gone after a reload.
- **Slow cold starts** for large tools, as the table shows.
- **No IPv6** in the VM. The playground makes `node:net` servers that name no host listen on `0.0.0.0`, as Node does on such a machine.
- **One CPU.**
- **Safari after many VMs.** After dozens of VM starts in one Safari session, a program could stop making progress before it started its server. Quitting and reopening Safari fixed it.
- **Native addons that download their binary when installed** (from GitHub, say) can't, as the VM reaches only npm.
