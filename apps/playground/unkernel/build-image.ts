#!/usr/bin/env node
// Builds unkernel/dist/runbun-<distro>.erofs: unkernel's Alpine (or Debian) image plus native Bun (the aarch64 build for
// its libc, at the version the playground reports), as an erofs image labelled kwroot that createKernel({ distro }) boots.
// The tree is staged inside unkernel itself (Node, the host's sockets): a guest copies the pristine distro (the
// overlay's lower layer) and adds the packages with the image's own apk. The image has no distro header (read lazily).
//
//   node unkernel/build-image.ts            uncompressed, packed in the guest (Alpine's mkfs.erofs): needs only node
//   node unkernel/build-image.ts --lzma     LZMA, packed on the host from the guest's tar (Homebrew's erofs-utils)
//   node unkernel/build-image.ts --distro debian   glibc: packages whose prebuilt binaries have no musl build load
//                                           (Solid's compiler). Packed on the host (Debian's guest has no mkfs.erofs).
//
// No zstd (what unkernel's own images use): neither mkfs.erofs has it. No lz4: unkernel's kernel traps in
// z_erofs_load_lz4_config (unkernel 0.3.0-261202).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createKernel, directBackend, fetchDistro, nodeFs } from "unkernel/node";
import { BUN_VERSION } from "../../../scripts/bun-pins.ts";

const distroAt = process.argv.indexOf("--distro");
const distro = distroAt < 0 ? "alpine" : process.argv[distroAt + 1]!;
if (distro !== "alpine" && distro !== "debian") throw new Error("--distro alpine|debian");
const debian = distro === "debian";
const lzma = process.argv.includes("--lzma");
const out = new URL("dist/", import.meta.url).pathname;
const image = `runbun-${distro}.erofs`;
const tar = `runbun-${distro}.tar`;
await mkdir(out, { recursive: true });
await rm(out + image, { force: true });

// Debian's tree is staged in memory too (tmpfs): more of it.
const vm = await createKernel({ distro: await fetchDistro(distro), net: directBackend(), memoryMiB: debian ? 3072 : 2048 });
await vm.mount("/mnt/out", nodeFs(out));

const stage = String.raw`
set -eu
S=/tmp/stage
cp -a /run/kw-lower/kw/distro "$S"
if [ "$D" = alpine ]; then apk --root "$S" --no-cache -q add libstdc++; P=bun-linux-aarch64-musl; else P=bun-linux-aarch64; fi
# Debian's image has curl only as the kw layer's shim; busybox's wget is the base's.
(command -v wget >/dev/null && wget -qO /tmp/bun.tgz "https://registry.npmjs.org/@oven/$P/-/$P-$V.tgz") ||
  curl -fsSLo /tmp/bun.tgz "https://registry.npmjs.org/@oven/$P/-/$P-$V.tgz"
tar xzf /tmp/bun.tgz -C /tmp
install -m 755 /tmp/package/bin/bun "$S/usr/local/bin/bun"
ln -sf bun "$S/usr/local/bin/bunx"
# A package's bin is often #!/usr/bin/env node. The base's node and npx are shims that download Node.js (with no network
# here, they fail); Bun stands in for them, as \`bun run\` does where there is no node.
ln -sf bun "$S/usr/local/bin/node"
ln -sf bunx "$S/usr/local/bin/npx"
# unkernel's kernel has no IPv6, and Bun's node:net listen() without a host tries :: and fails, where Node falls back
# to 0.0.0.0 (get-port-please, so Nuxt and Nitro, does that). vmBun.ts preloads this into every run (BUN_OPTIONS).
mkdir -p "$S/usr/local/lib/runbun"
cat > "$S/usr/local/lib/runbun/ipv4-listen.js" <<'JS'
// runbun's VM (apps/playground/unkernel/build-image.ts): no IPv6 here, so node:net listens on 0.0.0.0 when no host is
// given, as Node does on such a machine.
import net from "node:net";
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const [first, second] = args;
  if (first === undefined || typeof first === "function") args.splice(0, first === undefined ? 1 : 0, 0, "0.0.0.0");
  else if ((typeof first === "number" || /^\d+$/.test(String(first))) && typeof second !== "string") args.splice(1, 0, "0.0.0.0");
  else if (first && typeof first === "object" && "port" in first && !first.host && !first.path) args[0] = { ...first, host: "0.0.0.0" };
  return listen.apply(this, args);
};
JS
rm -rf /tmp/bun.tgz /tmp/package
echo "runbun$D" > "$S/usr/lib/kw-distro"
echo "runbun-$D-$(cat "$S/etc/alpine-release" "$S/etc/debian_version" 2>/dev/null | head -1)-bun-$V" > "$S/usr/lib/kw-image"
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
const onHost = lzma || debian;
const r = await vm.exec("sh", ["-c", stage + (onHost ? exportTar : packInGuest)], {
  user: "root",
  env: { V: BUN_VERSION, D: distro },
  timeout: 900_000,
});
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
if (r.exitCode !== 0) {
  console.error(`build failed (exit ${r.exitCode})`);
  process.exit(1);
}
if (onHost) {
  execFileSync(
    "mkfs.erofs",
    ["--quiet", "--tar=f", "-b4096", ...(lzma ? ["-zlzma,level=6", "-C131072"] : []), "-L", "kwroot", "-T0", out + image, out + tar],
    { stdio: "inherit" },
  );
  execFileSync("fsck.erofs", [out + image], { stdio: "inherit" });
  await rm(out + tar);
}
const { size } = await stat(out + image);
console.log(
  `${out}${image}: ${(size / 1048576).toFixed(1)} MiB (${lzma ? "lzma" : "uncompressed"}), bun ${BUN_VERSION}, ${((performance.now() - t) / 1000).toFixed(0)} s`,
);

// As the playground serves it (dist/__unkernel/, which vite.config.ts serves in dev and copies into builds): parts of
// PART bytes under a folder named by the image's hash, and runbun-<distro>.json naming them. Static hosts don't answer
// Range requests for assets (Workers' assets don't) and cap their size (25 MiB); the playground's service worker puts
// the image's ranges together from the parts (sw.ts serveImage) and keeps them for the next visit.
const PART = 1024 * 1024;
const site = `${out}__unkernel/`;
const bytes = await readFile(out + image);
const id = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const manifestFile = `${site}runbun-${distro}.json`;
const old = await readFile(manifestFile, "utf8").then((t) => JSON.parse(t).id as string, () => undefined);
if (old && old !== id) await rm(`${site}parts/${old}`, { recursive: true, force: true });
await mkdir(`${site}parts/${id}`, { recursive: true });
const parts = Math.ceil(bytes.length / PART);
for (let i = 0; i < parts; i++) await writeFile(`${site}parts/${id}/${i}`, bytes.subarray(i * PART, (i + 1) * PART));
await writeFile(manifestFile, JSON.stringify({ id, size: bytes.length, part: PART, parts, distro, bun: BUN_VERSION }) + "\n");
console.log(`${manifestFile}: ${parts} parts in parts/${id}/`);
process.exit(0);
