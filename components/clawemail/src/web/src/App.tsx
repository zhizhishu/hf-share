// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the full-viewport immersive three-column shell is ported from src/App.tsx:150-345: no top
//     banner, TooltipProvider + sonner Toaster, the 220px rail, the resizable middle column
//     (default 368px, floor 304px), the divider that can never squeeze the reader below 440px,
//     the <964px AnimatePresence single-pane switch with the mobile off-canvas rail, and the
//     MotionConfig reducedMotion="user" wrapper. The drag contract (per-frame DOM width,
//     double-click reset) follows App.tsx:170-221 verbatim.
//   - changes: this file is the single global wiring of the rebuilt shell. It owns the one
//     authoritative `mailStateMap` (GET /api/mail-states, paged to the end **including
//     tombstones**), merges it with the bounded upstream windows of the four row builders
//     (inboxRow / sentRow / cfRow / snapshotRow), drops purged rows first, then applies
//     folder → scope → filter → sort. No second store, no optimistic rollback machine, no
//     browser-side mail index, no upstream DELETE (the old DELETE /api/mails/:id really does
//     erase the remote message, so "delete" is now a state write: location = 'trash').
//   - scope: a MailScope is {sourceKey, address}. The rail's "all sources" row is key "" and
//     sets both scope fields to null. Claw sub-mailbox / alias selection only narrows the
//     query; it never changes the mailbox identity of a key (makeMailKey owns identity).
//   - windows are deliberately *bounded and honest*: claw `/api/mails` + `/api/sent` (paged),
//     iCloud one `alias=""` account window per provider (the engine supports it:
//     src/server/cf-mail.ts:483-495), php/cf only by a definite address, with at most
//     MAX_TEMP_ALIAS_WINDOWS alias windows per refresh instead of fanning out hundreds of
//     aliases (routes/cf-mail.ts:34-35 keeps `alias` optional only for the inbox listing;
//     `GET /api/cf/message` still needs a non-empty alias). Account-window messages without a
//     single reliable recipient fact are kept as account-level rows with an empty alias: they
//     are visible, but they are never counted under an alias, never writable and never open
//     into a body (they fall back to "摘要 only" instead of guessing).
//   - actions: one `onAction(mailKey, intent): Promise<'applied'|'cancelled'|'failed'>` owns the
//     trash confirmation, the first-write snapshot (≤2048 B), the per-key re-entrancy guard and
//     the ACK-driven state replacement. Nothing changes before the server ACK; a failed write
//     re-reads the row/list instead of replaying or inventing an inverse operation.
//   - liveness: the overlay is paged until the server says `more === false` — never capped, so
//     older tombstones cannot fall out of the window and reappear. Until the first complete read
//     lands, window rows are **not** drawn as stateless rows (that would misfile archived mail);
//     a later failed re-read keeps the confirmed map and surfaces a retry. A GET that resolves
//     after an ACK merges instead of replacing, so a slower read never reverts a confirmed row.
//   - inventory: windows only load after the real source inventory (mailboxes + every
//     provider's aliases) has arrived, otherwise the boot window would only ever see Claw.
//   - batches: mark-all-read and empty-trash freeze their key list at click time and send
//     ≤MAX_OPS_PER_BATCH / ≤MAX_PURGE_KEYS_PER_BATCH per batch (caps imported from the shared
//     contract, not re-declared); a first write without a summary is not sent at all, and a
//     partially failed run reports the real confirmed/remaining/skipped counts.
//     Empty trash is offered when the scope's trash set is readable: all sources use the
//     complete overlay, a narrowed scope keeps what it proves belongs to it, and only a key
//     whose attribution is genuinely unreadable blocks the action.
//   - clock: one `now` for snooze expiry, day groups and visible-view restore (visibility/focus
//     re-reads the clock, and refreshes only when the tab was hidden long enough to be stale).
//   - reads / replies: `openMail` is the single read path (list, to-dos and Flow), so
//     `markReadOnOpen` re-applies after a mail is marked unread again — there is no lifetime
//     key set. onSent fires only for a confirmed delivery, `archiveAfterReply` archives the
//     original key once per send, and an archive failure never re-sends the mail.
//   - Flow (逐封处理): a frozen key list handed to E3's `FlowView`, imported statically (the
//     module exists) with the frozen `FlowViewProps` from store/types. No glob bridge, no stub,
//     no second reader and no second list.
//   - component contracts: Sidebar / MessageList / MailTodos / ThreadDetail / ComposeModal /
//     SettingsModal / CommandPalette are wired through a **typed props object** per component
//     (their exported Props types), so the frozen E3 additions and the compatible old props are
//     checked in exactly one place. This file reads and writes only ./W/App.tsx.
//   - kept from the ClawEmail shell: managed sources (claw sub-mailboxes, php / cf / iCloud
//     providers and aliases), per-mailbox communication rules, per-alias + global forwarding,
//     listener snapshot, SSE /api/events, the ⌘K palette, ⌘, settings, C compose, J/K list
//     navigation, Escape focus stack, the stored admin-password gate, the 220/368/440 layout
//     memory, the base-path aware api helpers and the phone off-canvas rail with its back
//     affordance (compose and search stay reachable from the list column in single-pane mode).
// Upstream project: github.com/peng2132/WaftMail — src/App.tsx (Apache-2.0).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Tooltip from "@radix-ui/react-tooltip";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import { PanelLeft, X } from "lucide-react";
import { Toaster, toast } from "sonner";

import {
  createCfAlias,
  createEventSource,
  createMailbox,
  deleteCfAlias,
  deleteMailbox,
  emptyTrash,
  fetchCfGlobalForwarding,
  fetchCfInbox,
  fetchCfMessage,
  fetchMail,
  fetchMailboxes,
  fetchMails,
  fetchSentMail,
  fetchSentMails,
  getAdminPassword,
  getRuntimeMode,
  invalidateTempProviderCache,
  listDrafts,
  listStates,
  mailAttachmentUrl,
  patchStates,
  setRuntimeMode,
  updateCfAliasForwarding,
  updateCfGlobalForwarding,
  updateMailboxCommunicationSettings,
  type CfAlias,
  type CfMessageSummary,
  type MailDetail,
  type Mailbox,
  type SentMailSummary,
  type TempProviderPublic
} from "./api";
import { AiBubble } from "./components/AiBubble";
import { CommandPalette, type CommandPaletteProps } from "./components/CommandPalette";
import { ComposeModal, type ComposeModalProps } from "./components/ComposeModal";
import { FlowView } from "./components/FlowView";
import { ListenersModal } from "./components/ListenersModal";
import { LoginGate } from "./components/LoginGate";
import { MailConfirmation, confirmMailAction, useMailConfirmation } from "./components/MailConfirmation";
import { MailTodos, type MailTodosProps } from "./components/MailTodos";
import { MessageList, type MessageListProps } from "./components/MessageList";
import { ModalDialog } from "./components/ModalDialog";
import { SettingsModal, type SettingsModalProps } from "./components/SettingsModal";
import { Sidebar, type SidebarProps } from "./components/Sidebar";
import { ThreadDetail, type ThreadDetailProps } from "./components/ThreadDetail";
import { useClawConnection } from "./hooks/useClawConnection";
import { useSession } from "./hooks/useSession";
import { useTempSourceStore } from "./hooks/useTempSourceStore";
import { useViewport } from "./hooks/useViewport";
import { usePrefs } from "./i18n";
import { cn } from "./lib/cn";
import { isEditableTarget, isPrimaryModifier, stepIndex } from "./lib/keyboard";
import { EASE_APPLE } from "./lib/motion";
import { buildForwardTarget, buildReplyTarget } from "./lib/reply";
import {
  CLAW_SOURCE_KEY,
  SENT_SOURCE_KEY,
  cfRow,
  cfToMailDetail,
  compareMailRows,
  inboxRow,
  sentRow,
  sentToMailDetail,
  snapshotForRow,
  snapshotRow
} from "./lib/shellMail";
import { MIN_DETAIL_WIDTH, MIN_LIST_WIDTH, useUiStore, type FocusArea } from "./store/uiStore";
import {
  MAX_OPS_PER_BATCH,
  MAX_PAGE_LIMIT,
  MAX_PURGE_KEYS_PER_BATCH,
  MAX_SNAPSHOT_BYTES,
  type DraftSummary,
  type List as PanelList,
  type Mode,
  type Op,
  type State
} from "../../shared/mail-contracts";
import type {
  MailActionResult,
  MailActionIntent,
  MailDetailData,
  MailFilterTab,
  MailFolder,
  MailListRow,
  MailPreferences,
  MailScope,
  MailSourceChild,
  MailSourceRow,
  OnMailAction,
  ReplyTarget,
  SettingsModalTab
} from "./store/types";
// The component contracts are re-exported here by their owners; the App only ever uses these
// frozen shapes, so one drift shows up as one error in the typed props objects below.
import type { FlowViewProps } from "./store/types";

/* ------------------------------------------------------------------ limits */

/** Upstream window page size (same page the old /api/mails list used). */
const LIST_WINDOW = 50;
/**
 * php/cf windows are only fetched for definite addresses; when the scope is "all"/a whole
 * provider we fetch a bounded batch of alias windows instead of hundreds of them.
 * iCloud never uses this budget: one `alias=""` account window per provider.
 */
const MAX_TEMP_ALIAS_WINDOWS = 4;

/* -------------------------------------------------- frozen E3 FlowView props */

// FlowView is delivered (components/FlowView.tsx), so it is imported directly and the frozen
// props come from store/types.ts only: no second declaration, no glob bridge, no stub.

/* --------------------------------------------------------------- local types */

/** One merged row: the view row plus the server state that explains it (if any). */
type RowEntry = {
  row: MailListRow;
  state: State | undefined;
  /** Row reconstructed from a State snapshot (no upstream window row for this key). */
  snapshot: boolean;
};

/** A temp-provider message plus the alias the window was fetched for. */
type TempWindowRow = {
  provider: TempProviderPublic;
  alias: CfAlias;
  item: CfMessageSummary;
};

/** Everything one scoped window load returns; applied only if it is still the newest load. */
type WindowSnapshot = {
  inbox: MailSummaryRow[];
  inboxMore: boolean;
  sent: SentMailSummaryRow[];
  sentErrors: string[];
  temp: TempWindowRow[];
  issues: string[];
  aliasWindows: number;
  aliasTotal: number;
};

type MailSummaryRow = Awaited<ReturnType<typeof fetchMails>>["items"][number];
type SentMailSummaryRow = SentMailSummary;

/** Which half of the source CRUD modal is open. */
type SourceModalKind = { kind: "mailbox" } | { kind: "alias"; providerId?: string };

/** One row of the account-management modal (a claw mailbox or a temp alias). */
type SourceEntry = {
  id: string;
  local: string;
  label: string;
  mailbox: Mailbox | null;
  alias: CfAlias | null;
};

/**
 * Per-entry business editors the shell would otherwise have lost with the old views: mailbox
 * communication rules (old CommunicationRulesDrawer) and temp alias / global forwarding
 * (old CfMailView). Same API calls, inside the existing account modal.
 */
type SourceEditor =
  | { kind: "mailbox-rules"; mailbox: Mailbox }
  | { kind: "alias-forwarding"; providerId: string; alias: CfAlias }
  | { kind: "global-forwarding"; providerId: string; providerName: string };

/* ------------------------------------------------------------------ helpers */

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string") return error;
  return String(error ?? "");
}

/**
 * Address identity for php / cf / iCloud aliases: the domain is case-insensitive, the local part
 * is NOT folded (E1 `makeMailKey` takes the alias verbatim, so folding it would invent an equal
 * address that the server treats as different).
 */
function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = (a ?? "").trim();
  const right = (b ?? "").trim();
  if (!left || !right) return false;
  const at = left.lastIndexOf("@");
  const bt = right.lastIndexOf("@");
  if (at <= 0 || bt <= 0) return left === right;
  return (
    left.slice(0, at) === right.slice(0, bt) &&
    left.slice(at + 1).toLowerCase() === right.slice(bt + 1).toLowerCase()
  );
}

/** Claw sub-mailboxes are canonical lowercased identities, so they compare case-insensitively. */
function sameMailbox(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = (a ?? "").trim().toLowerCase();
  const right = (b ?? "").trim().toLowerCase();
  return Boolean(left) && left === right;
}

function localOf(address: string): string {
  const at = (address ?? "").lastIndexOf("@");
  return at <= 0 ? (address ?? "") : address.slice(0, at);
}

/**
 * The single unambiguous address of a recipient header, or null.
 * `"Name <a@b>"` → `a@b`; `"a@b, c@d"` → null (two facts, no reliable single owner).
 * Used only for iCloud account windows; every other window is fetched per definite address.
 */
function singleAddress(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const found: string[] = [];
  const angle = /<([^<>\s]+@[^<>\s]+)>/g;
  let match: RegExpExecArray | null;
  while ((match = angle.exec(text))) found.push(match[1]);
  if (!found.length) {
    for (const part of text.split(/[,;\s]+/)) {
      if (/^[^@\s]+@[^@\s]+$/.test(part)) found.push(part);
    }
  }
  const unique = [...new Set(found.map((value) => value.trim()).filter(Boolean))];
  return unique.length === 1 ? unique[0] : null;
}

/** Alias-shaped value for rows that carry a recipient address but no managed alias record. */
function virtualAlias(address: string): CfAlias {
  return { address, local: localOf(address), createdAt: null };
}

/** A row's stable view reference: its mailKey when the identity is provable, else its row id. */
function mailRef(row: MailListRow): string {
  return row.mailKey ?? row.id;
}

/** The intent → P1 patch mapping (target values only; the server owns restoreLocation). */
function patchOfIntent(intent: MailActionIntent): Op["patch"] | null {
  switch (intent.type) {
    case "archive":
      return { location: "archive" };
    case "trash":
      return { location: "trash" };
    case "restore":
      return { location: "restore" };
    case "spam":
      return { location: "spam" };
    case "inbox":
      return { location: "inbox" };
    case "star":
      return { starred: intent.value };
    case "read":
      return { isRead: intent.value };
    case "snooze":
      // Passed through verbatim: an invalid/past instant must be rejected by P1, never silently
      // turned into `null` (which would look like a cleared snooze and let Flow advance).
      return { snoozedUntil: intent.until };
    case "todo":
      return { todo: intent.todo };
    default:
      return null;
  }
}

