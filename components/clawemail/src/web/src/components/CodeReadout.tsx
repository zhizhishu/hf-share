// ClawEmail original component (no upstream counterpart); the one extraction rule the list
// header (MessageList) and the reader (ThreadDetail) share.
//
// Changes for the panel rebuild:
//   - the old "any lone six-digit number" fallback is gone: it used to return the numeric part
//     of `trial@edu.002836.xyz` and of URL paths such as `/002836` as if they were codes.
//   - addresses, URLs, bare domains, Message-IDs, URL paths and query strings are blanked out
//     (same length, so indexes stay comparable) before any digit is considered.
//   - a candidate must sit inside a fixed semantic window around a verification keyword, contain
//     at least one digit, and not be a slice of a longer identifier. The search is linear and
//     bounded: keywords are walked once and each one only scans ±64 characters, never the whole
//     message per keyword.
//   - order/invoice/postcode labels directly in front of a number are rejected ("订单号 002836"
//     is not a code), but the check stops at the clause boundary so "订单号 002836；验证码 0142"
//     keeps 0142.
//   - the link is still extracted independently from the original text (never from a digit run),
//     but it is no longer a live anchor: the chip opens the existing ExternalLinkConfirm card and
//     only its explicit "open" action leaves the app. The returned shape stays `{ code, link }`
//     for existing callers (hooks/useOtpCode.ts, App.tsx). Copying never marks the mail read.
import { useEffect, useState } from "react";

import { copyText } from "../lib/clipboard";
import { parseEmailLink, type EmailLinkTarget } from "../lib/security/emailLinks";
import { ExternalLinkConfirm } from "./ExternalLinkConfirm";

