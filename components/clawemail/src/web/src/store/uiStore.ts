// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - ported verbatim from src/store/useWaftmailStore.ts: the layout constants (314-319),
//     theme resolution/application + cache (168-282), layout memory (330-360), the
//     sidebar/list/viewport actions (975-1000), the selection range algebra (585-588,
//     1012-1050) and the modal + keyboard focus-stack actions (1374-1410)
//   - only local UI state is kept: mail data, mutations, api/Tauri calls and toasts stay out
//     (the mail store owns those, this store owns layout, selection, modals, focus, theme)
//   - ClawEmail additions: compose/listeners focus areas and modal flags, the selected source
//     key for the sidebar, `claw.`-namespaced layout storage, and the theme key stays `theme`
//     so i18n.tsx usePrefs and this store always agree on light/dark. ClawEmail ships light and
//     dark only (user requirement), so the upstream `system` mode is deliberately not carried
//     over: a stale cached "system" value folds to light, exactly like i18n.tsx readTheme().
import { create } from "zustand";
import type {
  MailFilterTab,
  MailFolder,
  MailPreferences,
  MailScope,
  MailScopeInput,
  MailViewMode
} from "./types";

/** Plane-1 sidebar width. Fixed, exactly like upstream. */
export const SIDEBAR_WIDTH = 220;
/** Plane-2 list floor and default. */
export const MIN_LIST_WIDTH = 304;
/** Plane-3 reading pane floor; the divider can never squeeze the detail below this. */
export const MIN_DETAIL_WIDTH = 440;
/** Below this viewport width the shell shows one pane at a time (220 + 304 + 440 = 964). */
export const NARROW_BREAKPOINT = SIDEBAR_WIDTH + MIN_LIST_WIDTH + MIN_DETAIL_WIDTH;
export const DEFAULT_LIST_WIDTH = 368;

/** Upstream switches the sidebar collapsed under 740px (useWaftmailStore.ts:993-1000). */
const AUTO_COLLAPSE_WIDTH = 740;
/** How long the double-click width reset animates (upstream App.tsx:217-221). */
const RESET_ANIMATION_MS = 220;

// The saved theme lives in localStorage, which i18n.tsx reads on first paint; sharing the key
// keeps a single source of truth for the shell toggle and the PrefsProvider.
const THEME_KEY = "theme";
// Layout memory (survives restarts; purely local UI state, upstream "waftmail.layout.v1").
const LAYOUT_KEY = "claw.ui.layout.v1";
// 只有视觉/行为偏好进本地持久化（P2 §10.12）：邮件已读、星标、稍后、待办、草稿一律以 P1 为准。
const PREFS_KEY = "claw.ui.prefs.v1";

export type ThemeMode = "light" | "dark";
export type ResolvedTheme = "light" | "dark";

/**
 * Where keyboard focus currently is. The upstream union is kept verbatim and extended with
 * the two ClawEmail surfaces that are modal in this app.
 */
export type FocusArea =
  | "list"
  | "detail"
  | "flow"
  | "command"
  | "settings"
  | "addAccount"
  | "compose"
  | "listeners";

/** Settings sections, in the upstream order (SettingsModal builds its nav from them). */
export type SettingsTab =
  | "general"
  | "accounts"
  | "reading"
  | "compose"
  | "contacts"
  | "ai"
  | "translation"
  | "shortcuts"
  | "about"
  | "privacy";

export const SETTINGS_TABS: readonly SettingsTab[] = [
  "general",
  "accounts",
  "reading",
  "compose",
  "contacts",
  "ai",
  "translation",
  "shortcuts",
  "about",
  "privacy",
];

/** `w < 964`: one pane at a time (narrow window). */
export function isNarrowWidth(width: number): boolean {
  return width < NARROW_BREAKPOINT;
}

/**
 * List width bounds for a given container width: the 304px floor and enough room left for
 * the 440px detail pane. Mirrors upstream App.tsx:184-192.
 */
