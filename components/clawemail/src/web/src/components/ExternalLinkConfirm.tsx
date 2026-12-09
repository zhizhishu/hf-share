// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: upstream asked the Rust side why a link was dangerous (`api.previewMailLink`) and
// rendered the answer inside a Radix context menu + sonner toast. ClawEmail has no such backend
// capability, so this card deliberately does *not* claim a risk verdict: it shows the domain,
// the full address, the scheme and whether the destination is a raw IP literal, and it refuses
// anything outside http/https/mailto. Opening happens only from this card, in a new tab with
// `noopener` + `noreferrer`; the marker never carries a live `href`, so nothing can be opened by
// accident or by a middle-click inside the message. Upstream project:
// github.com/peng2132/WaftMail — src/components/SandboxedEmailFrame.tsx + src/lib/mailConfirmation.ts
// (Apache-2.0).

import { useCallback, useEffect, useId, useRef, useState } from "react";

import { parseEmailLink, type EmailLinkTarget } from "../lib/security/emailLinks";
import { useEmailUiLabels } from "../lib/security/emailLabels";
import "../styles/email-security.css";

export interface ExternalLinkConfirmProps {
  /** Link to confirm. `null` renders nothing (the card is closed). */
  link: EmailLinkTarget | null;
  /** Visible text of the anchor, shown above the address so the reader can compare them. */
  label?: string;
  /**
   * `modal` (default) is a centred overlay; `inline` renders the card in the document flow,
   * which the shell can use when a full overlay would fight an existing drawer.
   */
  variant?: "modal" | "inline";
  onCancel: () => void;
  /**
   * Called before the default open. Return `false` to take over (the caller opens the URL its
   * own way); anything else lets the card open it in a new tab.
   */
  onOpen?: (href: string) => boolean | void;
}

/**
 * Open an already-validated address. `mailto:` is handed to the OS handler, everything else
 * goes to a new tab with no opener and no referrer.
 */
export function openConfirmedLink(href: string): void {
  const target = parseEmailLink(href);
  if (!target) return;
  if (target.scheme === "mailto:") {
    window.location.href = target.href;
    return;
  }
  const opened = window.open(target.href, "_blank", "noopener,noreferrer");
  if (opened) {
    try {
      opened.opener = null;
    } catch {
      /* cross-origin window handle: nothing further to do */
    }
  }
}

export function ExternalLinkConfirm({
  link,
  label,
  variant = "modal",
  onCancel,
  onOpen
}: ExternalLinkConfirmProps) {
  const { labels } = useEmailUiLabels();
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  // Re-validate on every render: the card is the last line of defence before a navigation.
  const target = link ? parseEmailLink(link.href) : null;
  const isOpen = link !== null;

  useEffect(() => {
    if (!isOpen) return;
    setCopied(false);
    // Focus the safe choice, not the destructive one.
    const id = window.setTimeout(() => cancelRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [isOpen, link?.href]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, onCancel]);

  const handleOpen = useCallback(() => {
    if (!target) return;
    const verdict = onOpen?.(target.href);
    if (verdict === false) return;
    openConfirmedLink(target.href);
    onCancel();
  }, [onCancel, onOpen, target]);

  const handleCopy = useCallback(async () => {
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.href);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }, [target]);

  if (!isOpen) return null;

  const isMailto = target?.scheme === "mailto:";
  const domainText = target ? (isMailto ? target.mailtoAddress ?? target.domain : target.domain) : "";

  const card = (
    <div
      className={`elc-card elc-variant-${variant}`}
      role="dialog"
      aria-modal={variant === "modal" ? "true" : undefined}
      aria-labelledby={titleId}
    >
      <h3 className="elc-title" id={titleId}>
        {target ? labels.confirmTitle : labels.confirmUnsafe}
      </h3>

      {target ? (
        <>
          {label ? <p className="elc-label">{label}</p> : null}

          <p className="elc-domain-line">
            <span className="elc-domain-key">{isMailto ? labels.mailtoLabel : labels.confirmDomain}</span>
            <strong className="elc-domain" dir="ltr">
              {domainText}
            </strong>
          </p>

          <p className="elc-url" dir="ltr">
            {target.href}
          </p>

          {target.isIpLiteral ? <p className="elc-warn">{labels.confirmIpLiteral}</p> : null}
          <p className="elc-hint">
            {labels.confirmBody} {labels.confirmNoRefresh}
          </p>

          <div className="elc-actions">
            <button type="button" className="elc-btn elc-btn-ghost" ref={cancelRef} onClick={onCancel}>
              {labels.confirmCancel}
            </button>
            <button type="button" className="elc-btn elc-btn-ghost" onClick={() => void handleCopy()}>
              {copied ? labels.confirmCopied : labels.confirmCopy}
            </button>
            <button type="button" className="elc-btn elc-btn-primary" onClick={handleOpen}>
              {labels.confirmOpen}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="elc-warn">{labels.confirmUnsafe}</p>
          <div className="elc-actions">
            <button type="button" className="elc-btn elc-btn-ghost" ref={cancelRef} onClick={onCancel}>
              {labels.confirmCancel}
            </button>
          </div>
        </>
      )}
    </div>
  );

  if (variant === "inline") return <div className="elc-inline">{card}</div>;

  return (
    <div
      className="elc-backdrop"
      // Clicking the backdrop is a cancel; the card itself stops propagation.
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      {card}
    </div>
  );
}

export default ExternalLinkConfirm;
