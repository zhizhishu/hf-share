// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - keeps every defence layer of the current ClawEmail implementation (DOMPurify + attribute
//     sweep in lib/security/emailSanitizer.ts, the independent CSP document from
//     lib/security/emailFrameDocument.ts, the 33-vendor tracker ruleset, remote images blocked
//     until the reader opts in for one message, quoted-history folding, `sandbox` without
//     `allow-scripts`, and link confirmation) — none of those helpers are edited here
//   - visuals are now WaftMail's: the whisper pill used by src/components/SecurityCard.tsx:379-410,
//     the rounded-full quote disclosure from ThreadReader.tsx:490-500, the surface-elevated
//     popovers with `mail-scroll`, and `--mail-*` tokens throughout (`--waftmail-*` renamed)
//   - the wrapper no longer depends on styles/email-security.css (`emf-*` class names); the
//     markup is Tailwind utilities over the shared tokens, so it survives the CSS owner's port
//   - link confirmation now uses the original mechanism instead of mounting a local card:
//     `activateLink` asks `confirmMailAction()` (components/MailConfirmation, upstream
//     src/lib/mailConfirmation.ts), which renders a native `<dialog data-ignore-keyboard>` and
//     therefore also keeps the shell's single-key shortcuts out of the decision; the accepted
//     verdict still opens the address only through `openConfirmedLink()` (scheme allow-list,
//     `noopener`, `noreferrer`). Destination, anchor text and the raw address are shown together
//     so a mismatched label is visible before anything opens
//   - public props stay a superset of the previous contract: `allowRemoteImages` may be
//     controlled by the caller, `onRemoteImageConsentChange`, `onSecurityChange` and
//     `confirmLinks` are new and optional
//   - 面板轮（P3）：纸面纯白/深炭与宿主 --mail-paper 同值；`pagePadding` 可把帧内留白交给
//     宿主阅读列（阅读器只用一层留白）；远程图片授权现在还必须有一份稳定的 `messageKey`，
//     没有稳定标识就永远不放图（切封不会沿用上一封的许可）。sandbox / CSP / DOMPurify /
//     跨 realm 外链确认均未改动。
// Upstream project: github.com/peng2132/WaftMail — src/components/SandboxedEmailFrame.tsx
// (Apache-2.0).

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Link2, ShieldCheck } from "lucide-react";

import { useEmailUiLabels } from "../lib/security/emailLabels";
import {
  bindFrameDocument,
  bindLinkClicks,
  collectRenderedLinks,
  measureEmailFrame,
  setQuotesExpanded,
  type RenderedEmailLink
} from "../lib/security/emailFrameDom";
import { buildEmailFrameDocument } from "../lib/security/emailFrameDocument";
import type { EmailLinkTarget } from "../lib/security/emailLinks";
import { sanitizeEmailHtml, type InlineImageRef } from "../lib/security/emailSanitizer";
import { cn } from "../lib/cn";
import { EASE_APPLE } from "../lib/motion";
import { confirmMailAction } from "./MailConfirmation";
import { openConfirmedLink } from "./ExternalLinkConfirm";

/** What the frame blocked, so the reader chrome can say it in one pill. */
export interface EmailFrameSecurityState {
  blockedTrackers: number;
  /** Remote images the sanitizer refused to keep (independent from the tracker count). */
  blockedImages: number;
  /**
   * @deprecated 与 `blockedImages` 同一个数，保留旧字段只为已有调用方不炸；两者永远相等，
   * 阅读器只展示一个，绝不相加。
   */
  blockedRemoteImages: number;
  vendors: string[];
  hasQuotes: boolean;
}