export function clampListWidth(width: number, containerWidth?: number): number {
  const upper =
    typeof containerWidth === "number" && Number.isFinite(containerWidth)
      ? Math.max(MIN_LIST_WIDTH, containerWidth - MIN_DETAIL_WIDTH)
      : Number.POSITIVE_INFINITY;
  return Math.round(Math.min(upper, Math.max(MIN_LIST_WIDTH, width)));
}

// ---- Theme (upstream 168-282) ----
function readCachedTheme(): ThemeMode {
  try {
    // Anything that is not an explicit "dark" (including an upstream-era "system") reads light.
    return window.localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    // Fall through to the product default.
  }
  // Product default stays light (dark is opt-in), matching i18n.tsx readTheme().
  return "light";
}

function cacheTheme(mode: ThemeMode): void {
  try {
    // usePrefs reads this key on first paint and only understands "light"/"dark".
    window.localStorage.setItem(THEME_KEY, mode);
  } catch {
    // Best-effort only.
  }
}

/** Light/dark only; `system` is not a ClawEmail mode (see the header note). */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
  return mode === "dark" ? "dark" : "light";
}

/**
 * Writes both theme signals the CSS understands: the `dark` class (upstream) and
 * `data-theme="dark"` (what ClawEmail's PrefsProvider writes). Returns the resolved mode.
 */
export function applyThemeClass(mode: ThemeMode): ResolvedTheme {
  const resolved = resolveTheme(mode);
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.classList.toggle("dark", resolved === "dark");
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }
  return resolved;
}

// ---- Layout memory (upstream 330-360) ----
type StoredLayout = { listWidth?: number; sidebarCollapsed?: boolean };

function readLayout(): StoredLayout {
  try {
    const raw = window.localStorage.getItem(LAYOUT_KEY);
    return raw ? (JSON.parse(raw) as StoredLayout) : {};
  } catch {
    return {};
  }
}

function writeLayout(patch: StoredLayout): void {
  try {
    window.localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...readLayout(), ...patch }));
  } catch {
    // Storage can be unavailable; layout memory is best-effort.
  }
}

const savedLayout: StoredLayout = typeof window !== "undefined" ? readLayout() : {};

// ---- Mail preferences (the single density/behaviour truth; Settings writes through here) ----
export const DEFAULT_MAIL_PREFERENCES: MailPreferences = {
  listDensity: "card",
  markReadOnOpen: true,
  confirmBeforeTrash: true,
  archiveAfterReply: false
};

/** 读回偏好：只接受已知值，坏值/缺字段安静地回落默认（隐私模式不抛）。 */
function readPreferences(): MailPreferences {
  const fallback = DEFAULT_MAIL_PREFERENCES;
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return fallback;
    const saved = JSON.parse(raw) as Partial<MailPreferences> | null;
    if (!saved || typeof saved !== "object") return fallback;
    return {
      listDensity: saved.listDensity === "compact" ? "compact" : saved.listDensity === "card" ? "card" : fallback.listDensity,
      markReadOnOpen: typeof saved.markReadOnOpen === "boolean" ? saved.markReadOnOpen : fallback.markReadOnOpen,
      confirmBeforeTrash:
        typeof saved.confirmBeforeTrash === "boolean" ? saved.confirmBeforeTrash : fallback.confirmBeforeTrash,
      archiveAfterReply:
        typeof saved.archiveAfterReply === "boolean" ? saved.archiveAfterReply : fallback.archiveAfterReply
    };
  } catch {
    return fallback;
  }
}

function writePreferences(preferences: MailPreferences): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(preferences));
  } catch {
    // Best-effort only: the session still honours the new value.
  }
}

