import type { ITheme, Terminal } from "@xterm/xterm";
import type { ThemeLike } from "@pierre/theming";
import { onTheme } from "./theme";
import { afterScreenClear } from "./runState";

// The console pane as an xterm.js terminal, so ANSI output renders. xterm loads once the pane is attached;
// lines logged before that are written once it's open.

const LEVEL_SGR: Record<string, string> = { error: "31", warn: "33", sys: "34" };
const MAX_LINES = 5000;

/**
 * xterm's DOM renderer keeps CSS colors as written (`color(display-p3 ...)` too), but its parser throws on
 * translucent colors other than hex and rgba(); turn those into rgba().
 */
function cssColor(color: string | undefined): string | undefined {
  color = color?.trim();
  if (!color || /^(#|rgba?\()/i.test(color)) return color || undefined;
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  return a === 255 ? color : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

/** `color` at `alpha` opacity, as rgba (xterm's theme takes plain colors, not color-mix()). */
function withAlpha(color: string, alpha: number): string | undefined {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = color.trim();
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** Background and foreground match the other panes (style.css's --bg/--fg); the palette is the theme's ANSI colors. */
function terminalTheme(theme: ThemeLike): ITheme {
  const c = theme.colors ?? {};
  const root = getComputedStyle(document.documentElement);
  const ansi = (name: string) => cssColor(c[`terminal.ansi${name}`]);
  return {
    background: cssColor(root.getPropertyValue("--bg")),
    foreground: cssColor(root.getPropertyValue("--fg")),
    cursor: cssColor(root.getPropertyValue("--fg")),
    selectionBackground: cssColor(c["terminal.selectionBackground"] ?? c["editor.selectionBackground"]),
    // style.css's --scrollbar and --scrollbar-hover.
    scrollbarSliderBackground: withAlpha(root.getPropertyValue("--fg"), 0.22),
    scrollbarSliderHoverBackground: withAlpha(root.getPropertyValue("--fg"), 0.38),
    scrollbarSliderActiveBackground: withAlpha(root.getPropertyValue("--fg"), 0.5),
    // The overview ruler (it sizes the scrollbar, below) outlines itself with a 1px line in the foreground color.
    overviewRulerBorder: withAlpha(root.getPropertyValue("--fg"), 0),
    black: ansi("Black"),
    red: ansi("Red"),
    green: ansi("Green"),
    yellow: ansi("Yellow"),
    blue: ansi("Blue"),
    magenta: ansi("Magenta"),
    cyan: ansi("Cyan"),
    white: ansi("White"),
    brightBlack: ansi("BrightBlack"),
    brightRed: ansi("BrightRed"),
    brightGreen: ansi("BrightGreen"),
    brightYellow: ansi("BrightYellow"),
    brightBlue: ansi("BrightBlue"),
    brightMagenta: ansi("BrightMagenta"),
    brightCyan: ansi("BrightCyan"),
    brightWhite: ansi("BrightWhite"),
  };
}

const format = (level: string, text: string) =>
  LEVEL_SGR[level] ? `\x1b[${LEVEL_SGR[level]}m${text}\x1b[0m\r\n` : `${text}\x1b[0m\r\n`;

/** `index.ts:3:7`, `/src/app.tsx:12`: after a space, `(` or a line's start, so a URL's path isn't one. */
const LOCATION = /(?<=^|[\s(])(\/?[\w.@\-/]*\.(?:[cm]?[jt]sx?|json|css|html|md)):(\d+)(?::(\d+))?/g;

const PROMPT = "\x1b[32m❯\x1b[0m ";
/** Columns a string takes in the terminal: escape sequences none, wide (CJK, emoji) characters two. */
function width(s: string): number {
  let n = 0;
  for (const ch of s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")) {
    const c = ch.codePointAt(0)!;
    n += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
  }
  return n;
}

/** The prompt, with the shell's folder before it once it isn't the project's root (`src ❯`). */
const promptFor = (cwd: string) => (cwd === "/" ? PROMPT : `\x1b[34m${cwd.slice(1)}\x1b[0m ${PROMPT}`);
// One input unit: an escape sequence (arrows, Home/End, Delete) or a single character.
const TOKENS = /\x1b\[[0-9;]*[A-Za-z~]|\x1bO[A-Z]|[\s\S]/gu;

/**
 * A prompt with line editing (arrows, Home/End, history, Ctrl+A/E/U/C/L, paste). `onCommand` runs each
 * entered line; the prompt comes back when it settles. Output logged meanwhile prints above the prompt.
 * Ctrl+C on an empty line calls `onInterrupt` (stop the server, like a shell's SIGINT). A `file.ts:3:7` location (in a
 * stack trace, an error) is a link when `isFile` knows the file; clicking it calls `onLocation`.
 */
export function createConsole(
  { onCommand, onInput, onResize, onInterrupt, onClear, isFile, onLocation, cwd = () => "/" }: {
    onCommand: (line: string) => Promise<void>;
    /** While the program reads its stdin (see `reading`), each entered line goes here as UTF-8 with its newline; null is Ctrl+D (end of input). */
    onInput?: (data: Uint8Array | null) => void;
    /** The terminal's size in characters, when it opens and each time it changes. */
    onResize?: (cols: number, rows: number) => void;
    /** The shell's folder, shown in the prompt. */
    cwd?: () => string;
    onInterrupt: () => void;
    onClear: () => void;
    /** Whether `path` is a project file (only those locations are links). */
    isFile: (path: string) => boolean;
    /** Opens `path` at a 1-based line and column. */
    onLocation: (path: string, line: number, column: number) => void;
  },
) {
  const lines: string[] = [];
  let term: Terminal | undefined;
  let input = "";
  let cursor = 0;
  let busy = false;
  /** The program is waiting for input on its stdin: Enter sends the line to it instead of running it as a command. */
  let reading = false;
  /**
   * The program put stdin in raw mode (`process.stdin.setRawMode(true)`), as a TUI does: every key goes to it as the bytes
   * a terminal sends, at once, with no line editing and no echo (Ctrl+C and Ctrl+D too), and its output is written as it is.
   */
  let raw = false;
  /** Output that ended mid-line (a prompt such as `Name? `), still on its row: what is typed continues it. */
  let pending = "";
  const history: string[] = [];
  let recall = 0; // index into history; history.length = the line being typed

  const push = (line: string) => {
    lines.push(line);
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  };
  /** The row of the drawn prompt the cursor is on: a long line wraps, and redrawing starts from its first row. */
  let drawnRow = 0;
  /** Back to the prompt's first row, and everything from there down cleared. */
  const erase = () => {
    const up = drawnRow;
    drawnRow = 0;
    return (up ? `\x1b[${up}A` : "") + "\r\x1b[J";
  };
  /** The prompt and the line typed so far, with the cursor where it is in the line (on whichever row that is). */
  const promptLine = () => {
    const prompt = prefix();
    const cols = term?.cols ?? 80;
    const total = width(prompt) + width(input);
    const at = width(prompt) + width(input.slice(0, cursor));
    // A line ending exactly at the edge leaves xterm's cursor waiting to wrap: a space then a backspace puts it on the next row.
    let out = erase() + prompt + input + (total && total % cols === 0 ? " \b" : "");
    const endRow = Math.floor(total / cols);
    const row = Math.floor(at / cols);
    const col = at % cols;
    if (endRow > row) out += `\x1b[${endRow - row}A`;
    out += "\r" + (col ? `\x1b[${col}C` : "");
    drawnRow = row;
    return out;
  };
  /** What starts the row being typed on: unfinished program output, else the shell's prompt (none while a command runs). */
  const prefix = () => pending || (busy && !reading ? "" : promptFor(cwd()));
  const live = () => !raw && (!busy || reading);
  const redraw = () => live() && term?.write(promptLine());

  /** The typed line goes to the program's stdin, echoed in the output as a terminal would. */
  function send(text: string, newline: boolean) {
    const echo = text + (newline ? "\r\n" : "");
    term?.write(erase() + pending + echo);
    push(echo);
    // Unfinished output stays on its row when the line was sent without its newline (Ctrl+D).
    if (newline) pending = "";
    else pending += text;
    input = "";
    cursor = 0;
    onInput?.(new TextEncoder().encode(text + (newline ? "\n" : "")));
    redraw();
  }

  async function enter() {
    if (reading) return send(input, true);
    const line = input.trim();
    term?.write(erase() + prefix() + input + "\r\n");
    pending = "";
    input = "";
    cursor = 0;
    if (line && history.at(-1) !== line) history.push(line);
    recall = history.length;
    if (line) {
      busy = true;
      try {
        await onCommand(line);
      } finally {
        busy = false;
      }
    }
    redraw();
  }

  function key(t: string) {
    if (t === "\r" || t === "\n") return void enter();
    if (busy && !reading) return t === "\x03" && onInterrupt();
    if (reading && t === "\x04") {
      // Ctrl+D: what is typed goes as it is, and on an empty line it is the end of input.
      if (input) return send(input, false);
      onInput?.(null);
      return;
    }
    if (reading && t === "\x03") {
      term?.write(erase() + prefix() + input + "^C\r\n");
      pending = "";
      input = "";
      cursor = 0;
      return onInterrupt();
    }
    switch (t) {
      case "\x7f": // Backspace
      case "\b":
        if (cursor > 0) (input = input.slice(0, cursor - 1) + input.slice(cursor)), cursor--;
        break;
      case "\x1b[3~": // Delete
        input = input.slice(0, cursor) + input.slice(cursor + 1);
        break;
      case "\x1b[D":
        cursor = Math.max(0, cursor - 1);
        break;
      case "\x1b[C":
        cursor = Math.min(input.length, cursor + 1);
        break;
      case "\x1b[H":
      case "\x1bOH":
      case "\x01":
        cursor = 0;
        break;
      case "\x1b[F":
      case "\x1bOF":
      case "\x05":
        cursor = input.length;
        break;
      case "\x1b[A":
      case "\x1b[B":
        recall = Math.max(0, Math.min(history.length, recall + (t === "\x1b[A" ? -1 : 1)));
        input = history[recall] ?? "";
        cursor = input.length;
        break;
      case "\x15": // Ctrl+U
        input = input.slice(cursor);
        cursor = 0;
        break;
      case "\x03": // Ctrl+C
        if (!input) onInterrupt();
        term?.write(erase() + prefix() + input + "^C\r\n");
        pending = "";
        input = "";
        cursor = 0;
        break;
      case "\x0c": // Ctrl+L
        onClear();
        return;
      default:
        if (t < " " || t.startsWith("\x1b")) return;
        input = input.slice(0, cursor) + t + input.slice(cursor);
        cursor += t.length;
    }
    redraw();
  }

  const xterm = () =>
    Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/addon-web-links"),
      import("@xterm/addon-unicode-graphemes"),
      import("@xterm/xterm/css/xterm.css"),
    ]);
  let latest: ThemeLike | undefined;
  let resize: ResizeObserver | undefined;

  async function open(el: HTMLElement, attached: () => boolean): Promise<Terminal | undefined> {
    const [{ Terminal }, { FitAddon }, { WebLinksAddon }, { UnicodeGraphemesAddon }] = await xterm();
    if (!attached()) return;
    // style.css's --font-mono, which a host can override (the embed's vars), like the editor's font.
    const mono = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim();
    const next = new Terminal({
      theme: terminalTheme(latest!),
      fontSize: 12,
      fontFamily: mono || "Menlo, Consolas, 'DejaVu Sans Mono', monospace",
      convertEol: true,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: MAX_LINES,
      allowProposedApi: true, // the graphemes addon sets unicode.activeVersion
      // Sizes the scrollbar too (xterm's default is 14px), matching the other panes' thin ones. Nothing draws
      // decorations, so the ruler itself stays empty.
      overviewRuler: { width: 8 },
    });
    const fit = new FitAddon();
    for (const addon of [fit, new WebLinksAddon(), new UnicodeGraphemesAddon()]) next.loadAddon(addon);
    next.open(el);
    next.registerLinkProvider({
      provideLinks(y, done) {
        const text = next.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        const links = [...text.matchAll(LOCATION)].flatMap((m) => {
          const [all, path, line, column] = m;
          if (!isFile(path)) return [];
          return [{
            range: { start: { x: m.index + 1, y }, end: { x: m.index + all.length, y } },
            text: all,
            activate: () => onLocation(path, Number(line), Number(column ?? 1)),
          }];
        });
        done(links.length ? links : undefined);
      },
    });
    fit.fit();
    resize = new ResizeObserver(() => fit.fit());
    resize.observe(el);
    next.onData((data) => {
      // Raw mode: the bytes the terminal sends, as they are (a paste too), with nothing handled here.
      if (raw) return onInput?.(new TextEncoder().encode(data));
      for (const [t] of data.matchAll(TOKENS)) key(t);
    });
    next.onResize(({ cols, rows }) => onResize?.(cols, rows));
    onResize?.(next.cols, next.rows);
    // The transcript replays into every terminal that opens, so output logged before it (or into one that
    // was replaced) isn't lost.
    if (lines.length) next.write(lines.join(""));
    term = next;
    drawnRow = 0;
    redraw();
    return next;
  }

  let detach: (() => void) | undefined;

  const api = {
    /**
     * Opens the terminal in `el` (on the first theme; later ones restyle it in place). Returns the detach.
     * One element at a time: Solid can run the pane's setup for a render it then discards, and a new attach
     * replaces the last, so the terminal that receives output and themes is the one on screen.
     */
    attach(el: HTMLElement) {
      detach?.();
      let attached = true;
      let mine: Terminal | undefined;
      let opening: Promise<unknown> | undefined;
      const untheme = onTheme((_, theme) => {
        latest = theme;
        if (mine) mine.options.theme = terminalTheme(theme);
        else opening ??= open(el, () => attached).then((t) => void (mine = t));
      });
      const off = () => {
        if (!attached) return;
        attached = false;
        untheme();
        resize?.disconnect();
        mine?.dispose();
        if (term === mine) term = undefined;
        if (detach === off) detach = undefined;
      };
      return (detach = off);
    },
    /**
     * `partial`: `text` is not a whole line (no newline after it): it stays on the row for what comes next, and what is
     * typed meanwhile (see `reading`) goes after it.
     */
    log(level: string, text: string, partial = false) {
      // A program that clears the screen (console.clear()) clears the console, scrollback included; what it writes after
      // that prints on the cleared screen. In raw mode the program draws the screen itself, so the terminal takes it.
      const cleared = raw ? undefined : afterScreenClear(text);
      if (cleared !== undefined) {
        api.clear();
        text = cleared;
        if (!text && partial) return;
      }
      if (raw) {
        // The program draws the screen itself: its text as it wrote it (a reset after each write would cut off its colors).
        const sgr = LEVEL_SGR[level];
        const out = (sgr && text ? `\x1b[${sgr}m${text}\x1b[0m` : text) + (partial ? "" : "\r\n");
        push(out);
        term?.write(out);
        return;
      }
      // A message ends an unfinished line: it starts on a row of its own.
      if (level === "sys" && pending) text = "\n" + text;
      const sgr = LEVEL_SGR[level];
      const paint = (t: string) => (sgr && t ? `\x1b[${sgr}m${t}\x1b[0m` : t);
      const line = partial ? paint(text) + (sgr ? "" : "\x1b[0m") : format(level, text);
      push(line);
      // Above the prompt: clear its row (the unfinished output is part of it), print, draw it again.
      const row = live() ? erase() + pending : "";
      pending = !partial ? "" : text.includes("\n") ? paint(text.slice(text.lastIndexOf("\n") + 1)) : pending + paint(text);
      if (!term) return;
      term.write(row + line);
      redraw();
    },
    /** Whether the program waits for input on its stdin: Enter sends the line to it, Ctrl+D ends the input. */
    reading(on: boolean) {
      if (on === reading) return;
      reading = on;
      if (raw) return;
      // Not reading any more with a command still running: what was typed has nowhere to go.
      if (!on && busy) {
        input = "";
        cursor = 0;
        term?.write(erase() + pending);
        return;
      }
      redraw();
    },
    /** Whether the program reads raw keys (see `raw`). Leaving raw mode puts the cursor back and the prompt after the output. */
    rawMode(on: boolean) {
      if (on === raw) return;
      if (on) {
        // What was typed ahead is dropped; the row the prompt was on stays as the program's output continues it.
        term?.write(erase() + pending);
        input = "";
        cursor = 0;
        pending = "";
        raw = true;
        return;
      }
      raw = false;
      // Cursor shown and colors reset, as a terminal does when the program that changed them is gone; the prompt starts a row.
      const out = "\x1b[?25h\x1b[0m" + (term && term.buffer.active.cursorX > 0 ? "\r\n" : "");
      push(out);
      term?.write(out);
      drawnRow = 0;
      redraw();
    },
    clear() {
      lines.length = 0;
      pending = "";
      term?.clear();
      term?.write("\x1b[2J\x1b[H");
      drawnRow = 0;
      redraw();
    },
    focus: () => term?.focus(),
  };
  return api;
}