export interface SandboxedEmailFrameProps {
  /** Raw message HTML, exactly as it came from the source. Sanitised on every change. */
  html: string;
  /** Accessible name for the frame. Defaults to the localised "Email body". */
  title?: string;
  /** Extra class for the outer wrapper. Height is owned by this component. */
  className?: string;
  /** Optional: dark canvas. ClawEmail is light-only today; the frame supports both. */
  dark?: boolean;
  /** Optional: `cid:` images already resolved to `data:image/…;base64,…` by the backend. */
  inlineImages?: readonly InlineImageRef[];
  /**
   * Stable identity for this message (its id). Remote-image consent and the quoted-history
   * disclosure reset when this key changes; without it the `html` string is the identity.
   */
  messageKey?: string;
  /** Controlled remote-image policy. When set, the caller owns the decision. */
  allowRemoteImages?: boolean;
  /** Fired whenever the reader turns remote images on/off from the banner. */
  onRemoteImageConsentChange?: (allowed: boolean) => void;
  /** Reports what was blocked, for the reader's security pill/dialog. */
  onSecurityChange?: (state: EmailFrameSecurityState) => void;
  /** `true` (default) keeps the domain-first confirmation; `false` opens http(s)/mailto directly. */
  confirmLinks?: boolean;
  /**
   * `true` (default) keeps the frame document's own page padding for callers that draw a single
   * sheet of paper. `false` hands the only horizontal inset to the host reading column, so the
   * subject, the sender and the body sit on one left line (no stacked second padding).
   */
  pagePadding?: boolean;
}

interface BoundFrame {
  doc: Document;
  unbind: () => void;
}

/**
 * Row captions for the shared confirmation sheet. `lib/security/emailLabels.ts` is outside
 * this file's whitelist, so the two captions the sheet needs live here in the same two
 * languages and follow the same persisted preference.
 */
const CONFIRM_ROW_LABELS = {
  zh: { anchor: "链接文字", address: "实际地址" },
  en: { anchor: "Link text", address: "Full address" }
} as const;

/** Shown instead of the opt-in button when the caller has no stable per-message identity. */
const NO_IDENTITY_LABELS = {
  zh: "缺少稳定标识 · 继续拦截远程图片",
  en: "No stable identity · remote images stay blocked"
} as const;

function sameLinks(a: readonly RenderedEmailLink[], b: readonly RenderedEmailLink[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].href !== b[index].href || a[index].label !== b[index].label) return false;
  }
  return true;
}

/**
 * Renders one message inside a script-free, same-origin iframe with an independent CSP.
 *
 * Defence layers, in order: DOMPurify + explicit attribute sweep (emailSanitizer.ts) →
 * generated frame document with `script-src 'none'` and a per-message `img-src`
 * (emailFrameDocument.ts) → `sandbox="allow-same-origin"` with no `allow-scripts`.
 * The iframe is the last layer, never the only one.
 */
