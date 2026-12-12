import { createEffect, createSignal, omit } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { Shown, Status } from "./session";

/**
 * The program's status as a pill: a dot colored by state, then the text, then what an activity is at (`45 of 210
 * packages`). The detail is left out of the accessibility tree: the pill is a live region, and a count that moves with
 * every package would be read out each time. The text ("Installing…") is announced once.
 */
export function StatusPill(props: JSX.HTMLAttributes<HTMLSpanElement> & { status: Shown }) {
  return (
    <span id="status" data-state={props.status.state} {...omit(props, "status")}>
      <span class="text">
        {props.status.detail ? props.status.text.replace(/…$/, "") : props.status.text}
        {props.status.detail && <span class="detail" aria-hidden="true">{` · ${props.status.detail}`}</span>}
      </span>
    </span>
  );
}

// How long a status stays up before the toast fades. Busy shows while it lasts and an error until the next change.
const LINGER: Partial<Record<Status["state"], number>> = { running: 3000, idle: 3000 };

/**
 * The status as a toast over the panes' bottom-right corner: each change shows it, and a
 * settled one fades after a moment. It stays mounted (hidden by CSS) so screen readers still hear each change.
 */
export function StatusToast(props: { status: Shown }) {
  const [hidden, setHidden] = createSignal(false);
  createEffect(
    () => props.status,
    (status) => {
      setHidden(false);
      const ms = LINGER[status.state];
      if (ms === undefined) return;
      const timer = setTimeout(() => setHidden(true), ms);
      return () => clearTimeout(timer);
    },
  );
  return <StatusPill class="toast" role="status" status={props.status} data-hidden={hidden() ? "" : undefined} />;
}
