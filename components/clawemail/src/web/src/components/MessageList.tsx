// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the two-row list header (52px title/actions bar + quiet filter chip strip), the editorial
//     three-line card row (84px) / 54px compact row, the day sections (26px), the quiet OTP card,
//     the hover action pill (archive / read / trash, time yields to it), the batch "全部已读"
//     action, the virtualizer wiring and the empty/skeleton states follow
//     src/components/MessageList.tsx:143-420,646-801,844-1010,1084-1145,1206-1330 (read-only);
//     `--waftmail-*` → `--mail-*`, `waftmail-*` → `mail-*`, no Tauri drag regions
//   - changes: the list is fed the frozen `MailListRow[]` the App already filtered and sorted
//     (nothing is filtered or re-sorted here, except the drafts summary which is ordered by
//     `updatedAt` then `draftId`); grouping and relative time come from `lib/shellMail`
//     (`dayGroup` / `relativeMailTime`) with the single `now` the App passes, so the list, the
//     OTP card and the reader cannot disagree about what "today" means
//   - changes: the OTP card only exists for `folder === "inbox"`, reads the *unfiltered*,
//     already-sorted `inboxCandidates`, takes the first row whose subject/text yields a code
//     through `CodeReadout.extractCodes`, and says so ("已加载来信中的最新验证码") instead of
//     claiming the newest code in the whole mailbox. Copying never calls `onAction`, so it cannot
//     mark the mail read; the three filter chips never affect the card either.
//   - changes: the ownership rules are Mine (P2): every write goes through `onAction`
//     (`MailActionIntent`); rows without a stable `mailKey` stay selectable but expose no write
//     action; a keyed action is disabled while its own request is in flight; an applied action
//     that moved the row out of this view selects the neighbouring valid row. Trash emptying is
//     a callback only (`onEmptyTrash`) — the confirmation dialog and its key lock belong to App.
//   - changes: the drafts folder renders `DraftSummary` rows (recipient, subject, updatedAt) and
//     calls `onOpenDraft`; it never borrows the mail chips, OTP card, mark-all-read or Flow.
//     The list scroller (not its wrapper) gets the 390px safe-area bottom padding.
//   - review round: the title line now prints “已加载 N” (the loaded count, never a guessed total),
//     Flow is a visible text pill enabled only when at least one stable `mailKey` exists, compose /
//     search fold into one accessible Radix menu below 380px, and the touch row menu is portalled
//     so a 54px row's overflow-hidden can never clip it. Sender names wrap (line-clamp) instead of
//     a hard `truncate`, the source tag owns a capped area away from the subject, and the writable
//     unread hint names exactly the rows that can be marked read.
//   - text/labels are local to this file (shared i18n is not rewritten).
// Upstream project: github.com/peng2132/WaftMail — src/components/MessageList.tsx (Apache-2.0).

import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Archive,
  Check,
  CheckCheck,
  Copy,
  KeyRound,
  LayoutList,
  ListTodo,
  Mail,
  MailOpen,
  MoreHorizontal,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Rows3,
  Search,
  SquarePen,
  Trash2
} from "lucide-react";

import type { DraftSummary } from "../../../shared/mail-contracts";
import { usePrefs } from "../i18n";
import { getAvatarLetter, getAvatarStyle } from "../lib/avatarPalette";
import { copyText } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { EASE_APPLE, SPRING_TACTILE, TRANSITION_FAST } from "../lib/motion";
import { dayGroup, relativeMailTime } from "../lib/shellMail";
import type {
  ListDensity,
  MailActionIntent,
  MailFilterTab,
  MailFolder,
  MailListRow,
  OnMailAction
} from "../store/types";
import { extractCodes } from "./CodeReadout";
import { AnimatedNumber } from "./motion/AnimatedNumber";
import { PressButton } from "./motion/PressButton";

export interface MessageListProps {
  /** Already filtered and sorted by the App. Nothing here re-orders or re-filters it. */
  items: MailListRow[];
  /** Unfiltered, sorted visible inbox rows — the OTP card reads the first usable code from these. */
  inboxCandidates: MailListRow[];
  folder: MailFolder;
  filter: MailFilterTab;
  density: ListDensity;
  /** One clock for day groups, relative times and the reader (App owns it). */
  now: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onAction: OnMailAction;
  onFilter: (tab: MailFilterTab) => void;
  onDensity: (density: ListDensity) => void;
  onStartFlow: () => void;
  onMarkAllRead: () => void;
  /** App owns the confirmation dialog and locks its keys while it is open. */
  onEmptyTrash?: () => void;
  onCompose: () => void;
  onOpenSearch: () => void;
  onRefresh: () => void;
  loading?: boolean;
  error?: string | null;
  hasMore?: boolean;
  onLoadMore?: () => void;
  drafts: DraftSummary[];
  onOpenDraft: (id: string) => void;
}

