// The run's state and console as a script driving the page reads them (an agent checking a reproduction, a test): the
// console itself is a terminal, whose text wraps mid-word and lives in a canvas-like grid. guides/agent-repro.md
// documents these:
//   <html data-run-state="idle|busy|running|error" data-run-status="Exited with code 1" data-exit-code="1">
//   window "runbun:status" event, detail { state, text, exitCode }
//   <div id="console-lines" hidden>: one <div data-level="log|error|warn|sys|…"> per console line, without colors
import type { Status } from "./ui/session";

/** Lines kept: a program that logs forever drops its oldest ones. */
const MAX_LINES = 5000;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

// Clearing the screen (Bun's console.clear() writes ESC[2J ESC[3J ESC[H), with the cursor-home that follows it.
// eslint-disable-next-line no-control-regex
const SCREEN_CLEAR = /\x1b\[[23]J(?:\x1b\[[23]J)*(?:\x1b\[H)?/g;

/** What `text` writes after the last time it clears the screen, or undefined if it doesn't. */
export function afterScreenClear(text: string): string | undefined {
  if (!text.includes("\x1b[")) return undefined;
  let end = -1;
  for (const m of text.matchAll(SCREEN_CLEAR)) end = m.index + m[0].length;
  return end < 0 ? undefined : text.slice(end);
}

let box: HTMLElement | undefined;
/** The partial line written so far (a program's `process.stdout.write` without a newline), and its level. */
let pending: { level: string; text: string } | undefined;
let exitCode: number | undefined;

function lines(): HTMLElement | undefined {
  if (typeof document === "undefined") return undefined;
  if (!box || !box.isConnected) {
    box = document.getElementById("console-lines") ?? Object.assign(document.createElement("div"), { id: "console-lines", hidden: true });
    if (!box.isConnected) document.body.append(box);
  }
  return box;
}

function append(level: string, text: string) {
  const el = lines();
  if (!el) return;
  const line = document.createElement("div");
  line.dataset.level = level;
  line.textContent = text;
  el.append(line);
  while (el.childElementCount > MAX_LINES) el.firstElementChild!.remove();
}

/** A console write (boot.ts log): complete lines become elements; a partial one waits for its newline. */
export function recordLine(level: string, text: string, partial: boolean) {
  // A cleared screen: only what comes after it is on the console.
  const cleared = afterScreenClear(text);
  if (cleared !== undefined) {
    clearLines();
    text = cleared;
    if (!text && partial) return;
  }
  let rest = (pending ? pending.text : "") + text.replace(ANSI, "");
  const lvl = pending?.level ?? level;
  pending = undefined;
  const parts = rest.split("\n");
  rest = parts.pop()!;
  for (const p of parts) append(lvl, p.replace(/\r$/, ""));
  if (partial) {
    if (rest) pending = { level: lvl, text: rest };
  } else if (rest || !parts.length) append(lvl, rest);
}

/** The console was cleared (Clear, a restart). */
export function clearLines() {
  pending = undefined;
  lines()?.replaceChildren();
}

/** The code the last run exited with; undefined while one runs or none has ended. */
export function recordExit(code: number | undefined) {
  exitCode = code;
  const root = typeof document === "undefined" ? undefined : document.documentElement;
  if (root) code === undefined ? delete root.dataset.exitCode : (root.dataset.exitCode = String(code));
}

/** The status the header shows. */
export function recordStatus(s: Status) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.runState = s.state;
  root.dataset.runStatus = s.text;
  window.dispatchEvent(new CustomEvent("runbun:status", { detail: { state: s.state, text: s.text, exitCode } }));
}
