// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: new module. Upstream classified image sources and dimensions inline inside
// src/lib/emailSanitizer.ts, which made the rules impossible to exercise without a DOM. This
// file holds the pure half of the policy — source classification (data / cid / remote /
// relative / unsupported), CSS escape decoding, inline-style dimensions and the tiny-pixel
// test — so the rules can be asserted in selfTest.ts and reused by the CSS guard.
// Upstream project: github.com/peng2132/WaftMail — src/lib/emailSanitizer.ts (Apache-2.0).

import { isTinyDimension } from "./trackerRules";

/** Only real image payloads are accepted as inline data URLs. */
const IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[a-z0-9+/=\s]+$/i;

export type ImageSourceKind = "data" | "cid" | "remote" | "relative" | "unsupported";

export interface ImageSourceClassification {
  kind: ImageSourceKind;
  /** URL for kind === "remote" ("//host/x" is resolved as https). */
  url: URL | null;
  /** True when the value is an inline image data URL that is safe to keep. */
  isImageDataUrl: boolean;
  /** Lower-cased value with surrounding whitespace removed. */
  value: string;
}

/**
 * Classify one `<img src>` (or CSS URL) value.
 *
 * `relative` is deliberately its own kind: inside the frame a relative URL resolves against the
 * mail panel's origin, so after an image opt-in it would become a same-origin GET channel
 * leaking the reader's session context. It is never loaded.
 */
export function classifyImageSource(raw: string | null | undefined): ImageSourceClassification {
  const value = (raw ?? "").trim();
  const unsupported: ImageSourceClassification = {
    kind: "unsupported",
    url: null,
    isImageDataUrl: false,
    value
  };
  if (!value) return unsupported;
  if (/^cid:/i.test(value)) return { kind: "cid", url: null, isImageDataUrl: false, value };
  if (value.startsWith("#")) return unsupported;
  if (/^data:/i.test(value)) {
    return { kind: "data", url: null, isImageDataUrl: IMAGE_DATA_URL_RE.test(value), value };
  }

  // Protocol relative ("//host/x") inherits the frame's scheme; treat it as https.
  if (value.startsWith("//")) {
    const url = parseHttpUrl(`https:${value}`);
    return url ? { kind: "remote", url, isImageDataUrl: false, value } : unsupported;
  }
  if (/^https?:/i.test(value)) {
    const url = parseHttpUrl(value);
    return url ? { kind: "remote", url, isImageDataUrl: false, value } : unsupported;
  }
  // Any other absolute scheme (ftp:, file:, blob:…) is not a supported image source here.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return unsupported;
  // Everything else is relative to the document base: never fetch it.
  return { kind: "relative", url: null, isImageDataUrl: false, value };
}

function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Decode CSS backslash escapes so a URL cannot hide behind them.
 *
 * `url(h\74tps://tracker/x)` is `url(https://tracker/x)` to the CSS parser; a classifier that
 * only reads the raw text sees an unknown token and lets it through. Both the hex form
 * (`\74 `) and the literal-character form (`\/`) are decoded.
 */
export function decodeCssEscapes(value: string): string {
  if (!value.includes("\\")) return value;
  return value
    .replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "\uFFFD";
      try {
        return String.fromCodePoint(code);
      } catch {
        return "\uFFFD";
      }
    })
    .replace(/\\([\s\S])/g, "$1");
}

/** Read one dimension declaration (`width:1px`) out of an inline `style` attribute. */
export function inlineStyleDimension(style: string | null | undefined, property: "width" | "height"):
  string | null {
  if (!style) return null;
  const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;!]+)`, "i").exec(style);
  if (!match) return null;
  const value = match[1].trim();
  return value || null;
}

export interface PixelDimensions {
  width: string | null;
  height: string | null;
}

/** Attributes win over inline style when both declare the same dimension. */
export function resolvePixelDimensions(
  attributeWidth: string | null,
  attributeHeight: string | null,
  style: string | null
): PixelDimensions {
  return {
    width: (attributeWidth ?? "").trim() || inlineStyleDimension(style, "width"),
    height: (attributeHeight ?? "").trim() || inlineStyleDimension(style, "height")
  };
}

/**
 * Tiny-pixel test used for every image, attribute *and* inline style.
 * An absent dimension is accepted as tiny, so a `width="1"` beacon with no height is still
 * caught (upstream required both, which let 1×N beacons through).
 */
export function isTinyPixel(dimensions: PixelDimensions): boolean {
  const width = dimensions.width ?? "";
  const height = dimensions.height ?? "";
  if (!width && !height) return false;
  return (isTinyDimension(width) || !width) && (isTinyDimension(height) || !height);
}
