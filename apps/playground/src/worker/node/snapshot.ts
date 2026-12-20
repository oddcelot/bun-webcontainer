// Snapshots of `bun:test` (test.ts): Bun's serialization of a value, the `__snapshots__/<file>.snap` format and the
// rewriting of `toMatchInlineSnapshot(...)` arguments in the test's source, all as `bun test` does them (including a
// few oddities of its serializer, which make the files differ from Jest's when copied byte for byte).

const HEADER = "// Bun Snapshot v1, https://bun.sh/docs/test/snapshots\n";

/** What the matchers' asymmetric values (`expect.any(Number)`) print as: their `label` (see test.ts Asym). */
type Labelled = { label: string; test: (v: unknown) => boolean };
const isAsym = (v: unknown): v is Labelled => typeof v === "object" && v !== null && typeof (v as Labelled).test === "function" && typeof (v as Labelled).label === "string";

// ---- DOM nodes ----
// As pretty-format's DOMElement and DOMCollection plugins print them (bun/src/runtime/test_runner/dom_format.rs): in
// snapshots and diffs on lines of their own ("indented"), in messages on one line ("min"), and in Vitest's inline
// snapshots of a value inside another one ("inline").

type DomKind =
  | { kind: "element"; tag: string }
  | { kind: "fragment" }
  | { kind: "text"; data: string }
  | { kind: "comment"; data: string }
  | { kind: "list" | "map" | "record"; name: string };

/** A DOM node or collection, by its constructor's name and `nodeType`, as the plugins tell them; else undefined. */
function classifyDom(v: unknown): DomKind | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return;
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) return;
  const o = v as Record<string, unknown>;
  const ctor = o.constructor as { name?: unknown } | undefined;
  if (typeof ctor !== "function" || /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(ctor))) return;
  const name = typeof ctor.name === "string" ? ctor.name : "";
  const nodeType = typeof o.nodeType === "number" ? o.nodeType : 0;
  if (nodeType === 1) {
    if (typeof o.tagName !== "string") return;
    const isElement = /^((HTML|SVG)\w*)?Element$/.test(name) || o.tagName.includes("-") || (typeof o.hasAttribute === "function" && !!(o.hasAttribute as (n: string) => boolean)("is"));
    return isElement ? { kind: "element", tag: o.tagName } : undefined;
  }
  if (nodeType === 3 && name === "Text") return typeof o.data === "string" ? { kind: "text", data: o.data } : undefined;
  if (nodeType === 8 && name === "Comment") return typeof o.data === "string" ? { kind: "comment", data: o.data } : undefined;
  if (nodeType === 11 && name === "DocumentFragment") return { kind: "fragment" };
  if (name === "NamedNodeMap") return { kind: "map", name };
  // pretty-format has no DOMTokenList plugin and prints it as a plain object.
  if (name === "DOMStringMap" || name === "DOMTokenList") return { kind: "record", name };
  return /^(HTML\w*Collection|NodeList)$/.test(name) ? { kind: "list", name } : undefined;
}

/** A value whose getters throw isn't one. */
function isDom(v: unknown): boolean {
  try {
    return classifyDom(v) !== undefined;
  } catch {
    return false;
  }
}

export type DomLayout = "indented" | "min" | "inline";
/** How a value that isn't a DOM node prints inside one: its printer's, at `indent` (in steps of two spaces). */
type DomHost = (v: unknown, indent: number) => string;

const unquotable = (k: string) => k !== "__proto__" && /^[A-Za-z_]\w*$/.test(k);
const ellipsis = "\u2026";

class DomPrinter {
  out = "";
  constructor(
    readonly layout: DomLayout,
    /** Jest's and Vitest's files keep carriage returns, Bun's makes them line feeds. */
    readonly format: SnapshotFormat,
    readonly host: DomHost,
    readonly maxDepth = Infinity,
    readonly maxWidth = Infinity,
  ) {}

