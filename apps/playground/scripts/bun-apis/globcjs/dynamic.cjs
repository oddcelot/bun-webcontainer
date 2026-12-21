// As static.cjs, required with a computed path (the playground's worker loads it itself).
const lazy = import.meta.glob("../glob/*.ts");
let eager;
try {
  eager = import.meta.glob("../glob/*.ts", { eager: true });
} catch (e) {
  eager = `${e.name}: ${e.message}`;
}
module.exports = { lazy, eager, file: import.meta.url.slice(import.meta.url.lastIndexOf("/") + 1) };
