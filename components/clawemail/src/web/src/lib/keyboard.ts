// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - `isEditableTarget` is ported from src/hooks/useHotkeys.ts:5-14 (read-only) together with the
//     `data-ignore-keyboard` opt-out the upstream keymap honours
//   - changes: the upstream hook owns the whole keymap inside the store; this file keeps only the
//     two pieces the ClawEmail shell needs on their own — the "is the user typing" guard (so
//     single-key shortcuts never eat text) and the overlay focus stack that makes Escape close the
//     most recently opened surface. No store coupling, no Tauri/desktop hotkeys, no flow/todo modes.
// Upstream project: github.com/peng2132/WaftMail — src/hooks/useHotkeys.ts (Apache-2.0).

/** Anything inside this subtree (or any editable control) keeps its own keystrokes. */
export const IGNORE_KEYBOARD_ATTR = "data-ignore-keyboard";

/**
 * True when the event would edit text: an input/textarea/select, a contenteditable host,
 * a textbox/combobox role, or anything explicitly marked `data-ignore-keyboard`
 * (ported from useHotkeys.ts:5-14).
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(`[${IGNORE_KEYBOARD_ATTR}]`)) return true;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  const role = target.getAttribute("role");
  return role === "textbox" || role === "combobox";
}

/** True for Cmd on Apple platforms and Ctrl elsewhere — the same pair upstream accepts. */
export function isPrimaryModifier(event: KeyboardEvent | React.KeyboardEvent): boolean {
  return event.metaKey || event.ctrlKey;
}

/** `⌘` / `Ctrl`, for shortcut hints that are not rendered through KeyCap. */
export const PRIMARY_MODIFIER_LABEL =
  typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform) ? "⌘" : "Ctrl";

/**
 * Last-opened-wins overlay bookkeeping. Radix dialogs mount in DOM order, not z-order, so a
 * plain flag-by-flag Escape chain would close a background modal first; the stack keeps the
 * opening order and lets Escape pop exactly one surface.
 *
 * The stack is deliberately imperative (a ref-held instance): pushing/popping must not
 * re-render the shell, and every overlay is still rendered from its own state flag.
 */
export class OverlayStack<T extends string = string> {
  private items: T[] = [];

  push(id: T): void {
    this.items = this.items.filter((item) => item !== id);
    this.items.push(id);
  }

  remove(id: T): void {
    this.items = this.items.filter((item) => item !== id);
  }

  /** The surface Escape should close next, or undefined when no overlay is open. */
  top(): T | undefined {
    return this.items[this.items.length - 1];
  }

  has(id: T): boolean {
    return this.items.includes(id);
  }

  get size(): number {
    return this.items.length;
  }

  clear(): void {
    this.items = [];
  }
}

/** Index movement for J/K navigation: clamps instead of wrapping, like the upstream list. */
export function stepIndex(current: number, delta: number, length: number): number {
  if (length <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : length - 1;
  return Math.min(length - 1, Math.max(0, current + delta));
}
