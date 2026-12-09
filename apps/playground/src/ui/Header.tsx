import { For, Show, createSignal, onSettled, untrack, useContext } from "solid-js";
import { ToggleGroup } from "@kobalte/core/toggle-group";
import "@runbun/ui/css/segmented.css";
import { DOCS, REPO } from "../base";
import { debugSession } from "../debugSession";
import { chordKeys, keysFor } from "../keymap";
import { HOSTING } from "../hosting";
import { themeState, watchTheme } from "../theme";
import { AppContext, type App } from "./context";
import { AutosaveTip } from "./EditorPane";
import { LocalBunSetup } from "./LocalBunSetup";
import { ProjectPicker } from "./ProjectPicker";
import { ShareMenu } from "./ShareMenu";
import { Settings } from "./Settings";
import { Shortcuts } from "./Shortcuts";
import { Storage } from "./Storage";
import { ThemePicker } from "./ThemePicker";
import { Title } from "./Title";
import { Menu, MenuItem, MenuTrigger } from "@runbun/ui/solid/Menu";
import { Tip } from "@runbun/ui/solid/Tip";
import { Button } from "@runbun/ui/solid/Button";
import { Dialog, DialogActions, DialogClose, DialogDescription, DialogTitle } from "@runbun/ui/solid/Dialog";

const CANT_RUN = "This browser can't run code here";

/** Where and how Run runs the project: the header's segmented switch (RunMode). */
type Mode = "browser" | "fast" | "vm" | "local";

/**
 * Run in: Browser · Fast · VM · Local, on the full playground; a running program starts again in the mode chosen.
 *   - Browser: the in-browser runtime. Fast: the same with the fast path (fastPath.ts), for browser-only projects; one
 *     that doesn't qualify runs as Browser, and the segment says so.
 *   - VM: real Bun in a Linux VM in this tab (vmBun.ts, beta); the first choice boots it. One that stopped: reload.
 *   - Local: Bun on this machine (`bunx @runbun/connect`); without a runner, a click opens LocalBunSetup instead.
 * The VM and a runner on this machine share the runner slot (boot.ts): VM only shows where no runner was asked for.
 */
