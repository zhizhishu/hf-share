// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the palette itself is src/components/CommandPalette.tsx:1-560: same cmdk shell
//     (shouldFilter=false + local scoring), same normalize()/matchScore()/filterCommands() fuzzy
//     matcher (:55-95), same group order and row anatomy (:100-135, :520-560), same glass panel
//     (border-[var(--mail-border)] + glass + shadow-[var(--mail-modal-shadow)] + max-w-[580px]),
//     same footer with keycaps, and the same "commands first, then accounts" idea
//   - the keycap geometry is src/components/KeyCap.tsx:20-34 (18px tall, 5px radius,
//     --waftmail-keycap-bg -> --mail-keycap-bg)
//   - changes: WaftMail's mail-search / move-to-folder / snooze / flow actions have no ClawEmail
//     equivalent, so the action set is ClawEmail's own surface (compose, AI, listeners, theme,
//     refresh, sources, settings). Everything is prop-driven: this component owns no store and
//     calls no endpoint. Action labels are bilingual here instead of through src/i18n because the
//     shell dictionary is owned by another worker. SettingsTab is imported from ./SettingsModal
//     (created by the settings owner) exactly as the shared contract requires.
//   - changes (review round 1): the palette now mounts inside the shared <ModalDialog> (the ported
//     Radix Dialog: role=dialog + aria-modal, focus trapped inside, opener focus captured and
//     restored on close) instead of a hand-rolled overlay, sits at z-240/241 above the settings
//     modal (z-220/221) so it can be opened from there without landing behind it, and a
//     punctuation/space-only query (normalizes to "") shows every entry instead of an empty list.
//   - changes (panel rebuild): the palette also navigates the nine folders (`onNavigate`) and
//     offers 「逐封处理」 only when the caller says this batch may enter Flow (`onStartFlow` is
//     absent outside inbox / while the list is empty). The local `SourceNavItem` copy is gone:
//     the shared `store/types` export is the single shape the rail and the palette consume.
import { useEffect, useRef, useState, type JSX } from "react";
import { Command } from "cmdk";
import {
  Activity,
  Archive,
  ArrowDown,
  ArrowUp,
  CalendarClock,
  CornerDownLeft,
  FileText,
  Inbox,
  ListTodo,
  Moon,
  RefreshCw,
  Send,
  Server,
  Settings,
  Share2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Star,
  Sun,
  Trash2,
  type LucideIcon
} from "lucide-react";
import { cn } from "../lib/cn";
import { usePrefs } from "../i18n";
import type { MailFolder, SourceNavItem } from "../store/types";
// The ported keycap primitive (18px, 5px radius, --mail-keycap-bg) and its primary-modifier glyph,
// so the palette's keys look exactly like the ones the rail and toolbars print.
import { KeyCap, PRIMARY_MODIFIER } from "./KeyCap";
// The shared Radix Dialog primitive (focus trap, aria-modal, opener focus captured and restored),
// so the palette behaves like every other modal in the shell instead of being a naked overlay.
import { ModalDialog } from "./ModalDialog";
import type { SettingsTab } from "./SettingsModal";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCompose: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenListeners: () => void;
  onToggleTheme: () => void;
  onRefresh: () => void;
  onSelectSource: (key: string) => void;
  onOpenAi: () => void;
  /** Jump straight to a folder (the App owns the navigation state). */
  onNavigate: (folder: MailFolder) => void;
  /** Only supplied when this batch may enter Flow (inbox, rows loaded). */
  onStartFlow?: () => void;
  sources: SourceNavItem[];
}

type PaletteGroup = "actions" | "views" | "sources" | "settings";

type PaletteEntry = {
  id: string;
  group: PaletteGroup;
  label: string;
  /** Other words people type for it: Chinese wording, English names, pinyin initials. */
  terms: string[];
  icon?: LucideIcon;
  iconClass?: string;
  /** Source colour, shown instead of an icon. */
  dot?: string;
  hint?: string;
  /** Source enums are wide (provider keys), so they read better as a chip. */
  chip?: string;
  count?: number;
  unread?: number;
  run: () => void;
};

/** The provider colours are the four source kinds of lib/sidebarModel.ts:20-33. */
const PROVIDER_TONE: Record<SourceNavItem["providerType"], string> = {
  claw: "var(--mail-accent)",
  php: "var(--mail-amber)",
  cf: "var(--mail-green)",
  icloud: "var(--mail-ink-2)"
};

/**
 * The nine folders of store/types `MailFolder`, in rail order, with the labels both languages use.
 * Typed as MailFolder so a renamed folder fails to compile instead of opening the wrong view.
 */
