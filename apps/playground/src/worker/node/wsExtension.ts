// `ws`'s `extension` and `subprotocol` (lib/extension.js, lib/subprotocol.js), which Bun's `ws` exports: the parsers
// and formatter of the Sec-WebSocket-Extensions and Sec-WebSocket-Protocol headers, with their errors.

/** An RFC 7230 token character. */
const isToken = (code: number) => code < 128 && /[!#$%&'*+\-.0-9A-Z^_`|a-z~]/.test(String.fromCharCode(code));
const unexpected = (i: number) => new SyntaxError(`Unexpected character at index ${i}`);
const SPACE = 0x20;
const TAB = 0x09;

type Params = Record<string, (string | true)[]>;
type Offers = Record<string, Params[]>;

/** The subprotocols of a Sec-WebSocket-Protocol header, in order; a duplicate is an error. */
export function subprotocolParse(header: string): Set<string> {
  const protocols = new Set<string>();
  const add = (protocol: string) => {
    if (protocols.has(protocol)) throw new SyntaxError(`The "${protocol}" subprotocol is duplicated`);
    protocols.add(protocol);
  };
  let start = -1;
  let end = -1;
  let i = 0;
  for (; i < header.length; i++) {
    const code = header.charCodeAt(i);
    if (end === -1 && isToken(code)) {
      if (start === -1) start = i;
    } else if (i !== 0 && (code === SPACE || code === TAB)) {
      if (end === -1 && start !== -1) end = i;
    } else if (code === 0x2c) {
      if (start === -1) throw unexpected(i);
      if (end === -1) end = i;
      add(header.slice(start, end));
      start = end = -1;
    } else throw unexpected(i);
  }
  if (start === -1 || end !== -1) throw new SyntaxError("Unexpected end of input");
  add(header.slice(start, i));
  return protocols;
}

function push<T>(dest: Record<string, T[]>, name: string, elem: T) {
  if (dest[name] === undefined) dest[name] = [elem];
  else dest[name].push(elem);
}

/** A Sec-WebSocket-Extensions header's offers: each extension's list of parameter sets. */
export function extensionParse(header: string): Offers {
  const offers: Offers = Object.create(null);
  let params: Params = Object.create(null);
  let mustUnescape = false;
  let isEscaping = false;
  let inQuotes = false;
  let extensionName: string | undefined;
  let paramName: string | undefined;
  let start = -1;
  let code = -1;
  let end = -1;
  let i = 0;
  for (; i < header.length; i++) {
    code = header.charCodeAt(i);
    if (extensionName === undefined) {
      if (end === -1 && isToken(code)) {
        if (start === -1) start = i;
      } else if (i !== 0 && (code === SPACE || code === TAB)) {
        if (end === -1 && start !== -1) end = i;
      } else if (code === 0x3b || code === 0x2c) {
        if (start === -1) throw unexpected(i);
        if (end === -1) end = i;
        const name = header.slice(start, end);
        if (code === 0x2c) {
          push(offers, name, params);
          params = Object.create(null);
        } else extensionName = name;
        start = end = -1;
      } else throw unexpected(i);
    } else if (paramName === undefined) {
      if (end === -1 && isToken(code)) {
        if (start === -1) start = i;
      } else if (code === SPACE || code === TAB) {
        if (end === -1 && start !== -1) end = i;
      } else if (code === 0x3b || code === 0x2c) {
        if (start === -1) throw unexpected(i);
        if (end === -1) end = i;
        push<string | true>(params, header.slice(start, end), true);
        if (code === 0x2c) {
          push(offers, extensionName, params);
          params = Object.create(null);
          extensionName = undefined;
        }
        start = end = -1;
      } else if (code === 0x3d && start !== -1 && end === -1) {
        paramName = header.slice(start, i);
        start = end = -1;
      } else throw unexpected(i);
    } else {
      // A quoted string's value, unescaped, must be a token.
      if (isEscaping) {
        if (!isToken(code)) throw unexpected(i);
        if (start === -1) start = i;
        else if (!mustUnescape) mustUnescape = true;
        isEscaping = false;
      } else if (inQuotes) {
        if (isToken(code)) {
          if (start === -1) start = i;
        } else if (code === 0x22 && start !== -1) {
          inQuotes = false;
          end = i;
        } else if (code === 0x5c) isEscaping = true;
        else throw unexpected(i);
      } else if (code === 0x22 && header.charCodeAt(i - 1) === 0x3d) inQuotes = true;
      else if (end === -1 && isToken(code)) {
        if (start === -1) start = i;
      } else if (start !== -1 && (code === SPACE || code === TAB)) {
        if (end === -1) end = i;
      } else if (code === 0x3b || code === 0x2c) {
        if (start === -1) throw unexpected(i);
        if (end === -1) end = i;
        let value = header.slice(start, end);
        if (mustUnescape) {
          value = value.replace(/\\/g, "");
          mustUnescape = false;
        }
        push<string | true>(params, paramName, value);
        if (code === 0x2c) {
          push(offers, extensionName, params);
          params = Object.create(null);
          extensionName = undefined;
        }
        paramName = undefined;
        start = end = -1;
      } else throw unexpected(i);
    }
  }
  if (start === -1 || inQuotes || code === SPACE || code === TAB) throw new SyntaxError("Unexpected end of input");
  if (end === -1) end = i;
  const token = header.slice(start, end);
  if (extensionName === undefined) push(offers, token, params);
  else {
    if (paramName === undefined) push<string | true>(params, token, true);
    else push<string | true>(params, paramName, mustUnescape ? token.replace(/\\/g, "") : token);
    push(offers, extensionName, params);
  }
  return offers;
}

type FormattedParams = Record<string, unknown>;

/** The header for `extensions`: each extension with each of its parameter sets. */
export function extensionFormat(extensions: Record<string, FormattedParams | FormattedParams[]>): string {
  return Object.keys(extensions)
    .map((extension) => {
      const configurations = ([] as FormattedParams[]).concat(extensions[extension]);
      return configurations
        .map((params) =>
          [extension]
            .concat(
              Object.keys(params).map((k) => {
                const values = ([] as unknown[]).concat(params[k]);
                return values.map((v) => (v === true ? k : `${k}=${v}`)).join("; ");
              }),
            )
            .join("; "),
        )
        .join(", ");
    })
    .join(", ");
}