const COPY = {
  zh: {
    inbox: "收件箱",
    starred: "星标邮件",
    snoozed: "稍后处理",
    todos: "待办事项",
    sent: "已发送",
    drafts: "草稿箱",
    archive: "归档邮件",
    spam: "垃圾邮件",
    trash: "废纸篓",
    loaded: "已加载",
    loadedCount: "已加载 {0}",
    flow: "逐封处理",
    tools: "更多工具",
    writableUnread: "已加载可写未读 {0}",
    refresh: "刷新当前范围",
    search: "搜索邮件",
    cardView: "卡片视图",
    compactView: "紧凑视图",
    filters: "邮件筛选",
    all: "全部",
    unread: "未读",
    attachments: "有附件",
    markAllRead: "全部已读",
    markAllReadHint: "把当前已加载范围里的 {0} 封可写未读标为已读",
    emptyTrashAction: "清空废纸篓",
    compose: "写邮件",
    retry: "重试",
    loadMore: "加载更早的邮件",
    unknownSender: "未知发件人",
    noSubject: "(无主题)",
    unknownTime: "时间未知",
    attachmentsLabel: "有附件",
    archived: "归档",
    restore: "移回收件箱",
    read: "标为已读",
    unreadAction: "标为未读",
    trashAction: "移至废纸篓",
    moreActions: "更多操作",
    otpFrom: "{0} · 验证码",
    otpHint: "已加载来信中的最新验证码",
    otpCopy: "复制",
    otpCopied: "已复制",
    emptyFiltered: "没有符合筛选条件的邮件",
    clearFilters: "清除筛选",
    emptyInbox: "收件箱已清空",
    emptyStarred: "还没有星标邮件",
    emptySnoozed: "没有稍后处理的邮件",
    emptyTodos: "待办事项在左侧「待办事项」面板里",
    emptySent: "还没有已发送邮件",
    emptyArchive: "归档是空的",
    emptySpam: "没有垃圾邮件",
    emptyTrash: "废纸篓是空的",
    emptyDrafts: "草稿箱是空的",
    draftEmptyBody: "点「写邮件」开始一封新邮件。",
    noRecipient: "(无收件人)",
    replyDraft: "回复草稿",
    draftUnknown: "投递结果待确认",
    loading: "正在加载…",
    loadingList: "正在加载邮件…"
  },
  en: {
    inbox: "Inbox",
    starred: "Starred",
    snoozed: "Snoozed",
    todos: "Todos",
    sent: "Sent",
    drafts: "Drafts",
    archive: "Archive",
    spam: "Spam",
    trash: "Trash",
    loaded: "loaded",
    loadedCount: "{0} loaded",
    flow: "One by one",
    tools: "More tools",
    writableUnread: "{0} loaded unread (writable)",
    refresh: "Refresh this view",
    search: "Search mail",
    cardView: "Card view",
    compactView: "Compact view",
    filters: "Mail filters",
    all: "All",
    unread: "Unread",
    attachments: "Attachments",
    markAllRead: "Mark all read",
    markAllReadHint: "Mark the {0} loaded, writable unread messages in this view as read",
    emptyTrashAction: "Empty trash",
    compose: "Compose",
    retry: "Retry",
    loadMore: "Load earlier mail",
    unknownSender: "Unknown sender",
    noSubject: "(no subject)",
    unknownTime: "Time unknown",
    attachmentsLabel: "Has attachments",
    archived: "Archive",
    restore: "Move back to inbox",
    read: "Mark as read",
    unreadAction: "Mark as unread",
    trashAction: "Move to trash",
    moreActions: "More actions",
    otpFrom: "{0} · verification code",
    otpHint: "Newest code in the mail loaded so far",
    otpCopy: "Copy",
    otpCopied: "Copied",
    emptyFiltered: "No mail matches these filters",
    clearFilters: "Clear filters",
    emptyInbox: "Your inbox is empty",
    emptyStarred: "No starred mail yet",
    emptySnoozed: "Nothing snoozed",
    emptyTodos: "Todos live in the “Todos” panel on the left",
    emptySent: "Nothing sent yet",
    emptyArchive: "Archive is empty",
    emptySpam: "No spam",
    emptyTrash: "Trash is empty",
    emptyDrafts: "No drafts",
    draftEmptyBody: "Use “Compose” to start a new mail.",
    noRecipient: "(no recipient)",
    replyDraft: "Reply draft",
    draftUnknown: "Delivery unconfirmed",
    loading: "Loading…",
    loadingList: "Loading mail…"
  }
} as const;

type Copy = { readonly [K in keyof typeof COPY.zh]: string };

type RowActionKind = "archive" | "restore" | "read" | "unread" | "trash";

type Row =
  | { kind: "section"; key: string; title: string }
  | { kind: "item"; key: string; row: MailListRow; last: boolean };

function intentFor(kind: RowActionKind): MailActionIntent {
  switch (kind) {
    case "archive":
      return { type: "archive" };
    case "restore":
      return { type: "restore" };
    case "trash":
      return { type: "trash" };
    case "read":
      return { type: "read", value: true };
    case "unread":
      return { type: "read", value: false };
  }
}

/** Which actions make sense in this folder (never repeat "move to where you already are"). */
function actionsFor(folder: MailFolder, row: MailListRow): RowActionKind[] {
  if (!row.mailKey) return [];
  const out: RowActionKind[] = [];
  if (folder === "trash") out.push("restore");
  else if (folder !== "archive") out.push("archive");
  out.push(row.unread ? "read" : "unread");
  if (folder !== "trash") out.push("trash");
  return out;
}

function actionIcon(kind: RowActionKind) {
  switch (kind) {
    case "archive":
      return <Archive className="h-3.5 w-3.5" aria-hidden="true" />;
    case "restore":
      return <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />;
    case "trash":
      return <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />;
    case "read":
      return <MailOpen className="h-3.5 w-3.5" aria-hidden="true" />;
    case "unread":
      return <Mail className="h-3.5 w-3.5" aria-hidden="true" />;
  }
}

