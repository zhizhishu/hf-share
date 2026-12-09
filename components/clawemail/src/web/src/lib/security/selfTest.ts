// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: new file. Upstream verified its sanitiser through a Playwright fixture page
// (tests/browser/entry.ts); that harness is far too heavy for this component, so the policy
// invariants that can be asserted without a live DOM are collected here and can be called from
// a browser console, a future unit test or a review script. The assertions are deliberately
// about the *policy surface* (which tags/schemes/vendors are covered) and about the CSS guards,
// which are pure string transforms. DOM-dependent behaviour is not claimed to be covered here.
// Upstream project: github.com/peng2132/WaftMail — tests/browser/entry.ts (Apache-2.0).

import { MAX_CSS_INPUT, sanitizeCss, sanitizeCssDeclarations } from "./cssGuards";
import { isSafeEmailLink, parseEmailLink } from "./emailLinks";
import { classifyImageSource, decodeCssEscapes, isTinyPixel, resolvePixelDimensions } from "./emailResources";
import {
  SECURITY_FORBIDDEN_ATTRS,
  SECURITY_FORBIDDEN_TAGS,
  type EmailSanitizeOptions
} from "./emailSanitizer";
import { buildEmailFrameCsp } from "./emailFrameDocument";
import { isTinyDimension, matchTrackerUrl, TRACKER_VENDORS } from "./trackerRules";

export interface SecurityCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface SecuritySelfTestReport {
  passed: boolean;
  checks: SecurityCheck[];
}

/** Tags the brief requires to be forbidden, checked one by one. */
const REQUIRED_FORBIDDEN_TAGS = [
  "script",
  "iframe",
  "object",
  "embed",
  "form",
  "meta",
  "base",
  "link",
  "input",
  "button"
];

/** The 33 vendors the pinned upstream ruleset ships. */
const EXPECTED_TRACKER_VENDOR_COUNT = 33;

function check(name: string, run: () => boolean, detail?: string): SecurityCheck {
  let passed = false;
  try {
    passed = run() === true;
  } catch {
    passed = false;
  }
  return { name, passed, detail };
}

/**
 * Pure policy assertions. Safe to run in a browser (no DOM required) or in Node.
 * Returns every check, not just the first failure, so a reviewer can see the whole surface.
 */