const FOLDER_ENTRIES: Array<{
  folder: MailFolder;
  zh: string;
  en: string;
  terms: string[];
  icon: LucideIcon;
}> = [
  { folder: "inbox", zh: "收件箱", en: "Inbox", terms: ["收件箱", "inbox", "sjx"], icon: Inbox },
  { folder: "starred", zh: "星标邮件", en: "Starred", terms: ["星标", "星标邮件", "starred", "star", "xb", "xbys"], icon: Star },
  { folder: "snoozed", zh: "稍后处理", en: "Snoozed", terms: ["稍后", "稍后处理", "snooze", "snoozed", "sh"], icon: CalendarClock },
  { folder: "todos", zh: "待办事项", en: "Todos", terms: ["待办", "待办事项", "todo", "todos", "db", "dbsx"], icon: ListTodo },
  { folder: "sent", zh: "已发送", en: "Sent", terms: ["已发送", "已发", "sent", "sent mail", "yfs"], icon: Send },
  { folder: "drafts", zh: "草稿箱", en: "Drafts", terms: ["草稿", "草稿箱", "draft", "drafts", "cg", "cgx"], icon: FileText },
  { folder: "archive", zh: "归档邮件", en: "Archive", terms: ["归档", "归档邮件", "archive", "gd", "gdyj"], icon: Archive },
  { folder: "spam", zh: "垃圾邮件", en: "Spam", terms: ["垃圾", "垃圾邮件", "spam", "junk", "lj", "ljyj"], icon: ShieldAlert },
  { folder: "trash", zh: "废纸篓", en: "Trash", terms: ["废纸篓", "回收站", "trash", "deleted", "fzl", "hsz"], icon: Trash2 }
];
const SETTINGS_TABS: Array<{ id: SettingsTab; zh: string; en: string; terms: string[]; icon: LucideIcon }> = [
  { id: "general", zh: "通用", en: "General", terms: ["通用", "外观", "主题", "语言", "general", "appearance", "theme", "language", "ty"], icon: SlidersHorizontal },
  { id: "sources", zh: "来源", en: "Sources", terms: ["来源", "邮箱来源", "子邮箱", "临时邮箱", "sources", "providers", "mailboxes", "ly"], icon: Server },
  { id: "egress", zh: "对外出口", en: "Egress", terms: ["对外出口", "出口", "webhook", "egress", "export", "api", "dk", "dwyc"], icon: Share2 },
  { id: "ai", zh: "AI 助手", en: "AI", terms: ["AI 助手", "模型", "api key", "assistant", "ai", "model", "key", "mx"], icon: Sparkles },
  { id: "security", zh: "安全", en: "Security", terms: ["安全", "访问控制", "站点口令", "security", "access", "password", "aq", "fwkz"], icon: ShieldCheck }
];

const SEPARATORS = /[\s\p{P}\p{S}]+/gu;

/** Lower-cases and drops spaces and punctuation, so "设置：快捷键" and "设置 快捷" line up. */
function normalize(text: string): string {
  return text.toLowerCase().replace(SEPARATORS, "");
}

function matchScore(query: string, texts: string[]): number {
  let best = 0;
  for (const text of texts) {
    const whole = normalize(text);
    if (!whole) continue;
    if (whole === query) return 4;
    if (whole.startsWith(query)) best = Math.max(best, 3);
    else if (text.toLowerCase().split(SEPARATORS).some((word) => word && word.startsWith(query))) {
      best = Math.max(best, 2);
    } else if ((query.length >= 3 || /[^\x00-\x7f]/.test(query)) && whole.includes(query)) {
      best = Math.max(best, 1);
    }
  }
  return best;
}

