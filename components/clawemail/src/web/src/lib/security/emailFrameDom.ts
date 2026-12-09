// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea);
// changes: extracted the frame geometry/anchor helpers out of the upstream component
// (keepWideTablesReachable, renderedLinks, the fit-to-width computation and the height formula)
// into a DOM-only module with no React, no Tauri IPC, no context menu and no translation
// pipeline; every helper is written so the caller can detach everything it attached
// (`bindFrameDocument` returns an unbind function), which is what keeps a long inbox session
// from accumulating listeners on dead documents. Upstream project:
// github.com/peng2132/WaftMail — src/components/SandboxedEmailFrame.tsx (Apache-2.0).

import { parseEmailLink, linkDisplayLabel, type EmailLinkTarget } from "./emailLinks";

/** Sub-pixel slack when comparing a table against its container. */
export const OVERFLOW_TOLERANCE = 4;

/** Below this zoom the text would be unreadable, so a wide message keeps full size and scrolls. */
const MIN_FIT_SCALE = 0.55;

/** Sentinels so a pathological message cannot ask for a 10 000 000 px iframe. */
const MIN_FRAME_HEIGHT = 60;
const MAX_FRAME_HEIGHT = 20_000;

export interface RenderedEmailLink {
  href: string;
  label: string;
  target: EmailLinkTarget;
}

export interface EmailFrameMetrics {
  /** Height the iframe should be given, in CSS pixels. */
  height: number;
  /** Scale applied to the document (1 when the message fits at full size). */
  scale: number;
  /** True when the content is wider than the viewport even after fitting. */
  overflowsHorizontally: boolean;
}

/**
 * A fixed-width table inside an `overflow: hidden` wrapper is unreachable; a centered flex
 * wrapper pushes the start of the table past the scroll origin. Both are repaired in place.
 */
export function keepWideTablesReachable(doc: Document, viewportWidth: number): void {
  const view = doc.defaultView;
  if (!view) return;
  const clipped = new Set<HTMLElement>();
  const centered = new Set<HTMLElement>();

  for (const table of Array.from(doc.querySelectorAll("table"))) {
    const bounds = table.getBoundingClientRect();
    if (bounds.width <= viewportWidth + OVERFLOW_TOLERANCE || bounds.height === 0) continue;
    for (let wrapper = table.parentElement; wrapper && wrapper !== doc.body; wrapper = wrapper.parentElement) {
      if (clipped.has(wrapper) || !wrapper.clientWidth || !wrapper.clientHeight) continue;
      const left = wrapper.getBoundingClientRect().left + wrapper.clientLeft;
      const right = left + wrapper.clientWidth;
      if (bounds.left >= left - OVERFLOW_TOLERANCE && bounds.right <= right + OVERFLOW_TOLERANCE) continue;
      const style = view.getComputedStyle(wrapper);
      if (
        wrapper === table.parentElement &&
        (style.display === "flex" || style.display === "inline-flex") &&
        style.flexDirection === "row" &&
        style.justifyContent === "center"
      ) {
        centered.add(wrapper);
      }
      if (
        (style.overflowX === "hidden" || style.overflowX === "clip") &&
        style.overflowY !== "auto" &&
        style.overflowY !== "scroll" &&
        wrapper.scrollHeight <= wrapper.clientHeight + OVERFLOW_TOLERANCE
      ) {
        clipped.add(wrapper);
      }
    }
  }

  for (const wrapper of clipped) wrapper.style.setProperty("overflow", "visible", "important");
  for (const wrapper of centered) wrapper.style.setProperty("justify-content", "safe center", "important");
}

/**
 * Fit a too-wide message to the available width, then report the height the iframe needs.
 *
 * Upstream used the non-standard `zoom` property. This implementation uses
 * `transform: scale()` with a top-left origin instead, because `zoom` changes the layout
 * metrics the measurement itself reads (`scrollHeight` / `getBoundingClientRect`), which makes
 * the reported height ambiguous — and it also makes the `ResizeObserver` used by the caller fire
 * in a loop. `transform` never touches layout: `scrollWidth`/`scrollHeight` stay in layout
 * pixels, so `ceil(scrollHeight × scale)` is exact. When fitting would shrink the text below
 * legibility the scale stays at 1 and the frame scrolls horizontally instead.
 */
export function measureEmailFrame(doc: Document, viewportWidth: number): EmailFrameMetrics {
  const root = doc.documentElement;
  const body = doc.body;
  if (!root || !body) return { height: MIN_FRAME_HEIGHT, scale: 1, overflowsHorizontally: false };

  // Always measure the unscaled layout, even when a previous pass left a transform behind.
  root.style.removeProperty("transform");
  root.style.removeProperty("transform-origin");
  root.style.removeProperty("overflow-x");
  keepWideTablesReachable(doc, viewportWidth);

  const contentWidth = Math.max(body.scrollWidth, root.scrollWidth);
  const contentHeight = Math.max(body.scrollHeight, root.scrollHeight);
  const fits = viewportWidth > 120 && contentWidth > viewportWidth + OVERFLOW_TOLERANCE;
  const rawScale = fits ? viewportWidth / contentWidth : 1;
  const scale = rawScale >= MIN_FIT_SCALE ? rawScale : 1;

  if (scale !== 1) {
    root.style.setProperty("transform-origin", "0 0");
    root.style.setProperty("transform", `scale(${scale})`);
    // A scaled document still has its unscaled layout box, which would show a phantom
    // horizontal scrollbar even though everything is visible. Hide only in the fitted case;
    // a message that is too wide to fit keeps native horizontal scrolling on purpose.
    root.style.setProperty("overflow-x", "hidden");
  } else {
    root.style.removeProperty("overflow-x");
  }

  const measured = Math.ceil(contentHeight * scale) + 16;
  const height = Math.min(MAX_FRAME_HEIGHT, Math.max(MIN_FRAME_HEIGHT, measured));

  return {
    height,
    scale,
    overflowsHorizontally: contentWidth * scale > viewportWidth + OVERFLOW_TOLERANCE
  };
}

