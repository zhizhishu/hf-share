// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the three-band rail (pinned header / scrolling nav / pinned 40px tool footer), the 30px
//     rows with 7px washes and `AnimatedNumber` counters follow src/components/Sidebar.tsx:414-520,
//     762-790 (read-only); `--waftmail-*` → `--mail-*`, `waftmail-*` → `mail-*`
//   - the header is now the reference's "account switcher first" model (:494-619): one button
//     that names the current scope ("全部邮箱" / source / alias) and opens a 300px Popover.
//     The rail itself only carries the nine folders — there is no nested scrolling tree any more.
//   - changes: the Popover is ClawEmail's real scope picker. It searches source name, account,
//     full address and alias; a source whose own name does not match still shows the matching
//     children; selecting a child hands the address to the App (scope.address), selecting a row
//     hands the source key ("" = every source, scope.sourceKey = null). Sources are expanded /
//     folded inside the popover only, and only the child of the *current* source can be active.
//   - changes: the two command pills (写邮件 / 搜索) are gone from the rail — the list toolbar
//     owns compose and search now — and the footer is the reference 40px strip (add source,
//     listener lamp, theme, settings, sign out). The theme icon cross-fade and Radix tooltips
//     are kept from the previous port.
//   - changes: ClawEmail ships a collapsed rail (56px) instead of hiding the rail: every icon
//     keeps its tooltip, and the expand control stays in the header. Collapse state lives in
//     store/uiStore (`sidebarCollapsed`); this file only renders it and calls `onCollapse`.
//   - brand is ClawEmail's own `claw.` wordmark (no Waft name, no waft.png); strings stay local
//     to this file so the shared i18n dictionary is not rewritten.
// Upstream project: github.com/peng2132/WaftMail — src/components/Sidebar.tsx (Apache-2.0).

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import * as Popover from "@radix-ui/react-popover";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  Archive,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Inbox,
  Layers,
  ListTodo,
  LogOut,
  Moon,
  PanelLeft,
  Plus,
  Radio,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Star,
  Sun,
  Trash2,
  X,
  type LucideIcon
} from "lucide-react";

import { usePrefs } from "../i18n";
import { cn } from "../lib/cn";
import { EASE_APPLE } from "../lib/motion";
import { ALL_SOURCES_KEY } from "../store/types";
import type { MailFolder, MailSourceChild, MailSourceRow } from "../store/types";
import { SIDEBAR_WIDTH, useUiStore } from "../store/uiStore";
import { AnimatedNumber } from "./motion/AnimatedNumber";
import { PressButton } from "./motion/PressButton";
import { ProviderIcon } from "./ProviderIcon";

/** The rail's collapsed width (icons only). Kept local: the store owns the flag, not the metric. */
const COLLAPSED_SIDEBAR_WIDTH = 56;

/** The popover's child / source row types are the shared store/types exports. */
export type { MailSourceChild, MailSourceRow } from "../store/types";

export interface SidebarProps {
  /** Current folder. The rail highlights exactly this one row. */
  view: MailFolder;
  onNavigate: (view: MailFolder) => void;
  /** Exactly one row per real source (aliases are children, never sources). */
  sources: MailSourceRow[];
  /** `""` = every source (scope.sourceKey/address null); otherwise a source key. */
  activeSource: string;
  onSelectSource: (key: string) => void;
  /** Selecting a child sets scope.address; absent = the source has nothing to pick. */
  onSelectChild?: (key: string, child: MailSourceChild) => void;
  /** Opens the existing "new mailbox / alias" flow for that source. */
  onNewMailbox: (sourceKey: string) => void;
  /**
   * Opens the existing source-management entry (footer "+ 添加邮箱/源"). When the App has no
   * single "add" surface, the footer falls back to `onNewMailbox` for the current source.
   */
  onAddSource?: () => void;
  /** The rail only opens the settings root; the App keeps the tab selection. */
  onOpenSettings: () => void;
  onOpenListeners: () => void;
  onLogout: () => void;
  /**
   * Kept for the App's existing contract. The rail no longer paints the two command pills — the
   * list toolbar owns compose and search — so these are accepted but never rendered here.
   */
  onCompose?: () => void;
  onOpenPalette?: () => void;
  /** True while at least one listener is really running (never "network is up"). */
  listenersLive?: boolean;
  /** Optional exactly like the frozen store/types contract (old call sites omit it). */
  theme?: "light" | "dark" | "system";
  onToggleTheme?: () => void;
  /**
   * Known counts for the current scope. `undefined` = not known (no badge); a number is a real
   * value derived from the loaded set, never a server-wide total.
   */
  counts?: Partial<Record<MailFolder, number>>;
  /** Number of connected top-level sources (aliases never increase it). */
  sourceCount: number;
  /** Collapses the rail into the 56px icon strip; the state itself lives in uiStore. */
  onCollapse: () => void;
  lang?: "zh" | "en";
  className?: string;
  /** Phones and <964px windows: `true` slides the rail in over the work area. */
  mobileOpen?: boolean;
  onMobileOpenChange?: (open: boolean) => void;
}