/** 空串/未给出都是“全部邮箱”（侧栏的 key 为 `""`，范围两项 null）。 */
function normalizeScopePart(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

// ---- Selection range anchors (upstream 585-588) ----
let selectionAnchor: string | null = null;
let rangeBase: string[] = [];
let resetTimer: number | undefined;

function resetRange(): void {
  selectionAnchor = null;
  rangeBase = [];
}

export interface UiState {
  // Layout
  sidebarCollapsed: boolean;
  listWidth: number;
  viewportWidth: number;
  /** A pane divider is being dragged (body cursor + the `mail-resizing` guard). */
  draggingDivider: boolean;
  /** The double-click reset is animating back to DEFAULT_LIST_WIDTH. */
  animatingReset: boolean;

  // Navigation & selection
  /** 冻结：当前九入口之一。导航的唯一真源（侧栏选中态看这个，不看邮件选中）。 */
  folder: MailFolder;
  /** 冻结：当前来源范围；两项 null = 全部邮箱。iCloud 别名只是范围条件，不改变 mailKey。 */
  scope: MailScope;
  /** 冻结：中栏模式 `split`（普通列表）或 `flow`（一次性 mailKey 快照）。 */
  viewMode: MailViewMode;
  /** 冻结：三胶囊筛选（全部 / 未读 / 有附件），只过滤行，不改邮件状态。 */
  filter: MailFilterTab;
  /** 冻结：卡片/紧凑密度与三个行为开关；Settings 与列表写同一份。 */
  preferences: MailPreferences;
  selectedMailId: string | null;
  selectedIds: string[];
  /** Moving end of a Shift range; the list scrolls to keep it in view. */
  selectionCursor: string | null;

  // Modal flags
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  commandOpen: boolean;
  composeOpen: boolean;
  listenersOpen: boolean;
  addAccountOpen: boolean;

  // Keyboard focus stack
  focusStack: FocusArea[];

  // Theme
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;

  // Actions — layout
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setListWidth: (width: number, containerWidth?: number) => void;
  resetListWidth: () => void;
  setViewportWidth: (width: number) => void;
  setDraggingDivider: (dragging: boolean) => void;

  // Actions — navigation & selection
  /**
   * 切文件夹。除“待办事项”外都清掉当前选中（选择属于旧列表）；进待办时保留选中，
   * 只为“新建待办”带入已选邮件——范围切换已由 setScope 清过，所以不会跨 scope 串。
   */
  setFolder: (folder: MailFolder) => void;
  /** 切范围：只换 scope，不暗改 folder；永远清掉旧选中。空串/省略 = 全部邮箱。 */
  setScope: (scope: MailScopeInput) => void;
  setViewMode: (mode: MailViewMode) => void;
  setFilter: (filter: MailFilterTab) => void;
  setPreference: <K extends keyof MailPreferences>(key: K, value: MailPreferences[K]) => void;
  selectMail: (mailId: string | null) => void;
  toggleSelection: (mailId: string) => void;
  /** Shift-click: select from the anchor to `anchorId`. `ids` is the visible list order. */
  selectRange: (ids: readonly string[], anchorId: string) => void;
  /** Shift+↑/↓: grow or shrink the range by one row. */
  extendSelection: (step: 1 | -1, ids: readonly string[]) => void;
  clearSelection: () => void;
  selectAllVisible: (ids: readonly string[]) => void;

  // Actions — modals & focus
  pushFocus: (area: FocusArea) => void;
  popFocus: () => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  setCommandOpen: (open: boolean) => void;
  setComposeOpen: (open: boolean) => void;
  setListenersOpen: (open: boolean) => void;
  setAddAccountOpen: (open: boolean) => void;

  // Actions — theme
  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
}

export const useUiStore = create<UiState>()((set, get) => ({
  sidebarCollapsed: savedLayout.sidebarCollapsed ?? false,
  listWidth:
    typeof savedLayout.listWidth === "number"
      ? clampListWidth(savedLayout.listWidth)
      : DEFAULT_LIST_WIDTH,
  viewportWidth: typeof window !== "undefined" ? window.innerWidth : 1280,
  draggingDivider: false,
  animatingReset: false,

  folder: "inbox",
  scope: { sourceKey: null, address: null },
  viewMode: "split",
  filter: "all",
  preferences: typeof window !== "undefined" ? readPreferences() : DEFAULT_MAIL_PREFERENCES,
  selectedMailId: null,
  selectedIds: [],
  selectionCursor: null,

  settingsOpen: false,
  settingsTab: "general",
  commandOpen: false,
  composeOpen: false,
  listenersOpen: false,
  addAccountOpen: false,

  focusStack: ["list"],

  theme: typeof window !== "undefined" ? readCachedTheme() : "light",
  resolvedTheme: resolveTheme(typeof window !== "undefined" ? readCachedTheme() : "light"),

  toggleSidebar: () => {
    set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }));
    writeLayout({ sidebarCollapsed: get().sidebarCollapsed });
  },

  setSidebarCollapsed: (collapsed) => {
    if (collapsed === get().sidebarCollapsed) return;
    set({ sidebarCollapsed: collapsed });
    writeLayout({ sidebarCollapsed: collapsed });
  },

  setListWidth: (width, containerWidth) => {
    const next = clampListWidth(width, containerWidth);
    if (next === get().listWidth) return;
    set({ listWidth: next });
    writeLayout({ listWidth: next });
  },

  resetListWidth: () => {
    set({ animatingReset: true });
    get().setListWidth(DEFAULT_LIST_WIDTH);
    if (typeof window !== "undefined") {
      if (resetTimer) window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => set({ animatingReset: false }), RESET_ANIMATION_MS);
    }
  },

  setViewportWidth: (width) => {
    if (width === get().viewportWidth) return;
    set({
      viewportWidth: width,
      sidebarCollapsed: width <= AUTO_COLLAPSE_WIDTH ? true : get().sidebarCollapsed,
    });
  },

  setDraggingDivider: (dragging) => {
    if (dragging === get().draggingDivider) return;
    set({ draggingDivider: dragging });
  },

  setFolder: (folder) => {
    if (folder === get().folder) return;
    if (folder === "todos") {
      // 待办面板用“已选中的这封信”预填新建表单；范围未变，所以这条引用不会跨 scope。
      set({ folder });
      return;
    }
    resetRange();
    set({ folder, selectedMailId: null, selectedIds: [], selectionCursor: null });
  },

  setScope: (scope) => {
    const sourceKey = normalizeScopePart(scope?.sourceKey);
    const address = normalizeScopePart(scope?.address);
    const current = get().scope;
    if (current.sourceKey === sourceKey && current.address === address) return;
    resetRange();
    set({
      scope: { sourceKey, address },
      selectedMailId: null,
      selectedIds: [],
      selectionCursor: null
    });
  },

  setViewMode: (mode) => {
    if (mode === get().viewMode) return;
    // A modal owns the keyboard while it is open: switch the mode without stealing its focus.
    const next = selectModalOpen(get())
      ? { viewMode: mode }
      : { viewMode: mode, focusStack: mode === "flow" ? (["flow"] as FocusArea[]) : (["list"] as FocusArea[]) };
    set(next);
  },

  setFilter: (filter) => {
    if (filter === get().filter) return;
    set({ filter });
  },

  setPreference: <K extends keyof MailPreferences>(key: K, value: MailPreferences[K]) => {
    const preferences = { ...get().preferences } as MailPreferences;
    preferences[key] = value;
    writePreferences(preferences);
    set({ preferences });
  },

  selectMail: (mailId) => {
    if (mailId === get().selectedMailId) return;
    set({ selectedMailId: mailId });
  },

  toggleSelection: (mailId) => {
    set((s) => {
      const exists = s.selectedIds.includes(mailId);
      const selectedIds = exists
        ? s.selectedIds.filter((id) => id !== mailId)
        : [...s.selectedIds, mailId];
      selectionAnchor = mailId;
      rangeBase = selectedIds;
      return { selectedIds, selectionCursor: mailId };
    });
  },

  selectRange: (ids, anchorId) => {
    const s = get();
    const to = ids.indexOf(anchorId);
    if (to < 0) return;
    if (!s.selectedIds.length || !selectionAnchor || !ids.includes(selectionAnchor)) {
      // No hand-picked start: begin at the open mail and keep whatever is selected.
      selectionAnchor =
        s.selectedMailId && ids.includes(s.selectedMailId) ? s.selectedMailId : anchorId;
      rangeBase = s.selectedIds;
    }
    const from = ids.indexOf(selectionAnchor);
    const picked = new Set([
      ...rangeBase,
      ...ids.slice(Math.min(from, to), Math.max(from, to) + 1),
    ]);
    set({
      selectedIds: ids.filter((id) => picked.has(id)),
      selectionCursor: anchorId,
    });
  },

  extendSelection: (step, ids) => {
    const s = get();
    if (!ids.length) return;
    const valid = (id: string | null): id is string => id !== null && ids.includes(id);
    const cursor =
      s.selectedIds.length && valid(s.selectionCursor)
        ? s.selectionCursor
        : valid(s.selectedMailId)
          ? s.selectedMailId
          : null;
    if (cursor === null) {
      get().selectRange(ids, ids[0]);
      return;
    }
    const next = Math.min(ids.length - 1, Math.max(0, ids.indexOf(cursor) + step));
    get().selectRange(ids, ids[next]);
  },

  clearSelection: () => {
    resetRange();
    set({ selectedIds: [], selectionCursor: null });
  },

  selectAllVisible: (ids) => {
    const selectedIds = [...ids];
    rangeBase = selectedIds;
    set({ selectedIds });
  },

  pushFocus: (area) => {
    set((s) => ({ focusStack: [...s.focusStack, area] }));
  },

  popFocus: () => {
    set((s) => ({
      focusStack: s.focusStack.length > 1 ? s.focusStack.slice(0, -1) : ["list"],
    }));
  },

  setSettingsOpen: (open, tab) => {
    const wasOpen = get().settingsOpen;
    set((s) => ({ settingsOpen: open, settingsTab: tab ?? s.settingsTab }));
    if (open && !wasOpen) get().pushFocus("settings");
    else if (!open && wasOpen) get().popFocus();
  },

  setCommandOpen: (open) => {
    if (get().commandOpen === open) return;
    set({ commandOpen: open });
    if (open) get().pushFocus("command");
    else get().popFocus();
  },

  setComposeOpen: (open) => {
    if (get().composeOpen === open) return;
    set({ composeOpen: open });
    if (open) get().pushFocus("compose");
    else get().popFocus();
  },

  setListenersOpen: (open) => {
    if (get().listenersOpen === open) return;
    set({ listenersOpen: open });
    if (open) get().pushFocus("listeners");
    else get().popFocus();
  },

  setAddAccountOpen: (open) => {
    if (get().addAccountOpen === open) return;
    set({ addAccountOpen: open });
    if (open) get().pushFocus("addAccount");
    else get().popFocus();
  },

  setTheme: (mode) => {
    const resolvedTheme = applyThemeClass(mode);
    cacheTheme(mode);
    set({ theme: mode, resolvedTheme });
  },

  toggleTheme: () => {
    get().setTheme(get().resolvedTheme === "dark" ? "light" : "dark");
  },
}));

