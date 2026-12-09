// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: new barrel. Upstream consumers imported `@/lib/emailSanitizer` and the component
// directly; this barrel gives the rest of the ClawEmail web app one import surface for the safe
// rendering pipeline so an entry point cannot accidentally pull in a half of it.
// Upstream project: github.com/peng2132/WaftMail (Apache-2.0).
//
// Pipeline:
//   raw email HTML
//     → sanitizeEmailHtml()          DOMPurify + attribute sweep + pixel/tracker/link policy
//     → buildEmailFrameDocument()    independent CSP, no-referrer, light/dark, quote styles
//     → <SandboxedEmailFrame/>       sandbox="allow-same-origin" (no scripts), self-sizing
//     → <ExternalLinkConfirm/>       domain-first confirmation, http/https/mailto only

export {
  sanitizeEmailHtml,
  SECURITY_FORBIDDEN_TAGS,
  SECURITY_FORBIDDEN_ATTRS,
  type EmailSanitizeOptions,
  type InlineImageRef,
  type SanitizedEmail
} from "./emailSanitizer";
export {
  buildEmailFrameCsp,
  buildEmailFrameDocument,
  DEFAULT_EMAIL_FONT_SIZE,
  type EmailFrameDocumentOptions,
  type EmailFrameScheme
} from "./emailFrameDocument";
export {
  collectRenderedLinks,
  measureEmailFrame,
  bindFrameDocument,
  bindLinkClicks,
  keepWideTablesReachable,
  setQuotesExpanded,
  type EmailFrameMetrics,
  type RenderedEmailLink
} from "./emailFrameDom";
export {
  isSafeEmailLink,
  linkDisplayLabel,
  parseEmailLink,
  SAFE_LINK_SCHEMES,
  type EmailLinkTarget,
  type SafeLinkScheme
} from "./emailLinks";
export {
  classifyImageSource,
  decodeCssEscapes,
  inlineStyleDimension,
  isTinyPixel,
  resolvePixelDimensions,
  type ImageSourceClassification,
  type ImageSourceKind,
  type PixelDimensions
} from "./emailResources";
export { sanitizeCss, sanitizeCssDeclarations, sanitizeBackgroundAttribute, MAX_CSS_INPUT, type CssGuardContext, type CssRejectReason } from "./cssGuards";
export {
  isTinyDimension,
  matchTrackerUrl,
  matchTrackerVendor,
  remoteHttpUrl,
  TRACKER_MATCHERS,
  TRACKER_RULESET_SOURCE,
  TRACKER_VENDORS,
  TINY_DIMENSION_SOURCE,
  type TrackerMatcher,
  type TrackerVendorRule
} from "./trackerRules";
export { emailUiLabels, resolveEmailUiLang, useEmailUiLabels, type EmailUiLang, type EmailUiLabels } from "./emailLabels";
export { runEmailSecuritySelfTest, type SecurityCheck, type SecuritySelfTestReport } from "./selfTest";