// ---------- masking (length-preserving) ----------

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MESSAGE_ID_RE = /<[^\s<>]+@[^\s<>]+>/g;
const DOMAIN_RE = /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}\b/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const PATH_RE = /\/[A-Za-z0-9._~%+-]{2,}/g;
const QUERY_RE = /[?&][A-Za-z0-9_.%+-]+=[^\s&"'<>]*/g;

function blank(match: string): string {
  return " ".repeat(match.length);
}

/** Replace every non-code identifier with spaces of the same length (indices stay valid). */
function maskNonCodes(text: string): string {
  return text
    .replace(URL_RE, blank)
    .replace(EMAIL_RE, blank)
    .replace(MESSAGE_ID_RE, blank)
    .replace(DOMAIN_RE, blank)
    .replace(IPV4_RE, blank)
    .replace(PATH_RE, blank)
    .replace(QUERY_RE, blank);
}

// ---------- candidates ----------

/** Verification semantics. `code` is intentionally a whole word (not "unicode"). */
const KEYWORD_RE =
  /(?:verification\s*code|security\s*code|login\s*code|one[-\s]?time\s*(?:code|password)|\bcodes?\b|\botps?\b|\bpin\b|passcode|验证码|校验码|确认码|动态码|动态密码|安全码|认证码|激活码|一次性密码)/gi;

/** 4–8 alphanumerics that are not part of a longer identifier. */
const CANDIDATE_RE = /(?<![0-9A-Za-z_])([0-9A-Za-z]{4,8})(?![0-9A-Za-z_])/g;

/** "This number belongs to something else": order / invoice / postcode / tracking labels. */
const ORDER_MARKER_RE =
  /(订单号|订单编号|单号|流水号|交易号|发票号|邮编|运单号|快递单号|invoice\s*(?:no\.?|number|#)|order\s*(?:no\.?|number|#|id)|tracking\s*(?:no\.?|number|#))/i;

/** A clause boundary resets the "nearest label" test. */
const CLAUSE_SPLIT = /[，,；;。!?！？\n\r、]/;

/** Pure digits 4–8, or a mixed 6–8 character token containing at least one digit. */
function isCandidate(value: string): boolean {
  if (!/[0-9]/.test(value)) return false;
  if (/^[0-9]{4,8}$/.test(value)) return true;
  return value.length >= 6 && value.length <= 8;
}

/**
 * Reject a candidate whose *own clause* begins with an order/invoice/amount label.
 * Only ~24 characters are inspected, and the test stops at a clause boundary, so a marker in a
 * previous clause ("订单号 002836；验证码 0142") cannot swallow the real code.
 */
function hasForeignMarker(original: string, start: number): boolean {
  const before = original.slice(Math.max(0, start - 24), start);
  const segment = before.split(CLAUSE_SPLIT).pop() ?? "";
  return ORDER_MARKER_RE.test(segment);
}

/**
 * The verification code in `subject` + `text`, or null. Never falls back to "wherever a
 * six-digit number happens to be". Cost is O(keywords × 128 chars), not keywords × candidates.
 */
function findCode(original: string): string | null {
  const masked = maskNonCodes(original);
  if (!masked.trim()) return null;

  let best: { value: string; distance: number; after: boolean; start: number } | null = null;
  let examined = 0;
  KEYWORD_RE.lastIndex = 0;
  let keyword: RegExpExecArray | null;

  while ((keyword = KEYWORD_RE.exec(masked)) !== null) {
    // Hard bound: an adversarial message cannot turn this into a quadratic scan.
    if (++examined > 200) break;

    const kStart = keyword.index;
    const kEnd = kStart + keyword[0].length;
    const from = Math.max(0, kStart - 64);
    const to = Math.min(masked.length, kEnd + 64);
    const windowText = masked.slice(from, to);

    CANDIDATE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CANDIDATE_RE.exec(windowText)) !== null) {
      const value = match[1];
      if (!value || !isCandidate(value)) continue;

      const start = from + match.index + match[0].indexOf(value);
      const end = start + value.length;
      // A run touching the window edge may be the tail/head of a longer identifier.
      const prev = start > 0 ? masked[start - 1] : "";
      const next = end < masked.length ? masked[end] : "";
      if (prev && /[0-9A-Za-z_]/.test(prev)) continue;
      if (next && /[0-9A-Za-z_]/.test(next)) continue;
      if (hasForeignMarker(original, start)) continue;

      const after = start >= kEnd;
      const distance = after ? start - kEnd : end <= kStart ? kStart - end : 0;
      const better =
        !best ||
        distance < best.distance ||
        (distance === best.distance && after && !best.after) ||
        (distance === best.distance && after === best.after && start < best.start);
      if (better) best = { value, distance, after, start };
    }
  }

  return best ? best.value : null;
}

// ---------- link ----------

const LINK_HINT = /verify|confirm|activate|magic|token|ticket|auth|login|signin/i;
const LINK_SKIP = /unsubscribe|opt-?out|preferences|privacy/i;

function isHttps(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function trimUrl(url: string): string {
  return url.replace(/[.,;:!?)\]}>'"]+$/, "");
}

function findLink(text: string): string | null {
  const urls = text.match(/\bhttps?:\/\/[^\s"'<>()]+/gi) ?? [];
  for (const raw of urls) {
    const url = trimUrl(raw);
    if (isHttps(url) && LINK_HINT.test(url) && !LINK_SKIP.test(url)) return url;
  }
  return null;
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

/**
 * The single extraction entry point. Same `{ code, link }` shape as before so existing callers
 * (hooks/useOtpCode.ts, App.tsx) keep working; the unsafe six-digit fallback is removed.
 */
export function extractCodes(
  subject: string,
  text: string
): { code: string | null; link: string | null } {
  const haystack = `${subject ?? ""}\n${text ?? ""}`;
  return { code: findCode(haystack), link: findLink(haystack) };
}

type Props = {
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  lang: "zh" | "en";
};

export function CodeReadout({ subject, text, html, lang }: Props) {
  const zh = lang === "zh";
  const [copied, setCopied] = useState<"code" | "link" | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<EmailLinkTarget | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const plain = text && text.trim() ? text : html ? stripHtml(html) : "";
  const found = extractCodes(subject ?? "", plain);

  const fromHtml = html
    ? Array.from(html.matchAll(/href\s*=\s*["']([^"']+)["']/gi), (m) => m[1].replace(/&amp;/gi, "&")).find(
        (href) => isHttps(href) && LINK_HINT.test(href) && !LINK_SKIP.test(href)
      )
    : undefined;
  const code = found.code;
  const link = fromHtml ? trimUrl(fromHtml) : found.link;
  if (!code && !link) return null;

  async function copy(value: string, kind: "code" | "link") {
    const ok = await copyText(value);
    if (ok) setCopied(kind);
  }

  const copyLabel = (kind: "code" | "link") =>
    copied === kind ? (zh ? "已复制" : "Copied") : zh ? "复制" : "Copy";

  const openConfirm = () => {
    if (!link) return;
    // No live href anywhere: the existing confirmation card is the only way out.
    setConfirmTarget(parseEmailLink(link));
  };

  return (
    <>
      <div className="code-readout">
        {code && (
          <div className="cr-item">
            <span className="cr-lamp" aria-hidden="true" />
            <span className="cr-label">{zh ? "验证码" : "Code"}</span>
            <span className="cr-code mono">{code}</span>
            <button
              type="button"
              className="cr-copy"
              aria-label={zh ? "复制验证码" : "Copy verification code"}
              onClick={() => void copy(code, "code")}
            >
              {copyLabel("code")}
            </button>
          </div>
        )}
        {link && (
          <div className="cr-item cr-link-row">
            <span className="cr-label">{zh ? "验证链接" : "Link"}</span>
            <button
              type="button"
              className="cr-link mono"
              title={link}
              aria-label={
                zh ? `确认后打开验证链接 ${link}` : `Confirm before opening the verification link ${link}`
              }
              onClick={openConfirm}
            >
              {link}
            </button>
            <button
              type="button"
              className="cr-copy"
              aria-label={zh ? "复制验证链接" : "Copy verification link"}
              onClick={() => void copy(link, "link")}
            >
              {copyLabel("link")}
            </button>
          </div>
        )}
      </div>

      {/* Existing confirmation card; it ignores malformed/unsafe URLs and never auto-navigates. */}
      <ExternalLinkConfirm
        link={confirmTarget}
        label={zh ? "验证链接" : "Verification link"}
        onCancel={() => setConfirmTarget(null)}
      />
    </>
  );
}
