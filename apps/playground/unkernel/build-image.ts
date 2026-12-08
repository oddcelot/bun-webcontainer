#!/usr/bin/env node
// Builds unkernel/dist/runbun-alpine.erofs: unkernel's Alpine image plus libstdc++ and native Bun (the musl aarch64
// build, at the version the playground reports), as an erofs image labelled kwroot that createKernel({ distro }) boots.
// The tree is staged inside unkernel itself (Node, the host's sockets): a guest copies the pristine distro (the
// overlay's lower layer) and adds the packages with the image's own apk. The image has no distro header (read lazily).
//
//   node unkernel/build-image.ts            uncompressed, packed in the guest (Alpine's mkfs.erofs): needs only node
//   node unkernel/build-image.ts --lzma     LZMA, packed on the host from the guest's tar (Homebrew's erofs-utils)
//
// No zstd (what unkernel's own images use): neither mkfs.erofs has it. No lz4: unkernel's kernel traps in
// z_erofs_load_lz4_config (unkernel 0.3.0-261202).
import { execFileSync } from "node:child_process";
import { mkdir, rm, stat } from "node:fs/promises";
import { createKernel, directBackend, fetchDistro, nodeFs } from "unkernel/node";
import { BUN_VERSION } from "../../../scripts/bun-pins.ts";

const lzma = process.argv.includes("--lzma");
const out = new URL("dist/", import.meta.url).pathname;
const image = "runbun-alpine.erofs";
const tar = "runbun-alpine.tar";
await mkdir(out, { recursive: true });
await rm(out + image, { force: true });

const vm = await createKernel({ distro: await fetchDistro("alpine"), net: directBackend(), memoryMiB: 2048 });
await vm.mount("/mnt/out", nodeFs(out));

const stage = String.raw`
set -eu
S=/tmp/stage
cp -a /run/kw-lower/kw/distro "$S"
apk --root "$S" --no-cache -q add libstdc++
wget -qO /tmp/bun.tgz "https://registry.npmjs.org/@oven/bun-linux-aarch64-musl/-/bun-linux-aarch64-musl-$V.tgz"
tar xzf /tmp/bun.tgz -C /tmp
install -m 755 /tmp/package/bin/bun "$S/usr/local/bin/bun"
ln -sf bun "$S/usr/local/bin/bunx"
rm -rf /tmp/bun.tgz /tmp/package
echo runbun > "$S/usr/lib/kw-distro"
echo "runbun-alpine-$(cat "$S/etc/alpine-release")-bun-$V" > "$S/usr/lib/kw-image"
chroot "$S" /usr/local/bin/bun --version
`;
const packInGuest = String.raw`
apk add -q --no-cache erofs-utils 2>/dev/null ||
  apk add -q --no-cache --repository "$(sed -n 's,/main$,/community,p' /etc/apk/repositories)" erofs-utils
mkfs.erofs --quiet -L kwroot -T0 /tmp/out.erofs "$S"
fsck.erofs /tmp/out.erofs
cp /tmp/out.erofs /mnt/out/${image}
`;
// busybox tar keeps the numeric owners and modes; mkfs.erofs --tar=f takes them from the stream. -b4096: on Apple
// silicon mkfs.erofs defaults to the host's 16 KiB pages, which the guest can't mount (blkszbits 14).
const exportTar = String.raw`
tar -C "$S" -cf /mnt/out/${tar} .
`;

const t = performance.now();
const r = await vm.exec("sh", ["-c", stage + (lzma ? exportTar : packInGuest)], {
  user: "root",
  env: { V: BUN_VERSION },
  timeout: 900_000,
});
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (r.exitCode !== 0) {
  console.error(`build failed (exit ${r.exitCode})`);
  process.exit(1);
}
if (lzma) {
  execFileSync(
    "mkfs.erofs",
    ["--quiet", "--tar=f", "-b4096", "-zlzma,level=6", "-C131072", "-L", "kwroot", "-T0", out + image, out + tar],
    { stdio: "inherit" },
  );
  execFileSync("fsck.erofs", [out + image], { stdio: "inherit" });
  await rm(out + tar);
}
const { size } = await stat(out + image);
console.log(
  `${out}${image}: ${(size / 1048576).toFixed(1)} MiB (${lzma ? "lzma" : "uncompressed"}), bun ${BUN_VERSION}, ${((performance.now() - t) / 1000).toFixed(0)} s`,
);
process.exit(0);