/** Did the server ACK actually reach the requested target for this key? */
function ackMatchesIntent(state: State, intent: MailActionIntent): boolean {
  switch (intent.type) {
    case "archive":
      return state.location === "archive";
    case "trash":
      return state.location === "trash";
    case "spam":
      return state.location === "spam";
    case "inbox":
      return state.location === "inbox";
    case "restore":
      // The server owns the restore target; only "no longer in trash" is asserted here.
      return state.location !== "trash";
    case "star":
      return state.starred === intent.value;
    case "read":
      return state.isRead === intent.value;
    case "snooze":
      return state.snoozedUntil === intent.until;
    case "todo":
      return (
        state.todo.status === intent.todo.status &&
        state.todo.title === intent.todo.title &&
        state.todo.dueAt === intent.todo.dueAt
      );
    default:
      return false;
  }
}

/** The folder a row actually lives in right now, or null when it must not be shown at all. */
function folderOf(entry: RowEntry, now: number): MailFolder | null {
  const state = entry.state;
  // Tombstones first: a purged mail never renders anywhere.
  if (state?.purgedAt != null) return null;
  if (!state) return entry.row.origin === "sent" ? "sent" : "inbox";
  switch (state.location) {
    case "sent":
      return "sent";
    case "archive":
      return "archive";
    case "spam":
      return "spam";
    case "trash":
      return "trash";
    case "inbox":
      // A snooze expires by the clock alone: the "snoozed" view is a derived view, not a folder.
      return state.snoozedUntil != null && state.snoozedUntil > now ? "snoozed" : "inbox";
    default:
      return "inbox";
  }
}

/** Does this entry belong to the requested navigation folder (starred/todos are views)? */
function inView(entry: RowEntry, folder: MailFolder, now: number): boolean {
  const base = folderOf(entry, now);
  if (base === null) return false;
  switch (folder) {
    case "inbox":
      return base === "inbox";
    case "starred":
      return Boolean(entry.state?.starred) && base !== "trash";
    case "snoozed":
      return base === "snoozed";
    case "todos":
      return Boolean(entry.state) && entry.state!.todo.status !== "none" && base !== "trash";
    case "sent":
      return base === "sent";
    case "archive":
      return base === "archive";
    case "spam":
      return base === "spam";
    case "trash":
      return base === "trash";
    case "drafts":
      // Drafts are server summaries (DraftSummary), never mail rows.
      return false;
    default:
      return false;
  }
}

/**
 * Attribution context for the merged Sent window.
 * `/api/sent` (src/server/routes/sent.ts:50-94) merges Claw SDK boxes with PHP boxes, so a sent
 * row is attributed by its **real mailbox**, never by one synthetic "sent" source.
 */
type ScopeContext = {
  /** Every configured Claw sub-mailbox address (verbatim; canonical lowercased compare). */
  clawMailboxes: Set<string>;
  /** providerId → its configured alias addresses (verbatim; local part is not folded). */
  providerAliases: Record<string, string[]>;
};

/**
 * The source key an address is *proven* to belong to, or null when it cannot be proven.
 * - Claw identity comes only from a configured Claw sub-mailbox (exact, canonical compare); a
 *   matching workspace domain alone is NOT a Claw SDK identity and is never invented.
 * - A provider alias must match inside exactly one provider. The same address configured both as
 *   a Claw mailbox and a PHP alias (or in two providers) is ambiguous → null, read-only.
 * - php / cf / iCloud alias addresses keep their local part verbatim (`sameAddress`).
 */
function sentSourceKey(
  mailbox: string,
  context: ScopeContext
): { sourceKey: string; clawIdentity: boolean } | null {
  const address = (mailbox ?? "").trim();
  if (!address) return null;
  const claims: Array<{ sourceKey: string; clawIdentity: boolean }> = [];
  for (const clawMailbox of context.clawMailboxes) {
    if (sameMailbox(clawMailbox, address)) claims.push({ sourceKey: CLAW_SOURCE_KEY, clawIdentity: true });
  }
  for (const [providerId, aliases] of Object.entries(context.providerAliases)) {
    if (aliases.some((alias) => sameAddress(alias, address))) {
      claims.push({ sourceKey: providerId, clawIdentity: false });
    }
  }
  if (!claims.length) return null;
  // More than one distinct owner means the address cannot be attributed without guessing.
  if (new Set(claims.map((claim) => claim.sourceKey)).size > 1) return null;
  return claims[0];
}

/** The mailbox of a row matches the scope address under that source's identity rules. */
function scopeAddressMatches(
  mailbox: string,
  scope: MailScope,
  context: ScopeContext
): boolean {
  if (!scope.address) return true;
  const owner = sentSourceKey(mailbox, context);
  // An address proven to be a Claw identity uses the canonical (lowercased) comparison; every
  // other address keeps its local part verbatim. Unproven owners never match a narrowed scope.
  if (owner) return owner.clawIdentity ? sameMailbox(mailbox, scope.address) : sameAddress(mailbox, scope.address);
  if (scope.sourceKey === CLAW_SOURCE_KEY || !scope.sourceKey) return sameMailbox(mailbox, scope.address);
  return sameAddress(mailbox, scope.address);
}

/**
 * Scope filter.
 * - `mailbox` is the owning address of the row as established by the window it came from (or by
 *   the snapshot written from that window). Rows whose owning address could not be proved
 *   (iCloud account window without a single recipient fact) carry `mailbox === ""` and are
 *   therefore excluded from every alias scope instead of being attributed by guesswork.
 * - Sent rows carry the real source key their mailbox proved; unattributed sent rows
 *   (`SENT_SOURCE_KEY`) only exist in the all-sources view and are read-only there.
 */
function inScope(entry: RowEntry, scope: MailScope, context: ScopeContext): boolean {
  const row = entry.row;
  const allSources = !scope.sourceKey && !scope.address;
  if (allSources) return true;

  if (row.sourceKey === SENT_SOURCE_KEY) {
    // Sent is a view bucket, not a source: only the all-sources view shows unattributed sent mail.
    return false;
  }

  if (scope.sourceKey && row.sourceKey !== scope.sourceKey) return false;
  if (!scope.address) return true;
  return scopeAddressMatches(row.mailbox, scope, context);
}

/** Server state is the authority for read/unread; the row's own flag is only a fallback. */
function isUnreadEntry(entry: RowEntry): boolean {
  return entry.state ? !entry.state.isRead : entry.row.unread;
}

/** The three filter pills as one predicate (also used after an ACK to decide "left the view"). */
function matchesFilter(entry: RowEntry, tab: MailFilterTab): boolean {
  if (tab === "unread") return isUnreadEntry(entry);
  if (tab === "attachments") return Boolean(entry.row.hasAttachments);
  return true;
}

/** Summary-only reader payload for a key we can describe but cannot fetch ("仅留摘要"). */
function toSummaryDetail(entry: RowEntry): MailDetailData {
  const snap = entry.state?.snapshot ?? null;
  const receivedMs = snap?.receivedAt ?? entry.row.receivedAtMs;
  const iso =
    typeof receivedMs === "number" && Number.isFinite(receivedMs)
      ? new Date(receivedMs).toISOString()
      : null;
  const sender = snap?.sender ?? entry.row.senderName ?? entry.row.senderEmail ?? "";
  const recipient = snap?.mailbox ?? entry.row.mailbox ?? "";
  return {
    id: 0,
    provider_mail_id: "",
    mailbox_email: recipient,
    source: sender,
    address: recipient,
    subject: snap?.subject ?? entry.row.subject,
    text: null,
    html: null,
    has_attachments: 0,
    received_at: iso,
    created_at: iso ?? "",
    parsed: { from: sender ? [sender] : [], to: recipient ? [recipient] : [] },
    attachments: [],
    // The frozen MailDetailData marker: the reader says "仅留摘要" instead of inventing a body.
    summaryOnly: true
  };
}

const FOLDER_LABEL: Record<MailFolder, { zh: string; en: string }> = {
  inbox: { zh: "收件箱", en: "Inbox" },
  starred: { zh: "星标邮件", en: "Starred" },
  snoozed: { zh: "稍后处理", en: "Snoozed" },
  todos: { zh: "待办事项", en: "To-dos" },
  sent: { zh: "已发送", en: "Sent" },
  drafts: { zh: "草稿箱", en: "Drafts" },
  archive: { zh: "归档邮件", en: "Archive" },
  spam: { zh: "垃圾邮件", en: "Spam" },
  trash: { zh: "废纸篓", en: "Trash" }
};

function normalizeCommLevel(value: number | null | undefined): 0 | 1 | 2 {
  return value === 0 || value === 1 || value === 2 ? value : 1;
}

/** The five settings sections the modal actually ships (mirrors its exported union). */
const SETTINGS_TABS: readonly SettingsModalTab[] = ["general", "sources", "egress", "ai", "security"];

function isSettingsTab(value: unknown): value is SettingsModalTab {
  return typeof value === "string" && (SETTINGS_TABS as readonly string[]).includes(value);
}

function normalizeRange(value: number | null | undefined, fallback: 0 | 1): 0 | 1 {
  return value === 0 || value === 1 ? value : fallback;
}

/** Old CfMailView parsed the same way; the server caps forwarding targets at five. */
function parseForwardTargets(raw: string): string[] {
  return raw
    .split(/[,;\s，；]+/)
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 5);
}

/* --------------------------------------------------------------------- App */

