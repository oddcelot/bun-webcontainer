// CSS modules imported at run time: Bun 1.5 gives them the class names Bun.build does (hashed from the path relative
// to the project, composes included); a plain stylesheet stays {}.
import styles, { button, primary } from "./cssmodules/ui/button.module.css";
import * as ns from "./cssmodules/ui/button.module.css";
import plain from "./cssmodules/plain.css";

export async function cssModules(log: (line: string) => void) {
  log(`css module default: ${JSON.stringify(styles)}`);
  log(`css module named: ${button} | ${primary} | ${(ns as Record<string, string>)["my-dash"]} ${ns.default === styles}`);
  log(`css module plain: ${JSON.stringify(plain)}`);
  log(`css module require plain: ${JSON.stringify(require("./cssmodules/plain.css"))}`);
  const card = require("./cssmodules/card.module.css");
  log(`css module require: ${JSON.stringify(card)}`);
  const lazy = await import("./cssmodules/card.module.css");
  log(`css module dynamic: ${JSON.stringify(lazy.default)}`);
}