export const SandboxedEmailFrame = memo(function SandboxedEmailFrame({
  html,
  title,
  className,
  dark = false,
  inlineImages,
  messageKey,
  allowRemoteImages: controlledAllowRemoteImages,
  onRemoteImageConsentChange,
  onSecurityChange,
  confirmLinks = true,
  pagePadding = true
}: SandboxedEmailFrameProps) {
  const { lang, labels } = useEmailUiLabels();

  // ── per-message remote-image opt-in ────────────────────────────────────────────────────
  // The consent belongs to one stable identity. Without one (a temporary/unknown source) no
  // message may be shown remote images at all: the CSP stays at data:/blob: and the opt-in is
  // not offered, so switching messages can never inherit the previous permission.
  const identityKey = typeof messageKey === "string" && messageKey.trim() ? messageKey : null;
  const hasIdentity = identityKey !== null;
  const consentKey = identityKey ?? html;
  const [allowRemoteImagesLocal, setAllowRemoteImagesLocal] = useState(false);
  const [optInOwner, setOptInOwner] = useState(consentKey);
  if (optInOwner !== consentKey) {
    setOptInOwner(consentKey);
    if (allowRemoteImagesLocal) setAllowRemoteImagesLocal(false);
  }
  const controlled = typeof controlledAllowRemoteImages === "boolean";
  const allowRemoteImages =
    hasIdentity && (controlled ? controlledAllowRemoteImages === true : allowRemoteImagesLocal);

  const setRemoteImages = useCallback(
    (allowed: boolean) => {
      if (!hasIdentity) return;
      if (!controlled) setAllowRemoteImagesLocal(allowed);
      onRemoteImageConsentChange?.(allowed);
    },
    [controlled, hasIdentity, onRemoteImageConsentChange]
  );

  const scheme = dark ? "dark" : "light";

  const sanitized = useMemo(
    () =>
      sanitizeEmailHtml(html ?? "", {
        allowRemoteImages,
        inlineImages,
        theme: scheme
      }),
    [html, allowRemoteImages, inlineImages, scheme]
  );

  const srcDoc = useMemo(
    () =>
      buildEmailFrameDocument({
        html: sanitized.html,
        allowRemoteImages,
        scheme,
        pagePadding
      }),
    [sanitized.html, allowRemoteImages, scheme, pagePadding]
  );

  // ── render/measure state ──────────────────────────────────────────────────────────────
  const [height, setHeight] = useState(180);
  const [links, setLinks] = useState<readonly RenderedEmailLink[]>([]);
  const [quotingOpen, setQuotingOpen] = useState(false);
  const [settled, setSettled] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const boundRef = useRef<BoundFrame | null>(null);
  const measureRafRef = useRef<number | null>(null);
  const quotingRef = useRef(false);
  useEffect(() => {
    quotingRef.current = quotingOpen;
  }, [quotingOpen]);

  // A different message always starts with its quoted history collapsed.
  useEffect(() => {
    setQuotingOpen(false);
  }, [consentKey]);

  const detachFrame = useCallback(() => {
    const bound = boundRef.current;
    boundRef.current = null;
    bound?.unbind();
  }, []);

  const measureNow = useCallback(() => {
    const iframe = iframeRef.current;
    const container = containerRef.current;
    const doc = iframe?.contentDocument;
    if (!iframe || !doc || !doc.body) return;
    const viewportWidth = container?.clientWidth || iframe.clientWidth || 680;
    const metrics = measureEmailFrame(doc, viewportWidth);
    setHeight((previous) => (Math.abs(previous - metrics.height) >= 2 ? metrics.height : previous));
    const nextLinks = collectRenderedLinks(doc);
    setLinks((previous) => (sameLinks(previous, nextLinks) ? previous : nextLinks));
  }, []);

  const scheduleMeasure = useCallback(() => {
    if (measureRafRef.current !== null) return;
    measureRafRef.current = window.requestAnimationFrame(() => {
      measureRafRef.current = null;
      measureNow();
    });
  }, [measureNow]);

  /**
   * Link confirmation goes through the same `confirmMailAction()` sheet as every other
   * consequential action (upstream src/lib/mailConfirmation.ts): the sheet is a native
   * `<dialog data-ignore-keyboard>`, so the shell's single-key shortcuts cannot fire while
   * the reader is deciding, and only an accepted sheet reaches `openConfirmedLink()`.
   * The rows keep the destination, the anchor text and the raw address side by side, so a
   * label that disagrees with its destination is visible before anything opens.
   */
  const activateLink = useCallback(
    (target: EmailLinkTarget, label: string) => {
      if (!confirmLinks) {
        openConfirmedLink(target.href);
        return;
      }
      const isMailto = target.scheme === "mailto:";
      const destination = isMailto ? target.mailtoAddress ?? target.domain : target.domain;
      const rows = [
        { label: CONFIRM_ROW_LABELS[lang].anchor, value: label || target.href },
        { label: isMailto ? labels.mailtoLabel : labels.confirmDomain, value: destination },
        { label: CONFIRM_ROW_LABELS[lang].address, value: target.href }
      ];
      const reason = [
        labels.confirmBody,
        target.isIpLiteral ? labels.confirmIpLiteral : "",
        labels.confirmNoRefresh
      ]
        .filter(Boolean)
        .join("\n");
      void confirmMailAction({
        title: labels.confirmTitle,
        reason,
        rows,
        cancel: labels.confirmCancel,
        accept: labels.confirmOpen
      }).then((accepted) => {
        if (accepted) openConfirmedLink(target.href);
      });
    },
    [confirmLinks, labels]
  );

  /** Bind listeners to the current document exactly once; returns true when it is ready. */
  const attach = useCallback((): boolean => {
    const iframe = iframeRef.current;
    const doc = iframe?.contentDocument;
    if (!iframe || !doc || !doc.body) return false;
    if (boundRef.current?.doc === doc) {
      measureNow();
      return true;
    }

    detachFrame();
    setQuotesExpanded(doc, quotingRef.current);
    const unbindClicks = bindLinkClicks(doc, activateLink);
    const unbindFrame = bindFrameDocument(doc, scheduleMeasure);
    boundRef.current = {
      doc,
      unbind: () => {
        unbindClicks();
        unbindFrame();
      }
    };
    measureNow();
    return true;
  }, [activateLink, detachFrame, measureNow, scheduleMeasure]);

  // A new document (new message, theme change, image opt-in) always restarts the lifecycle.
  useEffect(() => {
    setHeight(180);
    setLinks([]);
    setSettled(false);

    const raf = window.requestAnimationFrame(() => {
      attach();
    });
    // srcDoc parses asynchronously in every engine; a few probes beat a single onLoad race.
    const timers = [30, 120, 350, 900].map((ms) =>
      window.setTimeout(() => {
        if (attach() && ms >= 350) setSettled(true);
      }, ms)
    );

    return () => {
      window.cancelAnimationFrame(raf);
      for (const timer of timers) window.clearTimeout(timer);
      if (measureRafRef.current !== null) {
        window.cancelAnimationFrame(measureRafRef.current);
        measureRafRef.current = null;
      }
      detachFrame();
    };
  }, [srcDoc, attach, detachFrame]);

  // Re-measure when the available width changes (sidebar toggle, window resize).
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    let lastWidth = container.clientWidth;
    const observer = new ResizeObserver(() => {
      const width = container.clientWidth;
      if (Math.abs(width - lastWidth) < 4) return;
      lastWidth = width;
      scheduleMeasure();
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [scheduleMeasure]);

  // Quote disclosure is a class toggle on the already-loaded document: no srcDoc rebuild.
  useEffect(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc || boundRef.current?.doc !== doc) return;
    setQuotesExpanded(doc, quotingOpen);
    scheduleMeasure();
  }, [quotingOpen, scheduleMeasure]);

  // Tell the reader chrome what this message tried to load. The callback is kept in a ref and
  // the effect depends on the report signature plus the *identity* of the message (key + HTML
  // length), so switching messages, or switching to a message without a stable key, always
  // re-emits the real measurement instead of leaving the previous answer standing.
  const securityRef = useRef(onSecurityChange);
  securityRef.current = onSecurityChange;
  const securitySignature = [
    identityKey ?? "anonymous",
    html.length,
    sanitized.blockedTrackerCount,
    sanitized.blockedRemoteImageCount,
    sanitized.hasQuotes,
    sanitized.blockedTrackerVendors.join(",")
  ].join("|");
  useEffect(() => {
    securityRef.current?.({
      blockedTrackers: sanitized.blockedTrackerCount,
      blockedImages: sanitized.blockedRemoteImageCount,
      blockedRemoteImages: sanitized.blockedRemoteImageCount,
      vendors: sanitized.blockedTrackerVendors,
      hasQuotes: sanitized.hasQuotes
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [securitySignature]);

  if (!html || !html.trim()) {
    return <div className={cn("min-h-[120px] w-full min-w-0", className)} />;
  }

  const bannerVisible = sanitized.blockedRemoteImageCount > 0 || sanitized.blockedTrackerCount > 0;

  return (
    <div className={cn("w-full min-w-0", className)}>
      {/* Whisper-quiet safety pill (SecurityCard.tsx:379-410) — never a full-width banner. */}
      {bannerVisible ? (
        <div
          role="status"
          className="mx-3 mt-3 mb-2 inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-full border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] px-2.5 py-1 text-[11px] font-medium text-[var(--mail-ink-2)]"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[var(--mail-green)]" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {sanitized.blockedTrackerCount > 0
              ? labels.blockedTrackers(sanitized.blockedTrackerCount, sanitized.blockedTrackerVendors)
              : null}
            {sanitized.blockedTrackerCount > 0 && sanitized.blockedRemoteImageCount > 0 ? " · " : null}
            {sanitized.blockedRemoteImageCount > 0
              ? labels.blockedRemoteImages(sanitized.blockedRemoteImageCount)
              : null}
          </span>
          {sanitized.blockedRemoteImageCount > 0 ? (
            hasIdentity ? (
              <button
                type="button"
                onClick={() => setRemoteImages(true)}
                aria-label={labels.showRemoteImages}
                className="ml-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-accent-soft)] press-scale cursor-default"
              >
                {labels.showRemoteImages}
              </button>
            ) : (
              <span className="ml-0.5 shrink-0 text-[10.5px] font-medium text-[var(--mail-ink-3)]">
                {NO_IDENTITY_LABELS[lang]}
              </span>
            )
          ) : null}
        </div>
      ) : null}

      <AnimatePresence initial={false}>
        {allowRemoteImages ? (
          <motion.div
            key="remote-on"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.16, ease: EASE_APPLE }}
            className="overflow-hidden"
          >
            <div
              role="status"
              className="mx-3 mt-3 mb-2 inline-flex max-w-[calc(100%-1.5rem)] items-center gap-1.5 rounded-full border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] px-2.5 py-1 text-[11px] text-[var(--mail-ink-3)]"
            >
              <span className="min-w-0 truncate">{labels.remoteImagesOn}</span>
              <button
                type="button"
                onClick={() => setRemoteImages(false)}
                aria-label={labels.hideRemoteImages}
                className="ml-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] press-scale cursor-default"
              >
                {labels.hideRemoteImages}
              </button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* The wrapper's width is the frame's viewport width, exactly as before. */}
      <div ref={containerRef} className="relative isolate">
        <iframe
          ref={iframeRef}
          title={title || labels.frameTitle}
          srcDoc={srcDoc}
          // No allow-scripts: the document cannot execute anything. allow-same-origin is
          // required so this component can measure it and toggle the quote block.
          sandbox="allow-same-origin"
          referrerPolicy="no-referrer"
          loading="eager"
          tabIndex={0}
          className={cn(
            "block w-full border-0 bg-transparent",
            settled && "transition-[height] duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]",
            "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]"
          )}
          style={{ height: `${height}px` }}
          onLoad={() => {
            attach();
            measureNow();
          }}
        />
      </div>

      {sanitized.hasQuotes ? (
        <button
          type="button"
          className="mx-3 mt-2 mb-3 inline-flex items-center gap-1 rounded-full border border-[var(--mail-border)] bg-[var(--mail-wash)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] press-scale cursor-default"
          aria-expanded={quotingOpen}
          onClick={() => setQuotingOpen((open) => !open)}
        >
          <span>{quotingOpen ? labels.collapseQuotes : labels.expandQuotes}</span>
        </button>
      ) : null}

      {links.length > 0 ? (
        <details className="mx-3 my-2 rounded-lg border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] px-2.5 py-1.5 text-[11.5px] text-[var(--mail-ink-2)]">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium [&::-webkit-details-marker]:hidden">
            <Link2 className="h-3 w-3 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
            {labels.linksTitle(links.length)}
          </summary>
          <ul className="mt-1.5 space-y-0.5">
            {links.map((link) => (
              <li key={`${link.href}\u0000${link.label}`}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-[var(--mail-wash-strong)] press-scale cursor-default"
                  onClick={() => activateLink(link.target, link.label)}
                  title={link.href}
                >
                  <span className="min-w-0 flex-1 truncate">{link.label}</span>
                  <span className="shrink-0 font-mono text-[10.5px] text-[var(--mail-ink-3)]" dir="ltr">
                    {link.target.domain}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
});

export default SandboxedEmailFrame;