function actionLabel(kind: RowActionKind, copy: Copy): string {
  switch (kind) {
    case "archive":
      return copy.archived;
    case "restore":
      return copy.restore;
    case "trash":
      return copy.trashAction;
    case "read":
      return copy.read;
    case "unread":
      return copy.unreadAction;
  }
}

function folderTitle(folder: MailFolder, copy: Copy): string {
  return copy[folder];
}

function emptyTitle(folder: MailFolder, copy: Copy): string {
  switch (folder) {
    case "inbox":
      return copy.emptyInbox;
    case "starred":
      return copy.emptyStarred;
    case "snoozed":
      return copy.emptySnoozed;
    case "todos":
      return copy.emptyTodos;
    case "sent":
      return copy.emptySent;
    case "archive":
      return copy.emptyArchive;
    case "spam":
      return copy.emptySpam;
    case "trash":
      return copy.emptyTrash;
    case "drafts":
      return copy.emptyDrafts;
  }
}

function ListSkeleton({ compact }: { compact: boolean }) {
  return (
    <div className="mail-scroll mail-list-scroll min-h-0 flex-1 overflow-hidden px-2 py-2" aria-hidden="true">
      {Array.from({ length: 9 }, (_, index) => (
        <div
          key={index}
          className={cn(
            "flex animate-pulse items-start gap-2 py-2 pl-5 pr-2.5",
            compact ? "h-[54px]" : "h-[84px]"
          )}
          style={{ animationDelay: `${index * 70}ms`, opacity: 1 - index * 0.09 }}
        >
          <div className="mt-0.5 h-7 w-7 shrink-0 rounded-full bg-[var(--mail-wash-strong)]" />
          <div className="min-w-0 flex-1 space-y-2 pt-1">
            <div className="h-2.5 w-2/5 rounded-full bg-[var(--mail-wash-strong)]" />
            <div className="h-2.5 w-4/5 rounded-full bg-[var(--mail-wash)]" />
            {!compact ? <div className="h-2.5 w-3/5 rounded-full bg-[var(--mail-wash)]" /> : null}
          </div>
        </div>
      ))}
    </div>
  );
}

interface MailRowProps {
  row: MailListRow;
  start: number;
  size: number;
  compact: boolean;
  isSelected: boolean;
  isDark: boolean;
  lang: "zh" | "en";
  now: number;
  showBottomDivider: boolean;
  pending: boolean;
  onSelect: (id: string) => void;
  onRun: (row: MailListRow, action: RowActionKind) => void;
  folder: MailFolder;
  copy: Copy;
}

