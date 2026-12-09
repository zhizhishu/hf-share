// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: extracted the CSS-surface half of the upstream pixel policy (upstream only
// inspected <img>/<picture source> and the legacy `background` attribute) into a dedicated
// module that also covers inline `style` attributes, `<style>` blocks and CSS `url()` /
// `@import` / `expression()` escapes; tracker-vendor matching is applied to CSS URLs too so a
// vendor pixel cannot ride in through a background image after the reader opts in.
//
// Review round 1: a literal-`url()` classifier was bypassed by URL-bearing functions taking a
// bare string (`image-set("https://vendor/x" 1x)`); those calls are now removed.
// Review round 2 (fail-closed): escapes also hide *identifiers*, not just URLs —
// `u\72l(...)`, `im\61 ge-set(...)` and `@im\70ort` are `url(`, `image-set(` and `@import` to the
// CSS parser but invisible to any literal scanner. Rather than write a third partial CSS
// tokenizer, this module refuses to keep any chunk that still contains a backslash:
//   • `<style>` sheet  → the whole block is rejected (the caller drops the element);
//   • inline `style`   → only the declarations that contain an escape are dropped, the rest of
//                        the attribute is preserved, so ordinary CSS still renders.
// Consequence by construction: the CSS handed to the browser contains no escape mechanism, so
// every identifier the browser resolves is spelled exactly the way this module scanned it.
// `none` — not `url("")` — replaces a stripped resource: an empty URL would resolve to the
// document itself and issue a same-origin GET.
// Upstream project: github.com/peng2132/WaftMail — src/lib/emailSanitizer.ts (Apache-2.0).

import { classifyImageSource } from "./emailResources";
import { matchTrackerVendor } from "./trackerRules";

/** Why a CSS chunk was thrown away. Reported so callers/tests can tell "dropped" from "clean". */
export type CssRejectReason = "escaped-identifiers" | "oversized";

export interface CssGuardContext {
  /** When false (the default for every message) remote URLs are stripped from CSS. */
  allowRemoteImages: boolean;
  /** Fires once per stripped or rewritten URL so the caller can build the warning banner. */
  onRemoteImageBlocked?: () => void;
  /** Fires once per tracker-vendor URL; the argument is the vendor name. */
  onTrackerBlocked?: (vendor: string) => void;
  /** Fires when a whole CSS chunk is rejected instead of rewritten (fail-closed path). */
  onChunkRejected?: (reason: CssRejectReason) => void;
}

/**
 * Upper bound on one CSS payload. Both the escape check and the URL scan are linear, but an
 * adversarially huge `<style>` should not be walked at all; beyond this the chunk is dropped.
 */
export const MAX_CSS_INPUT = 100_000;

/** Replacement for a stripped resource. `none` cannot trigger a request, `url("")` could. */
const STRIPPED = "none";

const BACKSLASH_RE = /\\/;

/** `@import` (string or url() form), including any media query, up to the terminating `;`. */
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)|"[^"]*"|'[^']*')[^;]*;?/gi;
/** Legacy IE `expression(...)`, `-moz-binding`, and IE `behavior:` — never legitimate in mail. */
const CSS_EXPRESSION_RE = /expression\s*\([^)]*\)/gi;
const CSS_BINDING_RE = /(?:-moz-binding|behavior)\s*:[^;}]*(?:;|(?=}))/gi;
/** Any url() token, quoted or not. */
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi;
const CSS_SCHEME_SCRIPT_RE = /(?:javascript|vbscript)\s*:/gi;

/**
 * Functions that accept a URL as a bare string ("https://…" 1x) or wrap other image functions,
 * so a `url()`-only classifier never sees them. Removed entirely; the declaration keeps `none`.
 */
const URL_BEARING_FUNCTIONS: ReadonlySet<string> = new Set([
  "-webkit-image-set",
  "image-set",
  "-webkit-cross-fade",
  "cross-fade",
  "-moz-element",
  "element",
  "-webkit-canvas",
  "paint"
]);