export function App() {
  const { t, lang, setLang, theme, setTheme, toggleTheme } = usePrefs();
  const viewport = useViewport();
  const session = useSession();

  // ---------- foundation store: layout, navigation, modals, focus stack, selection ----------
  const listWidth = useUiStore((state) => state.listWidth);
  const setListWidth = useUiStore((state) => state.setListWidth);
  const resetListWidth = useUiStore((state) => state.resetListWidth);
  const draggingDivider = useUiStore((state) => state.draggingDivider);
  const setDraggingDivider = useUiStore((state) => state.setDraggingDivider);
  const animatingReset = useUiStore((state) => state.animatingReset);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useUiStore((state) => state.setSidebarCollapsed);
  const settingsOpen = useUiStore((state) => state.settingsOpen);
  const setSettingsOpen = useUiStore((state) => state.setSettingsOpen);
  const commandOpen = useUiStore((state) => state.commandOpen);
  const setCommandOpen = useUiStore((state) => state.setCommandOpen);
  const composeOpen = useUiStore((state) => state.composeOpen);
  const setComposeOpen = useUiStore((state) => state.setComposeOpen);
  const listenersOpen = useUiStore((state) => state.listenersOpen);
  const setListenersOpen = useUiStore((state) => state.setListenersOpen);
  const addAccountOpen = useUiStore((state) => state.addAccountOpen);
  const setAddAccountOpen = useUiStore((state) => state.setAddAccountOpen);
  const focusStack = useUiStore((state) => state.focusStack);
  const selectedMailId = useUiStore((state) => state.selectedMailId);
  const selectMail = useUiStore((state) => state.selectMail);
  const setViewportWidth = useUiStore((state) => state.setViewportWidth);

  // The shell's single navigation truth (folder / scope / viewMode / filter / preferences).
  const folder = useUiStore((state) => state.folder);
  const setFolder = useUiStore((state) => state.setFolder);
  const scope = useUiStore((state) => state.scope);
  const setScope = useUiStore((state) => state.setScope);
  const viewMode = useUiStore((state) => state.viewMode);
  const setViewMode = useUiStore((state) => state.setViewMode);
  const filter = useUiStore((state) => state.filter);
  const setFilter = useUiStore((state) => state.setFilter);
  const preferences = useUiStore((state) => state.preferences);
  const setPreference = useUiStore((state) => state.setPreference);

  // ---------- auth ----------
  const [gatePassed, setGatePassed] = useState(false);
  const enabled = Boolean(session.password) || gatePassed;
  const activeFocus: FocusArea = focusStack[focusStack.length - 1] ?? "list";

  const reportError = useCallback((error: unknown) => {
    toast.error(errorMessage(error));
  }, []);
  const reportStatus = useCallback((message: string) => {
    if (message) toast.success(message);
  }, []);
  const L = useCallback((zh: string, en: string) => (lang === "zh" ? zh : en), [lang]);

  // ---------- managed sources (providers / aliases; the clipped mailbox list lives below) ----------
  const temp = useTempSourceStore({
    enabled,
    onStatus: (message) => {
      if (message) toast.success(message);
    }
  });

  // ---------- managed sources (mailboxes; providers/aliases come from useTempSourceStore) ----------
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const reloadMailboxes = useCallback(async (): Promise<Mailbox[]> => {
    const items = await fetchMailboxes();
    setMailboxes(items);
    return items;
  }, []);
  const activeMailboxes = useMemo(
    () => mailboxes.filter((mailbox) => mailbox.status !== "deleted"),
    [mailboxes]
  );

  // ---------- one authoritative state overlay (GET /api/mail-states, tombstones included) ----------
  const [stateMap, setStateMap] = useState<Record<string, State>>({});
  /** A complete overlay read has succeeded: only then may a window row be treated as stateless. */
  const [overlayReady, setOverlayReady] = useState(false);
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const [persistence, setPersistence] = useState<Mode | null>(null);
  const overlayTicket = useRef(0);
  /** Monotonic revision + the revision each key was last ACKed at. */
  const stateRevision = useRef(0);
  const ackedKeys = useRef<Map<string, number>>(new Map());

  const loadOverlay = useCallback(async (): Promise<void> => {
    const ticket = ++overlayTicket.current;
    const revisionAtStart = stateRevision.current;
    try {
      const next: Record<string, State> = {};
      let offset = 0;
      let complete = false;
      let mode: Mode | null = null;
      // Page to the very end. Capping the page count would leave older tombstones behind and let
      // purged mail reappear, so the loop only ends when the server says `more === false`.
      for (;;) {
        const data: PanelList<State> = await listStates({ limit: MAX_PAGE_LIMIT, offset });
        if (!mode) mode = data.persistence;
        for (const state of data.items) next[state.mailKey] = state;
        offset += data.items.length;
        if (!data.more) {
          complete = true;
          break;
        }
        if (data.items.length === 0) break; // 异常空页但 more=true：不当作读完
      }
      if (overlayTicket.current !== ticket) return;
      setStateMap((current) => {
        // A GET that started before an ACK must not revert that key: keep the ACKed value for
        // exactly the keys confirmed while this read was in flight, adopt the rest of the read.
        const merged: Record<string, State> = { ...next };
        for (const [key, revision] of ackedKeys.current) {
          if (revision > revisionAtStart && current[key]) merged[key] = current[key];
        }
        return merged;
      });
      if (complete) {
        setOverlayReady(true);
        setOverlayError(null);
      } else {
        setOverlayError(L("状态未读完，请重试", "State list incomplete — please retry"));
      }
      if (mode) setPersistence(mode);
    } catch (error) {
      if (overlayTicket.current === ticket) {
        // A failed re-read is NOT "no state": keep the confirmed map, surface a retry.
        setOverlayError(errorMessage(error));
      }
      throw error;
    }
  }, [L]);

  /** ACK-driven merge: only server-returned rows replace what we hold. */
  const mergeStates = useCallback((items: State[]) => {
    if (!items.length) return;
    stateRevision.current += 1;
    const revision = stateRevision.current;
    for (const state of items) ackedKeys.current.set(state.mailKey, revision);
    setStateMap((current) => {
      const next = { ...current };
      for (const state of items) next[state.mailKey] = state;
      return next;
    });
  }, []);

  // ---------- bounded upstream windows ----------
  const [inboxItems, setInboxItems] = useState<MailSummaryRow[]>([]);
  const [inboxMore, setInboxMore] = useState(false);
  const [sentItems, setSentItems] = useState<SentMailSummaryRow[]>([]);
  const [sentErrors, setSentErrors] = useState<string[]>([]);
  const [tempRows, setTempRows] = useState<TempWindowRow[]>([]);
  const [aliasCoverage, setAliasCoverage] = useState<{ loaded: number; total: number }>({
    loaded: 0,
    total: 0
  });
  const [windowsLoading, setWindowsLoading] = useState(false);
  const [inboxLoadingMore, setInboxLoadingMore] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const windowTicket = useRef(0);
  /** Last scope whose window was actually loaded (avoids a duplicate boot request). */
  const loadedScopeRef = useRef<string | null>(null);

  const fetchWindows = useCallback(
    async (scopeIn: MailScope, sync: boolean): Promise<WindowSnapshot> => {
      const issues: string[] = [];
      let inbox: MailSummaryRow[] = [];
      let sent: SentMailSummaryRow[] = [];
      let sentIssues: string[] = [];
      let aliasWindows = 0;

      // 1) claw inbox + the merged sent window. `/api/sent` serves Claw SDK *and* PHP boxes
      //    (src/server/routes/sent.ts:50-94), so a PHP scope must read it too; CF/iCloud never get
      //    a sent window (no such upstream capability). `sync` keeps the old manual-refresh
      //    behaviour: an explicit refresh pulls new Claw mail, navigation just reads.
      const clawInScope = !scopeIn.sourceKey || scopeIn.sourceKey === CLAW_SOURCE_KEY;
      const scopeProvider =
        scopeIn.sourceKey && scopeIn.sourceKey !== CLAW_SOURCE_KEY
          ? temp.providers.find((provider) => provider.id === scopeIn.sourceKey) ?? null
          : null;
      const sentInScope = clawInScope || scopeProvider?.type === "php";
      const [inboxResult, sentResult] = await Promise.allSettled([
        clawInScope
          ? fetchMails(scopeIn.address ?? undefined, LIST_WINDOW, 0, sync)
          : Promise.resolve(null),
        sentInScope
          ? fetchSentMails(scopeIn.address ?? undefined, LIST_WINDOW)
          : Promise.resolve(null)
      ]);
      if (inboxResult.status === "fulfilled") {
        if (inboxResult.value) inbox = inboxResult.value.items;
      } else {
        issues.push(errorMessage(inboxResult.reason));
      }
      if (sentResult.status === "fulfilled") {
        if (sentResult.value) {
          sent = sentResult.value.items;
          sentIssues = (sentResult.value.errors ?? []).map(
            (item) => `${item.mailbox}: ${item.error}`
          );
        }
      } else {
        issues.push(errorMessage(sentResult.reason));
      }

      // 2) temp providers. iCloud: exactly one account window per provider when no definite alias
      //    is selected (engine supports alias=""); a selected alias narrows by recipient.
      //    php/cf: only definite addresses. The alias budget is a *request* budget applied after
      //    the full denominator is known, so partial coverage is never misreported.
      const providers = temp.providers.filter(
        (provider) => !scopeIn.sourceKey || provider.id === scopeIn.sourceKey
      );
      const planned: Array<{ provider: TempProviderPublic; alias: CfAlias | null }> = [];
      let aliasTotal = 0;
      for (const provider of providers) {
        const aliases = temp.aliasesByProvider[provider.id] ?? [];
        if (provider.type === "icloud") {
          if (scopeIn.address) {
            const alias =
              aliases.find((candidate) => sameAddress(candidate.address, scopeIn.address)) ??
              virtualAlias(scopeIn.address);
            planned.push({ provider, alias });
          } else {
            planned.push({ provider, alias: null });
          }
          continue;
        }
        const pool = scopeIn.address
          ? aliases.filter((candidate) => sameAddress(candidate.address, scopeIn.address))
          : aliases;
        aliasTotal += pool.length;
        for (const alias of pool) planned.push({ provider, alias });
      }
      // iCloud account windows are one request each and do not consume the php/cf alias budget.
      const icloudPlans = planned.filter((item) => item.provider.type === "icloud");
      const aliasPlans = planned
        .filter((item) => item.provider.type !== "icloud")
        .slice(0, MAX_TEMP_ALIAS_WINDOWS);
      const plan = [...icloudPlans, ...aliasPlans];

      const results = await Promise.all(
        plan.map(async (item) => {
          try {
            const items = await fetchCfInbox(item.alias ? item.alias.local : "", item.provider.id);
            return { plan: item, items, ok: true };
          } catch (error) {
            issues.push(`${item.provider.name}: ${errorMessage(error)}`);
            return { plan: item, items: [] as CfMessageSummary[], ok: false };
          }
        })
      );

      const tempWindowRows: TempWindowRow[] = [];
      for (const { plan: item, items, ok } of results) {
        // Only a window that really answered counts towards coverage.
        if (ok && item.provider.type !== "icloud" && item.alias) aliasWindows += 1;
        if (item.provider.type === "icloud" && item.alias === null) {
          // Account window: attribute a message to an alias only with one unambiguous recipient
          // fact; otherwise keep an account-level row (mailbox "" → never counted under an alias).
          const aliases = temp.aliasesByProvider[item.provider.id] ?? [];
          for (const message of items) {
            const address = singleAddress(message.to);
            const alias = address
              ? aliases.find((candidate) => sameAddress(candidate.address, address)) ??
                virtualAlias(address)
              : virtualAlias("");
            tempWindowRows.push({ provider: item.provider, alias, item: message });
          }
          continue;
        }
        if (!item.alias) continue;
        for (const message of items) {
          tempWindowRows.push({ provider: item.provider, alias: item.alias, item: message });
        }
      }

      return {
        inbox,
        inboxMore: inbox.length >= LIST_WINDOW,
        sent,
        sentErrors: sentIssues,
        temp: tempWindowRows,
        issues,
        aliasWindows,
        aliasTotal
      };
    },
    [temp.providers, temp.aliasesByProvider]
  );

  const reloadWindows = useCallback(
    async (scopeIn: MailScope, sync = false) => {
      const ticket = ++windowTicket.current;
      loadedScopeRef.current = `${scopeIn.sourceKey ?? ""}|${scopeIn.address ?? ""}`;
      setWindowsLoading(true);
      try {
        const snapshot = await fetchWindows(scopeIn, sync);
        if (windowTicket.current !== ticket) return; // a newer scope already won
        setInboxItems(snapshot.inbox);
        setInboxMore(snapshot.inboxMore);
        setSentItems(snapshot.sent);
        setSentErrors(snapshot.sentErrors);
        setTempRows(snapshot.temp);
        setAliasCoverage({ loaded: snapshot.aliasWindows, total: snapshot.aliasTotal });
        setWindowError(snapshot.issues.length ? snapshot.issues.join(" · ") : null);
      } catch (error) {
        if (windowTicket.current === ticket) setWindowError(errorMessage(error));
      } finally {
        if (windowTicket.current === ticket) setWindowsLoading(false);
      }
    },
    [fetchWindows]
  );

  /** Continue the same claw inbox query; de-duplicated by local id (never by page order). */
  const loadMoreInbox = useCallback(async () => {
    if (!inboxMore || inboxLoadingMore) return;
    const ticket = windowTicket.current;
    const offset = inboxItems.length;
    setInboxLoadingMore(true);
    try {
      const data = await fetchMails(scope.address ?? undefined, LIST_WINDOW, offset, false);
      if (windowTicket.current !== ticket) return;
      setInboxItems((current) => {
        const seen = new Set(current.map((item) => item.id));
        return [...current, ...data.items.filter((item) => !seen.has(item.id))];
      });
      setInboxMore(data.items.length >= LIST_WINDOW);
    } catch (error) {
      reportError(error);
    } finally {
      setInboxLoadingMore(false);
    }
  }, [inboxMore, inboxLoadingMore, inboxItems.length, scope.address, reportError]);

  // ---------- drafts (server summaries; scope attribution is local by sourceId/from) ----------
  const [draftItems, setDraftItems] = useState<DraftSummary[]>([]);
  const [draftsMore, setDraftsMore] = useState(false);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [draftsLoading, setDraftsLoading] = useState(false);

  const loadDraftSummaries = useCallback(async () => {
    setDraftsLoading(true);
    try {
      const items: DraftSummary[] = [];
      let offset = 0;
      let more = false;
      // Page to the end too: a truncated draft list would hide drafts and lie about the count.
      for (;;) {
        const data: PanelList<DraftSummary> = await listDrafts({ limit: MAX_PAGE_LIMIT, offset });
        items.push(...data.items);
        offset += data.items.length;
        more = data.more;
        if (!data.more || data.items.length === 0) break;
      }
      setDraftItems(items);
      setDraftsMore(more);
      setDraftsError(null);
    } catch (error) {
      setDraftsError(errorMessage(error));
    } finally {
      setDraftsLoading(false);
    }
  }, []);

  // ---------- claws: auth + listeners (unchanged endpoints) ----------
  const claw = useClawConnection({
    enabled,
    onError: reportError,
    onStatus: reportStatus,
    onMailboxesStale: () => reloadMailboxes()
  });

  // ---------- detail pane ----------
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [activeDetail, setActiveDetail] = useState<MailDetailData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailTicket = useRef(0);

  // ---------- compose ----------
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [composeDraftId, setComposeDraftId] = useState<string | null>(null);
  const [composeReplyToKey, setComposeReplyToKey] = useState<string | null>(null);
  /** Body seed handed over by the reader's AI reply suggestion (never merged into a quote). */
  const [composeSeed, setComposeSeed] = useState<string>("");

  // ---------- flow (逐封处理) ----------
  const [flowKeys, setFlowKeys] = useState<string[]>([]);

  // ---------- one clock for snooze expiry, day groups and view restore ----------
  const [now, setNow] = useState(() => Date.now());

  /** The real source inventory (mailboxes + provider aliases) has arrived at least once. */
  const [sourcesReady, setSourcesReady] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);

  // ---------- shell chrome ----------
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsModalTab>("general");

  // =========================================================================
  // merge: windows + overlay snapshots → dedupe → purge → folder/scope/filter/sort
  // =========================================================================

  const emptySubject = t("inbox.subject.empty");

  /** Provider type by source key (alias attribution rules for iCloud). */
  const providerById = useMemo(() => {
    const map: Record<string, TempProviderPublic> = {};
    for (const provider of temp.providers) map[provider.id] = provider;
    return map;
  }, [temp.providers]);

  /** Human label of the current scope (header crumb, confirm sheets). */
  const scopeLabel = useMemo(() => {
    if (!scope.sourceKey && !scope.address) return L("全部邮箱", "All mailboxes");
    if (!scope.sourceKey || scope.sourceKey === "claw") {
      return scope.address ?? L("Claw", "Claw");
    }
    const provider = providerById[scope.sourceKey];
    return scope.address || provider?.name || scope.sourceKey;
  }, [scope, providerById, L]);

  /** Identity facts used to attribute the merged Sent window and the draft list to a source. */
  const scopeContext = useMemo<ScopeContext>(() => {
    const clawMailboxes = new Set(
      activeMailboxes
        .map((mailbox) => (mailbox.email ?? "").trim())
        .filter(Boolean)
    );
    const providerAliases: Record<string, string[]> = {};
    for (const provider of temp.providers) {
      providerAliases[provider.id] = (temp.aliasesByProvider[provider.id] ?? [])
        .map((alias) => (alias.address ?? "").trim())
        .filter(Boolean);
    }
    return { clawMailboxes, providerAliases };
  }, [activeMailboxes, temp.providers, temp.aliasesByProvider]);

  /**
   * Every row we know about.
   * While the first complete overlay read is missing we render nothing: drawing a window row as
   * "stateless" could show an archived/trashed mail in the inbox or snapshot the wrong origin.
   */
  const entries = useMemo<RowEntry[]>(() => {
    if (!overlayReady) return [];
    const list: RowEntry[] = [];
    const seen = new Set<string>();
    const push = (row: MailListRow, snapshot: boolean) => {
      const ref = mailRef(row);
      const state = row.mailKey ? stateMap[row.mailKey] : undefined;
      if (state?.purgedAt != null) return; // tombstones first: never render, never count
      if (seen.has(ref)) return;
      seen.add(ref);
      list.push({ row, state, snapshot });
    };

    const anyAddress = scope.address;
    for (const item of inboxItems) {
      push(
        inboxRow(item, {
          emptySubject,
          tag: !anyAddress && item.mailbox_email ? localOf(item.mailbox_email) : undefined
        }),
        false
      );
    }
    for (const item of sentItems) {
      // Sent is attributed by its real mailbox (Claw SDK identity / a configured alias).
      const owner = sentSourceKey(item.mailbox_email, scopeContext);
      push(
        sentRow(item, {
          emptySubject,
          unified: !anyAddress,
          sourceKey: owner?.sourceKey ?? SENT_SOURCE_KEY,
          clawIdentity: owner?.clawIdentity ?? false
        }),
        false
      );
    }
    for (const { provider, alias, item } of tempRows) {
      push(
        cfRow(item, {
          emptySubject,
          provider,
          alias,
          tag: !anyAddress ? provider.name : undefined
        }),
        false
      );
    }
    for (const state of Object.values(stateMap)) {
      const row = snapshotRow(state);
      if (row) push(row, true);
    }
    return list;
  }, [overlayReady, inboxItems, sentItems, tempRows, stateMap, emptySubject, scope.address, scopeContext]);

  const entryByRef = useMemo(() => {
    const map: Record<string, RowEntry> = {};
    for (const entry of entries) map[entry.row.id] = entry;
    for (const entry of entries) map[mailRef(entry.row)] = entry;
    return map;
  }, [entries]);

  /** Current scope only — the one set every view, count and badge derives from. */
  const scopedEntries = useMemo(
    () => entries.filter((entry) => inScope(entry, scope, scopeContext)),
    [entries, scope, scopeContext]
  );
  // Read by `onAction` after an ACK without making it depend on every inventory change.
  const scopeContextRef = useRef(scopeContext);
  scopeContextRef.current = scopeContext;

  const rowById = useCallback(
    (ref: string | null | undefined): RowEntry | null => {
      if (!ref) return null;
      return entryByRef[ref] ?? null;
    },
    [entryByRef]
  );

  const filterEntries = useCallback(
    (list: RowEntry[], tab: MailFilterTab): RowEntry[] => list.filter((entry) => matchesFilter(entry, tab)),
    []
  );

  const sortEntries = useCallback(
    (list: RowEntry[]): RowEntry[] => [...list].sort((a, b) => compareMailRows(a.row, b.row)),
    []
  );

  /** Rows of the current navigation folder (before the three filter pills). */
  const folderEntries = useMemo(
    () => sortEntries(scopedEntries.filter((entry) => inView(entry, folder, now))),
    [scopedEntries, folder, now, sortEntries]
  );

  const visibleEntries = useMemo(
    () => sortEntries(filterEntries(folderEntries, filter)),
    [folderEntries, filter, filterEntries, sortEntries]
  );

  /** MessageList shows the server read flag; MailListRow carries it as `unread`. */
  const visibleRows = useMemo<MailListRow[]>(
    () =>
      visibleEntries.map((entry) =>
        entry.state ? { ...entry.row, unread: !entry.state.isRead } : entry.row
      ),
    [visibleEntries]
  );

  /** Unfiltered, sorted inbox candidates for the OTP card (never the Sent box, never filtered). */
  const inboxCandidates = useMemo(
    () =>
      sortEntries(scopedEntries.filter((entry) => inView(entry, "inbox", now))).map((entry) =>
        entry.state ? { ...entry.row, unread: !entry.state.isRead } : entry.row
      ),
    [scopedEntries, now, sortEntries]
  );

  const visibleRowsRef = useRef<MailListRow[]>(visibleRows);
  visibleRowsRef.current = visibleRows;

  const selectedEntry = rowById(selectedMailId);

  // =========================================================================
  // detail resolution (local id for claw, alias+uid for temp, snapshot otherwise)
  // =========================================================================

  const resolveDetail = useCallback(
    async (entry: RowEntry): Promise<MailDetailData> => {
      const locator = entry.row.locator;
      if (!locator) return toSummaryDetail(entry);
      if (locator.kind === "claw") {
        // Claw detail needs the LOCAL mirrored id, never the SDK string.
        return fetchMail(locator.id);
      }
      if (locator.kind === "sent") {
        return sentToMailDetail(await fetchSentMail(locator.mailbox, locator.id));
      }
      if (!locator.alias) return toSummaryDetail(entry);
      // `locator.alias` is the alias we *requested* (PHP/CF take the local part), while the detail
      // must carry the full owning address, otherwise the default From becomes the local part.
      const detail = await fetchCfMessage(locator.alias, locator.uid, locator.providerId);
      return cfToMailDetail(detail, entry.row.mailbox);
    },
    []
  );

  // =========================================================================
  // actions: one entry point, confirmation, snapshot, re-entrancy, ACK only
  // =========================================================================

  const pendingKeys = useRef<Set<string>>(new Set());
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  // Held in refs so `onAction` never captures a stale reader-opening closure.
  const openEntryRef = useRef<(ref: string) => void>(() => {});
  const closeDetailRef = useRef<() => void>(() => {});

  const onAction: OnMailAction = useCallback(
    async (mailKey: string, intent: MailActionIntent): Promise<MailActionResult> => {
      const entry = rowById(mailKey);
      const row = entry?.row;
      if (!mailKey || !row || !row.mailKey) {
        toast.error(
          L(
            "这封邮件没有稳定键，状态不能保存（可阅读，但不会写入或进入逐封处理）",
            "No stable key for this mail: readable, but state cannot be saved and it stays out of Flow"
          )
        );
        return "failed";
      }
      // Same key in flight → do not double-submit; nothing moved, so "cancelled" is honest.
      if (pendingKeys.current.has(mailKey)) return "cancelled";

      const patch = patchOfIntent(intent);
      if (!patch) return "failed";

      // The view/scope the user acted in: after the ACK we only touch the neighbour selection
      // when the user is still looking at that same view (no stale view/scope hand-off).
      const contextAtStart = useUiStore.getState();

      // Lock from before the trash confirmation: a second click during the dialog must not queue
      // a second write. Cancel/failure release it in `finally`.
      pendingKeys.current.add(mailKey);
      try {
        if (intent.type === "trash" && preferences.confirmBeforeTrash) {
          const accepted = await confirmMailAction({
            title: FOLDER_LABEL.trash[lang],
            reason: L(
              "移到废纸篓？（不删除上游原信）",
              "Move to trash? (the upstream mail is not deleted)"
            ),
            rows: [
              { label: t("inbox.detail.from"), value: row.senderName || row.senderEmail },
              { label: t("compose.field.subject"), value: row.subject },
              {
                label: t("inbox.detail.at"),
                value: row.receivedAtMs == null ? "" : new Date(row.receivedAtMs).toLocaleString()
              }
            ],
            cancel: t("compose.action.cancel"),
            accept: FOLDER_LABEL.trash[lang]
          });
          if (!accepted) return "cancelled";
        }

        const op: Op = { mailKey, patch };
        if (!stateMap[mailKey]) {
          // First write carries the summary (≤2 KiB). Without it we do not write at all: the
          // server would otherwise create the row with a guessed origin.
          let snapshot;
          try {
            snapshot = snapshotForRow(row);
          } catch (error) {
            toast.error(
              `${errorMessage(error)} · ${L("摘要无法生成，状态未保存", "Snapshot unavailable; nothing was saved")}`
            );
            return "failed";
          }
          const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length;
          if (bytes > MAX_SNAPSHOT_BYTES) {
            toast.error(L("邮件摘要超过 2 KiB，状态未保存", "Snapshot exceeds 2 KiB; nothing was saved"));
            return "failed";
          }
          op.snapshot = snapshot;
        }

        const data: { items: State[]; persistence: Mode } = await patchStates([op]);
        mergeStates(data.items);
        if (data.persistence) setPersistence(data.persistence);

        // Only an ACK that carries this key with the requested target counts as applied.
        const acknowledged = data.items.find((item) => item.mailKey === mailKey);
        if (!acknowledged || !ackMatchesIntent(acknowledged, intent)) {
          toast.error(
            L("服务端未确认这次改动，已重新读取", "The server did not confirm this change; reloading")
          );
          void refreshRef.current();
          return "failed";
        }

        // Only move the selection when the ACKed state really left the view the user is in now
        // (folder + scope + filter pills). Starring inside Starred, marking read outside the
        // unread pill, a restore that lands back in this folder, or a snooze into the snoozed
        // view must not jump anywhere. Flow owns its own cursor, so it is never moved here.
        const live = useUiStore.getState();
        const sameView =
          live.folder === contextAtStart.folder &&
          (live.scope.sourceKey ?? "") === (contextAtStart.scope.sourceKey ?? "") &&
          (live.scope.address ?? "") === (contextAtStart.scope.address ?? "");
        if (sameView && live.viewMode !== "flow" && live.selectedMailId === row.id) {
          const postAck: RowEntry = {
            row,
            state: acknowledged,
            snapshot: entry?.snapshot ?? false
          };
          const stillInView =
            inScope(postAck, live.scope, scopeContextRef.current) &&
            inView(postAck, live.folder, Date.now()) &&
            matchesFilter(postAck, live.filter);
          if (!stillInView) {
            const neighbour = neighbourOf(mailKey);
            if (neighbour) openEntryRef.current(neighbour);
            else closeDetailRef.current();
          }
        }
        return "applied";
      } catch (error) {
        toast.error(
          `${errorMessage(error)} · ${L("动作未保存，正在重读", "Not saved; reloading the truth")}`
        );
        try {
          await refreshRef.current();
        } catch {
          toast.error(L("状态未确认，请重试", "State unconfirmed — please retry"));
        }
        return "failed";
      } finally {
        pendingKeys.current.delete(mailKey);
      }
    },
    // openEntry / closeDetail / neighbourOf are declared below; the first two are read through
    // refs so a stale render can never re-open or close the wrong mail.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rowById, stateMap, preferences.confirmBeforeTrash, lang, L, t, mergeStates]
  );

  const onActionRef = useRef<OnMailAction>(onAction);
  onActionRef.current = onAction;

  /** Adjacent valid row of the current view (used when an action removes the open mail). */
  const neighbourOf = useCallback((key: string): string | null => {
    const rows = visibleRowsRef.current;
    const index = rows.findIndex((row) => (row.mailKey ?? row.id) === key);
    if (index < 0) return null;
    const next = rows[index + 1] ?? rows[index - 1] ?? null;
    return next ? next.id : null;
  }, []);

  /**
   * The single read path: list, to-dos and Flow all come through here.
   * `markReadOnOpen` applies per open (not per lifetime key set): re-marking a mail unread and
   * opening it again must mark it read again.
   */
  const openMail = useCallback(
    async (key: string): Promise<MailDetailData | null> => {
      const entry = rowById(key);
      if (!entry) return null;
      let detail: MailDetailData;
      try {
        detail = await resolveDetail(entry);
      } catch (error) {
        reportError(error);
        return null;
      }
      const stableKey = entry.row.mailKey;
      if (stableKey && preferences.markReadOnOpen && !entry.state?.isRead) {
        void onActionRef.current(stableKey, { type: "read", value: true });
      }
      return detail;
    },
    [rowById, resolveDetail, preferences.markReadOnOpen, reportError]
  );

  /** Open a row in the reader: selection + stale-response guard around the same read path. */
  const openEntry = useCallback(
    async (ref: string) => {
      const entry = rowById(ref);
      if (!entry) return;
      selectMail(entry.row.id);
      setActiveKey(ref);
      // Never inherit the previous mail's body/state while this one loads.
      setActiveDetail(null);
      const ticket = ++detailTicket.current;
      setDetailLoading(true);
      try {
        const detail = await openMail(ref);
        if (detailTicket.current !== ticket) return; // a newer open already won
        setActiveDetail(detail);
      } finally {
        if (detailTicket.current === ticket) setDetailLoading(false);
      }
    },
    [rowById, selectMail, openMail]
  );
  openEntryRef.current = (ref: string) => {
    void openEntry(ref);
  };

  const closeDetail = useCallback(() => {
    detailTicket.current += 1;
    setActiveKey(null);
    setActiveDetail(null);
    setDetailLoading(false);
    selectMail(null);
  }, [selectMail]);
  closeDetailRef.current = closeDetail;

  // =========================================================================
  // batch actions (fixed key lists, ≤200 per batch, real numbers on partial failure)
  // =========================================================================

  const markAllRead = useCallback(async () => {
    // The frozen target is exactly what this scope + folder + filter currently shows.
    const keys = [
      ...new Set(
        visibleEntries
          .filter(isUnreadEntry)
          .map((entry) => entry.row.mailKey)
          .filter((key): key is string => Boolean(key))
      )
    ];
    if (!keys.length) {
      toast.message(L("当前已加载范围没有可标记的未读邮件", "Nothing unread in the loaded range"));
      return;
    }
    const accepted = await confirmMailAction({
      title: L("全部已读", "Mark all read"),
      reason: L(
        `将当前范围已加载的 ${keys.length} 封标为已读（不含未加载/其他来源）`,
        `Mark the ${keys.length} loaded mails in this range as read (unloaded/other sources untouched)`
      ),
      rows: [
        { label: L("范围", "Range"), value: `${FOLDER_LABEL[folder][lang]}` },
        { label: L("筛选", "Filter"), value: filter }
      ],
      cancel: t("compose.action.cancel"),
      accept: L("全部已读", "Mark all read")
    });
    if (!accepted) return;

    let confirmed = 0;
    let failed = 0;
    let skipped = 0;
    for (let offset = 0; offset < keys.length; offset += MAX_OPS_PER_BATCH) {
      const chunk = keys.slice(offset, offset + MAX_OPS_PER_BATCH);
      const ops: Op[] = [];
      for (const key of chunk) {
        const op: Op = { mailKey: key, patch: { isRead: true } };
        if (!stateMap[key]) {
          // A first write without a summary is not sent: the server would guess the origin.
          const entry = rowById(key);
          if (!entry) {
            skipped += 1;
            continue;
          }
          try {
            op.snapshot = snapshotForRow(entry.row);
          } catch {
            skipped += 1;
            continue;
          }
        }
        ops.push(op);
      }
      if (!ops.length) continue;
      try {
        const data: { items: State[]; persistence: Mode } = await patchStates(ops);
        mergeStates(data.items);
        confirmed += data.items.length;
        if (data.persistence) setPersistence(data.persistence);
      } catch (error) {
        failed += chunk.length;
        reportError(error);
      }
    }
    if (skipped === 0 && failed === 0) {
      toast.success(L(`已标记 ${confirmed} 封为已读`, `${confirmed} mails marked read`));
    } else {
      toast.error(
        L(
          `已确认 ${confirmed} 封，${failed} 封未保存，${skipped} 封缺摘要未发（分批写入，部分成功不冒充全部）`,
          `${confirmed} confirmed, ${failed} not saved, ${skipped} skipped without a summary (batched write; partial success is reported as-is)`
        )
      );
    }
    try {
      await refreshRef.current();
    } catch {
      toast.error(L("状态未确认，请重试", "State unconfirmed — please retry"));
    }
  }, [visibleEntries, folder, filter, lang, L, t, rowById, stateMap, mergeStates, reportError]);

  /**
   * Trash keys this scope may clear, or null when clearing cannot be offered.
   * - all sources: the complete overlay *is* the complete trash set;
   * - a narrowed scope: trash proven to belong elsewhere is excluded, not "unknown";
   * - only a key whose attribution we genuinely cannot read blocks the action.
   */
  const scopedTrashKeys = useMemo<string[] | null>(() => {
    if (!overlayReady) return null;
    const trashStates = Object.values(stateMap).filter(
      (state) => state.location === "trash" && state.purgedAt == null
    );
    if (!trashStates.length) return [];
    const allSources = !scope.sourceKey && !scope.address;
    if (allSources) return trashStates.map((state) => state.mailKey).sort();

    const keys: string[] = [];
    for (const state of trashStates) {
      const entry = entryByRef[state.mailKey];
      if (!entry) return null; // no snapshot and no window row → attribution unknown
      if (!inScope(entry, scope, scopeContext)) continue; // provably another source
      keys.push(state.mailKey);
    }
    return keys.sort();
  }, [overlayReady, stateMap, scope, entryByRef, scopeContext]);

  const emptyTrashNow = useCallback(async () => {
    const keys = scopedTrashKeys;
    if (!keys || folder !== "trash") return;
    if (!keys.length) {
      toast.message(L("废纸篓已空", "Trash is already empty"));
      return;
    }
    // The confirmation freezes this exact key list; mails arriving afterwards do not join it.
    const frozen = [...keys];
    const accepted = await confirmMailAction({
      title: L("清空废纸篓", "Empty trash"),
      reason: L(
        `将永久隐藏确认清单里的 ${frozen.length} 封（只写面板状态，不删除上游原信）`,
        `Permanently hide the ${frozen.length} mails in this confirmed list (panel state only; upstream mail is not deleted)`
      ),
      rows: [
        { label: L("清单", "Keys"), value: String(frozen.length) },
        { label: L("范围", "Scope"), value: scopeLabel }
      ],
      cancel: t("compose.action.cancel"),
      accept: L("清空废纸篓", "Empty trash")
    });
    if (!accepted) return;

    let purged = 0;
    let failed = 0;
    for (let offset = 0; offset < frozen.length; offset += MAX_PURGE_KEYS_PER_BATCH) {
      const chunk = frozen.slice(offset, offset + MAX_PURGE_KEYS_PER_BATCH);
      try {
        const data: { purgedCount: number; persistence: Mode } = await emptyTrash(chunk);
        purged += data.purgedCount;
        if (data.persistence) setPersistence(data.persistence);
      } catch (error) {
        failed += chunk.length;
        reportError(error);
      }
    }
    if (failed === 0) toast.success(L(`已清空 ${purged} 封`, `${purged} mails purged`));
    else
      toast.error(
        L(
          `已清空 ${purged} 封，${failed} 封未确认（分批写入）`,
          `${purged} purged, ${failed} unconfirmed (batched)`
        )
      );
    try {
      await refreshRef.current();
    } catch {
      toast.error(L("状态未确认，请重试", "State unconfirmed — please retry"));
    }
  }, [scopedTrashKeys, folder, L, t, scopeLabel, reportError]);

  // =========================================================================
  // Flow (逐封处理): freeze the ordered keys of this batch, then hand them to E3
  // =========================================================================

  const flowCandidates = useMemo(() => {
    const keys = visibleEntries
      .map((entry) => entry.row.mailKey)
      .filter((key): key is string => Boolean(key));
    return [...new Set(keys)];
  }, [visibleEntries]);

  const startFlow = useCallback(() => {
    if (!flowCandidates.length) {
      toast.message(
        L(
          "本批没有可逐封处理的邮件（无稳定键的邮件不进入 Flow）",
          "No mailable rows in this batch (rows without a stable key stay out of Flow)"
        )
      );
      return;
    }
    setFlowKeys(flowCandidates);
    setViewMode("flow");
    setDrawerOpen(false);
  }, [flowCandidates, setViewMode, L]);

  const exitFlow = useCallback(() => {
    setViewMode("split");
    setFlowKeys([]);
    void refreshRef.current();
  }, [setViewMode]);

  // =========================================================================
  // compose / reply
  // =========================================================================

  const allAddresses = useMemo(() => {
    const list: string[] = activeMailboxes.map((mailbox) => mailbox.email);
    for (const provider of temp.providers) {
      for (const alias of temp.aliasesByProvider[provider.id] ?? []) {
        if (alias.address) list.push(alias.address);
        else if (provider.domain) list.push(`${alias.local}@${provider.domain}`);
      }
    }
    return [...new Set(list.filter(Boolean))];
  }, [activeMailboxes, temp.providers, temp.aliasesByProvider]);

  const activeAddress = useMemo(() => {
    if (scope.address) return scope.address;
    if (activeDetail?.mailbox_email) return activeDetail.mailbox_email;
    if (!scope.sourceKey || scope.sourceKey === "claw") return activeMailboxes[0]?.email ?? "";
    const aliases = temp.aliasesByProvider[scope.sourceKey] ?? [];
    return aliases[0]?.address ?? "";
  }, [scope, activeDetail, activeMailboxes, temp.aliasesByProvider]);

  /**
   * `DraftInput.sourceId` for the sending address: the Claw bucket when it is a real Claw
   * sub-mailbox, else the provider that owns that alias. Unknown → undefined (the modal defaults
   * to the address; the server only requires a non-empty string).
   */
  const sourceIdForAddress = useCallback(
    (address: string): string | undefined => {
      const target = (address ?? "").trim();
      if (!target) return scope.sourceKey ?? undefined;
      if (activeMailboxes.some((mailbox) => sameMailbox(mailbox.email, target))) {
        return CLAW_SOURCE_KEY;
      }
      for (const provider of temp.providers) {
        const aliases = temp.aliasesByProvider[provider.id] ?? [];
        if (aliases.some((alias) => sameAddress(alias.address, target))) return provider.id;
      }
      return undefined;
    },
    [activeMailboxes, temp.providers, temp.aliasesByProvider, scope.sourceKey]
  );

  const openCompose = useCallback(() => {
    setReplyTarget(null);
    setComposeDraftId(null);
    setComposeReplyToKey(null);
    setComposeSeed("");
    setComposeOpen(true);
  }, [setComposeOpen]);

  const closeCompose = useCallback(() => {
    setComposeOpen(false);
    setReplyTarget(null);
    setComposeDraftId(null);
    setComposeReplyToKey(null);
    setComposeSeed("");
  }, [setComposeOpen]);

  const replyTo = useCallback(
    (target: ReplyTarget) => {
      setReplyTarget(target);
      setComposeReplyToKey(target.replyToKey ?? null);
      setComposeDraftId(null);
      setComposeSeed("");
      setComposeOpen(true);
    },
    [setComposeOpen]
  );

  /**
   * The reader's single compose entry: `{mode, target?, initialBodyText?}`.
   * Only `mode === "reply"` may carry `replyToKey`; forward/new are separate send sessions and
   * must never archive the original mail after delivery.
   */
  const handleComposeRequest = useCallback(
    (request: { mode: "new" | "reply" | "forward"; target?: ReplyTarget; initialBodyText?: string }) => {
      if (request.mode === "new" || !request.target) {
        setReplyTarget(null);
        setComposeReplyToKey(null);
        setComposeDraftId(null);
        setComposeSeed(request.initialBodyText ?? "");
        setComposeOpen(true);
        return;
      }
      const key = request.mode === "reply" ? request.target.replyToKey ?? null : null;
      setReplyTarget({ ...request.target, replyToKey: key });
      setComposeReplyToKey(key);
      setComposeDraftId(null);
      setComposeSeed(request.initialBodyText ?? "");
      setComposeOpen(true);
    },
    [setComposeOpen]
  );

  const replyFromDetail = useCallback(
    (mode: "reply" | "forward", mail: MailDetail) => {
      const ownAddress = mail.mailbox_email || activeAddress;
      const target =
        mode === "forward" ? buildForwardTarget(mail, ownAddress) : buildReplyTarget(mail, ownAddress);
      // The reply target must point back at the original key even before it has any state.
      const key = mode === "reply" && activeKey ? rowById(activeKey)?.row.mailKey ?? null : null;
      handleComposeRequest({ mode, target: { ...target, replyToKey: key } });
    },
    [activeKey, rowById, activeAddress, handleComposeRequest]
  );

  const openDraft = useCallback(
    (draftId: string) => {
      setReplyTarget(null);
      setComposeReplyToKey(null);
      setComposeSeed("");
      setComposeDraftId(draftId);
      setComposeOpen(true);
    },
    [setComposeOpen]
  );

  const handleDraftSaved = useCallback((draft: DraftSummary) => {
    setDraftItems((current) => {
      const next = current.filter((item) => item.draftId !== draft.draftId);
      next.push(draft);
      return next.sort((a, b) => b.updatedAt - a.updatedAt || (a.draftId < b.draftId ? -1 : 1));
    });
  }, []);

  const handleDraftDeleted = useCallback((draftId: string) => {
    setDraftItems((current) => current.filter((item) => item.draftId !== draftId));
  }, []);

  /**
   * A confirmed delivery: `archiveAfterReply` archives the original key once for this send. A
   * failed archive never re-sends; a later reply is a new session and may archive again.
   */
  const handleComposeSent = useCallback(
    (meta?: { replyToKey?: string | null }) => {
      const key = meta?.replyToKey ?? composeReplyToKey ?? replyTarget?.replyToKey ?? null;
      closeCompose();
      void refreshRef.current();
      if (!key || !preferences.archiveAfterReply) return;
      void onActionRef.current(key, { type: "archive" }).then((result) => {
        if (result !== "applied") {
          toast.error(
            L(
              "回复已发送，但归档失败；可单独重试归档（不会重发）",
              "Reply sent, but archiving failed. Retry the archive separately (nothing is re-sent)."
            )
          );
        }
      });
    },
    [composeReplyToKey, replyTarget, preferences.archiveAfterReply, closeCompose, L]
  );

  const flowProps = useMemo<FlowViewProps | null>(() => {
    if (!flowKeys.length) return null;
    return {
      keys: flowKeys,
      resolveItem: (key: string) => rowById(key)?.row ?? null,
      openMail,
      getState: (key: string) => stateMap[key],
      onAction,
      onReply: replyTo,
      onExit: exitFlow,
      lang,
      theme
    };
  }, [flowKeys, rowById, openMail, stateMap, onAction, replyTo, exitFlow, lang, theme]);

  // =========================================================================
  // navigation
  // =========================================================================

  const selectScope = useCallback(
    (next: MailScope) => {
      setScope(next);
      setDrawerOpen(false);
      // A different scope never inherits a selection, an open reader, or a frozen Flow batch.
      closeDetail();
      setViewMode("split");
      setFlowKeys([]);
    },
    [setScope, closeDetail, setViewMode]
  );

  const selectSource = useCallback(
    (key: string) => {
      selectScope({ sourceKey: key || null, address: null });
    },
    [selectScope]
  );

  const selectChild = useCallback(
    (sourceKey: string, child: MailSourceChild) => {
      const address = (child.address ?? child.id ?? "").trim();
      selectScope({ sourceKey: sourceKey || null, address: address || null });
    },
    [selectScope]
  );

  const navigateFolder = useCallback(
    (next: MailFolder) => {
      setFolder(next);
      setDrawerOpen(false);
      setViewMode("split");
      setFlowKeys([]);
      // Drafts / to-dos keep the current selection so "新建待办" and the phone back affordance
      // still point at the mail the user was looking at; every other folder clears it.
      if (next !== "drafts" && next !== "todos") closeDetail();
      else {
        detailTicket.current += 1;
        setActiveKey(null);
        setActiveDetail(null);
        setDetailLoading(false);
      }
    },
    [setFolder, setViewMode, closeDetail]
  );

  const openTodoMail = useCallback(
    (key: string) => {
      // "回原信": keep the folder/filter/scope; only the reader changes.
      void openEntry(key);
    },
    [openEntry]
  );

  // =========================================================================
  // refresh (current scope only) + SSE
  // =========================================================================

  const refreshCurrent = useCallback(
    async (sync = false) => {
      const results = await Promise.allSettled([
        loadOverlay(),
        reloadWindows(scope, sync),
        loadDraftSummaries()
      ]);
      const failures = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected"
      );
      if (failures.length) {
        throw new Error(failures.map((failure) => errorMessage(failure.reason)).join(" · "));
      }
    },
    [loadOverlay, reloadWindows, scope, loadDraftSummaries]
  );

  /**
   * Load the real source inventory (mailboxes + every provider's aliases) and only then declare
   * the sources ready. Without this gate the first window load would only ever see Claw.
   */
  const loadSources = useCallback(async () => {
    try {
      const [, providers] = await Promise.all([reloadMailboxes(), temp.reloadProviders()]);
      await Promise.all(providers.map((provider) => temp.reloadAliases(provider.id)));
      setSourcesReady(true);
      setSourcesError(null);
    } catch (error) {
      // Never fall through to a "Claw-only" boot: keep the windows unloaded and offer a retry.
      setSourcesError(errorMessage(error));
      throw error;
    }
  }, [reloadMailboxes, temp]);

  const refreshAll = useCallback(async () => {
    invalidateTempProviderCache();
    const results = await Promise.allSettled([
      // A refresh keeps Claw's real sync: /api/mails?sync=true pulls new mail upstream.
      refreshCurrent(true),
      claw.reloadAuthStatus(),
      claw.reloadListeners()
    ]);
    // Inventory after the mail read so newly added sources are part of the next window load.
    try {
      await loadSources();
    } catch (error) {
      reportError(error);
    }
    const failures = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    if (failures.length) reportError(failures.map((failure) => errorMessage(failure.reason)).join(" · "));
  }, [refreshCurrent, claw, loadSources, reportError]);

  refreshRef.current = refreshAll;

  // =========================================================================
  // effects
  // =========================================================================

  // theme: root `dark` class AND data-theme (PrefsProvider stays the owner)
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
  }, [theme]);

  useEffect(() => {
    setViewportWidth(viewport.width);
  }, [viewport.width, setViewportWidth]);

  useEffect(() => {
    if (!viewport.isNarrow && drawerOpen) setDrawerOpen(false);
  }, [viewport.isNarrow, drawerOpen]);

  // login / logout
  const login = session.login;
  const handleAuthSuccess = useCallback(() => {
    setGatePassed(true);
    const stored = getAdminPassword();
    if (stored) void login(stored);
  }, [login]);

  useEffect(() => {
    if (!gatePassed) return;
    if (session.password) return;
    if (!getAdminPassword()) return;
    if (session.error) setGatePassed(false);
  }, [gatePassed, session.password, session.error]);

  const handleLogout = useCallback(() => {
    session.logout();
    setGatePassed(false);
    // Invalidate every in-flight read so a late response cannot repopulate a logged-out shell.
    overlayTicket.current += 1;
    windowTicket.current += 1;
    detailTicket.current += 1;
    // A re-login in the same tab must load the window again instead of "already loaded".
    loadedScopeRef.current = null;
    ackedKeys.current.clear();
    stateRevision.current = 0;
    claw.reset();
    temp.reset();
    setMailboxes([]);
    setInboxItems([]);
    setSentItems([]);
    setTempRows([]);
    setStateMap({});
    setOverlayReady(false);
    setOverlayError(null);
    setSourcesReady(false);
    setSourcesError(null);
    setDraftItems([]);
    closeDetail();
    setReplyTarget(null);
    setComposeDraftId(null);
    setComposeReplyToKey(null);
    setComposeSeed("");
    setComposeOpen(false);
    setSettingsOpen(false);
    setCommandOpen(false);
    setListenersOpen(false);
    setAddAccountOpen(false);
    setDrawerOpen(false);
    setViewMode("split");
    setFlowKeys([]);
    setFolder("inbox");
    selectScope({ sourceKey: null, address: null });
  }, [
    session,
    claw,
    temp,
    closeDetail,
    setComposeOpen,
    setSettingsOpen,
    setCommandOpen,
    setListenersOpen,
    setAddAccountOpen,
    setViewMode,
    setFolder,
    selectScope
  ]);

  // first load (and after login): the real source inventory, then the state overlay and drafts.
  // The scoped window is loaded by the effect below once `sourcesReady` is true.
  const bootRef = useRef(false);
  useEffect(() => {
    if (!enabled) {
      bootRef.current = false;
      // A re-login in the same tab must re-read the window even for the same scope.
      loadedScopeRef.current = null;
      return;
    }
    if (bootRef.current) return;
    bootRef.current = true;
    void (async () => {
      try {
        await loadSources();
      } catch (error) {
        reportError(error);
      }
      await Promise.allSettled([loadOverlay(), loadDraftSummaries()]);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  // scope / inventory change → reload this scope only, discarding a stale window answer.
  useEffect(() => {
    if (!enabled || !sourcesReady) return;
    const scopeKey = `${scope.sourceKey ?? ""}|${scope.address ?? ""}`;
    if (loadedScopeRef.current === scopeKey) return;
    loadedScopeRef.current = scopeKey;
    void reloadWindows(scope, true);
  }, [scope, enabled, reloadWindows, sourcesReady]);

  // entering the drafts folder re-reads the summaries (drafts have their own server list)
  useEffect(() => {
    if (!enabled || folder !== "drafts") return;
    void loadDraftSummaries();
  }, [enabled, folder, loadDraftSummaries]);

  // One clock: wake at the earlier of the next local calendar midnight (so “today/yesterday”
  // groups and snooze-intent stay correct) and the nearest snooze expiry, never per row.
  const nextExpiry = useMemo(() => {
    let soonest: number | null = null;
    for (const state of Object.values(stateMap)) {
      if (state.location !== "inbox") continue;
      const until = state.snoozedUntil;
      if (until == null || until <= now) continue;
      if (soonest == null || until < soonest) soonest = until;
    }
    return soonest;
  }, [stateMap, now]);

  useEffect(() => {
    const midnight = new Date(now);
    // Local midnight, not now + 24h: DST and partial days are calendar facts.
    midnight.setHours(24, 0, 0, 0);
    const midnightAt = midnight.getTime();
    const target =
      nextExpiry == null || !Number.isFinite(midnightAt)
        ? midnightAt
        : Math.min(nextExpiry, midnightAt);
    if (!Number.isFinite(target)) return;
    // Clamp: a very long snooze must not overflow setTimeout (which would fire immediately).
    const delay = Math.min(Math.max(0, target - Date.now()) + 250, 2_147_000_000);
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextExpiry, now]);

  // Visibility / focus restore uses the same clock, and re-reads only if it was idle long enough.
  useEffect(() => {
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      setNow(Date.now());
      const idle = hiddenAt == null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (idle > 30_000) void refreshRef.current();
    };
    const onFocus = () => setNow(Date.now());
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Live mail events (claw listener). The cloudflare build says it once and stops.
  useEffect(() => {
    if (!enabled) return;
    if (getRuntimeMode() === "cloudflare") return;
    const events = createEventSource();
    events.addEventListener("mail", () => {
      void refreshRef.current();
    });
    events.addEventListener("cloudflare-mode", () => {
      setRuntimeMode("cloudflare");
      events.close();
      toast.message(t("flash.events.manualSync"));
    });
    events.onerror = () => {
      if (getRuntimeMode() === "cloudflare") return;
      toast.message(t("flash.events.reconnecting"));
    };
    return () => events.close();
  }, [enabled, t]);

  // =========================================================================
  // account modal (managed sources / rules / forwarding) — kept business
  // =========================================================================

  const [sourceModal, setSourceModal] = useState<SourceModalKind>({ kind: "mailbox" });
  const [sourceInput, setSourceInput] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceEditor, setSourceEditor] = useState<SourceEditor | null>(null);
  const [commLevel, setCommLevel] = useState<0 | 1 | 2>(1);
  const [extReceiveType, setExtReceiveType] = useState<0 | 1>(1);
  const [extSendType, setExtSendType] = useState<0 | 1>(0);
  const [fwdEnabled, setFwdEnabled] = useState(false);
  const [fwdTo, setFwdTo] = useState("");
  const [editorBusy, setEditorBusy] = useState(false);
  const [editorLoading, setEditorLoading] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const listPaneRef = useRef<HTMLDivElement>(null);

  const openSettings = useCallback(
    (tab?: SettingsModalTab) => {
      if (tab) setSettingsTab(tab);
      setSettingsOpen(true);
    },
    [setSettingsOpen]
  );

  const openSourceModal = useCallback(
    (kind: SourceModalKind) => {
      setSourceModal(kind);
      setSourceInput("");
      setAddAccountOpen(true);
    },
    [setAddAccountOpen]
  );

  const sourceModalProviderId =
    sourceModal.kind === "alias" ? sourceModal.providerId ?? temp.providers[0]?.id : undefined;
  const sourceModalProvider = temp.providers.find(
    (provider) => provider.id === sourceModalProviderId
  );
  const sourceModalDomain =
    sourceModal.kind === "mailbox" ? claw.auth?.domain ?? "" : sourceModalProvider?.domain ?? "";
  const sourceMatches = /^[a-z0-9][a-z0-9._-]*$/i.test(sourceInput.trim());

  const sourceEntries = useMemo<SourceEntry[]>(() => {
    if (sourceModal.kind === "mailbox") {
      return activeMailboxes.map((mailbox) => ({
        id: mailbox.id,
        local: localOf(mailbox.email),
        label: mailbox.email,
        mailbox,
        alias: null
      }));
    }
    if (!sourceModalProviderId) return [];
    return (temp.aliasesByProvider[sourceModalProviderId] ?? []).map((alias) => ({
      id: alias.local,
      local: alias.local,
      label: alias.address || alias.local,
      mailbox: null,
      alias
    }));
  }, [sourceModal.kind, activeMailboxes, sourceModalProviderId, temp.aliasesByProvider]);

  const createSource = useCallback(async () => {
    const value = sourceInput.trim().toLowerCase();
    if (!value || !sourceMatches || sourceBusy) return;
    setSourceBusy(true);
    try {
      if (sourceModal.kind === "mailbox") {
        const created = await createMailbox(value);
        toast.success(t("flash.mb.created", { email: created.email }));
        await loadSources();
        setSourceInput("");
      } else {
        const providerId = sourceModalProviderId;
        if (!providerId) {
          throw new Error(L("请先在设置里添加临时邮箱源", "Add a temp source in Settings first"));
        }
        const created = await createCfAlias(value, providerId);
        toast.success(L(`已创建别名 · ${created.address}`, `alias created · ${created.address}`));
        await loadSources();
        setSourceInput("");
      }
      // The new address/alias belongs to this scope's next window.
      await reloadWindows(useUiStore.getState().scope, true);
    } catch (error) {
      reportError(error);
    } finally {
      setSourceBusy(false);
    }
  }, [
    sourceInput,
    sourceMatches,
    sourceBusy,
    sourceModal.kind,
    sourceModalProviderId,
    t,
    L,
    loadSources,
    reloadWindows,
    reportError
  ]);

  const deleteSourceEntry = useCallback(
    async (entry: SourceEntry) => {
      const accepted = await confirmMailAction({
        title: t("mb.row.delete"),
        reason:
          sourceModal.kind === "mailbox"
            ? t("mb.confirm.delete", { email: entry.label })
            : L(`删除别名 ${entry.label}？`, `Delete alias ${entry.label}?`),
        rows: [{ label: sourceModal.kind === "mailbox" ? "mailbox" : "alias", value: entry.label }],
        cancel: t("compose.action.cancel"),
        accept: t("mb.row.delete")
      });
      if (!accepted) return;
      try {
        if (sourceModal.kind === "mailbox" && entry.mailbox) {
          await deleteMailbox(entry.mailbox.id);
          toast.success(t("flash.mb.deleted", { email: entry.label }));
          await loadSources();
          if (sameMailbox(scope.address, entry.label)) selectScope({ sourceKey: null, address: null });
        } else if (sourceModalProviderId) {
          await deleteCfAlias(entry.local, sourceModalProviderId);
          toast.success(L(`已删除别名 · ${entry.label}`, `alias deleted · ${entry.label}`));
          await loadSources();
        }
        await reloadWindows(useUiStore.getState().scope, true);
      } catch (error) {
        reportError(error);
      }
    },
    [sourceModal.kind, sourceModalProviderId, t, L, loadSources, reloadWindows, scope.address, selectScope, reportError]
  );

  const openMailboxRules = useCallback((mailbox: Mailbox) => {
    setCommLevel(normalizeCommLevel(mailbox.comm_level));
    setExtReceiveType(normalizeRange(mailbox.ext_receive_type, 1));
    setExtSendType(normalizeRange(mailbox.ext_send_type, 0));
    setSourceEditor({ kind: "mailbox-rules", mailbox });
  }, []);

  const openAliasForwarding = useCallback((providerId: string, alias: CfAlias) => {
    setFwdEnabled(Boolean(alias.forwardEnabled));
    setFwdTo((alias.forwardTo ?? []).join(", "));
    setEditorLoading(false);
    setSourceEditor({ kind: "alias-forwarding", providerId, alias });
  }, []);

  const openGlobalForwarding = useCallback(
    (providerId: string, providerName: string) => {
      setFwdEnabled(false);
      setFwdTo("");
      setEditorLoading(true);
      setSourceEditor({ kind: "global-forwarding", providerId, providerName });
      fetchCfGlobalForwarding(providerId)
        .then((current) => {
          setFwdEnabled(Boolean(current.enabled));
          setFwdTo((current.forwardTo ?? []).join(", "));
        })
        .catch((error) => reportError(error))
        .finally(() => setEditorLoading(false));
    },
    [reportError]
  );

  const saveSourceEditor = useCallback(
    async (event?: { preventDefault: () => void }) => {
      event?.preventDefault();
      if (!sourceEditor || editorBusy) return;
      setEditorBusy(true);
      try {
        if (sourceEditor.kind === "mailbox-rules") {
          const updated = await updateMailboxCommunicationSettings(
            sourceEditor.mailbox.id,
            commLevel === 2 ? { commLevel, extReceiveType, extSendType } : { commLevel }
          );
          setMailboxes((items) => items.map((item) => (item.id === updated.id ? updated : item)));
          toast.success(t("flash.rules.saved", { email: updated.email }));
        } else if (sourceEditor.kind === "alias-forwarding") {
          const provider = temp.providers.find(
            (candidate) => candidate.id === sourceEditor.providerId
          );
          const address =
            sourceEditor.alias.address ||
            (provider?.domain
              ? `${sourceEditor.alias.local}@${provider.domain}`
              : sourceEditor.alias.local);
          await updateCfAliasForwarding(
            address,
            fwdEnabled,
            parseForwardTargets(fwdTo),
            sourceEditor.providerId
          );
          await temp.reloadAliases(sourceEditor.providerId);
          toast.success(
            fwdEnabled
              ? L(`已开启 ${sourceEditor.alias.local} 转发`, `forwarding on for ${sourceEditor.alias.local}`)
              : L(`已关闭 ${sourceEditor.alias.local} 转发`, `forwarding off for ${sourceEditor.alias.local}`)
          );
        } else {
          const next = await updateCfGlobalForwarding(
            fwdEnabled,
            parseForwardTargets(fwdTo),
            sourceEditor.providerId
          );
          setFwdEnabled(Boolean(next.enabled));
          setFwdTo((next.forwardTo ?? []).join(", "));
          toast.success(
            next.enabled ? L("已开启全局转发", "global forwarding on") : L("已关闭全局转发", "global forwarding off")
          );
        }
        setSourceEditor(null);
      } catch (error) {
        reportError(error);
      } finally {
        setEditorBusy(false);
      }
    },
    [sourceEditor, editorBusy, commLevel, extReceiveType, extSendType, fwdEnabled, fwdTo, temp, t, L, reportError]
  );

  // =========================================================================
  // Escape / keyboard
  // =========================================================================

  const closeFocusSurface = useCallback(
    (focus: FocusArea): boolean => {
      switch (focus) {
        case "settings":
          setSettingsOpen(false);
          return true;
        case "command":
          setCommandOpen(false);
          return true;
        case "compose":
          closeCompose();
          return true;
        case "listeners":
          setListenersOpen(false);
          return true;
        case "addAccount":
          setAddAccountOpen(false);
          return true;
        default:
          return false;
      }
    },
    [setSettingsOpen, setCommandOpen, closeCompose, setListenersOpen, setAddAccountOpen]
  );

  const navigateRow = useCallback(
    (delta: number) => {
      const rows = visibleRowsRef.current;
      if (!rows.length) return;
      const current = selectedMailId ? rows.findIndex((row) => row.id === selectedMailId) : -1;
      const next = rows[stepIndex(current, delta, rows.length)];
      if (next) void openEntry(next.id);
    },
    [selectedMailId, openEntry]
  );

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      // The outbound confirm sheet is a native modal dialog: it owns Escape and every shortcut.
      if (useMailConfirmation.getState().current) return;
      const mod = isPrimaryModifier(event);
      const key = event.key.toLowerCase();

      if (mod && key === "k") {
        event.preventDefault();
        setCommandOpen(!useUiStore.getState().commandOpen);
        return;
      }
      if (mod && event.key === ",") {
        event.preventDefault();
        if (useUiStore.getState().settingsOpen) setSettingsOpen(false);
        else openSettings();
        return;
      }

      // Flow owns its own keys: the shell must not intercept Escape/J/K a second time.
      if (useUiStore.getState().viewMode === "flow") return;

      if (event.key === "Escape") {
        if (event.defaultPrevented) return;
        const state = useUiStore.getState();
        const top = state.focusStack[state.focusStack.length - 1] ?? "list";
        if (closeFocusSurface(top)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (drawerOpen) {
          event.preventDefault();
          setDrawerOpen(false);
          return;
        }
        if (activeDetail || activeKey) {
          event.preventDefault();
          closeDetail();
        }
        return;
      }

      // Everything below is a single-key shortcut: never steal typing, never fire behind a modal.
      if (isEditableTarget(event.target)) return;
      if (useUiStore.getState().focusStack.length > 1) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (key === "c") {
        event.preventDefault();
        openCompose();
        return;
      }
      if (event.key === ",") {
        event.preventDefault();
        openSettings();
        return;
      }
      if (key === "j" || key === "k") {
        event.preventDefault();
        navigateRow(key === "j" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKeyDown, false);
    return () => window.removeEventListener("keydown", onKeyDown, false);
  }, [
    enabled,
    drawerOpen,
    activeDetail,
    activeKey,
    closeDetail,
    navigateRow,
    openCompose,
    openSettings,
    setCommandOpen,
    setSettingsOpen,
    closeFocusSurface
  ]);

  // cross-component settings open hook (e.g. from AiBubble)
  useEffect(() => {
    if (!enabled) return;
    const onOpenSettingsEvent = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: string }>).detail;
      const tab = detail?.tab;
      openSettings(isSettingsTab(tab) ? tab : "general");
      event.preventDefault();
    };
    window.addEventListener("claw:open-settings", onOpenSettingsEvent);
    return () => window.removeEventListener("claw:open-settings", onOpenSettingsEvent);
  }, [enabled, openSettings]);

  // resizable divider (upstream App.tsx:170-221)
  useEffect(() => {
    if (!draggingDivider) return;
    document.body.style.cursor = "ew-resize";
    document.body.classList.add("mail-resizing");

    let pending = useUiStore.getState().listWidth;
    let frame = 0;

    const onMouseMove = (event: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxList = Math.max(MIN_LIST_WIDTH, rect.width - MIN_DETAIL_WIDTH);
      pending = Math.round(Math.min(maxList, Math.max(MIN_LIST_WIDTH, event.clientX - rect.left)));
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        if (listPaneRef.current) listPaneRef.current.style.width = `${pending}px`;
      });
    };

    const onMouseUp = () => {
      const state = useUiStore.getState();
      state.setListWidth(pending, containerRef.current?.getBoundingClientRect().width);
      state.setDraggingDivider(false);
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.cancelAnimationFrame(frame);
      document.body.style.cursor = "";
      document.body.classList.remove("mail-resizing");
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [draggingDivider]);

  // =========================================================================
  // derived data for the components
  // =========================================================================

  /**
   * Drafts are attributed locally: the server list has no scope parameter. The **real `from`**
   * decides the owner (so switching the editor's From address moves the draft to that source),
   * and `sourceId` is only the fallback when the address cannot be proven. Ambiguous addresses
   * (same address configured in two sources) are not shown under a narrowed scope.
   */
  const scopedDrafts = useMemo(() => {
    const anyScope = !scope.sourceKey && !scope.address;
    return draftItems
      .filter((draft) => {
        if (anyScope) return true;
        const owner = sentSourceKey(draft.from, scopeContext);
        const ownerKey = owner?.sourceKey ?? (draft.sourceId ? draft.sourceId : null);
        if (scope.sourceKey && ownerKey !== scope.sourceKey) return false;
        if (!scope.address) return true;
        return owner?.clawIdentity
          ? sameMailbox(draft.from, scope.address)
          : sameAddress(draft.from, scope.address);
      })
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.draftId < b.draftId ? -1 : 1));
  }, [draftItems, scope, scopeContext]);

  const todoEntries = useMemo(
    () => scopedEntries.filter((entry) => inView(entry, "todos", now)),
    [scopedEntries, now]
  );

  const counts = useMemo<Partial<Record<MailFolder, number>>>(() => {
    const result: Partial<Record<MailFolder, number>> = {};
    if (!overlayReady) return result;
    // Inbox badge = unread of the loaded window (never the list total).
    if (!windowsLoading) {
      result.inbox = scopedEntries.filter((entry) => inView(entry, "inbox", now) && isUnreadEntry(entry)).length;
    }
    // State-derived views are a real count because the overlay was paged to the end.
    result.starred = scopedEntries.filter((entry) => inView(entry, "starred", now)).length;
    result.snoozed = scopedEntries.filter((entry) => inView(entry, "snoozed", now)).length;
    result.todos = todoEntries.filter((entry) => entry.state?.todo.status === "open").length;
    result.archive = scopedEntries.filter((entry) => inView(entry, "archive", now)).length;
    result.spam = scopedEntries.filter((entry) => inView(entry, "spam", now)).length;
    result.trash = scopedEntries.filter((entry) => inView(entry, "trash", now)).length;
    // Drafts only when their own list is fully loaded; otherwise the badge stays blank.
    if (!draftsLoading && !draftsMore && !draftsError) result.drafts = scopedDrafts.length;
    return result;
  }, [overlayReady, windowsLoading, scopedEntries, now, todoEntries, draftsLoading, draftsMore, draftsError, scopedDrafts]);

  const sourceNavItems = useMemo<MailSourceRow[]>(() => {
    const clawRow: MailSourceRow = {
      key: "claw",
      label: claw.auth?.domain ? `Claw · ${claw.auth.domain}` : L("Claw 子邮箱", "Claw mailboxes"),
      providerType: "claw",
      domain: claw.auth?.domain ?? undefined,
      count: activeMailboxes.length,
      // Per-source unread is not knowable from a bounded window: leave it at zero rather than
      // inventing a badge.
      unread: 0,
      children: activeMailboxes.map<MailSourceChild>((mailbox) => ({
        id: mailbox.email,
        label: localOf(mailbox.email),
        address: mailbox.email,
        active: scope.sourceKey === CLAW_SOURCE_KEY && sameMailbox(scope.address, mailbox.email)
      }))
    };
    const providerRows = temp.providers.map<MailSourceRow>((provider) => {
      const aliases = temp.aliasesByProvider[provider.id] ?? [];
      return {
        key: provider.id,
        label: provider.name,
        providerType: provider.type,
        domain: provider.domain || provider.endpoint,
        count: aliases.length,
        unread: 0,
        children: aliases.map<MailSourceChild>((alias) => ({
          id: alias.local,
          label: alias.local,
          address: alias.address,
          active: scope.sourceKey === provider.id && sameAddress(scope.address, alias.address)
        }))
      };
    });
    return [clawRow, ...providerRows];
  }, [claw.auth, activeMailboxes, temp.providers, temp.aliasesByProvider, scope, L]);

  const sourceCount = useMemo(() => {
    const clawConnected = Boolean(claw.auth?.connected) || activeMailboxes.length > 0;
    return (clawConnected ? 1 : 0) + temp.providers.length;
  }, [claw.auth, activeMailboxes.length, temp.providers.length]);

  // The drafts tab has its own server list: it reports its own loading/error (never the window's
  // state, and never dressed up as an empty draft box). Other folders report the mail window.
  const listLoading =
    folder === "drafts"
      ? draftsLoading
      : (!overlayReady && !overlayError) || (!sourcesReady && !sourcesError) || windowsLoading;
  const listError =
    folder === "drafts"
      ? [draftsError].filter(Boolean).join(" · ") || null
      : [sourcesError, overlayError, windowError, sentErrors[0] ?? null]
          .filter(Boolean)
          .join(" · ") || null;
  // Bounded php/cf alias coverage is a *note*, not an error: it belongs in the reader crumb,
  // never in the retry error line (counts already stay blank while coverage is partial).
  const coverageNote =
    aliasCoverage.total > aliasCoverage.loaded
      ? L(
          `已加载 ${aliasCoverage.loaded}/${aliasCoverage.total} 个别名窗口`,
          `loaded ${aliasCoverage.loaded}/${aliasCoverage.total} alias windows`
        )
      : null;

  const onPreferenceChange = useCallback(
    function onPreferenceChange<K extends keyof MailPreferences>(key: K, value: MailPreferences[K]) {
      setPreference(key, value);
    },
    [setPreference]
  );

  // =========================================================================
  // typed props objects (one place per component contract)
  // =========================================================================

  const sidebarProps: SidebarProps = {
    view: folder,
    onNavigate: navigateFolder,
    sources: sourceNavItems,
    activeSource: scope.sourceKey ?? "",
    onSelectSource: selectSource,
    onSelectChild: selectChild,
    onNewMailbox: (sourceKey: string) =>
      openSourceModal(
        !sourceKey || sourceKey === "claw"
          ? { kind: "mailbox" }
          : { kind: "alias", providerId: sourceKey }
      ),
    onAddSource: () =>
      openSourceModal(
        !scope.sourceKey || scope.sourceKey === "claw"
          ? { kind: "mailbox" }
          : { kind: "alias", providerId: scope.sourceKey }
      ),
    theme,
    onToggleTheme: toggleTheme,
    onCompose: openCompose,
    onOpenPalette: () => setCommandOpen(true),
    onOpenSettings: (tab?: string): void => {
      openSettings(isSettingsTab(tab) ? tab : undefined);
    },
    onOpenListeners: () => setListenersOpen(true),
    listenersLive: claw.summary.running > 0,
    onLogout: handleLogout,
    lang,
    mobileOpen: drawerOpen,
    onMobileOpenChange: setDrawerOpen,
    counts,
    // The rail's own header button toggles: expanded → 56px strip, collapsed → back out.
    onCollapse: () => setSidebarCollapsed(!sidebarCollapsed),
    sourceCount
  };

  const messageListProps: MessageListProps = {
    items: visibleRows,
    inboxCandidates,
    folder,
    filter,
    density: preferences.listDensity,
    now,
    selectedId: selectedMailId,
    onSelect: (id: string) => void openEntry(id),
    onAction: (mailKey: string, intent: MailActionIntent) => onActionRef.current(mailKey, intent),
    onFilter: setFilter,
    onDensity: (density) => setPreference("listDensity", density),
    onStartFlow: startFlow,
    onMarkAllRead: () => void markAllRead(),
    onEmptyTrash: folder === "trash" && scopedTrashKeys ? () => void emptyTrashNow() : undefined,
    onCompose: openCompose,
    onOpenSearch: () => setCommandOpen(true),
    onRefresh: () => {
      void refreshCurrent(true).catch((error) => reportError(error));
    },
    loading: listLoading,
    error: listError,
    hasMore: inboxMore && folder === "inbox" && (!scope.sourceKey || scope.sourceKey === CLAW_SOURCE_KEY),
    onLoadMore: () => void loadMoreInbox(),
    drafts: scopedDrafts,
    onOpenDraft: openDraft
  };

  const todosProps: MailTodosProps = {
    items: todoEntries.map((entry) =>
      entry.state ? { ...entry.row, unread: !entry.state.isRead } : entry.row
    ),
    getState: (key: string) => stateMap[key],
    selected: selectedEntry?.row ?? null,
    onAction: (mailKey: string, intent: MailActionIntent) => onActionRef.current(mailKey, intent),
    onOpen: openTodoMail,
    loading: listLoading,
    error: listError,
    onRefresh: () => {
      void refreshCurrent(true).catch((error) => reportError(error));
    }
  };

  /** The row currently open in the reader: its view id plus its stable key (when it has one). */
  const activeEntry = activeKey ? rowById(activeKey) : null;
  const activeRowId = activeEntry?.row.id ?? activeKey;
  const activeMailKey = activeEntry?.row.mailKey ?? null;

  const detailProps: ThreadDetailProps = {
    // The reader takes `detail` (frozen); `mail` stays for the legacy call site.
    detail: activeDetail,
    mail: activeDetail,
    loading: detailLoading,
    // Only a proven identity is a stable key; a key-less row's UI id must never be written back
    // as one. The reader is keyed by the row view id (see the render) so a key-less mail still
    // gets an isolated reader/frame state.
    mailKey: activeMailKey,
    mailState: activeMailKey ? stateMap[activeMailKey] ?? null : null,
    onAction: (mailKey: string, intent: MailActionIntent) => onActionRef.current(mailKey, intent),
    onCompose: handleComposeRequest,
    onReply: (target: ReplyTarget) => replyTo(target),
    onForward: (mail: MailDetail) => replyFromDetail("forward", mail),
    onClose: closeDetail,
    isOverlay: viewport.isNarrow,
    adminPassword: session.password || getAdminPassword(),
    attachmentHref: (mail: MailDetail, attachment: MailDetail["attachments"][number]) =>
      mailAttachmentUrl(mail.id, attachment.provider_part_id),
    sourceLabel: coverageNote
      ? `${FOLDER_LABEL[folder][lang]} · ${scopeLabel} · ${coverageNote}`
      : `${FOLDER_LABEL[folder][lang]} · ${scopeLabel}`,
    onStatus: reportStatus,
    onError: reportError,
    onOpenSearch: () => setCommandOpen(true),
    onOpenAi: () => window.dispatchEvent(new CustomEvent("claw:open-ai")),
    preferences,
    lang,
    theme
  };

  const composeProps: ComposeModalProps = {
    open: composeOpen,
    onOpenChange: (open: boolean) => {
      if (open) setComposeOpen(true);
      else closeCompose();
    },
    defaultFrom: activeAddress,
    mailboxes: allAddresses,
    replyTarget,
    draftId: composeDraftId,
    replyToKey: composeReplyToKey,
    initialBodyText: composeSeed || undefined,
    sourceId: sourceIdForAddress(activeAddress),
    onDraftSaved: handleDraftSaved,
    onDraftDeleted: handleDraftDeleted,
    onSent: handleComposeSent
  };

  const settingsProps: SettingsModalProps = {
    open: settingsOpen,
    onOpenChange: setSettingsOpen,
    initialTab: settingsTab,
    lang,
    setLang,
    theme,
    setTheme,
    onProvidersChanged: () => void refreshAll(),
    preferences,
    onPreferenceChange,
    persistenceMode: persistence ?? undefined
  };

  const commandPaletteProps: CommandPaletteProps = {
    open: commandOpen,
    onOpenChange: setCommandOpen,
    onCompose: openCompose,
    onOpenSettings: (tab?: string): void => {
      openSettings(isSettingsTab(tab) ? tab : undefined);
    },
    onOpenListeners: () => setListenersOpen(true),
    onToggleTheme: toggleTheme,
    onRefresh: () => void refreshAll(),
    onSelectSource: selectSource,
    onOpenAi: () => window.dispatchEvent(new CustomEvent("claw:open-ai")),
    sources: sourceNavItems,
    onNavigate: navigateFolder,
    // Only offered when this batch can actually be entered.
    onStartFlow: folder === "inbox" && flowCandidates.length > 0 ? startFlow : undefined
  };

  // =========================================================================
  // render
  // =========================================================================

  const modalTitle = sourceEditor
    ? sourceEditor.kind === "mailbox-rules"
      ? t("rules.title")
      : sourceEditor.kind === "alias-forwarding"
        ? L("别名转发", "Alias forwarding")
        : L("全局转发", "Global forwarding")
    : sourceModal.kind === "mailbox"
      ? L("新建子邮箱", "New sub-mailbox")
      : L("新建别名", "New alias");

  const modalEditorSubject = sourceEditor
    ? sourceEditor.kind === "mailbox-rules"
      ? sourceEditor.mailbox.email
      : sourceEditor.kind === "alias-forwarding"
        ? sourceEditor.alias.address || sourceEditor.alias.local
        : sourceEditor.providerName
    : "";

  const supportsForwarding = sourceModalProvider ? sourceModalProvider.type !== "icloud" : false;

  const toaster = (
    <Toaster
      position="bottom-right"
      richColors
      closeButton
      toastOptions={{ style: { borderRadius: "12px", fontSize: "12.5px" } }}
    />
  );

  if (!enabled) {
    const autoVerifying = !gatePassed && !session.password && Boolean(getAdminPassword());
    if (autoVerifying) {
      return <div className="h-screen w-screen bg-[var(--mail-paper)]" aria-busy="true" />;
    }
    return (
      <MotionConfig reducedMotion="user">
        <Tooltip.Provider>
          <LoginGate
            onAuthenticated={handleAuthSuccess}
            lang={lang}
            setLang={setLang}
            theme={theme}
            setTheme={setTheme}
          />
          {toaster}
        </Tooltip.Provider>
      </MotionConfig>
    );
  }

  const listNode =
    folder === "todos" ? <MailTodos {...todosProps} /> : <MessageList {...messageListProps} />;

  // Flow is the same reader with a frozen key cursor (E3's FlowView). Without a frozen batch
  // there is nothing to process, so the shell falls back to the ordinary reader.
  const detailNode =
    viewMode === "flow" && flowProps ? (
      <FlowView {...flowProps} />
    ) : (
      // Keyed by the row view id: a key-less mail gets a fresh reader (frame/image permission and
      // AI result state) instead of inheriting the previous mail's session.
      <ThreadDetail key={activeRowId ?? "reader-empty"} {...detailProps} />
    );

  const divider = (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t("list.resize")}
      aria-valuenow={listWidth}
      onMouseDown={(event) => {
        event.preventDefault();
        setDraggingDivider(true);
      }}
      onDoubleClick={() => resetListWidth()}
      title={t("list.resizeHint")}
      className="group/div relative w-2 -mx-1 z-20 cursor-ew-resize flex items-center justify-center shrink-0"
    >
      <span
        className={cn(
          "h-8 w-[2px] rounded-full transition-all duration-150",
          draggingDivider
            ? "h-14 bg-[var(--mail-accent)] opacity-100"
            : "bg-[var(--mail-border-strong)] opacity-0 group-hover/div:opacity-100"
        )}
      />
    </div>
  );

  return (
    <MotionConfig reducedMotion="user">
      <Tooltip.Provider>
        <div
          data-focus={activeFocus}
          className="h-screen w-screen flex overflow-hidden bg-[var(--mail-paper)] text-[var(--mail-ink)]"
        >
          {/* One rail: it draws its own 56px collapsed strip and expand control. */}
          <Sidebar {...sidebarProps} />
          <div className="flex-1 flex min-w-0 min-h-0 relative overflow-hidden">
            <AnimatePresence mode="wait" initial={false}>
              {viewport.isNarrow ? (
                <motion.div
                  key="pane-narrow"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_APPLE }}
                  className="flex-1 flex min-w-0 min-h-0 relative"
                >
                  {/* The list stays mounted: the phone back path only has to slide the reader away,
                      so the list keeps its real scroll body and position. */}
                  <div className="w-full h-full min-w-0">{listNode}</div>
                  <AnimatePresence initial={false}>
                    {viewMode === "flow" || activeDetail || detailLoading ? (
                      <motion.div
                        key="narrow-detail"
                        initial={{ opacity: 0, x: 20 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={{ opacity: 0, x: 20 }}
                        transition={{ duration: 0.18, ease: EASE_APPLE }}
                        className="absolute inset-0 z-30 flex h-full w-full bg-[var(--mail-paper)]"
                      >
                        {detailNode}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </motion.div>
              ) : (
                <motion.div
                  key="pane-wide"
                  ref={containerRef}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.16, ease: EASE_APPLE }}
                  className="flex-1 flex min-w-0 min-h-0 relative overflow-hidden"
                >
                  <div
                    ref={listPaneRef}
                    style={{
                      width: `${listWidth}px`,
                      minWidth: `${MIN_LIST_WIDTH}px`,
                      maxWidth: `max(${MIN_LIST_WIDTH}px, calc(100% - ${MIN_DETAIL_WIDTH}px))`
                    }}
                    className={cn(
                      "shrink-0 h-full",
                      animatingReset && "transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"
                    )}
                  >
                    {listNode}
                  </div>
                  {divider}
                  {detailNode}
                </motion.div>
              )}
            </AnimatePresence>

            {/* Phones: the rail is off-canvas, so the shell needs its own trigger. */}
            {viewport.isNarrow && (
              <button
                type="button"
                aria-label={L("打开侧栏", "Open sidebar")}
                onClick={() => setDrawerOpen(true)}
                className="fixed left-3 z-50 grid h-9 w-9 place-items-center rounded-full border border-[var(--mail-border)] bg-[var(--mail-glass)] text-[var(--mail-ink-2)] shadow-[var(--mail-shadow-md)] backdrop-blur-md transition-colors hover:text-[var(--mail-ink)]"
                style={{ bottom: "calc(env(safe-area-inset-bottom, 0px) + 14px)" }}
              >
                <PanelLeft className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>

          <CommandPalette {...commandPaletteProps} />

          <SettingsModal {...settingsProps} />

          <ComposeModal {...composeProps} />

          <ListenersModal open={listenersOpen} onOpenChange={setListenersOpen} />

          <ModalDialog
            open={addAccountOpen}
            onOpenChange={(open) => {
              setAddAccountOpen(open);
              if (!open) {
                setSourceInput("");
                setSourceEditor(null);
              }
            }}
            title={modalTitle}
            backdropClassName="z-[230] bg-black/32"
            panelClassName="w-full max-w-[420px] rounded-2xl border border-[var(--mail-border)] bg-[var(--mail-surface-elevated)] p-5 shadow-[var(--mail-modal-shadow)]"
          >
            {sourceEditor ? (
              <form
                data-ignore-keyboard
                onSubmit={(event) => {
                  void saveSourceEditor(event);
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-[var(--mail-ink)]">{modalTitle}</h2>
                    <p className="mt-0.5 truncate font-mono text-[11.5px] text-[var(--mail-ink-3)]">
                      {modalEditorSubject}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSourceEditor(null)}
                    className="rounded-lg border border-[var(--mail-border)] px-2 py-1 text-[11px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
                  >
                    {L("返回", "Back")}
                  </button>
                </div>

                {sourceEditor.kind === "mailbox-rules" ? (
                  <div className="mt-4 space-y-2">
                    <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--mail-ink-3)]">
                      {t("rules.mode")}
                    </div>
                    {[
                      { value: 0 as const, label: t("rules.level.personal"), desc: t("rules.level.personal.desc") },
                      { value: 1 as const, label: t("rules.level.internal"), desc: t("rules.level.internal.desc") },
                      { value: 2 as const, label: t("rules.level.external"), desc: t("rules.level.external.desc") }
                    ].map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => setCommLevel(option.value)}
                        aria-pressed={commLevel === option.value}
                        className={cn(
                          "flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors",
                          commLevel === option.value
                            ? "border-[var(--mail-accent)] bg-[var(--mail-accent-soft)]"
                            : "border-[var(--mail-border)] hover:bg-[var(--mail-wash)]"
                        )}
                      >
                        <span
                          className={cn(
                            "mt-1 h-2 w-2 shrink-0 rounded-full",
                            commLevel === option.value ? "bg-[var(--mail-accent)]" : "bg-[var(--mail-border-strong)]"
                          )}
                        />
                        <span className="min-w-0">
                          <span className="block text-[12.5px] font-medium text-[var(--mail-ink)]">
                            {option.label}
                          </span>
                          <span className="mt-0.5 block text-[10.5px] leading-relaxed text-[var(--mail-ink-3)]">
                            {option.desc}
                          </span>
                        </span>
                      </button>
                    ))}

                    {commLevel === 2 ? (
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <label className="block text-[11px] text-[var(--mail-ink-2)]">
                          {t("rules.receive")}
                          <select
                            value={extReceiveType}
                            onChange={(event) => setExtReceiveType(Number(event.target.value) === 0 ? 0 : 1)}
                            className="mt-1 h-8 w-full rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2 text-[12px] text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)]"
                          >
                            <option value={1}>{t("rules.range.everyone")}</option>
                            <option value={0}>{t("rules.range.trusted")}</option>
                          </select>
                        </label>
                        <label className="block text-[11px] text-[var(--mail-ink-2)]">
                          {t("rules.send")}
                          <select
                            value={extSendType}
                            onChange={(event) => setExtSendType(Number(event.target.value) === 0 ? 0 : 1)}
                            className="mt-1 h-8 w-full rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2 text-[12px] text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)]"
                          >
                            <option value={1}>{t("rules.range.everyone")}</option>
                            <option value={0}>{t("rules.range.trusted")}</option>
                          </select>
                        </label>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="mt-4">
                    <label className="flex items-center justify-between gap-3 rounded-xl border border-[var(--mail-border)] px-3 py-2">
                      <span className="text-[12.5px] text-[var(--mail-ink)]">
                        {sourceEditor.kind === "global-forwarding"
                          ? L("开启全局转发", "Enable global forwarding")
                          : L("开启该别名转发", "Enable forwarding for this alias")}
                      </span>
                      <input
                        type="checkbox"
                        checked={fwdEnabled}
                        onChange={(event) => setFwdEnabled(event.target.checked)}
                        className="h-4 w-4 accent-[var(--mail-accent)]"
                      />
                    </label>
                    <label className="mb-1 mt-3 block text-[11px] text-[var(--mail-ink-2)]">
                      {L("转发到（逗号或空格分隔，最多 5 个）", "Forward to (comma/space separated, max 5)")}
                    </label>
                    <textarea
                      value={fwdTo}
                      onChange={(event) => setFwdTo(event.target.value)}
                      rows={2}
                      disabled={editorLoading}
                      placeholder={L("someone@example.com", "someone@example.com")}
                      className="w-full resize-none rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-3 py-2 font-mono text-[12px] text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)] disabled:opacity-50"
                    />
                    {editorLoading ? (
                      <p className="mt-1 text-[10.5px] text-[var(--mail-ink-3)]">
                        {L("正在读取当前转发设置…", "Reading current forwarding settings…")}
                      </p>
                    ) : null}
                  </div>
                )}

                <div className="mt-4 flex justify-end gap-2 text-sm">
                  <button
                    type="button"
                    onClick={() => setSourceEditor(null)}
                    className="rounded-lg border border-[var(--mail-border)] px-3 py-1.5 text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
                  >
                    {t("rules.action.cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={editorBusy || editorLoading}
                    className="rounded-lg bg-[var(--mail-accent)] px-3 py-1.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {editorBusy ? t("rules.action.saving") : t("rules.action.save")}
                  </button>
                </div>
              </form>
            ) : (
              <form
                data-ignore-keyboard
                onSubmit={(event) => {
                  event.preventDefault();
                  void createSource();
                }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-[var(--mail-ink)]">
                      {sourceModal.kind === "mailbox"
                        ? L("新建子邮箱", "New sub-mailbox")
                        : L("新建别名", "New alias")}
                    </h2>
                    <p className="mt-0.5 truncate text-[11.5px] text-[var(--mail-ink-3)]">
                      {sourceModal.kind === "mailbox"
                        ? claw.auth?.domain
                          ? `@${claw.auth.domain}`
                          : L("先绑定 Claw 才能创建子邮箱", "Bind Claw before creating mailboxes")
                        : sourceModalProvider
                          ? `${sourceModalProvider.name}${sourceModalDomain ? ` · @${sourceModalDomain}` : ""}`
                          : L("请先在设置里添加临时邮箱源", "Add a temp source in Settings first")}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={t("lis.drawer.close")}
                    onClick={() => setAddAccountOpen(false)}
                    className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                <div className="mail-scroll mt-4 max-h-[220px] overflow-y-auto rounded-xl border border-[var(--mail-border)] bg-[var(--mail-surface)] p-1">
                  {sourceEntries.length === 0 ? (
                    <p className="px-2 py-2 text-[11.5px] text-[var(--mail-ink-3)]">
                      {sourceModal.kind === "mailbox"
                        ? t("mb.empty.head")
                        : L("还没有别名。", "No aliases yet.")}
                    </p>
                  ) : (
                    sourceEntries.map((entry) => (
                      <div
                        key={entry.id}
                        className="flex h-8 items-center gap-2 rounded-lg px-2 transition-colors hover:bg-[var(--mail-wash)]"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--mail-ink)]">
                          {entry.label}
                        </span>
                        {entry.mailbox ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (entry.mailbox) openMailboxRules(entry.mailbox);
                            }}
                            className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                          >
                            {t("mb.row.rules")}
                          </button>
                        ) : null}
                        {entry.alias && supportsForwarding && sourceModalProviderId ? (
                          <button
                            type="button"
                            onClick={() => {
                              if (entry.alias) openAliasForwarding(sourceModalProviderId, entry.alias);
                            }}
                            className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                          >
                            {L("转发", "Forward")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => void deleteSourceEntry(entry)}
                          className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--mail-red)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                        >
                          {t("mb.row.delete")}
                        </button>
                      </div>
                    ))
                  )}
                </div>

                {sourceModal.kind === "alias" && sourceModalProviderId && supportsForwarding ? (
                  <button
                    type="button"
                    onClick={() => openGlobalForwarding(sourceModalProviderId, sourceModalProvider?.name ?? "")}
                    className="mt-3 w-full rounded-lg border border-[var(--mail-border)] px-3 py-1.5 text-[11.5px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
                  >
                    {L("全局转发设置", "Global forwarding settings")}
                  </button>
                ) : null}

                <label className="mb-1 mt-4 block text-xs text-[var(--mail-ink-2)]" htmlFor="claw-source-input">
                  {sourceModal.kind === "mailbox" ? t("mb.suffix") : L("别名前缀", "Alias prefix")}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="claw-source-input"
                    value={sourceInput}
                    onChange={(event) => setSourceInput(event.target.value)}
                    placeholder={t("mb.placeholder.suffix")}
                    spellCheck={false}
                    autoComplete="off"
                    aria-invalid={Boolean(sourceInput) && !sourceMatches}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-3 font-mono text-sm text-[var(--mail-ink)] outline-none focus:border-[var(--mail-accent)]"
                  />
                  <span className="shrink-0 font-mono text-[11px] text-[var(--mail-ink-3)]">
                    @{sourceModalDomain || "…"}
                  </span>
                </div>
                <p className="mt-1.5 text-[10.5px] text-[var(--mail-ink-3)]">{t("mb.hint")}</p>

                <div className="mt-4 flex justify-end gap-2 text-sm">
                  <button
                    type="button"
                    onClick={() => setAddAccountOpen(false)}
                    className="rounded-lg border border-[var(--mail-border)] px-3 py-1.5 text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
                  >
                    {t("compose.action.cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={!sourceMatches || sourceBusy}
                    className="rounded-lg bg-[var(--mail-accent)] px-3 py-1.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {sourceBusy ? "…" : t("mb.create")}
                  </button>
                </div>
              </form>
            )}
          </ModalDialog>

          <MailConfirmation />
          <AiBubble />
          {toaster}
        </div>
      </Tooltip.Provider>
    </MotionConfig>
  );
}

export default App;