/** Everything the parent needs to offer the message's links as real, keyboard reachable buttons. */
export function collectRenderedLinks(doc: Document): RenderedEmailLink[] {
  const links: RenderedEmailLink[] = [];
  const seen = new Set<string>();

  for (const node of Array.from(doc.querySelectorAll("a[data-email-link], area[data-email-link]"))) {
    const href = node.getAttribute("data-email-link");
    if (!href) continue;
    const target = parseEmailLink(href);
    if (!target) continue;
    const text = (node as HTMLElement).innerText ?? node.textContent ?? "";
    const label = linkDisplayLabel(text, target);
    const key = `${target.href}\u0000${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ href: target.href, label, target });
  }

  return links;
}

/**
 * Attach the measurement listeners to one frame document.
 *
 * Returns an unbind function. The caller must call it when the document is replaced or the
 * component unmounts; `requestMeasure` is debounced by the caller.
 */
export function bindFrameDocument(
  doc: Document,
  requestMeasure: () => void
): () => void {
  const disposers: Array<() => void> = [];

  const onResize = () => requestMeasure();
  const observer = new ResizeObserver(onResize);
  try {
    if (doc.body) observer.observe(doc.body);
  } catch {
    /* ResizeObserver on a detached body: the load listeners below still cover us. */
  }
  disposers.push(() => observer.disconnect());

  for (const img of Array.from(doc.querySelectorAll("img"))) {
    const image = img as HTMLImageElement;
    if (image.complete) continue;
    const onLoad = () => requestMeasure();
    image.addEventListener("load", onLoad, { once: true });
    image.addEventListener("error", onLoad, { once: true });
    disposers.push(() => {
      image.removeEventListener("load", onLoad);
      image.removeEventListener("error", onLoad);
    });
  }

  // A late webfont or a `<style>` that grows the page still has to resize the frame.
  const fontSet = doc.fonts;
  if (fontSet) {
    const onFonts = () => requestMeasure();
    fontSet.addEventListener?.("loadingdone", onFonts);
    disposers.push(() => fontSet.removeEventListener?.("loadingdone", onFonts));
  }

  return () => {
    while (disposers.length) {
      try {
        disposers.pop()?.();
      } catch {
        /* a disposed document is not an error worth surfacing */
      }
    }
  };
}

/**
 * Intercept clicks on marker links from the parent side.
 *
 * The frame runs with `sandbox="allow-same-origin"` and no scripts, so the message itself can
 * never act on a click; the parent listener lives in the parent's script context, which is why
 * it still works. When a browser refuses to dispatch into a script-disabled document the link
 * tray rendered by the component remains the guaranteed path.
 */
export function bindLinkClicks(
  doc: Document,
  onActivate: (target: EmailLinkTarget, label: string) => void
): () => void {
  const isDomElement = (value: unknown): value is Element =>
    Boolean(
      value &&
        typeof value === "object" &&
        (value as { nodeType?: unknown }).nodeType === 1 &&
        typeof (value as { hasAttribute?: unknown }).hasAttribute === "function" &&
        typeof (value as { closest?: unknown }).closest === "function"
    );

  const findLink = (event: Event): HTMLAnchorElement | HTMLAreaElement | null => {
    const path = event.composedPath?.() ?? [];
    for (const node of path) {
      if (isDomElement(node) && node.hasAttribute("data-email-link")) {
        return node as HTMLAnchorElement | HTMLAreaElement;
      }
    }
    const target = event.target;
    if (isDomElement(target)) {
      return target.closest("[data-email-link]") as HTMLAnchorElement | HTMLAreaElement | null;
    }
    return null;
  };

  const onClick = (event: Event) => {
    const node = findLink(event);
    if (!node) return;
    const href = node.getAttribute("data-email-link");
    if (!href) return;
    const target = parseEmailLink(href);
    if (!target) return;
    // A marker link never navigates: there is no href to navigate to, and the reader has not
    // confirmed yet. Stop the event so the frame's own default handling cannot run.
    event.preventDefault();
    event.stopPropagation();
    onActivate(target, linkDisplayLabel((node as HTMLElement).innerText ?? node.textContent, target));
  };

  const onAuxClick = (event: Event) => {
    const node = findLink(event);
    if (!node) return;
    event.preventDefault();
  };

  doc.addEventListener("click", onClick, true);
  doc.addEventListener("auxclick", onAuxClick, true);
  return () => {
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("auxclick", onAuxClick, true);
  };
}

/** Open or collapse the quoted-history block without rebuilding the document (zero flash). */
export function setQuotesExpanded(doc: Document, expanded: boolean): void {
  doc.documentElement?.classList.toggle("email-quotes-open", expanded);
}
