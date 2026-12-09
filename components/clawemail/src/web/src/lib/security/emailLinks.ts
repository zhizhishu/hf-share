// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: split the link half of the upstream sanitizer into a module of its own; added an
// explicit scheme allow-list (http/https/mailto only), host/domain extraction for the
// confirmation card, punycode + IP-literal flagging, and a normaliser that turns the
// protocol-relative "//host" form into https so it can be shown to the reader before opening.
// Upstream project: github.com/peng2132/WaftMail — src/lib/emailSanitizer.ts (Apache-2.0).

/** Schemes an email link may use. Everything else (`javascript:`, `data:`, `vbscript:`…) is dropped. */
export const SAFE_LINK_SCHEMES = ["http:", "https:", "mailto:"] as const;

export type SafeLinkScheme = (typeof SAFE_LINK_SCHEMES)[number];

export interface EmailLinkTarget {
  /** Normalised, re-serialised URL. This is the only string the reader may ever open. */
  href: string;
  scheme: SafeLinkScheme;
  /** "example.com" or "example.com:8443" — what the confirmation card shows. */
  domain: string;
  /** Bare hostname (punycode, lower case). Empty for mailto:. */
  host: string;
  /** Port when it is not the scheme default; null otherwise. */
  port: string | null;
  /** "mailto:someone@example.com" keeps the address so the card can show it. */
  mailtoAddress: string | null;
  /** True when the host is a raw IP literal; such links are called out in the card. */
  isIpLiteral: boolean;
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Decode a percent-encoded value without ever throwing.
 *
 * `mailto:100%off@example.com` is a legal URL for `new URL()` but `decodeURIComponent` throws
 * `URIError` on it. That call used to sit on the render path (the sanitiser runs inside a
 * `useMemo`, and the app has no error boundary), so one malformed address blanked the whole
 * panel. A malformed escape now keeps its literal text instead of propagating.
 */
function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Strip control characters so a decoded address cannot inject mailto headers or a newline. */
function stripControlCharacters(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, "");
}

/**
 * Reject a *double-encoded* address.
 *
 * `mailto:a@b.test%250d%250aBcc:evil@test` decodes once to a harmless-looking literal
 * `%0d%0a`; the mail client decodes again and the header separator appears. If a second decode
 * produces control characters the address is refused outright instead of being cleaned up.
 */
function hasNestedControlEscape(value: string): boolean {
  if (!value.includes("%")) return false;
  const decodedAgain = safeDecodeUriComponent(value);
  if (decodedAgain === value) return false;
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(decodedAgain);
}

function normaliseHref(href: string): string {
  const trimmed = href.trim();
  // Protocol relative links inherit the app origin in a browser; treat them as https.
  return trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
}

function isIpLiteralHost(hostname: string): boolean {
  if (IPV4_RE.test(hostname)) return true;
  return hostname.includes(":") || /^\[.+\]$/.test(hostname);
}

/**
 * Parse a raw `href` into a link the confirmation card can display, or null when the scheme
 * is not allowed. This is the single gate used by both the sanitiser (to stamp
 * `data-email-link`) and the confirmation card (to re-check before opening).
 */
export function parseEmailLink(href: string): EmailLinkTarget | null {
  if (!href) return null;
  const candidate = normaliseHref(href);
  if (!candidate) return null;
  // Relative links ("/foo", "#anchor", "?q=1") have no destination to confirm — drop them.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return null;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }

  const scheme = url.protocol.toLowerCase();
  if (scheme !== "http:" && scheme !== "https:" && scheme !== "mailto:") return null;

  if (scheme === "mailto:") {
    const address = stripControlCharacters(safeDecodeUriComponent(url.pathname || "")).trim();
    // A bare "mailto:" has no destination to confirm — treat it as malformed.
    if (!address) return null;
    if (hasNestedControlEscape(address)) return null;
    const at = address.lastIndexOf("@");
    const mailDomain = at > 0 ? address.slice(at + 1).trim().toLowerCase() : "";
    return {
      href: `mailto:${address}${url.search}`,
      scheme: "mailto:",
      domain: mailDomain || "mailto",
      host: mailDomain,
      port: null,
      mailtoAddress: address || null,
      isIpLiteral: mailDomain ? isIpLiteralHost(mailDomain) : false
    };
  }

  const host = url.hostname.toLowerCase();
  // Credentials in the authority are a classic spoofing trick: refuse the link outright.
  if (url.username || url.password) return null;
  if (!host) return null;

  const port = url.port && url.port !== (scheme === "https:" ? "443" : "80") ? url.port : null;
  return {
    href: url.href,
    scheme: scheme === "https:" ? "https:" : "http:",
    domain: port ? `${host}:${port}` : host,
    host,
    port,
    mailtoAddress: null,
    isIpLiteral: isIpLiteralHost(host)
  };
}

/** Convenience predicate used by the sanitiser when it decides whether to keep a link. */
export function isSafeEmailLink(href: string): boolean {
  return parseEmailLink(href) !== null;
}

/** Visible text of a link, trimmed and collapsed so a 2 KB anchor cannot inflate the tray. */
export function linkDisplayLabel(
  text: string | null | undefined,
  fallback: EmailLinkTarget,
  maxChars = 120
): string {
  const collapsed = (text ?? "").replace(/\s+/g, " ").trim();
  if (!collapsed) return fallback.mailtoAddress ?? fallback.href;
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed;
}
