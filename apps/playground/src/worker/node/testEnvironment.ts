// `bun test`'s DOM environments (Bun 1.5): a test file runs with the window of jsdom or happy-dom on `globalThis` when
// a comment at its top names one (`// @vitest-environment jsdom`, `/** @jest-environment happy-dom */`), else the run's
// (`--environment`, bunfig.toml's `[test] environment`). The package is the project's own, loaded from node_modules
// into the worker; the playground's page has a DOM, its worker (where tests run) doesn't.
// A port of bun/src/js/internal/test/environment.ts and test_runner/environment.rs, as Bun runs without --isolate: an
// environment's window outlives the file and the next file with the same one gets it again; its names stay on
// `globalThis` until a file needs another environment.

import type { TestEnvironmentName } from "../../testArgs";

/** The comments that pick a file's environment: the first `@vitest-environment` anywhere, a `@jest-environment` only in the leading comment. */
export function environmentPragmas(source: string): { environment?: string; options?: string } {
  const lead = /^\s*/.exec(source)![0].length;
  // Where the leading comment's `*/` is (jest-docblock's `/^\s*(\/\*\*?(.|\r?\n)*?\*\/)/`), or 0.
  const endOfDocblock = Math.max(0, source.startsWith("/*", lead) ? source.indexOf("*/", lead + 2) : 0);
  const found: { environment?: string; options?: string } = {};
  const ENVIRONMENT = "-environment";
  for (let at = 0, i: number; (i = source.indexOf(ENVIRONMENT, at)) >= 0; ) {
    const prefix = source.slice(0, i);
    at = i + ENVIRONMENT.length;
    if (!prefix.endsWith("@vitest") && !(prefix.endsWith("@jest") && at < endOfDocblock)) continue;
    const isOptions = source.startsWith("-options", at);
    if ((isOptions ? found.options : found.environment) !== undefined) continue;
    const spaces = isOptions ? at + 8 : at;
    const start = spaces + /^\s*/.exec(source.slice(spaces))![0].length;
    if (start === spaces) continue;
    if (isOptions) {
      const line = /^[^\n\r\u2028\u2029]*/.exec(source.slice(start))![0];
      if (line) found.options = line.endsWith("*/") ? line.slice(0, -2) : line;
    } else {
      const name = /^[\w-]*/.exec(source.slice(start))![0].replace(/-+$/, "");
      if (name) found.environment = name;
    }
    if (found.environment !== undefined && found.options !== undefined) break;
  }
  return found;
}

type Window = Record<string, any>;
type Environment = { window: Window; properties: Map<string, PropertyDescriptor>; keys: string[]; forgetLastFile?(): void };

