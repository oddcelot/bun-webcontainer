// Node's argument checks (lib/internal/validators.js) and the messages of the errors they throw, as Bun's
// `internal/validators` gives them: `The "x" argument must be of type number. Received type string ('3')`.
import { codeError } from "./errors";

/** The ` Received …` tail of an ERR_INVALID_ARG_TYPE message. */
export function received(v: unknown): string {
  if (v === null || v === undefined) return ` Received ${v}`;
  if (typeof v === "function") return ` Received function ${v.name}`;
  if (typeof v === "object") return v.constructor?.name ? ` Received an instance of ${v.constructor.name}` : " Received [Object: null prototype]";
  if (typeof v === "string") return ` Received type string ('${v.length > 25 ? `${v.slice(0, 25)}...` : v}')`;
  return ` Received type ${typeof v} (${typeof v === "bigint" ? `${v}n` : String(v)})`;
}

/** `name` with a dot in it is a property, as Node words it. */
const what = (name: string) => (name.includes(".") ? `"${name}" property` : `"${name}" argument`);

/** `types` is the rest of the sentence: "of type number", "of type string or an instance of Buffer". */
export const invalidArgType = (name: string, types: string, v: unknown) => codeError(TypeError, "ERR_INVALID_ARG_TYPE", `The ${what(name)} must be ${types}.${received(v)}`);

/** 1_000_000_000_000 as Node prints a number past 2^32 in a range error. */
function separated(n: number | bigint): string {
  const s = String(n);
  if (typeof n === "number" && (!Number.isInteger(n) || Math.abs(n) <= 2 ** 32)) return s;
  const [sign, digits] = s.startsWith("-") ? ["-", s.slice(1)] : ["", s];
  return sign + digits.replace(/\B(?=(\d{3})+$)/g, "_") + (typeof n === "bigint" ? "n" : "");
}

export const outOfRange = (name: string, range: string, v: number | bigint) => codeError(RangeError, "ERR_OUT_OF_RANGE", `The value of "${name}" is out of range. It must be ${range}. Received ${separated(v)}`);

export function validateInteger(v: unknown, name: string, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): asserts v is number {
  if (typeof v !== "number") throw invalidArgType(name, "of type number", v);
  if (!Number.isInteger(v)) throw outOfRange(name, "an integer", v);
  if (v < min || v > max) throw outOfRange(name, `>= ${min} && <= ${max}`, v);
}

export function validateUint32(v: unknown, name: string, positive = false): asserts v is number {
  validateInteger(v, name, positive ? 1 : 0, 2 ** 32 - 1);
}

export function validateObject(v: unknown, name: string): asserts v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw invalidArgType(name, "of type object", v);
}