/** Index of the `)` matching the `(` at `openIndex`, or -1. Skips escapes and quoted strings. */
function findMatchingParen(css: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openIndex; index < css.length; index += 1) {
    const char = css[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/**
 * One left-to-right pass that replaces every call of a URL-bearing function with `none`.
 *
 * The previous implementation called `indexOf`/`toLowerCase` once per function name over the
 * whole string, which was O(functions × length). This walks the input once, lower-cases it once,
 * and resumes after each replacement, so the cost stays linear in the payload length.
 */
function stripUrlBearingFunctions(css: string, onBlocked: () => void): string {
  if (!css.includes("(")) return css;
  const lower = css.toLowerCase();
  let out = "";
  let index = 0;

  for (;;) {
    const paren = lower.indexOf("(", index);
    if (paren < 0) {
      out += css.slice(index);
      return out;
    }
    let start = paren;
    while (start > index && /[a-z0-9_-]/i.test(lower[start - 1])) start -= 1;
    const name = lower.slice(start, paren);

    if (URL_BEARING_FUNCTIONS.has(name)) {
      const end = findMatchingParen(css, paren);
      onBlocked();
      out += `${css.slice(index, start)}${STRIPPED}`;
      if (end < 0) return out;
      index = end + 1;
      continue;
    }

    out += css.slice(index, paren + 1);
    index = paren + 1;
  }
}

/** True when the decoded URL carries characters that could end the token or start markup. */
function hasTokenBreakout(value: string): boolean {
  return /["'()<>\\]/.test(value);
}

/**
 * Decide what one url() value becomes.
 * Only inline image data URLs survive unconditionally; tracker vendors never survive; other
 * remote URLs survive only with the per-message opt-in; everything else is stripped.
 */
function rewriteUrlValue(raw: string, context: CssGuardContext): string {
  const classification = classifyImageSource(raw);

  if (classification.isImageDataUrl) {
    return hasTokenBreakout(raw) ? STRIPPED : `url("${raw}")`;
  }
  if (classification.kind === "remote" && classification.url) {
    const vendor = matchTrackerVendor(classification.url);
    if (vendor) {
      context.onTrackerBlocked?.(vendor.name);
      return STRIPPED;
    }
    if (context.allowRemoteImages && !hasTokenBreakout(raw)) return `url("${raw}")`;
    context.onRemoteImageBlocked?.();
    return STRIPPED;
  }
  // Relative, cid:, unsupported schemes and malformed payloads: never fetch them from CSS.
  if (raw) context.onRemoteImageBlocked?.();
  return STRIPPED;
}

function rewriteCssUrls(css: string, context: CssGuardContext): string {
  return css.replace(CSS_URL_RE, (_match, doubleQuoted, singleQuoted, bare) => {
    const raw = (doubleQuoted ?? singleQuoted ?? bare ?? "").trim();
    if (!raw) return STRIPPED;
    return rewriteUrlValue(raw, context);
  });
}

/** Shared rewriting for one escape-free CSS chunk. */
function rewriteEscapeFreeCss(css: string, context: CssGuardContext): string {
  let next = css;
  next = next.replace(CSS_IMPORT_RE, "");
  next = next.replace(CSS_EXPRESSION_RE, "");
  next = next.replace(CSS_BINDING_RE, "");
  next = next.replace(CSS_SCHEME_SCRIPT_RE, "about:");
  next = stripUrlBearingFunctions(next, () => context.onRemoteImageBlocked?.());
  next = rewriteCssUrls(next, context);
  return next;
}

/** Drop only the `;`-separated declarations that contain a CSS escape. */
function dropEscapedDeclarations(css: string, context: CssGuardContext): string {
  const kept: string[] = [];
  for (const declaration of css.split(";")) {
    if (BACKSLASH_RE.test(declaration)) {
      context.onChunkRejected?.("escaped-identifiers");
      continue;
    }
    kept.push(declaration);
  }
  return kept.join(";");
}

/**
 * Sanitize a complete `<style>` sheet.
 *
 * Fail-closed on escapes: a sheet that contains any backslash is rejected as a whole, because an
 * escaped identifier (`u\72l`, `im\61 ge-set`, `@im\70ort`) is only resolvable by a full CSS
 * tokenizer and this module deliberately does not become one. Ordinary sheets are preserved.
 */
export function sanitizeCss(css: string, context: CssGuardContext): string {
  if (!css) return "";
  if (css.length > MAX_CSS_INPUT) {
    context.onChunkRejected?.("oversized");
    return "";
  }
  if (BACKSLASH_RE.test(css)) {
    context.onChunkRejected?.("escaped-identifiers");
    return "";
  }
  return rewriteEscapeFreeCss(css, context);
}

/**
 * Sanitize an inline `style` attribute.
 *
 * Same policy, declaration granularity: only declarations carrying an escape are dropped, so a
 * single legacy hack cannot cost the message its whole inline styling.
 */
export function sanitizeCssDeclarations(css: string, context: CssGuardContext): string {
  if (!css) return "";
  if (css.length > MAX_CSS_INPUT) {
    context.onChunkRejected?.("oversized");
    return "";
  }
  return rewriteEscapeFreeCss(dropEscapedDeclarations(css, context), context);
}

/** True when the payload still carries something worth keeping after sanitising. */
export function hasCssContent(css: string): boolean {
  return /[a-z-]+\s*:/i.test(css);
}

/**
 * Classify a legacy `background=""` attribute value with the same rules as `<img src>`.
 * Returns the value to keep, or null when it must be dropped.
 */
export function sanitizeBackgroundAttribute(
  value: string,
  context: CssGuardContext
): string | null {
  const raw = value.trim();
  if (!raw) return null;
  const classification = classifyImageSource(raw);

  if (classification.isImageDataUrl) return raw;
  if (classification.kind === "remote" && classification.url) {
    const vendor = matchTrackerVendor(classification.url);
    if (vendor) {
      context.onTrackerBlocked?.(vendor.name);
      return null;
    }
    if (context.allowRemoteImages) return raw;
    context.onRemoteImageBlocked?.();
    return null;
  }
  // Relative/unsupported: a relative background would be a same-origin request.
  if (classification.kind === "relative") context.onRemoteImageBlocked?.();
  return null;
}
