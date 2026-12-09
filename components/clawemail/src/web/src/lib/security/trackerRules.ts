// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: converted src/lib/trackerRules.json to a typed, frozen TypeScript module so the
// Apache-2.0 "modified file" notice and comments are legal inside the artefact; added the
// matcher helpers (regexp compilation, hostname/path matching, tiny-pixel detection) that
// upstream built inline in src/lib/emailSanitizer.ts; vendor list (33 entries) and the
// tinyDimension pattern are carried over unchanged.
// Upstream project: github.com/peng2132/WaftMail — src/lib/trackerRules.json (Apache-2.0).
//
// This module is part of the ClawEmail mail-rendering security pipeline. It contains no
// upstream branding and is not a fork of the upstream application.

/** Provenance stamp for audit trails: upstream commit the ruleset was copied from. */
export const TRACKER_RULESET_SOURCE =
  "WaftMail@4d276588a055c15fb44a256f1a5af974dc8d05ea:src/lib/trackerRules.json";

export interface TrackerVendorRule {
  /** Human readable vendor name, surfaced to the reader ("2 tracking pixels blocked: Mailchimp"). */
  readonly name: string;
  /** Anchored regular expression source matched against the URL hostname. */
  readonly host: string;
  /** Regular expression source matched against the URL pathname ("" matches everything). */
  readonly path: string;
}

/**
 * Upstream `tinyDimension`: width/height attribute values that mean "invisible pixel".
 * Matches 0, 00, 0px, 0.0, 00.00px, 1, 1px, 2, 2px … but not 10, 20 or 200.
 */
export const TINY_DIMENSION_SOURCE = "^0*[0-2](?:\\.0+)?(?:px)?$";

/** 33 tracking vendors, copied verbatim from the pinned upstream ruleset. */
export const TRACKER_VENDORS: readonly TrackerVendorRule[] = Object.freeze([
  { name: "Mailchimp", host: "^(?:(?:[a-z0-9-]+\\.)*(?:list-manage\\.com|mailchi\\.mp))$", path: "^/track/open(?:\\.php)?(?:/|$)" },
  { name: "HubSpot", host: "^(?:(?:t\\.hubspotemail\\.net|track\\.hubspot\\.com|t\\.(?:sidekickopen\\d*|signaux[a-z]*|senal[a-z]*)\\.com))$", path: "" },
  { name: "Salesforce Marketing", host: "^(?:(?:pi\\.pardot\\.com|[a-z0-9.-]+\\.salesforce\\.com))$", path: "^/(?:servlet/servlet\\.ImageServer|r/|l/)" },
  { name: "Constant Contact", host: "^(?:(?:[a-z0-9.-]+\\.)?rs6\\.net)$", path: "^/on\\.jsp$" },
  { name: "ConvertKit", host: "^(?:open\\.(?:convertkit|kit)-mail\\d*\\.com)$", path: "" },
  { name: "ActiveCampaign", host: "^(?:(?:[a-z0-9-]+\\.)*lt\\.acemln[a-z]\\.com)$", path: "" },
  { name: "Intercom", host: "^(?:via\\.intercom\\.io)$", path: "" },
  { name: "Substack", host: "^(?:email\\.mg\\d*\\.substack\\.com)$", path: "" },
  { name: "Superhuman", host: "^(?:r\\.superhuman\\.com)$", path: "" },
  { name: "Yesware", host: "^(?:t\\.yesware\\.com)$", path: "" },
  { name: "Outreach", host: "^(?:mailfoogae\\.appspot\\.com)$", path: "" },
  { name: "Mailspring", host: "^(?:(?:[a-z0-9.-]+\\.)?getmailspring\\.com)$", path: "^/api/\\d+/noauth/companies/[^/]+/seen" },
  { name: "Cirrus Insight", host: "^(?:tracking\\.cirrusinsight\\.com)$", path: "" },
  { name: "LinkedIn", host: "^(?:px\\.ads\\.linkedin\\.com)$", path: "" },
  { name: "X / Twitter", host: "^(?:analytics\\.twitter\\.com)$", path: "" },
  { name: "Netflix", host: "^(?:beaconimages\\.netflix\\.net)$", path: "" },
  { name: "Google Analytics", host: "^(?:(?:[a-z0-9.-]+\\.)?(?:google-analytics\\.com|googleadservices\\.com))$", path: "" },
  { name: "Bing Ads", host: "^(?:bat\\.bing\\.com)$", path: "" },
  { name: "Matomo", host: "^(?:(?:[a-z0-9.-]+\\.)?(?:matomo\\.cloud|matomo\\.org))$", path: "/(?:matomo|piwik)\\.php$" },
  { name: "SendGrid", host: "^(?:(?:[a-z0-9.-]+\\.)?sendgrid\\.net)$", path: "^/wf/open(?:/|$)" },
  { name: "Brevo / Sendinblue", host: "^(?:(?:[a-z0-9.-]+\\.)?(?:sendinblue|brevo)\\.com)$", path: "/(?:track|open)" },
  { name: "Klaviyo", host: "^(?:trk\\.klaviyomail\\.com)$", path: "" },
  { name: "Customer.io", host: "^(?:e\\.customeriomail\\.com)$", path: "" },
  { name: "Mixpanel", host: "^(?:api\\.mixpanel\\.com)$", path: "^/track" },
  { name: "Segment", host: "^(?:api\\.segment\\.io)$", path: "" },
  { name: "Postmark", host: "^(?:(?:[a-z0-9.-]+\\.)?pstmrk\\.it)$", path: "" },
  { name: "SparkPost", host: "^(?:(?:[a-z0-9.-]+\\.)?spmailtechno\\.com)$", path: "" },
  { name: "Campaign Monitor", host: "^(?:(?:[a-z0-9.-]+\\.)?(?:cmail\\d*|createsend\\d*)\\.com)$", path: "^/t/" },
  { name: "Drip", host: "^(?:(?:[a-z0-9.-]+\\.)?getdrip\\.com)$", path: "/(?:track|open)" },
  { name: "Mailgun", host: "^(?:(?:[a-z0-9.-]+\\.)?mailgun\\.(?:org|net))$", path: "^/o/" },
  { name: "Amazon SES", host: "^(?:(?:[a-z0-9.-]+\\.)?awstrack\\.me)$", path: "" },
  { name: "ByteDance / Feishu", host: "^(?:tracking\\.feishu\\.cn)$", path: "" },
  { name: "Tencent Cloud", host: "^(?:mail\\.qq\\.com)$", path: "^/cgi-bin/report$" }
]);