const MailRowView = memo(function MailRowView({
  row,
  start,
  size,
  compact,
  isSelected,
  isDark,
  lang,
  now,
  showBottomDivider,
  pending,
  onSelect,
  onRun,
  folder,
  copy
}: MailRowProps) {
  const email = (row.senderEmail ?? "").trim();
  const name = (row.senderName ?? "").trim() || email || copy.unknownSender;
  const tooltip = email && email !== name ? `${name} <${email}>` : name;
  const avatarStyle = getAvatarStyle(email || name, isDark);
  const actions = actionsFor(folder, row);
  const time = row.receivedAtMs === null ? copy.unknownTime : relativeMailTime(row.receivedAtMs, now, lang);
  const fullTime =
    row.receivedAtMs === null ? undefined : new Date(row.receivedAtMs).toLocaleString(lang === "en" ? "en" : "zh-CN");

  const stop = (event: { stopPropagation: () => void; preventDefault?: () => void }) => {
    event.stopPropagation();
  };

  return (
    <div
      data-mail-id={row.id}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: `${size}px`,
        transform: `translateY(${start}px)`
      }}
      className="overflow-hidden py-[1.5px]"
    >
      <div
        role="button"
        tabIndex={0}
        aria-current={isSelected ? "true" : undefined}
        aria-label={`${tooltip} — ${row.subject || copy.noSubject} — ${time}`}
        onClick={() => onSelect(row.id)}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          // Only the row itself opens the mail: a nested action / more button keeps its own keys.
          if (event.target !== event.currentTarget) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(row.id);
          }
        }}
        className={cn(
          "group relative z-10 flex h-full cursor-default select-none items-start gap-2 rounded-[10px] pl-1.5 pr-2.5 text-left outline-none transition-colors duration-120",
          compact ? "py-1.5" : "py-2",
          "focus-visible:ring-2 focus-visible:ring-[var(--mail-accent)]/45",
          isSelected
            ? "bg-[var(--mail-row-active-bg)] shadow-[var(--mail-row-active-shadow)]"
            : "hover:bg-[var(--mail-wash)]"
        )}
      >
        {/* Dedicated unread gutter: the dot never shifts the text. */}
        <span
          className={cn("flex w-2.5 shrink-0 justify-center", compact ? "pt-[7px]" : "pt-[9px]")}
          aria-hidden="true"
        >
          <AnimatePresence initial={false}>
            {row.unread ? (
              <motion.span
                key="dot"
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0, opacity: 0 }}
                transition={SPRING_TACTILE}
                className="h-[6px] w-[6px] rounded-full bg-[var(--mail-accent)]"
              />
            ) : null}
          </AnimatePresence>
        </span>

        {/* Soft pastel hash avatar (seven tones, avatarPalette.ts). */}
        <span
          aria-hidden="true"
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full font-semibold uppercase shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.06)]",
            compact ? "h-6 w-6 text-[10.5px]" : "mt-0.5 h-7 w-7 text-[11.5px]"
          )}
          style={avatarStyle}
        >
          {getAvatarLetter(name)}
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            {/* Compact: the short source tag sits beside the avatar, capped in its own area. */}
            {compact && row.tag ? (
              <span
                className="mail-row-tag shrink-0 rounded-[4px] bg-[var(--mail-wash)] px-1 py-px font-mono text-[9.5px] text-[var(--mail-ink-3)]"
                title={row.tag}
              >
                {row.tag}
              </span>
            ) : null}
            {/* The clean sender name wraps (line-clamped) instead of being cut with `truncate`. */}
            <span
              title={tooltip}
              className={cn(
                "min-w-0 flex-1 break-words",
                compact ? "line-clamp-1 text-[12.5px]" : "line-clamp-2 text-[13px]",
                row.unread
                  ? "font-semibold text-[var(--mail-ink)]"
                  : "font-medium text-[var(--mail-ink)]/85"
              )}
            >
              {name}
            </span>
            {/* Full address stays readable for keyboard / screen-reader users. */}
            {email && email !== name ? <span className="sr-only">{email}</span> : null}
            {/* Time (and paperclip) yields to the hover actions, never sits beside them. */}
            <span
              className={cn(
                "ml-auto flex shrink-0 items-center gap-1 text-[var(--mail-ink-3)] transition-opacity duration-120",
                actions.length > 0 && "group-hover:opacity-0 group-focus-within:opacity-0"
              )}
            >
              {row.hasAttachments ? (
                <span className="inline-flex" role="img" aria-label={copy.attachmentsLabel}>
                  <Paperclip className="h-3 w-3" aria-hidden="true" />
                </span>
              ) : null}
              <span className="text-[11px] tabular-nums" title={fullTime}>
                {time}
              </span>
            </span>
          </span>

          {/* The subject keeps its own line: the source tag never squeezes it. */}
          <span
            className={cn(
              "mt-0.5 flex items-center gap-1.5",
              row.unread
                ? "font-medium text-[var(--mail-ink)]"
                : "font-normal text-[var(--mail-ink-2)]"
            )}
          >
            <span className="min-w-0 flex-1 truncate text-[12.5px]">{row.subject || copy.noSubject}</span>
          </span>

          {!compact ? (
            <span className="mt-0.5 flex items-center gap-1.5">
              {/* Card: the tag rides the preview line in its own capped area. */}
              {row.tag ? (
                <span
                  className="mail-row-tag shrink-0 rounded-[4px] bg-[var(--mail-wash)] px-1 py-px font-mono text-[9.5px] text-[var(--mail-ink-3)]"
                  title={row.tag}
                >
                  {row.tag}
                </span>
              ) : null}
              <span className="min-w-0 flex-1 truncate text-[11.5px] leading-snug text-[var(--mail-ink-3)]">
                {row.preview ?? ""}
              </span>
            </span>
          ) : null}
        </span>

        {/* Inset whisper hairline: no stacked divider rows, and it fades on hover. */}
        {showBottomDivider ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0 left-12 right-3 h-[0.5px] bg-[var(--mail-border-subtle)] transition-opacity group-hover:opacity-0"
          />
        ) : null}

        {/* Hover / keyboard-focus pill: three real buttons, each with its own accessible name. */}
        {actions.length > 0 ? (
          <div
            data-mail-actions
            onClick={stop}
            onKeyDown={(event) => event.stopPropagation()}
            className="mail-row-actions absolute right-2 top-1.5 z-20 flex items-center gap-0.5 rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-1 py-0.5 opacity-0 shadow-[var(--mail-shadow-sm)] transition-opacity duration-140 group-hover:opacity-100 group-focus-within:opacity-100"
          >
            {actions.map((kind) => (
              <button
                key={kind}
                type="button"
                title={actionLabel(kind, copy)}
                aria-label={actionLabel(kind, copy)}
                disabled={pending}
                onClick={() => onRun(row, kind)}
                className={cn(
                  "grid h-6 w-6 place-items-center rounded-[6px] transition-colors press-scale disabled:opacity-40",
                  kind === "trash"
                    ? "text-[var(--mail-red)] hover:bg-[rgba(229,72,77,0.12)]"
                    : "text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
                )}
              >
                {actionIcon(kind)}
              </button>
            ))}
          </div>
        ) : null}

        {/* Touch / keyboard: the same actions in a Radix portal menu, so the 54px row's
            overflow-hidden can never clip it. */}
        {actions.length > 0 ? (
          <div
            className="mail-row-more absolute bottom-1.5 right-1.5 z-20 opacity-0 transition-opacity duration-140 group-focus-within:opacity-100"
            onClick={stop}
          >
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label={copy.moreActions}
                  title={copy.moreActions}
                  className="grid h-6 w-6 place-items-center rounded-[6px] border border-[var(--mail-border)] bg-[var(--mail-surface)] text-[var(--mail-ink-2)] shadow-[var(--mail-shadow-sm)] hover:text-[var(--mail-ink)]"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  side="bottom"
                  sideOffset={4}
                  aria-label={copy.moreActions}
                  onClick={stop}
                  className="mail-dropdown-menu z-[210] w-40 rounded-xl border border-[var(--mail-border-strong)] p-1 shadow-[var(--mail-menu-shadow)]"
                >
                  {actions.map((kind) => (
                    <DropdownMenu.Item
                      key={kind}
                      disabled={pending}
                      onSelect={() => onRun(row, kind)}
                      className={cn(
                        "flex h-8 items-center gap-2 rounded-lg px-2 text-[12px] outline-none data-[highlighted]:bg-[var(--mail-wash)] data-[disabled]:opacity-40",
                        kind === "trash" ? "text-[var(--mail-red)]" : "text-[var(--mail-ink)]"
                      )}
                    >
                      {actionIcon(kind)}
                      <span className="truncate">{actionLabel(kind, copy)}</span>
                    </DropdownMenu.Item>
                  ))}
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        ) : null}
      </div>
    </div>
  );
});

