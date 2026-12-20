// An ES module glob.ts require()s (nothing imports it): lazy, eager and aliased globs.
export const lazy = Object.keys(import.meta.glob("../glob/*.ts"));
export const eager = import.meta.glob("../glob/*.ts", { eager: true, import: "title" });
export const aliased = Object.keys(import.meta.glob("@glob/*.ts"));
