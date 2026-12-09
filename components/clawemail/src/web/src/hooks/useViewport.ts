// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - rAF-throttled resize listener and the 964px narrow assertion follow src/App.tsx:153-168 and useWaftmailStore.ts:314-319
//   - ClawEmail additions: orientationchange handling, and the separate 768px mobile/drawer breakpoint
import { useEffect, useState } from "react";
import { MOBILE_BREAKPOINT, NARROW_BREAKPOINT } from "../lib/layout";

export type Viewport = {
  width: number;
  /** < 964px: the shell shows either the list or the reader, never both (plan §4.2). */
  isNarrow: boolean;
  /** < 768px: the sidebar turns into an off-canvas drawer (plan §4.5). */
  isMobile: boolean;
};

function currentWidth(): number {
  if (typeof window === "undefined") return NARROW_BREAKPOINT;
  return window.innerWidth;
}

/**
 * Viewport width with a rAF-throttled resize listener, mirroring upstream
 * App.tsx:153-168. Used for layout assertions only — CSS still owns the visuals.
 */
export function useViewport(): Viewport {
  const [width, setWidth] = useState<number>(currentWidth);

  useEffect(() => {
    let frame = 0;
    const onResize = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        setWidth(window.innerWidth);
      });
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);

  return {
    width,
    isNarrow: width < NARROW_BREAKPOINT,
    isMobile: width < MOBILE_BREAKPOINT
  };
}