const MessageList = ({
  items,
  inboxCandidates,
  folder,
  filter,
  density,
  now,
  selectedId,
  onSelect,
  onAction,
  onFilter,
  onDensity,
  onStartFlow,
  onMarkAllRead,
  onEmptyTrash,
  onCompose,
  onOpenSearch,
  onRefresh,
  loading = false,
  error = null,
  hasMore = false,
  onLoadMore,
  drafts,
  onOpenDraft
}: MessageListProps) => {
  const prefs = usePrefs();
  const lang: "zh" | "en" = prefs.lang === "en" ? "en" : "zh";
  const copy: Copy = COPY[lang];
  const isDark = prefs.theme === "dark";
  const compact = density === "compact";

  const parentRef = useRef<HTMLDivElement>(null);
  const [pendingKeys, setPendingKeys] = useState<Record<string, true>>({});
  // Synchronous guard: two clicks in the same tick must not both dispatch the same key.
  const pendingRef = useRef<Record<string, true>>({});
  const [copiedOtp, setCopiedOtp] = useState<string | null>(null);
  const otpTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (otpTimer.current) window.clearTimeout(otpTimer.current);
  }, []);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    let currentSection = "";
    items.forEach((row, index) => {
      // `dayGroup` is the single date fact (Calendar day in the user's timezone; null = unknown).
      const section = dayGroup(row.receivedAtMs, now, lang);
      if (section !== currentSection) {
        currentSection = section;
        out.push({ kind: "section", key: `section:${section}:${index}`, title: section });
      }
      out.push({
        kind: "item",
        key: row.mailKey ?? `row:${row.id}`,
        row,
        last: index === items.length - 1
      });
    });
    return out;
  }, [items, now, lang]);

  const getItemKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    getItemKey,
    estimateSize: (index) => (rows[index]?.kind === "section" ? 26 : compact ? 54 : 84),
    overscan: 8,
    scrollPaddingStart: 6,
    scrollPaddingEnd: 8
  });

  // Switching density must update the estimate and re-measure immediately.
  useEffect(() => {
    virtualizer.measure();
  }, [virtualizer, density, rows.length]);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    if (!selectedId) return;
    const index = rowsRef.current.findIndex((row) => row.kind === "item" && row.row.id === selectedId);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
  }, [selectedId, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const lastVisibleIndex = virtualItems[virtualItems.length - 1]?.index ?? -1;
  const nearEnd = items.length > 0 && lastVisibleIndex >= rows.length - 6;
  const requestedRef = useRef(0);
  useEffect(() => {
    if (!nearEnd || !hasMore || loading || !onLoadMore) return;
    if (requestedRef.current === rows.length) return;
    requestedRef.current = rows.length;
    onLoadMore();
  }, [nearEnd, hasMore, loading, onLoadMore, rows.length]);

  const moveSelection = (delta: number) => {
    if (!items.length) return;
    const current = selectedId ? items.findIndex((row) => row.id === selectedId) : -1;
    const next = Math.min(items.length - 1, Math.max(0, current < 0 ? 0 : current + delta));
    const target = items[next];
    if (target) onSelect(target.id);
  };

  const run = useCallback(
    (row: MailListRow, kind: RowActionKind) => {
      const key = row.mailKey;
      if (!key || pendingRef.current[key]) return;
      pendingRef.current[key] = true;
      setPendingKeys((current) => ({ ...current, [key]: true }));
      void onAction(key, intentFor(kind))
        .catch(() => {
          // The App reports the failure; the list keeps the row until the authoritative reload.
        })
        .finally(() => {
          delete pendingRef.current[key];
          setPendingKeys((current) => {
            const next = { ...current };
            delete next[key];
            return next;
          });
        });
    },
    [onAction]
  );

  // ---------- OTP quick-copy card (inbox only, filter chips never touch it) ----------
  const otp = useMemo(() => {
    if (folder !== "inbox") return null;
    for (const row of inboxCandidates) {
      const { code } = extractCodes(row.subject ?? "", row.text ?? row.preview ?? "");
      if (code) {
        return {
          key: row.mailKey ?? `row:${row.id}`,
          code,
          from: (row.senderName ?? "").trim() || (row.senderEmail ?? "").trim() || copy.unknownSender
        };
      }
    }
    return null;
  }, [folder, inboxCandidates, copy.unknownSender]);

  const copyOtp = async () => {
    if (!otp) return;
    const ok = await copyText(otp.code);
    if (!ok) return;
    setCopiedOtp(otp.key);
    if (otpTimer.current) window.clearTimeout(otpTimer.current);
    otpTimer.current = window.setTimeout(() => setCopiedOtp(null), 1800);
    // Deliberately no onAction: copying a code is not reading the mail.
  };

  // ---------- drafts (own title, own rows, no mail chips) ----------
  const sortedDrafts = useMemo(
    () =>
      [...drafts].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.draftId.localeCompare(b.draftId)
      ),
    [drafts]
  );

  // Only rows with a definite mailKey can be written; unread rows without a key are not counted.
  const writableUnread = useMemo(
    () => items.filter((row) => row.mailKey !== null && row.unread).length,
    [items]
  );
  const flowable = useMemo(() => items.some((row) => row.mailKey !== null), [items]);
  const isDrafts = folder === "drafts";
  const count = isDrafts ? sortedDrafts.length : items.length;
  const title = folderTitle(folder, copy);
  const filtersActive = filter !== "all";

  const filterPills: Array<{ tab: MailFilterTab; label: string }> = [
    { tab: "all", label: copy.all },
    { tab: "unread", label: copy.unread },
    { tab: "attachments", label: copy.attachments }
  ];

  return (
    <section
      className="mail-list relative flex h-full min-w-0 flex-col border-r border-[var(--mail-border)] bg-[var(--mail-list-bg)]"
      aria-label={title}
    >
      {/* ---------- 52px header row: title + count | flow, refresh, density ---------- */}
      <div className="flex h-[52px] shrink-0 items-center justify-between gap-2 px-3">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <h1
            title={`${title} · ${copy.loadedCount.replace("{0}", String(count))}`}
            aria-label={`${title} · ${copy.loadedCount.replace("{0}", String(count))}`}
            className="truncate text-[15px] font-semibold tracking-[-0.02em] text-[var(--mail-ink)]"
          >
            {title}
          </h1>
          {/* Always the loaded count: the panel never knows a mailbox-wide total. */}
          <span className="mail-list-loaded shrink-0 items-baseline gap-1 text-[10.5px] text-[var(--mail-ink-3)]">
            {lang === "zh" ? (
              <>
                <span>{copy.loaded}</span>
                <AnimatedNumber value={count} />
              </>
            ) : (
              <>
                <AnimatedNumber value={count} />
                <span>{copy.loaded}</span>
              </>
            )}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="mail-list-tools items-center gap-1.5">
            <PressButton size="icon" tooltip={copy.compose} onClick={onCompose}>
              <SquarePen className="h-3.5 w-3.5" aria-hidden="true" />
            </PressButton>
            <PressButton size="icon" tooltip={copy.search} onClick={onOpenSearch}>
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
            </PressButton>
          </div>
          <div className="mail-list-more">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label={copy.tools}
                  title={copy.tools}
                  className="grid h-7 w-7 place-items-center rounded-lg text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] press-scale cursor-default"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  side="bottom"
                  sideOffset={4}
                  aria-label={copy.tools}
                  className="mail-dropdown-menu z-[205] w-44 rounded-xl border border-[var(--mail-border-strong)] p-1 shadow-[var(--mail-menu-shadow)]"
                >
                  <DropdownMenu.Item
                    onSelect={onCompose}
                    className="flex h-8 items-center gap-2 rounded-lg px-2 text-[12px] text-[var(--mail-ink)] outline-none data-[highlighted]:bg-[var(--mail-wash)]"
                  >
                    <SquarePen className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{copy.compose}</span>
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    onSelect={onOpenSearch}
                    className="flex h-8 items-center gap-2 rounded-lg px-2 text-[12px] text-[var(--mail-ink)] outline-none data-[highlighted]:bg-[var(--mail-wash)]"
                  >
                    <Search className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{copy.search}</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          {folder === "inbox" ? (
            <PressButton
              size="sm"
              tooltip={copy.flow}
              onClick={onStartFlow}
              disabled={!flowable}
              className="mail-liquid-pill h-8 gap-1.5 px-2.5 text-[11px] font-medium text-[var(--mail-ink)] hover:bg-[var(--mail-liquid-hover)]"
            >
              <ListTodo className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{copy.flow}</span>
            </PressButton>
          ) : null}
          <PressButton size="icon" tooltip={copy.refresh} onClick={onRefresh}>
            <RefreshCw
              className={cn(
                "h-3.5 w-3.5 transition-transform",
                loading && "animate-spin text-[var(--mail-accent)]"
              )}
              aria-hidden="true"
            />
          </PressButton>
          {!isDrafts ? (
            <div className="mail-liquid-pill px-0.5" role="group" aria-label={`${copy.cardView} / ${copy.compactView}`}>
              <PressButton
                size="icon"
                tooltip={copy.cardView}
                aria-pressed={!compact}
                data-active={!compact ? "" : undefined}
                onClick={() => onDensity("card")}
                className="mail-liquid-seg w-[30px] p-0"
              >
                <LayoutList className="h-3.5 w-3.5" aria-hidden="true" />
              </PressButton>
              <span className="mail-liquid-divider" aria-hidden="true" />
              <PressButton
                size="icon"
                tooltip={copy.compactView}
                aria-pressed={compact}
                data-active={compact ? "" : undefined}
                onClick={() => onDensity("compact")}
                className="mail-liquid-seg w-[30px] p-0"
              >
                <Rows3 className="h-3.5 w-3.5" aria-hidden="true" />
              </PressButton>
            </div>
          ) : null}
        </div>
      </div>

      {/* ---------- Second row: three exclusive chips + mark all read / empty trash ---------- */}
      {!isDrafts ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--mail-border-subtle)] px-3 pb-2">
          <div role="group" aria-label={copy.filters} className="flex items-center gap-1.5">
            {filterPills.map(({ tab, label }) => (
              <button
                key={tab}
                type="button"
                aria-pressed={filter === tab}
                onClick={() => onFilter(tab)}
                className={cn(
                  "min-h-6 rounded-full px-2.5 text-[11px] font-medium transition-colors press-scale cursor-default",
                  filter === tab
                    ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
                    : "text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink-2)]"
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="ml-auto flex min-w-0 items-center gap-1">
            <span className="mail-list-unread-hint min-w-0 truncate text-[10px] text-[var(--mail-ink-3)]">
              {copy.writableUnread.replace("{0}", String(writableUnread))}
            </span>
            {folder === "trash" && onEmptyTrash ? (
              <button
                type="button"
                onClick={onEmptyTrash}
                className="min-h-6 shrink-0 rounded-full px-2 text-[11px] font-medium text-[var(--mail-red)] transition-colors hover:bg-[rgba(229,72,77,0.1)] press-scale cursor-default"
              >
                {copy.emptyTrashAction}
              </button>
            ) : null}
            <button
              type="button"
              onClick={onMarkAllRead}
              disabled={writableUnread === 0 || loading}
              title={copy.markAllReadHint.replace("{0}", String(writableUnread))}
              aria-label={`${copy.markAllRead} · ${copy.writableUnread.replace("{0}", String(writableUnread))}`}
              className="inline-flex min-h-6 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink-2)] press-scale cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
            >
              <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{copy.markAllRead}</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* ---------- Quiet OTP quick-copy card ---------- */}
      <AnimatePresence initial={false}>
        {otp ? (
          <motion.div
            key={otp.key}
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: EASE_APPLE }}
            className="shrink-0 overflow-hidden"
          >
            <div
              role="group"
              className="mx-2.5 mt-2 flex items-center justify-between gap-2 rounded-[10px] bg-[var(--mail-row-active-bg)] px-3 py-2 shadow-[var(--mail-row-active-shadow)]"
              title={copy.otpHint}
              aria-label={`${copy.otpFrom.replace("{0}", otp.from)} · ${copy.otpHint}`}
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-[var(--mail-accent-soft)] text-[var(--mail-accent-text)]">
                  <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[10.5px] text-[var(--mail-ink-3)]">
                    {copy.otpFrom.replace("{0}", otp.from)}
                  </div>
                  <div className="font-mono text-[13.5px] font-bold leading-tight tracking-widest text-[var(--mail-ink)]">
                    {otp.code}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void copyOtp()}
                aria-label={`${copy.otpCopy} ${otp.code}`}
                className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-[var(--mail-wash)] px-2 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] press-scale cursor-default"
              >
                <AnimatePresence mode="wait" initial={false}>
                  {copiedOtp === otp.key ? (
                    <motion.span
                      key="ok"
                      initial={{ scale: 0.6, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.6, opacity: 0 }}
                      transition={SPRING_TACTILE}
                      className="inline-flex items-center gap-1 text-[var(--mail-green)]"
                      aria-live="polite"
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>{copy.otpCopied}</span>
                    </motion.span>
                  ) : (
                    <motion.span
                      key="copy"
                      initial={{ scale: 0.85, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.85, opacity: 0 }}
                      transition={TRANSITION_FAST}
                      className="inline-flex items-center gap-1"
                    >
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>{copy.otpCopy}</span>
                    </motion.span>
                  )}
                </AnimatePresence>
              </button>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* ---------- Error strip: a failed load is not an empty mailbox ---------- */}
      {error ? (
        <div
          role="alert"
          className="mx-2.5 mt-2 flex items-center justify-between gap-2 rounded-[10px] border border-[rgba(229,72,77,0.22)] bg-[rgba(229,72,77,0.07)] px-3 py-2 text-[11.5px] text-[var(--mail-red)]"
        >
          <span className="min-w-0 truncate" title={error}>
            {error}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            className="shrink-0 font-medium underline-offset-2 hover:underline"
          >
            {copy.retry}
          </button>
        </div>
      ) : null}

      {/* ---------- Body ---------- */}
      {isDrafts ? (
        loading && sortedDrafts.length === 0 && !error ? (
          <ListSkeleton compact={false} />
        ) : sortedDrafts.length === 0 && !error && !loading ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <div className="mb-2.5 grid h-10 w-10 place-items-center rounded-2xl bg-[var(--mail-wash)]">
              <SquarePen className="h-4 w-4 text-[var(--mail-ink-3)]" aria-hidden="true" />
            </div>
            <div className="text-[13px] font-medium text-[var(--mail-ink-2)]">{copy.emptyDrafts}</div>
            <div className="mt-1 max-w-[30ch] text-[11.5px] leading-relaxed text-[var(--mail-ink-3)]">
              {copy.draftEmptyBody}
            </div>
            <button
              type="button"
              onClick={onCompose}
              className="mt-2.5 rounded-full bg-[var(--mail-accent)] px-3.5 py-1.5 text-[12px] font-medium text-white shadow-[var(--mail-shadow-sm)] press-scale cursor-default"
            >
              {copy.compose}
            </button>
          </div>
        ) : sortedDrafts.length === 0 ? null : (
          <div
            className="mail-scroll mail-list-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-1.5 outline-none"
            tabIndex={0}
            aria-label={title}
          >
            {sortedDrafts.map((draft) => {
              const recipients = draft.to.filter(Boolean);
              return (
                <button
                  key={draft.draftId}
                  type="button"
                  onClick={() => onOpenDraft(draft.draftId)}
                  className="group flex w-full flex-col gap-0.5 rounded-[10px] px-2.5 py-2 text-left transition-colors hover:bg-[var(--mail-wash)] focus-visible:ring-2 focus-visible:ring-[var(--mail-accent)]/45 outline-none cursor-default"
                >
                  <span className="flex items-center gap-1.5 text-[11px] text-[var(--mail-ink-3)]">
                    <span className="min-w-0 truncate">
                      {recipients.length ? recipients.join(", ") : copy.noRecipient}
                    </span>
                    {draft.replyToKey ? (
                      <span className="shrink-0 rounded-[4px] bg-[var(--mail-accent-soft)] px-1 py-px text-[9.5px] font-medium text-[var(--mail-accent-text)]">
                        {copy.replyDraft}
                      </span>
                    ) : null}
                    {draft.status === "unknown" ? (
                      <span className="shrink-0 rounded-[4px] bg-[rgba(217,119,6,0.12)] px-1 py-px text-[9.5px] font-medium text-[var(--mail-amber)]">
                        {copy.draftUnknown}
                      </span>
                    ) : null}
                    <span className="ml-auto shrink-0 tabular-nums">
                      {relativeMailTime(draft.updatedAt, now, lang)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      "truncate text-[13px]",
                      draft.subject
                        ? "font-medium text-[var(--mail-ink)]"
                        : "italic text-[var(--mail-ink-3)]"
                    )}
                  >
                    {draft.subject || copy.noSubject}
                  </span>
                  <span className="truncate font-mono text-[10.5px] text-[var(--mail-ink-3)]">
                    {draft.from}
                  </span>
                </button>
              );
            })}
          </div>
        )
      ) : loading && items.length === 0 ? (
        <ListSkeleton compact={compact} />
      ) : items.length === 0 && !error ? (
        <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
          <div className="mb-2.5 grid h-10 w-10 place-items-center rounded-2xl bg-[var(--mail-wash)]">
            <Mail className="h-4 w-4 text-[var(--mail-ink-3)]" aria-hidden="true" />
          </div>
          <div className="text-[13px] font-medium text-[var(--mail-ink-2)]">
            {filtersActive ? copy.emptyFiltered : emptyTitle(folder, copy)}
          </div>
          {filtersActive ? (
            <button
              type="button"
              onClick={() => onFilter("all")}
              className="mt-2.5 rounded-full bg-[var(--mail-wash)] px-3 py-1 text-[11.5px] font-medium text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] press-scale cursor-default"
            >
              {copy.clearFilters}
            </button>
          ) : null}
        </div>
      ) : (
        <div
          ref={parentRef}
          aria-label={title}
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              moveSelection(1);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              moveSelection(-1);
            }
          }}
          className="mail-scroll mail-list-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 py-1.5 outline-none"
        >
          <div style={{ height: `${virtualizer.getTotalSize()}px`, width: "100%", position: "relative" }}>
            {virtualItems.map((virtualItem) => {
              const row = rows[virtualItem.index];
              if (!row) return null;

              if (row.kind === "section") {
                return (
                  <div
                    key={row.key}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: `${virtualItem.size}px`,
                      transform: `translateY(${virtualItem.start}px)`
                    }}
                    className="flex items-center px-3 text-[10.5px] font-semibold tracking-wide text-[var(--mail-ink-3)]"
                  >
                    {row.title}
                  </div>
                );
              }

              const nextRow = rows[virtualItem.index + 1];
              const mail = row.row;
              return (
                <MailRowView
                  key={row.key}
                  row={mail}
                  start={virtualItem.start}
                  size={virtualItem.size}
                  compact={compact}
                  isSelected={selectedId === mail.id}
                  isDark={isDark}
                  lang={lang}
                  now={now}
                  showBottomDivider={!row.last && nextRow?.kind === "item" && selectedId !== mail.id}
                  pending={Boolean(mail.mailKey && pendingKeys[mail.mailKey])}
                  onSelect={onSelect}
                  onRun={run}
                  folder={folder}
                  copy={copy}
                />
              );
            })}
          </div>

          {hasMore ? (
            <div className="flex justify-center py-3">
              <button
                type="button"
                disabled={loading}
                onClick={() => onLoadMore?.()}
                className="rounded-full bg-[var(--mail-wash)] px-4 py-1.5 text-[12px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] press-scale cursor-default disabled:opacity-50"
              >
                {loading ? copy.loading : copy.loadMore}
              </button>
            </div>
          ) : null}
        </div>
      )}

      {/* The draft list owns its own scroller; the mailbox list keeps the toolbar visible. */}
    </section>
  );
};

export { MessageList };
export default MessageList;
