// `export`: bun/src/runtime/shell/builtin/export.rs
import type { Command } from "../interp";
import { out } from "./util";

export const export_: Command = async (ctx) => {
  const args = ctx.argv.slice(1);
  if (!args.length) {
    // Sorted by bytes, as Bun compares the names' slices.
    const enc = new TextEncoder();
    const cmp = (a: string, b: string) => {
      const x = enc.encode(a);
      const y = enc.encode(b);
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
      return x.length - y.length;
    };
    const entries = [...ctx.shell.exported].sort(([a], [b]) => cmp(a, b));
    await out(ctx, entries.map(([k, v]) => `${k}=${v}\n`).join(""));
    return 0;
  }
  const { vars, exported } = ctx.shell;
  for (const s of args) {
    if (!s) continue;
    const eq = s.indexOf("=");
    const name = eq < 0 ? s : s.slice(0, eq);
    // export_var: the shell variable moves to the exported ones. `export NAME` without `=` takes this command's own
    // `NAME=x` prefix, else the variable's value, else keeps an exported value, else exports it as empty.
    const own = vars.get(name);
    vars.delete(name);
    const value = eq >= 0 ? s.slice(eq + 1) : (ctx.local && Object.hasOwn(ctx.local, name) ? ctx.local[name] : own);
    if (value !== undefined) exported.set(name, value);
    else if (!exported.has(name)) exported.set(name, "");
  }
  return 0;
};
