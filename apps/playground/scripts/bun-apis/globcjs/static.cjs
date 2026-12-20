// import.meta.glob in CommonJS (glob.ts requires it with a literal): a lazy one expands, an eager one throws, as it
// needs import statements.
const lazy = import.meta.glob("../glob/*.ts");
let eager;
try {
  eager = import.meta.glob("../glob/*.ts", { eager: true });
} catch (e) {
  eager = `${e.name}: ${e.message}`;
}
module.exports = { lazy, eager, file: import.meta.url.slice(import.meta.url.lastIndexOf("/") + 1) };
