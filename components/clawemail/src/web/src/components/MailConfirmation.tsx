// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - ported from src/components/MailConfirmation.tsx (44 lines, read-only) with the same
//     native <dialog> + showModal() mechanics, focus behaviour, Escape handling, bidi-control
//     scrubbing and row layout
//   - `--waftmail-*` → `--mail-*`; no `@/` alias, no sonner, no Tauri
//   - the class list is upstream's verbatim (`text-base`/`text-sm`/`text-xs`, `shadow-xl`,
//     `backdrop:bg-black/35`, wash buttons); only `data-ignore-keyboard` is added, so the
//     shell's single-key shortcuts cannot fire while this sheet owns the keyboard
//   - `lib/mailConfirmation.ts` is outside this round's file whitelist, so the promise store
//     and `confirmMailAction()` live in this file and are exported from here: callers that
//     need the outbound-send confirmation import `confirmMailAction` from
//     `components/MailConfirmation`. The reader's link flow uses the same sheet
//     (SandboxedEmailFrame -> confirmMailAction -> openConfirmedLink from
//     components/ExternalLinkConfirm, which keeps the scheme allow-list and noopener/noreferrer);
//     attachments stay plain `?token=` links in ThreadDetail.
// Upstream project: github.com/peng2132/WaftMail — src/components/MailConfirmation.tsx
// (Apache-2.0).

import { useLayoutEffect, useRef } from "react";
import { create } from "zustand";

/** One confirmation request: what happened, why it needs a decision, and the facts to check. */
export interface MailConfirmOptions {
  title: string;
  reason: string;
  rows: { label: string; value: string }[];
  cancel: string;
  accept: string;
}

type PendingConfirmation = MailConfirmOptions & { finish: (accepted: boolean) => void };

interface MailConfirmationState {
  current: PendingConfirmation | null;
}

/**
 * One dialog at a time, exactly like upstream: a second request while one is open resolves
 * `false` instead of stacking, so a double click can never send twice.
 */
export const useMailConfirmation = create<MailConfirmationState>(() => ({ current: null }));

/** Ask the reader to confirm an action and resolve when they choose. */
export function confirmMailAction(options: MailConfirmOptions): Promise<boolean> {
  if (useMailConfirmation.getState().current) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (accepted: boolean) => {
      useMailConfirmation.setState({ current: null });
      resolve(accepted);
    };
    useMailConfirmation.setState({ current: { ...options, finish } });
  });
}

/** Bidi overrides and zero-width joiners can make two different addresses look identical. */
function displayText(value: string) {
  return value.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "\uFFFD");
}

/**
 * The outbound confirmation sheet. Mount it once (App) and call `confirmMailAction()` before a
 * send/reply/delete leaves the browser; the dialog renders nothing until it is asked.
 */
export function MailConfirmation() {
  const current = useMailConfirmation((state) => state.current);
  const dialog = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node || !current) return;
    if (!node.open) node.showModal();
    node.querySelector("button")?.focus();
    return () => {
      if (node.open) node.close();
    };
  }, [current]);

  if (!current) return null;

  return (
    <dialog
      ref={dialog}
      // App's global hotkeys must not fire while this sheet owns the keyboard.
      data-ignore-keyboard
      aria-labelledby="mail-confirm-title"
      aria-describedby="mail-confirm-reason"
      onCancel={(event) => {
        event.preventDefault();
        current.finish(false);
      }}
      className="m-auto w-[min(420px,92vw)] max-h-[80vh] overflow-auto rounded-2xl border border-[var(--mail-border)] bg-[var(--mail-surface-elevated)] p-5 text-[var(--mail-ink)] shadow-xl backdrop:bg-black/35"
    >
      <h2 id="mail-confirm-title" className="text-base font-semibold">
        {current.title}
      </h2>
      <p id="mail-confirm-reason" className="mt-2 whitespace-pre-line text-sm text-[var(--mail-ink-2)]">
        {displayText(current.reason)}
      </p>

      <dl className="my-4 space-y-2 rounded-lg bg-[var(--mail-wash)] p-3 text-sm">
        {current.rows.map(({ label, value }) => (
          <div key={label}>
            <dt className="text-xs text-[var(--mail-ink-3)]">{label}</dt>
            <dd dir="ltr" className="select-text whitespace-pre-wrap break-all">
              {displayText(value)}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap justify-end gap-2 text-sm">
        <button
          type="button"
          onClick={() => current.finish(false)}
          className="rounded-lg border border-[var(--mail-border)] px-3 py-1.5"
        >
          {current.cancel}
        </button>
        <button
          type="button"
          onClick={() => current.finish(true)}
          className="rounded-lg bg-[var(--mail-wash)] px-3 py-1.5"
        >
          {current.accept}
        </button>
      </div>
    </dialog>
  );
}

export default MailConfirmation;