// Always taken from the window, even where `globalThis` has the name.
// prettier-ignore
const KEYS = [
  "DOMException", "EventTarget", "NamedNodeMap", "Node", "Attr", "Element", "DocumentFragment", "DOMImplementation",
  "Document", "XMLDocument", "CharacterData", "Text", "CDATASection", "ProcessingInstruction", "Comment",
  "DocumentType", "NodeList", "RadioNodeList", "HTMLCollection", "HTMLOptionsCollection", "DOMStringMap",
  "DOMTokenList", "StyleSheetList", "HTMLElement", "HTMLHeadElement", "HTMLTitleElement", "HTMLBaseElement",
  "HTMLLinkElement", "HTMLMetaElement", "HTMLStyleElement", "HTMLBodyElement", "HTMLHeadingElement",
  "HTMLParagraphElement", "HTMLHRElement", "HTMLPreElement", "HTMLUListElement", "HTMLOListElement", "HTMLLIElement",
  "HTMLMenuElement", "HTMLDListElement", "HTMLDivElement", "HTMLAnchorElement", "HTMLAreaElement", "HTMLBRElement",
  "HTMLButtonElement", "HTMLCanvasElement", "HTMLDataElement", "HTMLDataListElement", "HTMLDetailsElement",
  "HTMLDialogElement", "HTMLDirectoryElement", "HTMLFieldSetElement", "HTMLFontElement", "HTMLFormElement",
  "HTMLHtmlElement", "HTMLImageElement", "HTMLInputElement", "HTMLLabelElement", "HTMLLegendElement",
  "HTMLMapElement", "HTMLMarqueeElement", "HTMLMediaElement", "HTMLMeterElement", "HTMLModElement",
  "HTMLOptGroupElement", "HTMLOptionElement", "HTMLOutputElement", "HTMLPictureElement", "HTMLProgressElement",
  "HTMLQuoteElement", "HTMLScriptElement", "HTMLSelectElement", "HTMLSlotElement", "HTMLSourceElement",
  "HTMLSpanElement", "HTMLTableCaptionElement", "HTMLTableCellElement", "HTMLTableColElement", "HTMLTableElement",
  "HTMLTimeElement", "HTMLTableRowElement", "HTMLTableSectionElement", "HTMLTemplateElement", "HTMLTextAreaElement",
  "HTMLUnknownElement", "HTMLFrameElement", "HTMLFrameSetElement", "HTMLIFrameElement", "HTMLEmbedElement",
  "HTMLObjectElement", "HTMLParamElement", "HTMLVideoElement", "HTMLAudioElement", "HTMLTrackElement",
  "HTMLFormControlsCollection", "SVGElement", "SVGGraphicsElement", "SVGSVGElement", "SVGTitleElement",
  "SVGAnimatedString", "SVGNumber", "SVGStringList", "Event", "CloseEvent", "CustomEvent", "MessageEvent",
  "ErrorEvent", "HashChangeEvent", "PopStateEvent", "StorageEvent", "ProgressEvent", "PageTransitionEvent",
  "SubmitEvent", "UIEvent", "FocusEvent", "InputEvent", "MouseEvent", "KeyboardEvent", "TouchEvent",
  "CompositionEvent", "WheelEvent", "BarProp", "External", "Location", "History", "Screen", "Crypto", "Performance",
  "Navigator", "PluginArray", "MimeTypeArray", "Plugin", "MimeType", "FileReader", "FormData", "Blob", "File",
  "FileList", "ValidityState", "DOMParser", "XMLSerializer", "XMLHttpRequestEventTarget", "XMLHttpRequestUpload",
  "XMLHttpRequest", "WebSocket", "NodeFilter", "NodeIterator", "TreeWalker", "AbstractRange", "Range", "StaticRange",
  "Selection", "Storage", "CustomElementRegistry", "ShadowRoot", "MutationObserver", "MutationRecord", "Uint8Array",
  "Uint16Array", "Uint32Array", "Uint8ClampedArray", "Int8Array", "Int16Array", "Int32Array", "Float32Array",
  "Float64Array", "ArrayBuffer", "DOMRectReadOnly", "DOMRect", "Image", "Audio", "Option", "CSS",
  "addEventListener", "alert", "blur", "cancelAnimationFrame", "close", "confirm", "createPopup", "dispatchEvent",
  "document", "focus", "frames", "getComputedStyle", "history", "innerHeight", "innerWidth", "length", "localStorage",
  "location", "matchMedia", "moveBy", "moveTo", "name", "navigator", "open", "outerHeight", "outerWidth",
  "pageXOffset", "pageYOffset", "parent", "postMessage", "print", "prompt", "removeEventListener",
  "requestAnimationFrame", "resizeBy", "resizeTo", "screen", "screenLeft", "screenTop", "screenX", "screenY",
  "scroll", "scrollBy", "scrollLeft", "scrollTo", "scrollTop", "scrollX", "scrollY", "self", "sessionStorage", "stop",
  "top", "Window", "window",
];
const SELF_KEYS = ["window", "self", "top", "parent"];
// prettier-ignore
const HAPPY_DOM_KEYS = [
  "Request", "Response", "MessagePort", "fetch", "Headers", "AbortController", "AbortSignal", "URL", "URLSearchParams",
  "FormData",
];

const dataProperty = (value: unknown, enumerable: boolean): PropertyDescriptor => ({ value, writable: true, enumerable, configurable: true });

/** A name of the window on `globalThis`: read through to the window (its methods bound to it); a write sets both. */
function windowProperty(win: Window, key: string): PropertyDescriptor {
  const initial = win[key];
  const bound = typeof initial === "function" && /^[a-z]/.test(key) && initial.bind(win);
  let isOverridden = false;
  let override: unknown;
  return {
    get: () => (isOverridden ? override : bound || win[key]),
    set(value) {
      isOverridden = true;
      override = value;
      try {
        win[key] = value;
      } catch {
        /* read-only on the window, like `document`: the override on globalThis still applies */
      }
    },
    configurable: true,
  };
}

function windowProperties(win: Window, additionalKeys: string[]): Environment {
  const properties = new Map<string, PropertyDescriptor>();
  const keys: string[] = [];
  const take = (key: string) => {
    if (properties.has(key)) return;
    properties.set(key, windowProperty(win, key));
    keys.push(key);
  };
  for (const key of additionalKeys) take(key);
  for (const key of KEYS) take(key);
  for (const key of Object.getOwnPropertyNames(win)) if (!(key in globalThis) || key === "onerror" || key === "onmessage") take(key);
  for (const key of SELF_KEYS) properties.set(key, dataProperty(globalThis, true));
  if (win.document?.defaultView) Object.defineProperty(win.document, "defaultView", { get: () => globalThis, enumerable: true, configurable: true });
  return { window: win, properties, keys };
}

