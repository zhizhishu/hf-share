// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the shell metrics (sidebar 220 / list 368 default, 304 floor / reader 440 / 964 breakpoint)
//     originate in src/store/useWaftmailStore.ts:314-319 (read-only) and now live in exactly one
//     ClawEmail module: store/uiStore.ts. This file re-exports them so the hooks and components
//     that already import `../lib/layout` cannot drift from the store the shell actually renders.
//     store/uiStore.ts imports nothing from lib/, so the re-export introduces no cycle.
//   - ClawEmail additions kept local here: the phone breakpoint and the reader metrics it renders.
export {
  SIDEBAR_WIDTH,
  DEFAULT_LIST_WIDTH,
  MIN_LIST_WIDTH,
  MIN_DETAIL_WIDTH,
  NARROW_BREAKPOINT
} from "../store/uiStore";

/** Phone-sized windows: the sidebar becomes an off-canvas drawer. */
export const MOBILE_BREAKPOINT = 768;
/** Reader chrome and column metrics. */
export const READER_TOOLBAR_HEIGHT = 52;
export const READER_COLUMN_MAX_WIDTH = 780;

/** localStorage keys — dot-separated, prefix `claw.` to stay out of other apps' keys. */
export const STORAGE_KEYS = {
  listWidth: "claw.shell.listWidth",
  drawer: "claw.shell.drawer",
  seen: "claw.shell.seenMails"
} as const;