  line(indent: number) {
    this.out += this.layout === "inline" ? " " : this.layout === "min" ? "" : `\n${"  ".repeat(indent)}`;
  }
  itemLine(indent: number) {
    if (this.layout !== "indented") this.out += " ";
    else this.line(indent);
  }
  separate(first: boolean, indent: number) {
    if (first) this.line(indent);
    else (this.out += ","), this.itemLine(indent);
  }
  close(indent: number) {
    if (this.layout === "indented") this.out += ",";
    this.line(indent);
  }
  text(s: string) {
    s = s.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    this.out += this.format === "bun" ? s.replace(/\r\n?/g, "\n") : s;
  }
  /** pretty-format's `escapeString`: on in a message, off in a snapshot. */
  quoted(s: string) {
    if (this.layout === "inline") return void (this.out += `'${s}'`);
    if (this.layout === "min") s = s.replace(/["\\]/g, (c) => `\\${c}`);
    else if (this.format === "bun") s = s.replace(/\r\n?/g, "\n");
    this.out += `"${s}"`;
  }

  /** Whether `v` was a DOM value (and printed). */
  dom(v: unknown, indent: number, depth: number): boolean {
    const dom = classifyDom(v);
    if (!dom) return false;
    const o = v as Record<string, any>;
    switch (dom.kind) {
      case "text":
        this.text(dom.data);
        break;
      case "comment":
        this.out += "<!--";
        this.text(dom.data);
        this.out += "-->";
        break;
      case "element":
        this.element(o, dom.tag.toLowerCase(), true, indent, depth);
        break;
      case "fragment":
        this.element(o, "DocumentFragment", false, indent, depth);
        break;
      case "list":
        if (this.open(dom.name, "[", depth, false)) {
          this.items(o, indent, depth + 1);
          this.out += "]";
        }
        break;
      case "map":
        if (this.open(dom.name, "{", depth, false)) {
          this.entries(this.attributes(o, indent + 1, depth + 1, this.layout !== "inline"), indent);
          this.out += "}";
        }
        break;
      case "record": {
        // Under `min`, Vitest only drops the names its DOMCollection plugin prints. DOMTokenList isn't one.
        const keepsName = this.layout === "inline" && dom.name === "DOMTokenList";
        if (this.open(dom.name, "{", depth, keepsName)) {
          const entries: [string, string | { printed: string }][] = Object.keys(o).map((k) => [k, this.capture(o[k], indent + 1, depth + 1)]);
          if (this.layout !== "inline") entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
          this.entries(entries, indent);
          this.out += "}";
        }
      }
    }
    return true;
  }

  value(v: unknown, indent: number, depth: number) {
    if (typeof v === "string") this.quoted(v);
    else if (!this.dom(v, indent, depth)) this.out += this.host(v, indent);
  }

  capture(v: unknown, indent: number, depth: number): string | { printed: string } {
    if (typeof v === "string") return v;
    const start = this.out.length;
    this.value(v, indent, depth);
    const printed = this.out.slice(start);
    this.out = this.out.slice(0, start);
    return { printed };
  }

  element(node: Record<string, any>, tag: string, hasAttributes: boolean, indent: number, depth: number) {
    this.out += `<${tag}`;
    if (depth >= this.maxDepth) return void (this.out += ` ${ellipsis} />`);
    depth++;
    const attributes = hasAttributes && node.attributes ? this.attributes(node.attributes, indent + 2, depth, true) : [];
    for (let i = 0; i < attributes.length; ) {
      let j = i;
      while (j + 1 < attributes.length && attributes[j + 1][0] === attributes[i][0]) j++;
      const last = attributes[j][1];
      for (; i <= j; i++) {
        this.itemLine(indent + 1);
        this.out += `${attributes[i][0]}=`;
        if (typeof last === "string") this.quoted(last);
        else {
          const multiline = last.printed.includes("\n");
          this.out += "{";
          if (multiline) this.line(indent + 2);
          this.out += last.printed;
          if (multiline) this.line(indent + 1);
          this.out += "}";
        }
      }
    }
    if (attributes.length) this.line(indent);
    const endOfOpenTag = this.out.length;
    this.out += ">";
    if (this.format === "vitest" && hasAttributes) this.shadowRoot(node, indent + 1, depth);
    let children = node.childNodes;
    if (typeof children !== "object" || children === null) children = node.children;
    if (typeof children === "object" && children !== null) {
      const length = typeof children.length === "number" ? children.length : 0;
      for (let i = 0; i < length; i++) {
        const child = children[i];
        if (child === undefined) break;
        this.line(indent + 1);
        if (typeof child === "string") this.text(child);
        else this.value(child, indent + 1, depth);
      }
    }
    if (this.out.length === endOfOpenTag + 1) {
      this.out = this.out.slice(0, endOfOpenTag);
      if (!attributes.length || this.layout !== "indented") this.out += " ";
      this.out += "/>";
    } else {
      this.line(indent);
      this.out += `</${tag}>`;
    }
  }

  shadowRoot(host: Record<string, any>, indent: number, depth: number) {
    const children = host.shadowRoot?.children;
    if (typeof children !== "object" || children === null) return;
    for (let i = 0; i < children.length; i++) {
      if (i === 0) this.line(indent), (this.out += "#shadow-root");
      this.line(indent + 1);
      this.value(children[i], indent + 1, depth);
    }
  }

  open(name: string, bracket: string, depth: number, keepsName: boolean): boolean {
    if (depth >= this.maxDepth) return void (this.out += `[${name}]`), false;
    if (this.layout === "indented" || keepsName) this.out += `${name} `;
    this.out += bracket;
    return true;
  }

  /** `list`'s items: iterated, else by index up to its length. */
  each(list: Record<string, any>, f: (item: unknown) => void) {
    if (typeof (list as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") for (const item of list as Iterable<unknown>) f(item);
    else
      for (let i = 0; i < (typeof list.length === "number" ? list.length : 0); i++) {
        if (list[i] === undefined) break;
        f(list[i]);
      }
  }

  items(list: Record<string, any>, indent: number, depth: number) {
    let count = 0;
    this.each(list, (item) => {
      if (count <= this.maxWidth) {
        this.separate(count === 0, indent + 1);
        if (count === this.maxWidth) this.out += ellipsis;
        else this.value(item, indent + 1, depth);
      }
      count++;
    });
    if (this.layout === "inline" && count > this.maxWidth) this.out += `(${count - this.maxWidth})`;
    if (count > 0) this.close(indent);
  }

  attributes(attributes: Record<string, any>, indent: number, depth: number, sorted: boolean) {
    const entries: [string, string | { printed: string }][] = [];
    this.each(attributes, (attribute) => {
      if (typeof attribute === "object" && attribute !== null) {
        const a = attribute as { name?: unknown; value?: unknown };
        entries.push([String(a.name), this.capture(a.value, indent, depth)]);
      }
    });
    if (sorted) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries;
  }

  entries(entries: [string, string | { printed: string }][], indent: number) {
    let group = 0;
    for (let i = 0; i < entries.length; group++) {
      let j = i;
      while (j + 1 < entries.length && entries[j + 1][0] === entries[i][0]) j++;
      this.separate(group === 0, indent + 1);
      if (this.layout === "inline" && group === this.maxWidth) {
        let groups = 0;
        for (let k = i; k < entries.length; groups++) {
          let l = k;
          while (l + 1 < entries.length && entries[l + 1][0] === entries[k][0]) l++;
          k = l + 1;
        }
        this.out += `${ellipsis}(${groups})`;
        break;
      }
      const key = entries[i][0];
      if (this.layout === "inline" && unquotable(key)) this.out += key;
      else this.quoted(key);
      this.out += ": ";
      const last = entries[j][1];
      if (typeof last === "string") this.quoted(last);
      else this.out += last.printed;
      i = j + 1;
    }
    if (entries.length) this.close(indent);
  }
}

/**
 * `v` printed as a DOM node or collection, at `indent` (steps of two spaces) and `depth`; undefined for any other value.
 * A message (`min`) gives up on depth and width (10 each, halved) until it is under 10,000 characters, as Bun's does.
 */
export function printDom(v: unknown, layout: DomLayout, format: SnapshotFormat, host: DomHost, indent = 0, depth = 0): string | undefined {
  if (!isDom(v)) return;
  if (layout !== "min") {
    const printer = new DomPrinter(layout, format, host);
    printer.dom(v, indent, depth);
    return printer.out;
  }
  for (let maxDepth = 10, maxWidth = 10; ; ) {
    const printer = new DomPrinter("min", "jest", host, maxDepth, maxWidth);
    printer.dom(v, indent, depth);
    if (printer.out.length < 10_000) return printer.out;
    if (maxDepth > 1) maxDepth >>= 1;
    else if (maxWidth > 1) maxWidth >>= 1;
    else return printer.out;
  }
}

/** Jest's and Vitest's `isDomNode`: what `equals` compares with `isEqualNode()`. */
function isDomNode(v: object): v is { isEqualNode(other: unknown): boolean } {
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null || Array.isArray(v) || !("isEqualNode" in v)) return false;
  const o = v as Record<string, unknown>;
  return typeof o.nodeType === "number" && typeof o.nodeName === "string" && typeof o.isEqualNode === "function";
}

/**
 * The DOM node step of Jest's and Vitest's `equals`: whether two objects are equal nodes, or undefined to compare
 * their properties. `match` (toMatchObject): only when both are nodes.
 */
export function domNodesEqual(a: object, b: object, how: "equal" | "strict" | "match"): boolean | undefined {
  const isNodeA = isDomNode(a);
  const isNodeB = isDomNode(b);
  if (how === "match" ? !(isNodeA && isNodeB) : !(isNodeA || isNodeB)) return;
  if (Object.prototype.toString.call(a) !== Object.prototype.toString.call(b)) return false;
  if (!isNodeA || !isNodeB) return;
  if (how === "strict" && (a as { constructor?: unknown }).constructor !== (b as { constructor?: unknown }).constructor) return false;
  return !!a.isEqualNode(b);
}

// ---- serializing ----

const TYPED = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array];

/** Bun's `pretty-format`: keys quoted and sorted, two-space indent, trailing commas. */
export function serialize(v: unknown, ind = "", seen: unknown[] = []): string {
  switch (typeof v) {
    case "string":
      return `"${v}"`;
    case "number":
      return Object.is(v, -0) ? "-0" : String(v);
    case "bigint":
      return `${v}n`;
    case "symbol":
    case "boolean":
    case "undefined":
      return String(v);
    case "function": {
      const src = Function.prototype.toString.call(v);
      if (/^class\b/.test(src)) return `[class ${v.name || "(anonymous)"}]`;
      // (An arrow function prints without the name its binding gave it.)
      return v.name && !/^(async\s*)?(\([^)]*\)|[\w$]+)\s*=>/.test(src) ? `[Function: ${v.name}]` : "[Function]";
    }
  }
  if (v === null) return "null";
  if (isAsym(v)) return v.label;
  if (seen.includes(v)) return "[Circular]";
  const dom = printDom(v, "indented", "bun", (x, indent) => serialize(x, "  ".repeat(indent), [...seen, v]), ind.length / 2);
  if (dom !== undefined) return dom;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
  if (v instanceof RegExp) return String(v);
  if (v instanceof Error) return `[${v.name}: ${v.message}]`;
  const inner = [...seen, v];
  const next = ind + "  ";
  /** One entry's value: the oddities of Bun's output, a multi-line string, Map or Set printed on lines of its own. */
  const child = (x: unknown) => {
    const s = serialize(x, next, inner);
    if (typeof x === "string" && x.includes("\n")) return `\n${s}\n`;
    if (x instanceof Map) return `\n${s}\n`;
    if (x instanceof Set) return `${next}\n${s}\n`;
    return s;
  };
  const list = (open: string, close: string, items: string[]) => (items.length ? `${open}\n${items.map((i) => `${next}${i},\n`).join("")}${ind}${close}` : `${open}${close}`);
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(v)) return serialize({ type: "Buffer", data: [...v] }, ind, seen);
  if (Array.isArray(v)) return list("[", "]", Array.from(v, (x) => child(x)));
  if (v instanceof Map) return list("Map {", "}", [...v].map(([k, x]) => `${child(k)} => ${child(x)}`));
  if (v instanceof Set) return list("Set {", "}", [...v].map((x) => child(x)));
  if (v instanceof ArrayBuffer) return list("ArrayBuffer [", "]", [...new Uint8Array(v)].map(String));
  if (TYPED.some((t) => v instanceof t)) return list(`${(v as object).constructor.name} [`, "]", [...(v as unknown as Iterable<unknown>)].map((x) => child(x)));
  const proto = Object.getPrototypeOf(v);
  const name = proto === null ? "" : (proto.constructor?.name ?? "");
  const prefix = name && name !== "Object" ? `${name} ` : "";
  const obj = v as Record<string | symbol, unknown>;
  const keys = Object.keys(obj).sort();
  const items = [...keys.map((k) => `${JSON.stringify(k)}: ${child(obj[k])}`), ...Object.getOwnPropertySymbols(obj).filter((s) => Object.prototype.propertyIsEnumerable.call(obj, s)).map((s) => `[${String(s)}]: ${child(obj[s])}`)];
  return list(`${prefix}{`, "}", items);
}