function addProperty(env: Environment, key: string, value: PropertyDescriptor) {
  if (!env.properties.has(key)) env.keys.push(key);
  env.properties.set(key, value);
}

/** Bun's reportError() knows nothing of the window: one that dispatches its "error" event, as React expects. */
function addReportError(win: Window, env: Environment) {
  if (typeof win.reportError === "function") return;
  function reportError(error: unknown) {
    if (arguments.length === 0) throw new TypeError("reportError requires at least 1 argument, but only 0 were passed");
    const message = typeof error === "object" && error !== null && typeof (error as Error).message === "string" ? (error as Error).message : String(error);
    if (win.dispatchEvent(new win.ErrorEvent("error", { cancelable: true, message, error }))) console.error(error);
  }
  addProperty(env, "reportError", dataProperty(reportError, false));
}

/** As Vitest and Jest: the window's "error" events go to the runner, unless the file listens for them itself. */
function catchWindowErrors(win: Window, env: Environment, reportUncaught: (error: unknown) => void) {
  let listeners = 0;
  const addEventListener = win.addEventListener.bind(win);
  const removeEventListener = win.removeEventListener.bind(win);
  const report = (event: { error?: unknown; preventDefault(): void }) => {
    if (listeners === 0 && event.error != null) {
      reportUncaught(event.error);
      event.preventDefault();
    }
  };
  addEventListener("error", (event: { eventPhase: number } & Parameters<typeof report>[0]) => void (event.eventPhase === 2 && report(event)), true);
  addEventListener("error", (event: { eventPhase: number } & Parameters<typeof report>[0]) => void (event.eventPhase === 3 && report(event)));
  env.properties.get("addEventListener")!.set!(function (this: unknown, ...args: unknown[]) {
    if (args[0] === "error") listeners++;
    return addEventListener(...args);
  });
  env.properties.get("removeEventListener")!.set!(function (this: unknown, ...args: unknown[]) {
    if (args[0] === "error" && listeners > 0) listeners--;
    return removeEventListener(...args);
  });
  return () => void (listeners = 0);
}

/** `globalThis` keeps the runtime's AbortSignal (for fetch), but jsdom's addEventListener takes only its own. */
function acceptNativeAbortSignals(win: Window) {
  const controllers = new WeakMap<AbortSignal, AbortController>();
  const { AbortController: JSDOMAbortController, AbortSignal: JSDOMAbortSignal } = win;
  const original = win.EventTarget.prototype.addEventListener;
  win.EventTarget.prototype.addEventListener = function addEventListener(type: unknown, callback: unknown, options: any) {
    const signal = typeof options === "object" ? options?.signal : undefined;
    if (signal != null && !(signal instanceof JSDOMAbortSignal)) {
      let controller = controllers.get(signal);
      if (!controller) {
        const created: AbortController = (controller = new JSDOMAbortController());
        if (signal.aborted) created.abort(signal.reason);
        else signal.addEventListener("abort", () => created.abort(signal.reason));
        controllers.set(signal, created);
      }
      options = { ...options, signal: controller!.signal };
    }
    return original.call(this, type, callback, options);
  };
}

/** jsdom's Blob holds its bytes where only its implementation reaches them. */
function blobImplGetter(requireFromTest: (id: string) => any, win: Window): (blob: unknown) => any {
  for (const id of ["jsdom/lib/generated/idl/utils.js", "jsdom/lib/jsdom/living/generated/utils.js"]) {
    try {
      const { implForWrapper } = requireFromTest(id);
      if (typeof implForWrapper === "function") return implForWrapper;
    } catch {
      /* another version's layout */
    }
  }
  const implSymbol = Object.getOwnPropertySymbols(new win.Blob())[0];
  return (blob: any) => blob[implSymbol];
}

