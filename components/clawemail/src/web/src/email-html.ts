// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: this file used to only inject a typography + paper-tint stylesheet around whatever
// the backend sent, with no sanitising, no CSP and no pixel policy (`wrapEmailHtml` was 20
// lines of <style>). It is now a thin compatibility entry point over the ClawEmail rendering
// security pipeline: HTML goes through DOMPurify + the attribute sweep + tracker/tiny-pixel
// blocking + link stripping, and the result is wrapped in a document with its own CSP. The
// exported name and signature are kept so every existing caller keeps working until the shell
// worker migrates the entry points to <SandboxedEmailFrame/>. Upstream has no counterpart to
// this file; the policy it now applies comes from WaftMail's emailSanitizer +
// SandboxedEmailFrame (Apache-2.0).
//
// Callers that need the blocked-image / blocked-tracker counters (for a banner, or to offer a
// per-message image opt-in) should migrate to components/SandboxedEmailFrame.tsx instead of
// using this compatibility shim.

import { buildEmailFrameDocument } from "./lib/security/emailFrameDocument";
import { sanitizeEmailHtml, type SanitizedEmail } from "./lib/security/emailSanitizer";

export interface WrapEmailHtmlOptions {
  /**
   * Remote images stay blocked unless the caller was given an explicit, per-message opt-in.
   * This shim cannot offer that control, so leaving it false is the only safe default; the
   * blocked images render as a placeholder frame instead of a request.
   */
  allowRemoteImages?: boolean;
  /** Dark canvas. ClawEmail is light-only today; the frame supports both. */
  dark?: boolean;
}

/** Small LRU-ish memo: `srcDoc` is recomputed on every React render unless the string is stable. */
const DOC_CACHE_LIMIT = 8;
const docCache = new Map<string, string>();

function cacheKey(html: string, allowRemoteImages: boolean, dark: boolean): string {
  return `${allowRemoteImages ? 1 : 0}${dark ? 1 : 0}\u0000${html}`;
}

function remember(key: string, value: string): string {
  docCache.set(key, value);
  while (docCache.size > DOC_CACHE_LIMIT) {
    const oldest = docCache.keys().next().value;
    if (oldest === undefined) break;
    docCache.delete(oldest);
  }
  return value;
}

/**
 * Sanitise one message and wrap it in a frame document.
 * Use this instead of {@link wrapEmailHtml} when the counts are shown to the reader.
 */
export function renderEmailHtmlDocument(
  html: string,
  options: WrapEmailHtmlOptions = {}
): { srcDoc: string; sanitized: SanitizedEmail } {
  const allowRemoteImages = options.allowRemoteImages === true;
  const scheme = options.dark ? "dark" : "light";
  const sanitized = sanitizeEmailHtml(html ?? "", {
    allowRemoteImages,
    theme: scheme
  });
  return {
    srcDoc: buildEmailFrameDocument({ html: sanitized.html, allowRemoteImages, scheme }),
    sanitized
  };
}

/**
 * Compatibility wrapper kept for the entry points that still do
 * `srcDoc={wrapEmailHtml(mail.html)}` (InboxView, CfMailView). The returned string is a
 * complete, script-free document with its own CSP; remote images are blocked.
 */
export function wrapEmailHtml(html: string, options: WrapEmailHtmlOptions = {}): string {
  const allowRemoteImages = options.allowRemoteImages === true;
  const dark = options.dark === true;
  const source = typeof html === "string" ? html : "";
  const key = cacheKey(source, allowRemoteImages, dark);
  const cached = docCache.get(key);
  if (cached !== undefined) return cached;
  return remember(key, renderEmailHtmlDocument(source, { allowRemoteImages, dark }).srcDoc);
}

/** Test/maintenance hook: drops the memo so a fixture harness can measure cold cost. */
export function clearEmailHtmlCache(): void {
  docCache.clear();
}

export default wrapEmailHtml;
