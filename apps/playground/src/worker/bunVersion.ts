/** The Bun release the wasm crates are built from, and its commit (`Bun.revision`): scripts/bun-pins.ts's BUN_VERSION and
 * BUN_COMMIT, which scripts/bun-upgrade.ts copies here. */
export const BUN_VERSION = "1.5.0";
export const BUN_REVISION = "9749a871ac9f4fec0bc51eea60116890314e5e37";
/** The Node.js release that Bun reports (`process.version`), its ABI (`process.versions.modules`) and V8: Bun's
 * bun/scripts/build/ci-images/spec.ts and deps/nodejs-headers.ts, which scripts/bun-upgrade.ts copies here. */
export const NODE_VERSION = "26.12.1";
export const NODE_ABI_VERSION = "147";
export const NODE_V8_VERSION = "14.6.202.34-node.40";