/** Entries that match what was typed, best match first; ties keep their usual order. */
function filterEntries(entries: PaletteEntry[], typed: string): PaletteEntry[] {
  if (!typed.trim()) return entries;
  const query = normalize(typed);
  // Punctuation- or space-only input normalizes to "": that is no filter at all, so show everything
  // instead of an empty palette ("") and the「no match」line for a query the user barely typed.
  if (!query) return entries;
  return entries
    .map((entry, index) => ({
      entry,
      index,
      score: matchScore(query, [entry.label, entry.chip ?? "", ...entry.terms])
    }))
    .filter((scored) => scored.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((scored) => scored.entry);
}

const ITEM_CLASS =
  "flex cursor-default items-center justify-between gap-3 rounded-xl px-3 py-2 text-[13px] text-[var(--mail-ink)] transition-colors aria-selected:bg-[var(--mail-wash)] data-[selected=true]:bg-[var(--mail-wash)]";

function GroupHeading({ children }: { children: string }) {
  return (
    <span className="px-2 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--mail-ink-3)]">
      {children}
    </span>
  );
}

function EntryRow({ entry }: { entry: PaletteEntry }) {
  const Icon = entry.icon;
  return (
    <Command.Item value={`${entry.group}:${entry.id}`} onSelect={entry.run} className={ITEM_CLASS}>
      <span className="flex min-w-0 items-center gap-2.5">
        {entry.dot ? (
          <span className="mx-1 h-2 w-2 shrink-0 rounded-full" style={{ background: entry.dot }} />
        ) : Icon ? (
          <Icon className={cn("h-4 w-4 shrink-0 text-[var(--mail-ink-2)]", entry.iconClass)} />
        ) : null}
        <span className="truncate">{entry.label}</span>
        {entry.chip ? (
          <span className="shrink-0 rounded-[5px] bg-[var(--mail-wash)] px-1.5 py-[1px] text-[10px] font-medium uppercase tracking-wide text-[var(--mail-ink-3)]">
            {entry.chip}
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-[11px] text-[var(--mail-ink-3)]">
        {entry.hint ? <span className="max-w-[130px] truncate">{entry.hint}</span> : null}
        {typeof entry.unread === "number" && entry.unread > 0 ? (
          <span className="rounded-full bg-[var(--mail-accent-soft)] px-1.5 py-[1px] text-[10px] font-semibold text-[var(--mail-accent-text)]">
            {entry.unread}
          </span>
        ) : null}
        {typeof entry.count === "number" ? <span className="tabular-nums">{entry.count}</span> : null}
      </span>
    </Command.Item>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
  onCompose,
  onOpenSettings,
  onOpenListeners,
  onToggleTheme,
  onRefresh,
  onSelectSource,
  onOpenAi,
  onNavigate,
  onStartFlow,
  sources
}: CommandPaletteProps): JSX.Element {
  const { lang, theme } = usePrefs();
  const L = (zh: string, en: string) => (lang === "zh" ? zh : en);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const trimmed = query.trim();

  // The palette owns the palette shortcut, but never fights the shell: App registers its ⌘K handler
  // on window in the CAPTURE phase and calls preventDefault (App.tsx keyboard effect), so it always
  // claims the keystroke first and this bubble-phase listener sees defaultPrevented and backs off —
  // one toggle, never two. Escape belongs to the dialog itself (Radix DismissableLayer).
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && (event.key === "k" || event.key === "K")) {
        event.preventDefault();
        onOpenChange(!open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onOpenChange]);

  // A closed palette never remembers the last query.
  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  function buildEntries(): PaletteEntry[] {
    const list: PaletteEntry[] = [
      {
        id: "compose",
        group: "actions",
        label: L("撰写新邮件", "Compose mail"),
        terms: ["撰写新邮件", "写信", "写新邮件", "compose", "new mail", "new message", "write", "zxxyj"],
        icon: SquarePen,
        iconClass: "text-[var(--mail-accent)]",
        run: onCompose
      },
      {
        id: "ai",
        group: "actions",
        label: L("打开 AI 助手", "Open AI assistant"),
        terms: ["ai 助手", "助手", "气泡", "assistant", "bubble", "chat", "ai", "zs"],
        icon: Sparkles,
        iconClass: "text-[var(--mail-accent)]",
        run: onOpenAi
      },
      {
        id: "listeners",
        group: "actions",
        label: L("监听器状态", "Listener status"),
        terms: ["监听器", "通道", "长连接", "listeners", "channels", "status", "socket", "jtz", "td"],
        icon: Activity,
        run: onOpenListeners
      },
      {
        id: "theme",
        group: "actions",
        label: theme === "dark" ? L("切换到亮色", "Switch to light theme") : L("切换到暗色", "Switch to dark theme"),
        terms: ["主题", "亮色", "暗色", "外观", "theme", "dark", "light", "appearance", "zt"],
        icon: theme === "dark" ? Sun : Moon,
        run: onToggleTheme
      },
      {
        id: "refresh",
        group: "actions",
        label: L("刷新当前视图", "Refresh this view"),
        terms: ["刷新", "同步", "重新加载", "refresh", "sync", "reload", "sx"],
        icon: RefreshCw,
        run: onRefresh
      },
      {
        id: "settings",
        group: "settings",
        label: L("打开设置", "Open settings"),
        terms: ["设置", "偏好设置", "settings", "preferences", "options", "sz", "pz"],
        icon: Settings,
        run: () => onOpenSettings()
      }
    ];

    for (const tab of SETTINGS_TABS) {
      const english = tab.terms.filter((term) => /^[a-z ]+$/.test(term));
      list.push({
        id: `settings-${tab.id}`,
        group: "settings",
        label: L(`设置：${tab.zh}`, `Settings: ${tab.en}`),
        // Also "设置通用", "通用设置", "settings general" and pinyin initials such as "szty".
        terms: [...tab.terms, `设置${tab.zh}`, `${tab.zh}设置`, ...english.map((term) => `settings ${term}`)],
        icon: tab.icon,
        run: () => onOpenSettings(tab.id)
      });
    }

    for (const entry of FOLDER_ENTRIES) {
      list.push({
        id: `view-${entry.folder}`,
        group: "views",
        label: L(`前往${entry.zh}`, `Go to ${entry.en}`),
        terms: [...entry.terms, `前往${entry.zh}`, `打开${entry.zh}`, `go to ${entry.en}`, `open ${entry.en}`],
        icon: entry.icon,
        run: () => onNavigate(entry.folder)
      });
    }

    // Flow is only offered when the caller says this batch may enter it.
    if (onStartFlow) {
      list.push({
        id: "start-flow",
        group: "actions",
        label: L("逐封处理", "Process one by one"),
        terms: ["逐封处理", "逐封", "flow", "one by one", "zfcl"],
        icon: ListTodo,
        run: onStartFlow
      });
    }

    for (const source of sources) {
      list.push({
        id: `source-${source.key}`,
        group: "sources",
        label: source.label,
        terms: [source.label, source.key, source.providerType, source.domain ?? ""],
        dot: PROVIDER_TONE[source.providerType],
        chip: source.providerType,
        hint: source.domain,
        count: source.count,
        unread: source.unread,
        run: () => onSelectSource(source.key)
      });
    }

    return list;
  }

  const matched = filterEntries(buildEntries(), trimmed);
  const groups: Array<[PaletteGroup, string]> = [
    ["actions", L("动作", "Actions")],
    ["views", L("前往", "Go to")],
    ["sources", L("来源", "Sources")],
    ["settings", L("设置", "Settings")]
  ];

  return (
    <ModalDialog
      open={open}
      onOpenChange={onOpenChange}
      title={L("命令面板", "Command palette")}
      description={L(
        "模糊搜索命令、来源与设置项，回车执行，Esc 关闭。",
        "Fuzzy search commands, sources and settings; Enter runs, Escape closes."
      )}
      // z-240/241: above the settings modal (z-220/221) so opening the palette from there cannot land
      // behind it; Radix's modal dialog also aria-hides and un-focuses whatever is behind.
      backdropClassName="z-[240] items-start justify-center px-4 pt-[12vh] backdrop-blur-sm"
      panelClassName="relative z-[241] w-full max-w-[560px] overflow-hidden rounded-2xl border border-[var(--mail-border)] bg-[var(--mail-glass)] shadow-[var(--mail-modal-shadow)] backdrop-blur-2xl"
    >
      <Command label={L("搜索动作或跳转", "Search actions or jump")} shouldFilter={false} className="flex flex-col">
          <div className="flex h-12 items-center gap-2.5 border-b border-[var(--mail-border)] px-4">
            <Command.Input
              ref={inputRef}
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={L("输入命令、来源或设置项…", "Type a command, source or setting…")}
              className="h-full flex-1 bg-transparent text-[14px] text-[var(--mail-ink)] outline-none placeholder:text-[var(--mail-ink-3)]"
            />
            <KeyCap>{PRIMARY_MODIFIER}K</KeyCap>
          </div>

          <Command.List className="mail-scroll max-h-[400px] space-y-2 overflow-y-auto p-2" aria-busy={false}>
            {matched.length === 0 ? (
              <p role="status" className="py-8 text-center text-[13px] text-[var(--mail-ink-3)]">
                {L(`没有匹配「${trimmed}」的命令`, `No command matches “${trimmed}”`)}
              </p>
            ) : (
              groups.map(([group, heading]) => {
                const items = matched.filter((entry) => entry.group === group);
                if (items.length === 0) return null;
                return (
                  <Command.Group key={group} heading={<GroupHeading>{heading}</GroupHeading>}>
                    {items.map((entry) => (
                      <EntryRow key={entry.id} entry={entry} />
                    ))}
                  </Command.Group>
                );
              })
            )}
          </Command.List>

          <div className="flex h-8 items-center justify-between gap-3 border-t border-[var(--mail-border-subtle)] px-4 text-[11px] text-[var(--mail-ink-3)]">
            <span className="truncate">{L("模糊命令 · 文件夹 · 来源 · 设置", "fuzzy commands · folders · sources · settings")}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              <KeyCap>
                <ArrowUp className="h-2.5 w-2.5" />
              </KeyCap>
              <KeyCap>
                <ArrowDown className="h-2.5 w-2.5" />
              </KeyCap>
              <span>{L("选择", "select")}</span>
              <KeyCap>
                <CornerDownLeft className="h-2.5 w-2.5" />
              </KeyCap>
              <span>{L("打开", "open")}</span>
              <KeyCap>esc</KeyCap>
              <span>{L("关闭", "close")}</span>
            </span>
          </div>
        </Command>
    </ModalDialog>
  );
}
