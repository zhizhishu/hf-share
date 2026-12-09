// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - ported verbatim from src/lib/motion.ts (reference/clawemail/WaftMail/src/lib/motion.ts:1-39);
//     the shared easing curve and spring/tween presets are what every ported shell component
//     (Sidebar, MessageList, ThreadDetail, modal motion primitives) animates with, so the values
//     must stay byte-identical to upstream or the three-column shell loses its 1:1 feel
//   - changes: ClawEmail keeps no Tauri/window-specific transitions; nothing was renamed so the
//     ported components can keep importing EASE_APPLE / SPRING_* / TRANSITION_* unchanged
import type { Transition } from "motion/react";

/** The single easing curve used by every WaftMail-origin transition (ease-out-quint-ish). */
export const EASE_APPLE = [0.22, 1, 0.36, 1] as const;

export const SPRING_SNAPPY: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.9,
};

export const SPRING_GENTLE: Transition = {
  type: "spring",
  stiffness: 380,
  damping: 34,
  mass: 1,
};

export const SPRING_TACTILE: Transition = {
  type: "spring",
  stiffness: 600,
  damping: 28,
};

export const TRANSITION_FAST: Transition = {
  duration: 0.14,
  ease: EASE_APPLE,
};

export const TRANSITION_BASE: Transition = {
  duration: 0.2,
  ease: EASE_APPLE,
};