function RunMode(props: { rt: NonNullable<App["runtime"]> }) {
  // The same runtime object for as long as the <Show> around this renders it: read once.
  const rt = untrack(() => props.rt);
  const ws = useContext(AppContext).workspace;
  /** The setup dialog, for Local with no runner connected. */
  const [setup, setSetup] = createSignal(false);
  /** The VM's state: "off" until asked for, then the runner slot's. */
  const vm = () => (rt.vm.on() ? rt.local() : "off");
  /** The runner on this machine's state: none while the slot is the VM's. */
  const local = () => (rt.vm.on() ? "none" : rt.local());
  const mode = (): Mode => (rt.current() === "local" ? (rt.vm.on() ? "vm" : "local") : ws.fast() ? "fast" : "browser");
  const bun = () => rt.info()?.bun;

  function choose(next: Mode) {
    if (next === mode()) return;
    if (next === "browser" || next === "fast") {
      ws.setFast(next === "fast");
      if (rt.current() === "local") void rt.switchTo("browser");
    } else if (next === "vm") {
      const s = vm();
      if (s === "off") void rt.vm.set(true);
      else if (s === "connected") void rt.switchTo("local");
      else if (s !== "connecting") location.reload();
    } else if (local() === "connected") void rt.switchTo("local");
    else setSetup(true);
  }

  const tips: Record<Mode, () => string> = {
    browser: () => (rt.browserOk ? "Run in the browser: Bun's APIs in this page's JavaScript engine." : CANT_RUN),
    fast: () => {
      if (!rt.browserOk) return CANT_RUN;
      const fell = mode() === "fast" && rt.fastUsed() === false;
      return `${fell ? "This project can't use the fast path (the console says why), so it ran in the browser. " : ""}Fast path (experimental): browser-only projects run without an install, packages from esm.sh, no dev server. Applies on the next Run.`;
    },
    vm: () => {
      switch (vm()) {
        case "off":
          return "Run with the real Bun, in a Linux VM in this tab (beta). The first start downloads about 70 MB.";
        case "connecting":
          return "Starting the real Bun in a Linux VM in this tab…";
        case "connected":
          return `The real Bun${bun() ? ` ${bun()}` : ""}, in a Linux VM in this tab (beta).`;
      }
      return "The VM stopped or didn't start (see the console). Click to reload the page and start it again.";
    },
    local: () => {
      switch (local()) {
        case "connecting":
          return "Connecting to the runner on this machine…";
        case "lost":
          return "The runner isn't reachable. Click to see how to start it.";
        case "none":
          return "Run with Bun on this machine. Click to set up.";
      }
      return `Bun${bun() ? ` ${bun()}` : ""} on this machine, sandbox ${rt.info()?.sandbox ?? ""}.`;
    },
  };
  const segments: { mode: Mode; label: string; icon: () => string; show: () => boolean; disabled: () => boolean; state?: () => string }[] = [
    { mode: "browser", label: "Browser", icon: () => "i-lucide-globe", show: () => true, disabled: () => !rt.browserOk },
    {
      mode: "fast",
      label: "Fast",
      icon: () => (mode() === "fast" && rt.fastUsed() === false ? "i-lucide-zap-off" : "i-lucide-zap"),
      show: () => true,
      disabled: () => !rt.browserOk,
      state: () => (mode() === "fast" && rt.fastUsed() === false ? "fallback" : "ok"),
    },
    { mode: "vm", label: "VM", icon: () => (vm() === "lost" || vm() === "none" ? "i-lucide-box-select" : "i-lucide-box"), show: () => rt.vm.supported(), disabled: () => vm() === "connecting", state: vm },
    { mode: "local", label: "Local", icon: () => (local() === "lost" ? "i-lucide-unplug" : "i-lucide-cpu"), show: () => HOSTING.localRunner, disabled: () => local() === "connecting", state: local },
  ];

  return (
    <>
      <ToggleGroup id="run-mode" class="segmented" aria-label="Run in" value={mode()} onChange={(v) => v && choose(v as Mode)}>
        <For each={segments.filter((s) => s.show())}>
          {(s) => (
            <Tip as={ToggleGroup.Item} value={s.mode} disabled={s.disabled()} data-state={s.state?.()} tip={tips[s.mode]()}>
              <i class={s.icon()} aria-hidden="true" />
              {/* Zen mode: the icon alone, the name for screen readers. */}
              <span class={ws.zen() ? "sr-only" : undefined}>{s.label}</span>
            </Tip>
          )}
        </For>
      </ToggleGroup>
      <LocalBunSetup open={setup()} onOpenChange={setSetup} lost={local() === "lost"} browserOk={rt.browserOk} />
      {/* Someone else's project (a share link, a GitHub repo) runs natively only once the reader agrees (boot.ts). */}
      <Dialog open={rt.asking() !== undefined} onOpenChange={(open) => !open && rt.answer(false)}>
        <DialogTitle>Run {rt.asking()} on this machine?</DialogTitle>
        <DialogDescription>
          This is someone else's code. Local Bun runs it sandboxed. It can't read your home folder or write outside the
          project, but it can use the network, including other services on this machine and your local network.
          {rt.browserOk ? " In the browser it can reach neither." : ""}
        </DialogDescription>
        <DialogActions>
          <DialogClose>{rt.browserOk ? "Stay in the browser" : "Don't run"}</DialogClose>
          <Button primary onClick={() => rt.answer(true)}>
            Run on this machine
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

/**
 * A branded host's logo and name (the hosting file's `brand`) where runbun has its dumpling and the visit's random
 * name: the logo for the scheme in effect, linking to the brand's home if it names one.
 */
function Brand(props: { brand: NonNullable<typeof HOSTING.brand> }) {
  const brand = untrack(() => props.brand);
  const [dark, setDark] = createSignal(themeState().resolvedColorScheme === "dark");
  onSettled(() => watchTheme((s) => setDark(s.resolvedColorScheme === "dark")));
  const mark = (
    <>
      <img class="brand-logo" src={(dark() && brand.logoDark) || brand.logo} alt="" />
      <span id="title" aria-hidden="true">
        <Title />
      </span>
    </>
  );
  return (
    <div class="title brand">
      {brand.home ? (
        <a href={brand.home} target="_blank" rel="noopener" aria-label={`${HOSTING.name}: home page (opens in a new tab)`}>
          {mark}
        </a>
      ) : (
        mark
      )}
      <h1 class="sr-only">{HOSTING.name}</h1>
    </div>
  );
}

export function Header() {
  const app = useContext(AppContext);
  const s = app.session;
  const ws = app.workspace;

  return (
    <>
      {/* The h1 holds only the page's stable name, so crawlers don't read it run into this visit's random one. */}
      <Show
        when={HOSTING.brand}
        fallback={
          <div class="title">
            <span class="logo" aria-hidden="true" />
            <h1 class="sr-only">Bun Playground: run Bun in your browser</h1>
            <span id="title" aria-hidden="true">
              <Title />
            </span>
          </div>
        }
      >
        {(brand) => <Brand brand={brand()} />}
      </Show>
      <ProjectPicker />
      {/* Startup installs and runs the project itself, so Run and Install ignore clicks until it's done (no greying out meanwhile). */}
      <span id="run-group">
        <Tip
          id="run"
          tip={s.canRun ? "Run the project" : CANT_RUN}
          keys={s.canRun ? keysFor("run").map(chordKeys) : undefined}
          disabled={!s.canRun || !!s.busy.run}
          onClick={() => s.ready() && app.run()}
        >
          <i class="i-lucide-play" aria-hidden="true" /> Run
        </Tip>
        {/* Its only item, Install, is in the command palette too (and the status bar, when something's missing): zen leaves it out. */}
        <Show when={!ws.zen()}>
          <Menu
            placement="bottom-start"
            trigger={
              <Tip as={MenuTrigger} id="run-more" disabled={!s.canRun} tip={s.canRun ? "More" : CANT_RUN} aria-label="More run actions">
                <i class="i-lucide-chevron-down" aria-hidden="true" />
              </Tip>
            }
          >
            <MenuItem icon="i-lucide-download" label="Install dependencies" disabled={!!s.busy.install} onSelect={() => s.ready() && app.install()} />
          </Menu>
        </Show>
      </span>
      {/* The step debugger (a prototype): only where it works, not on the content origin (bwc-4i8.40). Zen leaves it to
          the status bar's bug. */}
      <Show when={debugSession.available() && !ws.zen()}>
        <Tip
          id="debug"
          aria-pressed={debugSession.enabled() ? "true" : "false"}
          tip={debugSession.enabled() ? "Runs pause at breakpoints (click a line number). Click to turn off." : "Run with the step debugger. Click to turn on."}
          onClick={() => debugSession.setEnabled(!debugSession.enabled())}
        >
          <i class="i-lucide-bug" aria-hidden="true" /> Debug
        </Tip>
      </Show>
      <Show when={app.runtime}>{(rt) => <RunMode rt={rt()} />}</Show>
      {/* What a save does: when edits save, and whether a save restarts the program. Icons only; the tooltips say which.
          Zen leaves them to Settings, as it does Docs, GitHub and the shortcuts (the command palette has those). */}
      <Show when={!ws.zen()}>
        <span id="save-group">
          <Tip
            id="autosave"
            aria-label="Auto-save"
            aria-pressed={ws.autosave() ? "true" : "false"}
            tip={<AutosaveTip on={ws.autosave()} />}
            onClick={() => ws.setAutosave(!ws.autosave())}
          >
            <i class={ws.autosave() ? "i-lucide-save" : "i-lucide-save-off"} aria-hidden="true" />
          </Tip>
          <Tip
            id="watch"
            aria-label="Restart on save"
            aria-pressed={ws.watch() ? "true" : "false"}
            tip={ws.watch() ? "Restarts on every save (bun --watch). Click to turn off." : "Restarts only on Run. Click to restart on every save."}
            onClick={() => ws.setWatch(!ws.watch())}
          >
            <i class={ws.watch() ? "i-lucide-refresh-cw" : "i-lucide-refresh-cw-off"} aria-hidden="true" />
          </Tip>
        </span>
        <Tip as="a" id="docs" href={DOCS} target="_blank" rel="noopener" tip="Documentation (opens in a new tab)">
          <i class="i-lucide-book-open" aria-hidden="true" /> Docs
        </Tip>
        <Tip as="a" id="github" href={REPO} target="_blank" rel="noopener" aria-label="Source code on GitHub" tip="Source code on GitHub (opens in a new tab)">
          <i class="i-lucide-github" aria-hidden="true" />
        </Tip>
      </Show>
      <Tip id="share" popovertarget="share-menu" tip="Share this project">
        <i class="i-lucide-share-2" aria-hidden="true" />
        <span class={ws.zen() ? "sr-only" : undefined}>Share</span>
      </Tip>
      <ShareMenu />
      <Show when={app.storage}>
        <Storage id="storage" />
      </Show>
      {/* Kept mounted in zen, hidden by CSS: the command palette opens its dialog. */}
      <Shortcuts id="shortcuts" />
      <Settings id="settings" />
      <ThemePicker />
    </>
  );
}