/** `true` when the shell must show one pane at a time. */
export const selectIsNarrow = (state: UiState): boolean =>
  state.viewportWidth < NARROW_BREAKPOINT;

/** Top of the keyboard focus stack. */
export const selectActiveFocus = (state: UiState): FocusArea =>
  state.focusStack[state.focusStack.length - 1] ?? "list";

/** True while any modal surface owns the keyboard (upstream focus stack > 1). */
export const selectModalOpen = (state: UiState): boolean =>
  state.settingsOpen ||
  state.commandOpen ||
  state.composeOpen ||
  state.listenersOpen ||
  state.addAccountOpen;

// ---- Boot: apply the cached theme and keep the two theme signals in step ----
if (typeof window !== "undefined" && typeof document !== "undefined") {
  applyThemeClass(useUiStore.getState().theme);

  // usePrefs (i18n.tsx) owns its own light/dark state and toggles only the `dark` class; mirror
  // it into `data-theme` and back into this store so both writers always agree. `theme` and
  // `resolvedTheme` are the same value because light/dark are the only modes.
  new MutationObserver(() => {
    const next: ResolvedTheme = document.documentElement.classList.contains("dark")
      ? "dark"
      : "light";
    document.documentElement.dataset.theme = next;
    document.documentElement.style.colorScheme = next;
    const state = useUiStore.getState();
    if (state.theme !== next || state.resolvedTheme !== next) {
      useUiStore.setState({ theme: next, resolvedTheme: next });
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
}
