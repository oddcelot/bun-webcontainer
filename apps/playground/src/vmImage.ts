// The VM's guest image (vmBun.ts) by default, for the page and for builds (vite.config.ts copies it into dist/):
// runbun-<name>.erofs, built by unkernel/build-image.ts. `?vmimage=<name>` picks another one the host serves.
export const DEFAULT_VM_IMAGE = "debian";