export interface TrackerMatcher {
  readonly name: string;
  readonly host: RegExp;
  readonly path: RegExp;
}

/** Compiled matchers. 33 entries — keep in sync with {@link TRACKER_VENDORS}. */
export const TRACKER_MATCHERS: readonly TrackerMatcher[] = Object.freeze(
  TRACKER_VENDORS.map((vendor) => ({
    name: vendor.name,
    host: new RegExp(vendor.host),
    path: new RegExp(vendor.path)
  }))
);

const TINY_DIMENSION_RE = new RegExp(TINY_DIMENSION_SOURCE, "i");

/** True for the "tiny pixel" dimension patterns ("0", "1", "2px", "0.0"…). */
export function isTinyDimension(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return TINY_DIMENSION_RE.test(trimmed);
}

/**
 * Parse an http(s) URL the way the pixel policy needs it: protocol-relative values are
 * resolved as https, anything that is not http/https (or does not parse) becomes null.
 */
export function remoteHttpUrl(value: string): URL | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  // "//host/path" is protocol relative; resolve it against https instead of the app origin.
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Match a parsed URL against the vendor rules. Returns the vendor matcher or null. */
export function matchTrackerVendor(url: URL): TrackerMatcher | null {
  // A trailing dot ("example.com.") is a legal FQDN spelling and must not dodge the rules.
  const hostname = url.hostname.replace(/\.$/, "").toLowerCase();
  for (const matcher of TRACKER_MATCHERS) {
    if (matcher.host.test(hostname) && matcher.path.test(url.pathname)) return matcher;
  }
  return null;
}

/** Match a raw URL string. Returns the vendor matcher or null (also null for non-remote URLs). */
export function matchTrackerUrl(value: string): TrackerMatcher | null {
  const url = remoteHttpUrl(value);
  return url ? matchTrackerVendor(url) : null;
}