/**
 * Jest's and Vitest's `pretty-format` (Bun 1.5 writes their snapshot files with it): as Bun's above but without its
 * oddities, functions as `[Function]`, mocks as `[MockFunction]`, symbol keys bare, regular expressions escaped.
 */
export function prettyFormat(v: unknown, ind = "", seen: unknown[] = []): string {
  switch (typeof v) {
    case "string":
      return `"${v}"`;
    case "number":
      return Object.is(v, -0) ? "-0" : String(v);
    case "bigint":
      return `${v}n`;
    case "symbol":
    case "boolean":
    case "undefined":
      return String(v);
    case "function": {
      const mock = (v as { mock?: unknown; mockClear?: unknown }).mock;
      return typeof mock === "object" && mock !== null && typeof (v as { mockClear?: unknown }).mockClear === "function" ? "[MockFunction]" : "[Function]";
    }
  }
  if (v === null) return "null";
  if (isAsym(v)) return v.label;
  if (seen.includes(v)) return "[Circular]";
  const dom = printDom(v, "indented", "jest", (x, indent) => prettyFormat(x, "  ".repeat(indent), [...seen, v]), ind.length / 2);
  if (dom !== undefined) return dom;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
  if (v instanceof RegExp) return `/${v.source.replace(/[\\^$*+?.()|[\]{}]/g, (c) => `\\${c}`)}/${v.flags}`;
  if (v instanceof Error) return `[${v.name}: ${v.message}]`;
  const inner = [...seen, v];
  const next = ind + "  ";
  const child = (x: unknown) => prettyFormat(x, next, inner);
  const list = (open: string, close: string, items: string[]) => (items.length ? `${open}\n${items.map((i) => `${next}${i},\n`).join("")}${ind}${close}` : `${open}${close}`);
  if (Array.isArray(v)) return list("[", "]", Array.from(v, child));
  if (v instanceof Map) return list("Map {", "}", [...v].map(([k, x]) => `${child(k)} => ${child(x)}`));
  if (v instanceof Set) return list("Set {", "}", [...v].map(child));
  if (v instanceof ArrayBuffer) return list("ArrayBuffer [", "]", [...new Uint8Array(v)].map(String));
  if (TYPED.some((t) => v instanceof t)) return list(`${(v as object).constructor.name} [`, "]", [...(v as unknown as Iterable<unknown>)].map(child));
  const proto = Object.getPrototypeOf(v);
  const name = proto === null ? "" : (proto.constructor?.name ?? "");
  const prefix = name && name !== "Object" ? `${name} ` : "";
  const obj = v as Record<string | symbol, unknown>;
  const items = [
    ...Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}: ${child(obj[k])}`),
    ...Object.getOwnPropertySymbols(obj)
      .filter((k) => Object.prototype.propertyIsEnumerable.call(obj, k))
      .map((k) => `${String(k)}: ${child(obj[k])}`),
  ];
  return list(`${prefix}{`, "}", items);
}

/** A value with the properties a matcher object names replaced by its matchers (`{ id: expect.any(Number) }`). */
export function withMatchers(received: unknown, props: unknown): unknown {
  if (isAsym(props) || typeof props !== "object" || props === null || typeof received !== "object" || received === null) return isAsym(props) ? props : received;
  const out = Array.isArray(received) ? [...received] : { ...received };
  for (const k of Object.keys(props)) (out as Record<string, unknown>)[k] = withMatchers((received as Record<string, unknown>)[k], (props as Record<string, unknown>)[k]);
  return out;
}

// ---- the .snap file ----

const escapeText = (s: string) =>
  s
    .replace(/[\\`]|\$\{/g, (m) => `\\${m}`)
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
const unescapeText = (s: string) => s.replace(/\\(x[0-9a-fA-F]{2}|[\\`$])/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c));

/** Which tool wrote a snapshot file, by its first line: Bun 1.5 keeps writing it in that format. */
export type SnapshotFormat = "bun" | "jest" | "vitest";
const HEADERS: Record<SnapshotFormat, string> = {
  bun: HEADER,
  jest: "// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing\n",
  vitest: "// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n",
};
function formatOfFile(text: string): SnapshotFormat {
  const first = text.slice(0, text.indexOf("\n") >>> 0);
  if (first.startsWith("// Vitest Snapshot v")) return "vitest";
  if (first.startsWith("// Jest Snapshot v") && !first.includes("//bun.sh/")) return "jest";
  return "bun";
}
/** jest-snapshot's `printBacktickString`. */
const backtick = (s: string) => `\`${s.replace(/[\\`]|\$(?=\{)/g, (m) => `\\${m}`)}\``;

/** The npm package `natural-compare`, which Jest and Vitest sort their snapshot files with. */
export function naturalCompare(a: string, b: string): number {
  let i = 0;
  const code = (str: string, pos: number): number => {
    const c = str.charCodeAt(pos) || 0;
    return c < 45 || c > 127 ? c : c < 46 ? 65 : c < 48 ? c - 1 : c < 58 ? c + 18 : c < 65 ? c - 11 : c < 91 ? c + 11 : c < 97 ? c - 37 : c < 123 ? c + 5 : c - 63;
  };
  const number = (str: string, pos: number): number => {
    for (i = pos; ; ++i) {
      const c = code(str, i);
      if (!(c < 76 && c > 65)) break;
    }
    return +str.slice(pos - 1, i);
  };
  if (a === b) return 0;
  let posA = 0;
  let posB = 0;
  for (let codeB = 1; codeB; ) {
    let codeA = code(a, posA++);
    codeB = code(b, posB++);
    if (codeA < 76 && codeB < 76 && codeA > 66 && codeB > 66) {
      codeA = number(a, posA);
      posA = i;
      codeB = number(b, posB);
      posB = i;
    }
    if (codeA !== codeB) return codeA < codeB ? -1 : 1;
  }
  return 0;
}

/** The text of an entry in the file: a value on several lines is set off by line breaks. */
const entryText = (key: string, value: string) => `exports[\`${escapeText(key)}\`] = \`${value.includes("\n") ? `\n${escapeText(value)}\n` : escapeText(value)}\`;\n`;

/** `exports[`key`] = `value`;` entries of a .snap file, in file order. The value without the line breaks around it. */
function parseSnap(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /exports\[`((?:[^`\\]|\\[^])*)`\] = `((?:[^`\\]|\\[^])*)`;/g;
  for (const m of text.matchAll(re)) out.set(unescapeText(m[1]), unescapeText(m[2]).replace(/^\n/, "").replace(/\n$/, ""));
  return out;
}

export type SnapshotIO = { read(path: string): string | undefined; write(path: string, text: string): void };
export type SnapshotCounts = { passed: number; added: number; failed: number };

/** A test file's snapshots: what its .snap file held, what the run matched, added and replaced. */
export class SnapshotFile {
  private raw: string | undefined;
  private old: Map<string, string>;
  /** The run's entries in the order the tests asked for them (what `--update-snapshots` writes). */
  private seen = new Map<string, string>();
  private fresh: string[] = [];
  private counters = new Map<string, number>();
  private changed = false;
  /** A snapshot was asked for: the file exists after the run, even with no entry in it. */
  private asked = false;
  private inline: { start: number; end: number; text: string }[] = [];
  private source: string | undefined;
  /** The file's format, once a test asks for a snapshot (a new file's: Vitest's in a Vitest test, else Bun's). */
  private fmt: SnapshotFormat | undefined;
  /** Jest's and Vitest's: every entry, matched or written by this run (`checked`) or not. */
  private entries = new Map<string, { value: string; checked: boolean }>();
  private dirty = false;
  /** The file's keys weren't in order: an older Bun may have appended its own entries to it (written back as they are). */
  private unsorted = false;
  /** The names of the file's tests that didn't pass: `--update-snapshots` keeps their entries. */
  private kept: string[][] = [];
  constructor(
    private io: SnapshotIO,
    public file: string,
    private update: boolean,
    private counts: SnapshotCounts,
  ) {
    this.raw = io.read(this.snapPath());
    this.old = this.raw === undefined ? new Map() : parseSnap(this.raw);
  }
  private snapPath() {
    const i = this.file.lastIndexOf("/");
    return `${this.file.slice(0, i + 1)}__snapshots__/${this.file.slice(i + 1)}.snap`;
  }
  /** The file's format, fixed by the first test that asks for a snapshot (`vitest`: whether it is a Vitest test). */
  format(vitest: boolean): SnapshotFormat {
    if (this.fmt) return this.fmt;
    this.fmt = this.raw ? formatOfFile(this.raw) : vitest ? "vitest" : "bun";
    if (this.fmt !== "bun") {
      for (const [k, v] of this.old) this.entries.set(k, { value: v, checked: false });
      const keys = [...this.old.keys()];
      this.unsorted = keys.some((k, i) => i > 0 && naturalCompare(keys[i - 1], k) > 0);
    }
    return this.fmt;
  }
  /** A test's name as the format has it in keys: its suites' names and its own, by spaces (Vitest's: " > "). */
  private testName(parts: string[]) {
    const name = parts.join(this.fmt === "vitest" ? " > " : " ");
    return this.fmt === "jest" ? name.replace(/\r/g, "\\r").replace(/\n/g, "\\n") : name;
  }
  /** A test of the file that didn't pass (skipped, failed, left out): `--update-snapshots` keeps its entries. */
  keep(parts: string[]) {
    this.kept.push(parts);
  }
  /** The key of the test's next snapshot: `describe test name[: hint] N` (Vitest's: `describe > test > hint N`). */
  key(parts: string[], hint?: string) {
    const test = parts.join(this.fmt === "vitest" ? " > " : " ");
    let base = hint && !(this.fmt === "jest" && !test) ? `${test}${this.fmt === "vitest" ? " > " : ": "}${hint}` : test;
    if (this.fmt === "jest") base = base.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
    const n = (this.counters.get(base) ?? 0) + 1;
    this.counters.set(base, n);
    return `${base} ${n}`;
  }
  /**
   * Checks a value against the entry: "ok" (matched, or written now); an `{ expected }` when it differs; "ci" where a
   * new entry isn't allowed.
   */
  check(key: string, value: string, ci: boolean): "ok" | "ci" | { expected: string } {
    if (this.fmt === "jest" || this.fmt === "vitest") return this.checkEntry(key, value, ci);
    const had = this.old.get(key);
    this.asked = true;
    if (had === value && this.update) {
      this.counts.added++;
      this.seen.set(key, value);
      return "ok";
    }
    if (had === value) {
      this.counts.passed++;
      this.seen.set(key, value);
      return "ok";
    }
    if (had === undefined) {
      if (ci && !this.update) return "ci";
      this.counts.added++;
      this.seen.set(key, value);
      this.fresh.push(entryText(key, value));
      this.changed = true;
      return "ok";
    }
    if (this.update) {
      this.counts.added++;
      this.seen.set(key, value);
      this.changed = true;
      return "ok";
    }
    this.counts.failed++;
    return { expected: had };
  }
  /** `check` in a Jest or Vitest file (Vitest's values match without the white space around them). */
  private checkEntry(key: string, value: string, ci: boolean): "ok" | "ci" | { expected: string } {
    this.asked = true;
    const had = this.entries.get(key);
    if (had) {
      had.checked = true;
      if (this.fmt === "vitest" ? had.value.trim() === value.trim() : had.value === value) return (this.counts.passed++, "ok");
      if (!this.update) return (this.counts.failed++, { expected: had.value });
      had.value = value;
    } else {
      if (ci && !this.update) return "ci";
      this.entries.set(key, { value, checked: true });
    }
    this.counts.added++;
    this.dirty = true;
    return "ok";
  }
  /**
   * Writes a Jest or Vitest file as jest-snapshot does: its header, then the entries sorted (an unsorted file with
   * entries this run didn't check stays in its order). `--update-snapshots` drops the entries no test asked for,
   * but those of tests that didn't pass.
   */
  private flushEntries() {
    if (this.update && [...this.entries.values()].some((e) => !e.checked)) {
      const kept = new Set(this.kept.map((p) => this.testName(p)));
      const sep = this.fmt === "vitest" ? " > " : ": ";
      const stays = (key: string) => {
        const m = /^(.*) \d+$/s.exec(key);
        if (!m) return false;
        const name = m[1];
        if (kept.has(name)) return true;
        for (let at = name.indexOf(sep); at >= 0; at = name.indexOf(sep, at + 1)) if (kept.has(name.slice(0, at))) return true;
        return false;
      };
      for (const [k, e] of this.entries) if (!e.checked && !stays(k)) this.entries.delete(k);
      this.dirty = true;
    }
    if (!this.dirty) return;
    const keys = [...this.entries.keys()];
    const inOrder = this.unsorted && [...this.entries.values()].some((e) => !e.checked);
    const order: string[] = [];
    for (const k of keys) {
      let at = order.length;
      if (!inOrder) {
        at = 0;
        while (at < order.length && naturalCompare(order[at], k) <= 0) at++;
      }
      order.splice(at, 0, k);
    }
    const text = order.map((k) => {
      const v = this.entries.get(k)!.value;
      return `\nexports[${backtick(k)}] = ${backtick(v.includes("\n") ? `\n${v}\n` : v)};\n`;
    });
    this.io.write(this.snapPath(), HEADERS[this.fmt!] + text.join(""));
  }
  /** Writes the file: new entries appended; with `--update-snapshots`, every entry of the run, in its order. */
  flush() {
    if (this.fmt === "jest" || this.fmt === "vitest") {
      this.flushEntries();
      return this.writeInline();
    }
    const path = this.snapPath();
    if (this.update) {
      if (!this.changed && [...this.old.keys()].every((k) => this.seen.has(k))) return;
      this.io.write(path, HEADER + [...this.seen].map(([k, v]) => `\n${entryText(k, v)}`).join(""));
    } else if (this.fresh.length || (this.asked && this.raw === undefined)) this.io.write(path, (this.raw ?? HEADER) + this.fresh.map((e) => `\n${e}`).join(""));
    this.writeInline();
  }

  // ---- inline snapshots ----

  /**
   * The edit that makes the `toMatchInlineSnapshot` call at `line:column` (1-based; the method's name) carry `value`:
   * recorded now, applied to the source when the file's run ends.
   */
  rewriteInline(line: number, column: number, value: string) {
    this.source ??= this.io.read(this.file) ?? "";
    const edit = inlineEdit(this.source, line, column, value);
    if (edit) this.inline.push(edit);
  }
  private writeInline() {
    if (!this.inline.length || this.source === undefined) return;
    let text = this.source;
    for (const e of [...this.inline].sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    this.io.write(this.file, text);
  }
}

/** The snapshot an inline template holds: its added indentation and the line breaks around it removed. */
export function dedent(s: string): string {
  if (!s.startsWith("\n")) return s;
  const lines = s.slice(1).replace(/\n[ \t]*$/, "").split("\n");
  const min = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)![0].length));
  return lines.map((l) => (l.trim() ? l.slice(min) : l)).join("\n");
}

/** End of the string, template or comment starting at `i`, or `i` itself when none does. */
export function skipLiteral(src: string, i: number): number {
  const c = src[i];
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === c) return j + 1;
    }
  } else if (c === "`") {
    for (let j = i + 1; j < src.length; j++) {
      if (src[j] === "\\") j++;
      else if (src[j] === "`") return j + 1;
      else if (src[j] === "$" && src[j + 1] === "{") j = skipBalanced(src, j + 1) - 1;
    }
  } else if (c === "/" && src[i + 1] === "/") return src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
  else if (c === "/" && src[i + 1] === "*") return src.indexOf("*/", i + 2) < 0 ? src.length : src.indexOf("*/", i + 2) + 2;
  return i;
}