const COPY = {
  zh: {
    brandSuffix: "mail",
    allMailboxes: "全部邮箱",
    sourcesCount: "{0} 个来源",
    addressCount: "{0} 个地址",
    collapse: "收起侧栏",
    expand: "展开侧栏",
    searchScope: "搜索来源、邮箱或别名…",
    clearSearch: "清除搜索",
    noMatches: "没有匹配的邮箱或别名",
    selectSource: "选择来源",
    newChild: "新建邮箱/别名",
    newChildFor: "在 {0} 下新建邮箱/别名",
    allSourcesView: "全部邮箱（统一视图）",
    emptySource: "还没有地址",
    inbox: "收件箱",
    starred: "星标邮件",
    snoozed: "稍后处理",
    todos: "待办事项",
    sent: "已发送",
    drafts: "草稿箱",
    archive: "归档邮件",
    spam: "垃圾邮件",
    trash: "废纸篓",
    addSource: "添加邮箱/源",
    settings: "设置",
    listeners: "监听器",
    theme: "切换主题",
    logout: "退出登录",
    openChildren: "展开 {0}",
    closeChildren: "收起 {0}",
    closeDrawer: "关闭侧栏"
  },
  en: {
    brandSuffix: "mail",
    allMailboxes: "All mailboxes",
    sourcesCount: "{0} sources",
    addressCount: "{0} addresses",
    collapse: "Collapse sidebar",
    expand: "Expand sidebar",
    searchScope: "Search sources, mailboxes or aliases…",
    clearSearch: "Clear search",
    noMatches: "No mailbox or alias matches",
    selectSource: "Select a source",
    newChild: "New mailbox/alias",
    newChildFor: "New mailbox/alias under {0}",
    allSourcesView: "All mailboxes (unified)",
    emptySource: "No addresses yet",
    inbox: "Inbox",
    starred: "Starred",
    snoozed: "Snoozed",
    todos: "Todos",
    sent: "Sent",
    drafts: "Drafts",
    archive: "Archive",
    spam: "Spam",
    trash: "Trash",
    addSource: "Add mailbox/source",
    settings: "Settings",
    listeners: "Listeners",
    theme: "Switch theme",
    logout: "Sign out",
    openChildren: "Expand {0}",
    closeChildren: "Collapse {0}",
    closeDrawer: "Close sidebar"
  }
} as const;

type Copy = { readonly [K in keyof typeof COPY.zh]: string };

type FolderEntry = {
  folder: MailFolder;
  zh: string;
  en: string;
  icon: LucideIcon;
};

/** Group 1 (high-frequency) then the hairline then group 2, exactly as the reference rail. */
const FOLDER_GROUPS: ReadonlyArray<ReadonlyArray<FolderEntry>> = [
  [
    { folder: "inbox", zh: COPY.zh.inbox, en: COPY.en.inbox, icon: Inbox },
    { folder: "starred", zh: COPY.zh.starred, en: COPY.en.starred, icon: Star },
    { folder: "snoozed", zh: COPY.zh.snoozed, en: COPY.en.snoozed, icon: CalendarClock },
    { folder: "todos", zh: COPY.zh.todos, en: COPY.en.todos, icon: ListTodo }
  ],
  [
    { folder: "sent", zh: COPY.zh.sent, en: COPY.en.sent, icon: Send },
    { folder: "drafts", zh: COPY.zh.drafts, en: COPY.en.drafts, icon: FileText },
    { folder: "archive", zh: COPY.zh.archive, en: COPY.en.archive, icon: Archive },
    { folder: "spam", zh: COPY.zh.spam, en: COPY.en.spam, icon: ShieldAlert },
    { folder: "trash", zh: COPY.zh.trash, en: COPY.en.trash, icon: Trash2 }
  ]
];

