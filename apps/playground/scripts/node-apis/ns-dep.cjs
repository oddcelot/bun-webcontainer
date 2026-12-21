// Required by namespaces.ts: what require() gives inside a CommonJS file for a built-in, a stylesheet and a data file.
const fs = require("node:fs");
const sqlite = require("bun:sqlite");
const css = require("./ns-style.css");
const data = require("./ns-data.json");
module.exports = {
  fs: typeof fs.readFileSync === "function" && !("__cjs" in fs),
  sqlite: [typeof sqlite.Database, Object.keys(sqlite).sort().join()],
  css: Object.keys(css).sort().join(),
  data: JSON.stringify(data),
};
module.exports.named = 1;