/** The index after the bracket that closes the one at `i`. */
export function skipBalanced(src: string, i: number): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const skipped = skipLiteral(src, j);
    if (skipped !== j) j = skipped - 1;
    else if ("([{".includes(src[j])) depth++;
    else if (")]}".includes(src[j]) && --depth === 0) return j + 1;
  }
  return src.length;
}

function inlineEdit(src: string, line: number, column: number, value: string): { start: number; end: number; text: string } | undefined {
  let lineStart = 0;
  for (let n = 1; n < line; n++) lineStart = src.indexOf("\n", lineStart) + 1;
  const name = "toMatchInlineSnapshot";
  let at = src.indexOf(name, lineStart + column - 1);
  if (at < 0 || at > src.indexOf("\n", lineStart + column - 1) + 200) return undefined;
  let open = at + name.length;
  while (/\s/.test(src[open] ?? "")) open++;
  if (src[open] !== "(") return undefined;
  const close = skipBalanced(src, open) - 1;
  // The arguments: [start, end) of each, at the top level.
  const args: [number, number][] = [];
  let start = open + 1;
  for (let j = open + 1; j < close; j++) {
    const skipped = skipLiteral(src, j);
    if (skipped !== j) j = skipped - 1;
    else if ("([{".includes(src[j])) j = skipBalanced(src, j) - 1;
    else if (src[j] === ",") (args.push([start, j]), (start = j + 1));
  }
  if (src.slice(start, close).trim()) args.push([start, close]);
  const trimmed = args.map(([s, e]) => {
    const t = src.slice(s, e);
    return [s + t.length - t.trimStart().length, e - (t.length - t.trimEnd().length)] as [number, number];
  });
  const isText = (a: [number, number]) => /^[`"']/.test(src[a[0]] ?? "");
  const indent = /^[ \t]*/.exec(src.slice(src.lastIndexOf("\n", at) + 1))![0];
  const literal = value.includes("\n") ? `\`\n${escapeText(value).split("\n").map((l) => (l ? `${indent}  ${l}` : l)).join("\n")}\n${indent}\`` : `\`${escapeText(value)}\``;
  const last = trimmed.at(-1);
  if (last && isText(last)) {
    // Replacing a snapshot on lines of its own keeps the indentation it had.
    const old = src.slice(last[0], last[1]);
    if (!value.includes("\n") || !old.startsWith("`\n")) return { start: last[0], end: last[1], text: literal };
    const lines = old.slice(2, -1).split("\n");
    const close = /^[ \t]*/.exec(lines.at(-1)!)![0];
    const filled = lines.slice(0, -1).filter((l) => l.trim());
    const body = filled.length ? Math.min(...filled.map((l) => /^[ \t]*/.exec(l)![0].length)) : close.length + 2;
    const pad = filled.length ? /^[ \t]*/.exec(filled[0])![0].slice(0, body) : " ".repeat(body);
    return { start: last[0], end: last[1], text: `\`\n${escapeText(value).split("\n").map((l) => (l ? pad + l : l)).join("\n")}\n${close}\`` };
  }
  if (last) return { start: last[1], end: last[1], text: `, ${literal}` };
  return { start: close, end: close, text: literal };
}