const FOLDED_STORAGE_KEY = "claw.sidebar.foldedSources";

function readFolded(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(FOLDED_STORAGE_KEY) ?? "[]");
    if (Array.isArray(saved)) {
      return new Set(saved.filter((item): item is string => typeof item === "string"));
    }
  } catch {
    // The popover still works when local preferences are unavailable.
  }
  return new Set();
}

function writeFolded(folded: Set<string>): void {
  try {
    localStorage.setItem(FOLDED_STORAGE_KEY, JSON.stringify([...folded]));
  } catch {
    // Remember it for this session only.
  }
}

const hasText = (value: string | undefined | null): value is string =>
  typeof value === "string" && value.trim().length > 0;

export function Sidebar({
  view,
  onNavigate,
  sources,
  activeSource,
  onSelectSource,
  onSelectChild,
  onNewMailbox,
  onAddSource,
  onOpenSettings,
  onOpenListeners,
  onLogout,
  listenersLive = false,
  theme = "light",
  onToggleTheme,
  counts,
  sourceCount,
  onCollapse,
  lang,
  className,
  mobileOpen = false,
  onMobileOpenChange
}: SidebarProps) {
  const prefs = usePrefs();
  const copy: Copy = COPY[lang ?? (prefs.lang === "en" ? "en" : "zh")];
  // App renders this rail only when it is expanded on desktop (it draws its own expand control);
  // phones keep the off-canvas drawer full width even if the saved layout says "collapsed".
  const collapsed = useUiStore((state) => state.sidebarCollapsed) && !mobileOpen;

  const [scopeOpen, setScopeOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<Set<string>>(readFolded);
  const searchRef = useRef<HTMLInputElement>(null);

  const currentSource = activeSource ? sources.find((source) => source.key === activeSource) ?? null : null;
  const currentChild = currentSource
    ? (currentSource.children ?? []).find((child) => child.active) ?? null
    : null;

  const scopeTitle = currentChild
    ? currentChild.label
    : currentSource
      ? currentSource.label
      : copy.allMailboxes;
  const scopeSubtitle = currentChild
    ? currentChild.address ?? currentSource?.label ?? ""
    : currentSource
      ? currentSource.domain ?? `${(currentSource.children ?? []).length}`
      : copy.sourcesCount.replace("{0}", String(sourceCount));

  // The currently selected source is always open; a fold only affects the popover list.
  useEffect(() => {
    if (!activeSource) return;
    setFolded((current) => {
      if (!current.has(activeSource)) return current;
      const next = new Set(current);
      next.delete(activeSource);
      writeFolded(next);
      return next;
    });
  }, [activeSource]);

  // A freshly opened switcher starts with an empty search and focuses it.
  useEffect(() => {
    if (!scopeOpen) return;
    setQuery("");
    const timer = window.setTimeout(() => searchRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [scopeOpen]);

  const toggleSource = (key: string) => {
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      writeFolded(next);
      return next;
    });
  };

  const needle = query.trim().toLowerCase();
  const matches = (...values: Array<string | undefined | null>) =>
    !needle || values.some((value) => (value ?? "").toLowerCase().includes(needle));

  const visibleSources = useMemo(() => {
    const rows: Array<{ source: MailSourceRow; children: MailSourceChild[] }> = [];
    for (const source of sources) {
      const children = (source.children ?? []).filter(
        (child) => !needle || matches(child.label, child.address, source.label)
      );
      const selfMatches = matches(source.label, source.key, source.domain, source.providerType);
      if (!needle || selfMatches || children.length > 0) {
        rows.push({ source, children: selfMatches ? source.children ?? [] : children });
      }
    }
    return rows;
    // `matches` is derived from `needle` only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, needle]);

  // The footer add button opens the App's source-management entry; without one it still opens
  // the current source's "new mailbox/alias" flow (never a dead button).
  const addSource = () => {
    if (onAddSource) onAddSource();
    else onNewMailbox(activeSource || ALL_SOURCES_KEY);
  };

  const openScope = (next: boolean) => {
    if (next === scopeOpen) return;
    setScopeOpen(next);
  };

  const chooseAll = () => {
    setScopeOpen(false);
    onSelectSource(ALL_SOURCES_KEY);
  };
  const chooseSource = (key: string) => {
    setScopeOpen(false);
    onSelectSource(key);
  };
  const chooseChild = (key: string, child: MailSourceChild) => {
    setScopeOpen(false);
    onSelectChild?.(key, child);
  };
  const chooseNew = (key: string) => {
    setScopeOpen(false);
    onNewMailbox(key);
  };

  const themeIcon = useMemo(() => {
    if (theme === "light") return <Sun className="h-3.5 w-3.5" aria-hidden="true" />;
    if (theme === "dark") return <Moon className="h-3.5 w-3.5" aria-hidden="true" />;
    return <Sun className="h-3.5 w-3.5" aria-hidden="true" />;
  }, [theme]);

  const renderFolderRow = (entry: FolderEntry) => {
    const active = view === entry.folder;
    const label = lang === "en" ? entry.en : entry.zh;
    const Icon = entry.icon;
    const count = counts?.[entry.folder];
    const badge = typeof count === "number" && count > 0 ? count : null;
    const title = badge !== null ? `${label} · ${badge}` : label;

    return (
      <button
        key={entry.folder}
        type="button"
        onClick={() => onNavigate(entry.folder)}
        aria-current={active ? "page" : undefined}
        aria-label={collapsed ? title : undefined}
        title={collapsed ? title : undefined}
        className={cn(
          "relative z-10 flex h-[30px] w-full items-center rounded-[7px] text-[12.5px] transition-colors duration-120 press-scale cursor-default",
          collapsed ? "justify-center px-0" : "gap-2.5 pl-[10px] pr-2",
          active
            ? "font-medium text-[var(--mail-ink)]"
            : "text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
        )}
      >
        {active ? (
          <motion.span
            layoutId="claw-sidebar-nav-pill"
            transition={{ type: "spring", stiffness: 520, damping: 38, mass: 0.9 }}
            className="absolute inset-0 -z-10 rounded-[7px] bg-[var(--mail-wash-strong)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
            aria-hidden="true"
          />
        ) : null}
        <Icon
          className={cn(
            "h-4 w-4 shrink-0 transition-colors",
            active ? "text-[var(--mail-ink)]" : "text-[var(--mail-ink-3)]"
          )}
          aria-hidden="true"
        />
        {!collapsed ? (
          <>
            <span className="min-w-0 flex-1 truncate text-left">{label}</span>
            {badge !== null ? (
              <span className="ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--mail-wash)] px-1.5 text-[10.5px] font-medium tabular-nums text-[var(--mail-ink-3)]">
                <AnimatedNumber value={badge} />
              </span>
            ) : null}
          </>
        ) : null}
      </button>
    );
  };

  return (
    <Tooltip.Provider delayDuration={380}>
      <AnimatePresence initial={false}>
        {mobileOpen && onMobileOpenChange ? (
          <motion.button
            key="sidebar-veil"
            type="button"
            aria-label={copy.closeDrawer}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16, ease: EASE_APPLE }}
            onClick={() => onMobileOpenChange(false)}
            className="fixed inset-0 z-30 hidden bg-[rgba(10,12,18,0.32)] backdrop-blur-[1.5px] max-[963px]:block"
          />
        ) : null}
      </AnimatePresence>

      <motion.aside
        data-drawer={mobileOpen ? "open" : "closed"}
        data-collapsed={collapsed ? "true" : "false"}
        initial={false}
        animate={{ width: collapsed ? COLLAPSED_SIDEBAR_WIDTH : SIDEBAR_WIDTH }}
        transition={{ duration: 0.2, ease: EASE_APPLE }}
        className={cn(
          "relative z-40 flex h-full shrink-0 flex-col overflow-hidden border-r border-[var(--mail-border)] bg-[var(--mail-sidebar)] select-none",
          "max-[963px]:fixed max-[963px]:inset-y-0 max-[963px]:left-0 max-[963px]:z-[70] max-[963px]:transition-transform max-[963px]:duration-200 max-[963px]:ease-[cubic-bezier(0.22,1,0.36,1)]",
          mobileOpen ? "max-[963px]:translate-x-0" : "max-[963px]:-translate-x-full",
          mobileOpen && "max-[963px]:shadow-[8px_0_28px_-14px_color-mix(in_srgb,var(--mail-ink)_35%,transparent)]",
          className
        )}
      >
        {/* ---------- Pinned header: scope switcher + collapse control ---------- */}
        <header
          className={cn(
            "shrink-0 gap-1.5 px-2 pb-2 pt-2",
            collapsed ? "flex flex-col items-center" : "grid"
          )}
        >
          <div className={cn("flex items-center gap-1", collapsed && "flex-col")}>
            <PressButton
              size="icon"
              tooltip={collapsed ? copy.expand : copy.collapse}
              aria-expanded={!collapsed}
              onClick={onCollapse}
              className="shrink-0"
            >
              <PanelLeft className="h-[15px] w-[15px]" aria-hidden="true" />
            </PressButton>

            <Popover.Root open={scopeOpen} onOpenChange={openScope}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  aria-label={collapsed ? scopeTitle : undefined}
                  title={collapsed ? scopeTitle : undefined}
                  className={cn(
                    "min-w-0 items-center gap-2 rounded-[8px] text-left transition-colors duration-120 hover:bg-[var(--mail-wash)] press-scale cursor-default",
                    collapsed ? "flex w-full justify-center px-0 py-1.5" : "flex flex-1 px-2 py-1.5"
                  )}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                    {currentSource ? (
                      <ProviderIcon provider={currentSource.providerType} size={17} />
                    ) : (
                      <Layers className="h-[16px] w-[16px] text-[var(--mail-ink-2)]" aria-hidden="true" />
                    )}
                  </span>
                  {!collapsed ? (
                    <>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-semibold leading-tight text-[var(--mail-ink)]">
                          {scopeTitle}
                        </span>
                        <span
                          className="mt-0.5 block truncate text-[10.5px] leading-tight text-[var(--mail-ink-3)] tabular-nums"
                          title={scopeSubtitle}
                        >
                          {scopeSubtitle}
                        </span>
                      </span>
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                    </>
                  ) : null}
                </button>
              </Popover.Trigger>

              <Popover.Portal>
                <Popover.Content
                  align="start"
                  sideOffset={6}
                  collisionPadding={12}
                  aria-label={copy.selectSource}
                  className="mail-popover-content z-[150] w-[300px] max-w-[calc(100vw-24px)] overflow-y-auto mail-scroll rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-1.5 shadow-[var(--mail-modal-shadow)] max-h-[min(60vh,var(--radix-popover-content-available-height))]"
                >
                  <div className="sticky top-0 z-10 -mx-1.5 -mt-1.5 mb-1 border-b border-[var(--mail-border-subtle)] bg-[var(--mail-surface-elevated)] px-1.5 pb-1.5 pt-1.5">
                    <div className="flex h-7 items-center gap-1.5 rounded-lg bg-[var(--mail-wash)] px-2 text-[var(--mail-ink-3)]">
                      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <input
                        ref={searchRef}
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        type="text"
                        inputMode="search"
                        placeholder={copy.searchScope}
                        aria-label={copy.searchScope}
                        className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--mail-ink)] outline-none placeholder:text-[var(--mail-ink-3)]"
                      />
                      {query ? (
                        <button
                          type="button"
                          aria-label={copy.clearSearch}
                          onClick={() => setQuery("")}
                          className="grid h-4 w-4 shrink-0 place-items-center rounded-full text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)]"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={chooseAll}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[12.5px] cursor-default",
                      activeSource === ""
                        ? "bg-[var(--mail-wash)] font-medium text-[var(--mail-ink)]"
                        : "text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
                    )}
                  >
                    <Layers className="h-4 w-4 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{copy.allSourcesView}</span>
                    <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--mail-ink-3)]">
                      {sourceCount}
                    </span>
                    {activeSource === "" ? (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
                    ) : null}
                  </button>

                  <div className="my-1 h-px bg-[var(--mail-border-subtle)]" aria-hidden="true" />

                  {visibleSources.length === 0 ? (
                    <div className="flex items-center justify-between gap-2 px-2.5 py-2 text-[12px] text-[var(--mail-ink-3)]">
                      <span className="truncate">{copy.noMatches}</span>
                      <button
                        type="button"
                        onClick={() => setQuery("")}
                        className="shrink-0 font-medium text-[var(--mail-accent-text)] hover:underline"
                      >
                        {copy.clearSearch}
                      </button>
                    </div>
                  ) : null}

                  {visibleSources.map(({ source, children }) => {
                    const childrenAll = source.children ?? [];
                    const isActiveSource = activeSource === source.key;
                    // A selected child is the only active row; the parent then stops looking selected.
                    const sourceActive = isActiveSource && !(currentChild && currentSource?.key === source.key);
                    const expanded = needle ? true : !folded.has(source.key);
                    return (
                      <Fragment key={source.key}>
                        <div className="group/src flex items-center rounded-lg transition-colors hover:bg-[var(--mail-wash)]">
                          <button
                            type="button"
                            onClick={() => chooseSource(source.key)}
                            aria-current={sourceActive ? "true" : undefined}
                            className={cn(
                              "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] cursor-default",
                              sourceActive
                                ? "font-medium text-[var(--mail-ink)]"
                                : "text-[var(--mail-ink-2)] hover:text-[var(--mail-ink)]"
                            )}
                          >
                            <span className="grid h-[18px] w-[18px] shrink-0 place-items-center">
                              <ProviderIcon provider={source.providerType} size={16} />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{source.label}</span>
                              {hasText(source.domain) ? (
                                <span className="block truncate font-mono text-[10.5px] text-[var(--mail-ink-3)]">
                                  {source.domain}
                                </span>
                              ) : null}
                            </span>
                            {sourceActive ? (
                              <Check className="h-3.5 w-3.5 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
                            ) : null}
                          </button>
                          {childrenAll.length > 0 ? (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              aria-label={(expanded ? copy.closeChildren : copy.openChildren).replace(
                                "{0}",
                                source.label
                              )}
                              onClick={() => toggleSource(source.key)}
                              className="grid h-6 w-5 shrink-0 place-items-center rounded text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)]"
                            >
                              <ChevronRight
                                className={cn("h-3 w-3 transition-transform duration-140", expanded && "rotate-90")}
                                aria-hidden="true"
                              />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            aria-label={copy.newChildFor.replace("{0}", source.label)}
                            title={copy.newChild}
                            onClick={() => chooseNew(source.key)}
                            className="mr-1 grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--mail-ink-3)] opacity-0 transition-opacity hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] group-hover/src:opacity-100 group-focus-within/src:opacity-100"
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>

                        <AnimatePresence initial={false}>
                          {expanded ? (
                            <motion.div
                              key={`${source.key}:children`}
                              initial={{ height: 0, opacity: 0 }}
                              animate={{ height: "auto", opacity: 1 }}
                              exit={{ height: 0, opacity: 0 }}
                              transition={{ duration: 0.16, ease: EASE_APPLE }}
                              className="overflow-hidden"
                            >
                              <div className="mt-0.5 space-y-0.5 pl-4">
                                {childrenAll.length === 0 ? (
                                  <div className="px-2 py-1 text-[11px] text-[var(--mail-ink-3)]">
                                    {copy.emptySource}
                                  </div>
                                ) : (
                                  children.map((child) => {
                                    // Exactly one active child: the one the App marked on the current source.
                                    const childActive =
                                      isActiveSource && currentChild !== null && child.id === currentChild.id;
                                    return (
                                      <button
                                        key={child.id}
                                        type="button"
                                        onClick={() => chooseChild(source.key, child)}
                                        disabled={!onSelectChild}
                                        title={child.address ?? child.label}
                                        aria-current={childActive ? "true" : undefined}
                                        className={cn(
                                          "flex min-h-[26px] w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left font-mono text-[11.5px] transition-colors cursor-default disabled:opacity-60",
                                          childActive
                                            ? "bg-[var(--mail-wash-strong)] font-medium text-[var(--mail-ink)]"
                                            : "text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
                                        )}
                                      >
                                        <span
                                          className={cn(
                                            "h-[5px] w-[5px] shrink-0 rounded-full",
                                            childActive
                                              ? "bg-[var(--mail-green)]"
                                              : "bg-[var(--mail-border-strong)]"
                                          )}
                                          aria-hidden="true"
                                        />
                                        <span className="min-w-0 flex-1">
                                          <span className="block truncate">{child.label}</span>
                                          {child.address && child.address !== child.label ? (
                                            <span className="block break-all text-[10px] text-[var(--mail-ink-3)]">
                                              {child.address}
                                            </span>
                                          ) : null}
                                        </span>
                                        {child.unread ? (
                                          <span className="shrink-0 text-[10px] tabular-nums text-[var(--mail-ink-3)]">
                                            {child.unread}
                                          </span>
                                        ) : null}
                                        {childActive ? (
                                          <Check className="h-3 w-3 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
                                        ) : null}
                                      </button>
                                    );
                                  })
                                )}
                              </div>
                            </motion.div>
                          ) : null}
                        </AnimatePresence>
                      </Fragment>
                    );
                  })}

                  {currentSource ? (
                    <>
                      <div className="my-1 h-px bg-[var(--mail-border-subtle)]" aria-hidden="true" />
                      <button
                        type="button"
                        onClick={() => chooseNew(currentSource.key)}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-[12.5px] font-medium text-[var(--mail-accent-text)] hover:bg-[var(--mail-accent-soft)] cursor-default"
                      >
                        <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span className="truncate">{copy.newChildFor.replace("{0}", currentSource.label)}</span>
                      </button>
                    </>
                  ) : null}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {onMobileOpenChange ? (
              <button
                type="button"
                aria-label={copy.closeDrawer}
                onClick={() => onMobileOpenChange(false)}
                className="ml-auto hidden h-8 w-8 items-center justify-center rounded-[8px] text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] max-[963px]:inline-flex"
              >
                <ChevronRight className="h-4 w-4 rotate-180" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </header>

        {/* ---------- Nine folders, two groups, one hairline ---------- */}
        <nav className="mail-scroll flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 pb-3" aria-label={copy.allMailboxes}>
          {!collapsed ? (
            <div className="flex h-[38px] items-center gap-2 px-2">
              <span className="inline-flex items-baseline gap-px text-[14px] font-[650] tracking-[-0.02em] text-[var(--mail-ink)]">
                claw<span className="text-[var(--mail-accent)]">.</span>
              </span>
              <span className="font-mono text-[9.5px] font-medium uppercase tracking-[0.08em] text-[var(--mail-ink-3)]">
                {copy.brandSuffix}
              </span>
            </div>
          ) : (
            <div className="h-1.5" aria-hidden="true" />
          )}
          {FOLDER_GROUPS[0].map(renderFolderRow)}
          <div className="mx-1 my-1.5 h-px bg-[var(--mail-border-subtle)]" aria-hidden="true" />
          {FOLDER_GROUPS[1].map(renderFolderRow)}
        </nav>

        {/* ---------- Pinned 40px footer strip ---------- */}
        <div
          className={cn(
            "flex min-h-10 shrink-0 items-center gap-1 border-t border-[var(--mail-border)] px-2 pb-[env(safe-area-inset-bottom)]",
            collapsed ? "flex-col justify-center py-1" : "justify-between"
          )}
        >
          {!collapsed ? (
            <button
              type="button"
              onClick={addSource}
              title={copy.addSource}
              className="flex min-w-0 items-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] font-medium text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] press-scale cursor-default"
            >
              <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
              <span className="truncate">{copy.addSource}</span>
            </button>
          ) : null}

          <div className={cn("flex shrink-0 items-center gap-0.5", collapsed && "flex-col")}>
            {collapsed ? (
              <PressButton size="icon" tooltip={copy.addSource} onClick={addSource}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </PressButton>
            ) : null}

            <PressButton size="icon" tooltip={copy.listeners} onClick={onOpenListeners} className="relative">
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              <span
                aria-hidden="true"
                className={cn(
                  "absolute right-1 top-1 h-1.5 w-1.5 rounded-full",
                  listenersLive
                    ? "bg-[var(--mail-green)] shadow-[0_0_0_2px_color-mix(in_srgb,var(--mail-green)_22%,transparent)] motion-safe:animate-pulse"
                    : "bg-[var(--mail-ink-3)]"
                )}
              />
            </PressButton>

            <PressButton size="icon" tooltip={copy.theme} onClick={() => onToggleTheme?.()}>
              <AnimatePresence mode="wait" initial={false}>
                <motion.span
                  key={theme}
                  initial={{ opacity: 0, rotate: -25, scale: 0.75 }}
                  animate={{ opacity: 1, rotate: 0, scale: 1 }}
                  exit={{ opacity: 0, rotate: 25, scale: 0.75 }}
                  transition={{ duration: 0.14, ease: EASE_APPLE }}
                  className="inline-flex"
                >
                  {themeIcon}
                </motion.span>
              </AnimatePresence>
            </PressButton>

            <PressButton size="icon" tooltip={copy.settings} onClick={() => onOpenSettings()}>
              <Settings className="h-3.5 w-3.5" aria-hidden="true" />
            </PressButton>

            {!collapsed ? (
              <PressButton size="icon" tooltip={copy.logout} onClick={onLogout}>
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              </PressButton>
            ) : null}
          </div>
        </div>
      </motion.aside>
    </Tooltip.Provider>
  );
}

export default Sidebar;