function createJSDOM(requireFromTest: (id: string) => any, exports: any, options: any, reportUncaught: (error: unknown) => void): Environment | string {
  const { CookieJar, JSDOM, ResourceLoader, VirtualConsole } = exports;
  if (typeof JSDOM !== "function") return "the package does not export JSDOM";
  const {
    html = "<!DOCTYPE html>",
    userAgent,
    url = "http://localhost:3000",
    contentType = "text/html",
    pretendToBeVisual = true,
    includeNodeLocations = false,
    runScripts = "dangerously",
    resources,
    console: forwardsConsole = false,
    cookieJar = false,
    ...restOptions
  } = options;
  let virtualConsole;
  if (forwardsConsole) {
    virtualConsole = new VirtualConsole();
    // jsdom 27 renamed sendTo() to forwardTo().
    if ("sendTo" in virtualConsole) virtualConsole.sendTo(console);
    else virtualConsole.forwardTo(console);
  }
  const dom = new JSDOM(html, {
    pretendToBeVisual,
    runScripts,
    url,
    virtualConsole,
    cookieJar: cookieJar ? new CookieJar() : undefined,
    includeNodeLocations,
    contentType,
    // jsdom 28 replaced ResourceLoader with an options object.
    ...(ResourceLoader ? { resources: resources ?? (userAgent ? new ResourceLoader({ userAgent }) : undefined), userAgent } : { resources: userAgent ? { userAgent } : resources }),
    ...restOptions,
  });
  const win = dom.window;
  acceptNativeAbortSignals(win);
  const env = windowProperties(win, []);
  env.forgetLastFile = catchWindowErrors(win, env, reportUncaught);
  // fetch() and URL.createObjectURL() are the runtime's: they get the bytes of jsdom's Blob and FormData.
  const getBlobImpl = blobImplGetter(requireFromTest, win);
  const NativeBlob = Blob;
  const NativeFormData = FormData;
  const NativeRequest = Request;
  const NativeURL = URL;
  const toNativeBlob = (blob: any) => {
    const impl = getBlobImpl(blob);
    // jsdom 28 renamed `_buffer` to `_bytes`.
    return new NativeBlob([impl._bytes ?? impl._buffer], { type: blob.type });
  };
  const toNativeFormData = (formData: any) => {
    const native = new NativeFormData();
    formData.forEach((value: any, key: string) => {
      if (value instanceof win.Blob) native.append(key, toNativeBlob(value), value.name);
      else native.append(key, value);
    });
    return native;
  };
  const compat = {
    Request: class extends NativeRequest {
      constructor(input: any, init?: RequestInit) {
        const body = init?.body;
        if (body instanceof win.Blob) init = { ...init, body: toNativeBlob(body) };
        else if (body instanceof win.FormData) init = { ...init, body: toNativeFormData(body) };
        super(input, init);
      }
      static [Symbol.hasInstance](instance: unknown) {
        return instance instanceof NativeRequest;
      }
    },
    URL: class extends NativeURL {
      static createObjectURL(blob: Blob) {
        return NativeURL.createObjectURL(blob instanceof win.Blob ? toNativeBlob(blob) : blob);
      }
      static [Symbol.hasInstance](instance: unknown) {
        return instance instanceof NativeURL;
      }
    },
  };
  addProperty(env, "jsdom", dataProperty(dom, true));
  addProperty(env, "Request", dataProperty(compat.Request, false));
  addProperty(env, "URL", dataProperty(compat.URL, false));
  addReportError(win, env);
  return env;
}

function createHappyDOM(exports: any, options: any): Environment | string {
  const Window = exports.GlobalWindow || exports.Window;
  if (typeof Window !== "function") return "the package does not export Window";
  const win = new Window({ ...options, console, url: options.url || "http://localhost:3000", settings: { ...options.settings, disableErrorCapturing: true } });
  const env = windowProperties(win, HAPPY_DOM_KEYS);
  addReportError(win, env);
  return env;
}

const isClosed = (win: Window) => win.closed || !win.document;

/** What is on `globalThis` now: the environment, and what its names had there before. */
type Entered = { name: string; id: string; environment: Environment; defined: string[]; originals: (PropertyDescriptor | undefined)[] };

/**
 * The run's environments: `setup` before each file loads gives it the one it asks for, `end` takes the last one's
 * names off `globalThis` once the run is done.
 */