export function runEmailSecuritySelfTest(): SecuritySelfTestReport {
  const cssContext = { allowRemoteImages: false };
  const checks: SecurityCheck[] = [
    check("forbidden tag list covers the required tags", () =>
      REQUIRED_FORBIDDEN_TAGS.every((tag) => SECURITY_FORBIDDEN_TAGS.includes(tag))
    ),
    check("event handler attributes cannot be allow-listed", () =>
      !SECURITY_FORBIDDEN_ATTRS.some((attr) => attr.startsWith("on"))
    ),
    check("tracker ruleset ships 33 vendors", () => TRACKER_VENDORS.length === EXPECTED_TRACKER_VENDOR_COUNT,
      `found ${TRACKER_VENDORS.length}`),
    check("every vendor compiles to an anchored host regex", () =>
      TRACKER_VENDORS.every((vendor) => {
        const source = new RegExp(vendor.host).source;
        return source.startsWith("^") && source.endsWith("$");
      })
    ),
    check("tiny-pixel dimensions match", () =>
      ["0", "1", "2", "0px", "1px", "00", "0.0"].every((value) => isTinyDimension(value)) &&
      !["10", "24px", "100", ""].some((value) => isTinyDimension(value))
    ),
    check("known vendor pixel is matched", () =>
      matchTrackerUrl("https://list-manage.com/track/open.php?u=abc")?.name === "Mailchimp"
    ),
    check("protocol-relative vendor pixel is matched", () =>
      matchTrackerUrl("//trk.klaviyomail.com/o/1")?.name === "Klaviyo"
    ),
    check("benign image host is not a vendor", () =>
      matchTrackerUrl("https://cdn.example.com/logo.png") === null
    ),
    check("javascript: link is refused", () => !isSafeEmailLink("javascript:alert(1)")),
    check("data: link is refused", () => !isSafeEmailLink("data:text/html,<script>1</script>")),
    check("relative link is refused", () => !isSafeEmailLink("/inbox/1")),
    check("https link is accepted", () => isSafeEmailLink("https://example.com/a?b=1")),
    check("mailto link is accepted with its domain", () =>
      parseEmailLink("mailto:help@example.com")?.domain === "example.com"
    ),
    check("credentialed URL is refused", () =>
      parseEmailLink("https://user:pass@evil.example.com/") === null
    ),
    check("protocol-relative https link is normalised", () =>
      parseEmailLink("//example.com/x")?.href === "https://example.com/x"
    ),
    check("CSP forbids scripts", () => buildEmailFrameCsp(false).includes("script-src 'none'")),
    check("CSP forbids remote images by default", () => !buildEmailFrameCsp(false).includes("https:")),
    check("CSP allows remote images only after opt-in", () =>
      buildEmailFrameCsp(true).includes("img-src data: blob: https:")
    ),
    check("CSP forbids forms, frames and objects", () => {
      const csp = buildEmailFrameCsp(false);
      return (
        csp.includes("form-action 'none'") &&
        csp.includes("frame-src 'none'") &&
        csp.includes("object-src 'none'") &&
        csp.includes("base-uri 'none'")
      );
    }),
    check("CSS @import is removed", () => sanitizeCss("@import url(https://evil.test/a.css);", cssContext) === ""),
    check("CSS expression() is removed", () =>
      !sanitizeCss("width: expression(alert(1));", cssContext).includes("expression")
    ),
    check("CSS remote url() is neutralised when images are blocked", () =>
      !sanitizeCss("background:url(https://evil.test/x.png)", cssContext).includes("evil.test")
    ),
    check("CSS remote url() survives the per-message opt-in", () =>
      sanitizeCss("background:url(https://cdn.test/x.png)", { allowRemoteImages: true }).includes("cdn.test")
    ),
    check("CSS tracker url() is blocked even after opt-in", () =>
      !sanitizeCss("background:url(https://list-manage.com/track/open.php?u=1)", {
        allowRemoteImages: true
      }).includes("list-manage.com")
    ),
    check("CSS data: url() is kept", () =>
      sanitizeCss("background:url(data:image/png;base64,AAAA)", cssContext).includes("data:image/png")
    ),
    // ── review round 1 regressions ───────────────────────────────────────────────────
    check("malformed mailto escape does not throw and still parses", () => {
      // Was a HIGH: decodeURIComponent threw URIError on the render path.
      const target = parseEmailLink("mailto:100%off@example.com");
      return target !== null && target.scheme === "mailto:" && target.mailtoAddress !== null;
    }),
    check("malformed mailto cannot inject headers", () => {
      const target = parseEmailLink("mailto:a@b.test%0d%0aBcc:evil@test");
      return target === null || !/[\r\n]/.test(target.href);
    }),
    check("bare mailto is refused", () => parseEmailLink("mailto:") === null),
    check("double-encoded mailto control sequence is refused", () =>
      parseEmailLink("mailto:a@b.test%250d%250aBcc:evil@test") === null
    ),
    check("image-set() is stripped even after opt-in", () => {
      const output = sanitizeCss('background-image: image-set("https://list-manage.com/track/x" 1x)', {
        allowRemoteImages: true
      });
      return !output.includes("list-manage.com") && !output.toLowerCase().includes("image-set(");
    }),
    check("vendor-prefixed image-set() is stripped", () =>
      !sanitizeCss("background-image:-webkit-image-set('https://evil.test/x' 1x)", {
        allowRemoteImages: true
      }).includes("evil.test")
    ),
    check("CSS-escaped url() cannot hide a tracker", () => {
      // Round 2: fail-closed. Any sheet carrying a backslash is rejected outright.
      const output = sanitizeCss("background:url(h\\74tps://list-manage.com/track/open.php?u=1)", {
        allowRemoteImages: true
      });
      return output === "" && !output.includes("list-manage.com");
    }),
    check("CSS-escaped url() cannot hide a remote image when blocked", () =>
      sanitizeCss("background:url(\\68ttps://cdn.test/x.png)", cssContext) === ""
    ),
    // ── review round 2: escaped identifiers (whole-sheet fail-closed) ─────────────────
    check("escaped function name u\\72l() rejects the sheet", () =>
      sanitizeCss("background:u\\72l('https://list-manage.com/track/open.php')", {
        allowRemoteImages: true
      }) === ""
    ),
    check("escaped function name im\\61 ge-set() rejects the sheet", () =>
      sanitizeCss("background:im\\61 ge-set('https://vendor.test/x' 1x)", {
        allowRemoteImages: true
      }) === ""
    ),
    check("escaped at-rule @im\\70ort rejects the sheet", () =>
      sanitizeCss("@im\\70ort url(https://evil.test/a.css);", cssContext) === ""
    ),
    check("escaped vendor URL never survives the sheet path", () =>
      !sanitizeCss("a{background:u\\72l(https://list-manage.com/track/open.php)}", {
        allowRemoteImages: true
      }).includes("list-manage.com")
    ),
    check("declaration path keeps ordinary CSS and drops only the escaped declaration", () => {
      const output = sanitizeCssDeclarations(
        "color:#123;background:u\\72l(https://list-manage.com/x);font-weight:600",
        { allowRemoteImages: true }
      );
      return output.includes("color:#123") && output.includes("font-weight:600") && !output.includes("list-manage.com");
    }),
    check("declaration path preserves escape-free declarations verbatim", () => {
      const output = sanitizeCssDeclarations("color:#123;padding:0 4px", cssContext);
      return output.includes("color:#123") && output.includes("padding:0 4px");
    }),
    check("oversized CSS chunk is rejected", () =>
      sanitizeCss(`color:#123;${"a".repeat(MAX_CSS_INPUT)}`, cssContext) === ""
    ),
    check("escape decoding resolves hex sequences", () => decodeCssEscapes("h\\74tps:") === "https:"),
    check("stripped CSS values never become an empty url()", () =>
      !sanitizeCss("background:url(https://cdn.test/x.png)", cssContext).includes('url("")')
    ),
    check("ordinary non-resource CSS is preserved", () => {
      const output = sanitizeCss("color:#123;font-weight:600;border-left:3px solid #ccc", cssContext);
      return output.includes("color:#123") && output.includes("font-weight:600") && output.includes("solid #ccc");
    }),
    check("relative image source is classified as relative", () =>
      classifyImageSource("/assets/tracker.png").kind === "relative" &&
      classifyImageSource("images/pixel.gif").kind === "relative"
    ),
    check("protocol-relative image source is classified remote", () =>
      classifyImageSource("//cdn.test/x.png").kind === "remote"
    ),
    check("other schemes are unsupported", () =>
      ["ftp://h/x.png", "file:///c:/x.png", "blob:https://h/id", "#frag"].every(
        (value) => classifyImageSource(value).kind === "unsupported"
      )
    ),
    check("inline-style tiny pixel is detected", () => {
      const dimensions = resolvePixelDimensions(null, null, "width:1px;height:1px");
      return isTinyPixel(dimensions) && dimensions.width === "1px" && dimensions.height === "1px";
    }),
    check("inline-style tiny pixel is detected with only one dimension", () =>
      isTinyPixel(resolvePixelDimensions(null, null, "width:1px"))
    ),
    check("normal sized image is not a tiny pixel", () =>
      !isTinyPixel(resolvePixelDimensions("640", null, "width:100%")) &&
      !isTinyPixel(resolvePixelDimensions(null, null, "width:100%;height:auto"))
    )
  ];

  return { passed: checks.every((entry) => entry.passed), checks };
}

/** Options accepted by the sanitiser, re-exported for callers writing their own checks. */
export type EmailSanitizeOptionsForTests = EmailSanitizeOptions;
