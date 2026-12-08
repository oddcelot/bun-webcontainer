import { Show } from "solid-js";

/** A status bar item's text, or (`iconOnly`, zen mode) its icon with the text for screen readers. */
export function Label(props: { icon: string; text: string; iconOnly: boolean }) {
  return (
    <Show when={props.iconOnly} fallback={props.text}>
      <i class={props.icon} aria-hidden="true" />
      <span class="sr-only">{props.text}</span>
    </Show>
  );
}