export function testEnvironments(reportUncaught: (error: unknown) => void) {
  /** The windows by package and options, kept for the files that ask for them again. */
  const kept = new Map<string, Environment>();
  /** A package's error on loading, for every file that asks for it. */
  const failedToLoad = new Map<string, unknown>();
  let entered: Entered | undefined;

  const ownProperty = (key: string) => Object.getOwnPropertyDescriptor(globalThis, key);
  function putBack(key: string, original: PropertyDescriptor | undefined) {
    try {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete (globalThis as Record<string, unknown>)[key];
      return true;
    } catch {
      return false;
    }
  }

  /** Takes the environment's names off `globalThis`; what the files redefined stays for its next file. */
  function leave() {
    if (!entered) return;
    const { name, environment, defined, originals } = entered;
    entered = undefined;
    let stuck: string | undefined;
    defined.forEach((key, i) => {
      const ours = environment.properties.get(key)!;
      const current = ownProperty(key);
      if (current) environment.properties.set(key, current);
      else environment.properties.delete(key);
      if (putBack(key, originals[i])) return;
      if (!current || (current.get === ours.get && current.value === ours.value)) stuck ??= key;
    });
    if (stuck !== undefined) throw new Error(`Cannot tear down the "${name}" test environment: globalThis.${stuck} can no longer be redefined`);
  }

  function enter(name: string, id: string, environment: Environment): string | undefined {
    const defined: string[] = [];
    const originals: (PropertyDescriptor | undefined)[] = [];
    for (const key of environment.keys) {
      const descriptor = environment.properties.get(key);
      if (!descriptor) continue;
      const original = ownProperty(key);
      if (original?.configurable === false) continue;
      try {
        Object.defineProperty(globalThis, key, descriptor);
      } catch (error) {
        for (let j = defined.length; j--; ) putBack(defined[j], originals[j]);
        return `cannot define "${key}" on globalThis: ${(error as Error).message}`;
      }
      defined.push(key);
      originals.push(original);
    }
    environment.forgetLastFile?.();
    entered = { name, id, environment, defined, originals };
  }

  /** The window of `name` for `file` (a VFS path): kept, or made with the package the file resolves. Or why not. */
  function open(name: "jsdom" | "happy-dom", optionsText: string | undefined, file: string): { id: string; environment: Environment } | string {
    const createRequire = (globalThis as { __nodeBuiltins?: { module?: { createRequire(p: string): any } } }).__nodeBuiltins!.module!.createRequire;
    const requireFromTest = createRequire(`/${file}`);
    let packagePath: string;
    try {
      packagePath = requireFromTest.resolve(name);
    } catch {
      return `cannot find package "${name}"\nnote: to install it, run "bun add -d ${name}"`;
    }
    const id = `${packagePath}\n${optionsText ?? ""}`;
    const last = kept.get(id);
    if (last && !isClosed(last.window)) return { id, environment: last };
    // Which names a new window puts on globalThis depends on the ones there.
    leave();
    let options: unknown;
    try {
      options = optionsText === undefined ? undefined : JSON.parse(optionsText);
    } catch (error) {
      return `its options are not JSON: ${(error as Error).message}`;
    }
    if (failedToLoad.has(packagePath)) throw failedToLoad.get(packagePath);
    let exports;
    try {
      exports = requireFromTest(packagePath);
    } catch (error) {
      failedToLoad.set(packagePath, error);
      throw error;
    }
    const environment = name === "jsdom" ? createJSDOM(requireFromTest, exports, options ?? {}, reportUncaught) : createHappyDOM(exports, options ?? {});
    if (typeof environment === "string") return environment;
    kept.set(id, environment);
    return { id, environment };
  }

  return {
    /**
     * Before `file` loads: the environment `name` on `globalThis`. A message to warn with (`isFromComment`), or throws
     * one (the run's environment), when it can't be had.
     */
    setup(name: TestEnvironmentName, optionsText: string | undefined, file: string, isFromComment: boolean): string | undefined {
      if (name === "node") return void leave();
      // A preload made a DOM of its own.
      if (!entered && "document" in globalThis) return;
      let result;
      try {
        result = open(name, optionsText, file);
      } catch (error) {
        leave();
        if (!isFromComment) throw error;
        result = String((error as Error)?.message ?? error);
      }
      if (typeof result !== "string") {
        if (entered?.id === result.id) {
          result.environment.forgetLastFile?.();
          return;
        }
        leave();
        if ("document" in globalThis) return;
        result = enter(name, result.id, result.environment);
        if (result === undefined) return;
      } else leave();
      const message = `Cannot set up the "${name}" test environment for "/${file}": ${result}`;
      if (isFromComment) return message;
      throw new EnvironmentError(message);
    },
    /** The run is over: `globalThis` as it was. */
    end() {
      try {
        leave();
      } finally {
        // Their timers (jsdom's animation frames) end with them; Bun's process ends instead.
        for (const { window } of kept.values()) {
          try {
            if (window.happyDOM?.abort) void Promise.resolve(window.happyDOM.abort()).then(() => window.close?.(), () => {});
            else window.close?.();
          } catch {
            /* already closed */
          }
        }
        kept.clear();
        failedToLoad.clear();
      }
    },
  };
}

/** Setting up the run's environment failed: reported as the file's error, without a stack. */
export class EnvironmentError extends Error {}
