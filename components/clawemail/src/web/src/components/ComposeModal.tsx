// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - reference/clawemail/WaftMail/src/components/ComposeWindow.tsx is a desktop compose *window*
//     (drag regions, getCurrentWindow(), onCloseRequested autosave, stageAttachment,
//     queueDelivery, reportComposeFinished, decision-model checks). ClawEmail's shell has none of
//     that, so this is a rounded floating frosted "paper" modal instead: one overlay, minimise /
//     restore / close, Cmd/Ctrl+Enter, sonner toast.
//   - the reference's account store, AI co-writing drawer, attachment staging and undo-send queue
//     are gone together with the buttons that drove them. Sending goes through api.sendMail(),
//     whose payload is only from/to/cc/bcc/subject/body/html; that helper routes a claw sub-mailbox
//     to /api/send (src/server/routes/send.ts:6-14) and a temp-source alias to /api/cf/send
//     (src/web/src/api.ts:311-372), so the From picker works across every source. Nothing in this
//     toolbar is decorative: every button maps to a real TipTap command.
//   - accounts → the contract's `mailboxes: string[]`; the reply draft → `replyTarget`, whose
//     semantics are the shell's (src/web/src/lib/reply.ts:45-72): `from` is the address the message
//     arrived on and that we can send from, `to` is the original sender, and the subject already
//     carries its Re:/Fwd: prefix. The quote is materialised into the body so it is genuinely sent
//     (/api/send has no In-Reply-To/References field, and /api/reply at routes/send.ts:34-46 is
//     pinned to the received mail's own mailbox), so `messageId` stays on the draft (data-reply-to)
//     and is never dressed as wire threading.
//   - review round 2, all of it in this file: the attachment check scans the *authored* body (the
//     quote is dropped from a cloned DOM, so a quoted "见附件" no longer hides or fakes a hit); the
//     From picker is the reference's Radix Popover in a portal because the addressing row scrolls
//     and clipped a local popup; reply/forward/new wording comes from one hoisted `mode`; the draft
//     is kept in localStorage under target@from with an inline discard confirmation, so a shell
//     Escape can never silently destroy it; focus is trapped and restored locally and the panel is
//     marked `data-ignore-keyboard`; filled accent/danger controls are soft token fills (no literal
//     white); a temp-source Cc/Bcc rejection is reported bilingually.
//   - styling is Tailwind 4 + --mail-* tokens only (modal/glass/liquid/paper/ink/wash/accent/keycap),
//     with a scoped <style> for the ProseMirror descendants Tailwind cannot reach. No global file,
//     no Tauri IPC, no desktop-only API.
//   - E3 changes (server drafts + AI polish,三路交叉定稿 plan-p1/p2/p3 §10): the localStorage copy is
//     now only a crash-recovery mirror; the draft itself lives in the server draft store behind the
//     frozen api.ts helpers getDraft / saveDraft / deleteDraft and the read-only assist(polish).
//     One compose session owns ONE draftId (UUID) for its whole life: switching From, editing the
//     subject or minimising never forks a second draft. Saves go through a single serial queue (400ms
//     debounce, explicit 存草稿, close flush) and only an ACK shows 已保存 — there is no rev, no 409
//     and no merge dialog by design. A confirmed delivery writes status:'sent' (server soft-delete);
//     an unknown outcome writes status:'unknown' and is never auto-resent. The title lost its trailing
//     accent dot, the primary button is the reference's solid accent pill, and the footer gained
//     存草稿 + ✨AI 润色整理, whose preview never edits the body until 采用 is clicked.
//   - E3 rework (draft state + delivery integrity): "dirty" is now the whole DraftInput compared
//     against the last ACKed payload (From and sourceId included), not "differs from the open-time
//     seed" — reverting a value or emptying the body still saves, and only a never-edited new write
//     with no server row may skip. Every close path (X, Escape, overlay, minimise, 存草稿) awaits the
//     same serial queue and stays put on failure; shell-driven closes still flush with the same id.
//     New writes get a fresh UUID per open (a saved draft in the list is never overwritten) while a
//     reopened reply reuses its mirror's id. Sending takes one synchronous lock, drains + ACKs the
//     latest draft, delivers once, then POSTs status:'sent' on that same id; an unknown outcome is
//     awaited, marked and never auto-resent. Delivered-but-unrecorded and unknown are persistent
//     terminal states (editing frozen, shortcut dead, only the record can be retried). onSent /
//     onDraftSaved / onDraftDeleted can never turn a delivery into a second attempt.
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject
} from "react";
import type { JSX } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Toaster, toast } from "sonner";
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Check,
  ChevronDown,
  Eraser,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Mail,
  Maximize2,
  Minimize2,
  Palette,
  Quote,
  Save as SaveIcon,
  Send,
  Sparkles,
  Strikethrough,
  TriangleAlert,
  Underline as UnderlineIcon,
  X
} from "lucide-react";
import {
  ApiError,
  assist,
  deleteDraft,
  getDraft,
  saveDraft,
  sendMail,
  type SendMailInput
} from "../api";
import { usePrefs } from "../i18n";
import { cn } from "../lib/cn";
import type { ComposeModalProps, ComposeReplyTarget, ReplyTarget } from "../store/types";
import type { AssistTone, Draft, DraftInput, DraftSummary } from "../../../shared/mail-contracts";
import type { RichEditorHandle, RichFmt } from "./RichTextEditor";

/** TipTap 约 100KB gzip：与 ComposeCard 共用同一个 chunk，只有弹层真打开时才挂载。 */
const RichTextEditor = lazy(() => import("./RichTextEditor").then((m) => ({ default: m.RichTextEditor })));

// Props / 回复上下义只有一份：store/types.ts（E2 冻结）。这里只 re-export 名字，
// 不再并列定义第二份宽松类型（App 从本文件 import ComposeModalProps）。
export type { ComposeModalProps, ComposeReplyTarget };

/* ---------- addressing helpers (reference lib/recipientAddresses.ts, kept local to this file) ---------- */

/** 逗号/分号/空白都算分隔符（含全角）：粘贴一串地址不需要额外操作。 */
const splitRecipients = (value: string): string[] =>
  value.split(/[,;，；\s]+/).map((part) => part.trim()).filter(Boolean);

const withPending = (list: string[], input: string): string[] => {
  if (!input.trim()) return list;
  const result = [...list];
  const seen = new Set(list.map((address) => address.toLowerCase()));
  for (const part of splitRecipients(input)) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(part);
  }
  return result;
};

/** 缺 @ 或 @ 在首尾 = 明显不完整；真正的语法校验交给服务端（reference 同口径）。 */
const incompleteAddress = (address: string): boolean => {
  const mailbox = address.match(/<([^<>]+)>$/)?.[1] ?? address;
  const at = mailbox.lastIndexOf("@");
  return at <= 0 || at === mailbox.length - 1;
};

const localPart = (address: string): string => {
  const at = address.lastIndexOf("@");
  return at <= 0 ? address : address.slice(0, at);
};

const domainPart = (address: string): string => {
  const at = address.lastIndexOf("@");
  return at < 0 ? "" : address.slice(at + 1);
};

const esc = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const stripHtml = (html: string): string => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/**
 * 正文纯文本。stripQuotes=true 时把 <blockquote> 整段丢掉 —— 用于「正文是否提到附件」的判断：
 * 引用进来的原文说了「见附件」不算本次要附，但用户自己新写的段落一个字都不能少，所以只摘引用块，
 * 绝不整封清空（在 detached DOM 上克隆删除，不碰编辑器里的真实文档）。
 */
function htmlToText(html: string, stripQuotes = false): string {
  if (!html.trim()) return "";
  if (typeof document === "undefined") {
    const withoutQuotes = stripQuotes ? html.replace(/<blockquote[\s\S]*?<\/blockquote>/gi, " ") : html;
    return stripHtml(withoutQuotes);
  }
  const holder = document.createElement("div");
  holder.innerHTML = html;
  if (stripQuotes) holder.querySelectorAll("blockquote").forEach((node) => node.remove());
  return (holder.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** 只认几个明确的「附件」说法。 */
const ATTACHMENT_INTENT = /(见附件|附件|附上|随信附上|attach(?:ed|ment)?|enclosed|see attached)/i;

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
/** 打印在本机键盘上的发送快捷键（reference KeyCap.tsx:4-7）。 */
const SEND_SHORTCUT = IS_MAC ? "⌘↩" : "Ctrl+Enter";

/** 服务端 assist 的文本上限（shared/mail-contracts.ts MAX_ASSIST_TEXT；不 import 运行时常量，
 *  否则整份 zod 契约会被打进首屏包）。超长先截断并在预览里明说。 */
const ASSIST_MAX_CHARS = 20000;

/** RFC 4122 v4：DraftInput.draftId 必须是 uuid（服务端 draftInputSchema）。 */
function uuidV4(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 纯文本 → 段落 HTML（全部转义：模型输出绝不当 HTML 直接塞进正文）。 */
function textToParagraphHtml(text: string): string {
  const blocks = text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  return blocks.map((block) => `<p>${esc(block).replace(/\n/g, "<br>")}</p>`).join("");
}

/**
 * 把「本次自己写的正文」与「引用原文」分开：回复/转发的引用一定以 blockquote 结尾，
 * 它前面那个段落是「xxx 写道：」。只用于润色替换，绝不用于安全渲染。
 * 找不到引用就整段算作者正文（新写邮件里的引用块是用户自己敲的）。
 */
function splitAuthoredHtml(html: string): { authored: string; quote: string } {
  if (typeof document === "undefined") return { authored: html, quote: "" };
  const holder = document.createElement("div");
  holder.innerHTML = html;
  const nodes = Array.from(holder.childNodes);
  const firstQuote = nodes.findIndex(
    (node) => node.nodeType === 1 && (node as Element).tagName === "BLOCKQUOTE"
  );
  if (firstQuote <= 0) return { authored: html, quote: "" };
  const previous = nodes[firstQuote - 1] as Element;
  const start = previous.nodeType === 1 && previous.tagName === "P" ? firstQuote - 1 : firstQuote;
  const authoredHolder = document.createElement("div");
  const quoteHolder = document.createElement("div");
  for (const node of nodes.slice(0, start)) authoredHolder.appendChild(node.cloneNode(true));
  for (const node of nodes.slice(start)) quoteHolder.appendChild(node.cloneNode(true));
  return { authored: authoredHolder.innerHTML, quote: quoteHolder.innerHTML };
}

/** 正文可选字色：真实写进邮件 HTML 的内容色，不是主题变量（review 允许：正文内容色）。 */
const TEXT_COLORS = [
  "#111827",
  "#dc2626",
  "#ea580c",
  "#d97706",
  "#16a34a",
  "#0d9488",
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#6b7280"
];

const NO_FMT: RichFmt = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  ul: false,
  ol: false,
  block: "",
  link: false,
  align: "left",
  color: null,
  href: null
};

type ComposeMode = "new" | "reply" | "forward";

const modeOf = (replyTarget: ReplyTarget | null | undefined): ComposeMode => {
  if (!replyTarget) return "new";
  return /^fwd:/i.test((replyTarget.subject ?? "").trim()) ? "forward" : "reply";
};

/* ---------- draft storage: 以「目标 + 发件地址」为键，外壳把弹层关了也不会丢 ---------- */

type StoredDraft = { to: string; cc: string; bcc: string; subject: string; html: string };
/** 本机恢复副本额外记住的草稿身份与投递终态（同一份稿可以接着写，也不再静默重发）。 */
type StoredDraftMeta = {
  draftId?: string;
  acked?: boolean;
  status?: "editing" | "unknown" | "delivered_unrecorded";
};

const DRAFT_PREFIX = "clawemail.compose.v1:";
const draftStorageKey = (id: string): string => `${DRAFT_PREFIX}${id}`;

function readStoredDraft(key: string): (StoredDraft & StoredDraftMeta) | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as (Partial<StoredDraft> & StoredDraftMeta) | null;
    if (!parsed || typeof parsed.html !== "string") return null;
    return {
      to: typeof parsed.to === "string" ? parsed.to : "",
      cc: typeof parsed.cc === "string" ? parsed.cc : "",
      bcc: typeof parsed.bcc === "string" ? parsed.bcc : "",
      subject: typeof parsed.subject === "string" ? parsed.subject : "",
      html: parsed.html,
      draftId: typeof parsed.draftId === "string" ? parsed.draftId : undefined,
      acked: parsed.acked === true,
      status:
        parsed.status === "unknown" || parsed.status === "delivered_unrecorded" || parsed.status === "editing"
          ? parsed.status
          : undefined
    };
  } catch {
    return null;
  }
}

function writeStoredDraft(key: string, draft: StoredDraft & StoredDraftMeta, pristine: boolean): void {
  try {
    if (pristine) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // 隐私模式 / 配额满：草稿仍在本组件内存里，不阻断写信。
  }
}

function dropStoredDraft(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // 与上面同理。
  }
}

/** ACK 回来的是整份草稿；列表只需要摘要（正文不塞进 shell 列表）。 */
function draftSummaryOf(item: Draft): DraftSummary {
  const { bodyText: _bodyText, bodyHtml: _bodyHtml, ...summary } = item;
  return summary;
}

/** 壳的回调不能把“已投递 / 已写入”的事实拖进 error 分支：回调异常只吞掉。 */
function safeNotify(run: () => void): void {
  try {
    run();
  } catch {
    // 通知失败不改变“已写入 / 已投递”的事实，也绝不触发第二次投递。
  }
}

/* ---------- focus trap helpers (small, local: the shell owns the app-level Escape) ---------- */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "textarea:not([disabled])",
  "select:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']"
].join(",");

function focusablesIn(root: HTMLElement | null): HTMLElement[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (node) => node.offsetParent !== null || node.isContentEditable
  );
}

/**
 * ProseMirror 生成的是任意深度的 h2/blockquote/li…，Tailwind 的 class 只能挂在外层容器上，
 * 所以这一小段样式由本组件自带；每条选择器都锁在 .cm-compose 之下，不改任何全局样式文件。
 */
const SCOPED_CSS = `
.cm-compose {
  font-family: var(--mail-font-ui);
  -webkit-font-smoothing: antialiased;
}
.cm-compose .rt-wrap { display: flex; flex: 1 1 auto; min-height: 0; }
.cm-compose .rt-content {
  flex: 1 1 auto;
  min-height: 220px;
  outline: none;
  font-family: var(--mail-font-ui);
  font-size: 13.5px;
  line-height: 1.7;
  color: var(--mail-ink);
  overflow-wrap: anywhere;
}
.cm-compose .rt-content:focus { outline: none; }
.cm-compose .rt-content p { margin: 0 0 10px; }
.cm-compose .rt-content p:last-child { margin-bottom: 0; }
.cm-compose .rt-content h2 {
  margin: 14px 0 6px;
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.01em;
  line-height: 1.3;
}
.cm-compose .rt-content h3 {
  margin: 12px 0 4px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.35;
}
.cm-compose .rt-content ul,
.cm-compose .rt-content ol { margin: 6px 0 10px; padding-left: 22px; }
.cm-compose .rt-content ul { list-style: disc; }
.cm-compose .rt-content ol { list-style: decimal; }
.cm-compose .rt-content li { margin: 2px 0; }
.cm-compose .rt-content li p { margin: 0; }
.cm-compose .rt-content blockquote {
  margin: 8px 0;
  padding: 2px 0 2px 12px;
  border-left: 3px solid var(--mail-border-strong);
  color: var(--mail-ink-2);
}
.cm-compose .rt-content a {
  color: var(--mail-accent-text);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.cm-compose .rt-content code {
  font-family: var(--mail-font-mono);
  font-size: 12.5px;
  background: var(--mail-wash);
  padding: 1px 4px;
  border-radius: 4px;
}
.cm-compose .rt-content u { text-underline-offset: 2px; }
.cm-compose .rt-content p.is-editor-empty:first-child::before {
  content: attr(data-placeholder);
  float: left;
  height: 0;
  color: var(--mail-ink-3);
  pointer-events: none;
}
/* 危险操作的「柔和红」：色相与文字都取自 --mail-red，不写任何硬编码白色。 */
.cm-compose .cm-soft-danger {
  background: color-mix(in srgb, var(--mail-red) 14%, transparent);
  border-color: var(--mail-red);
  color: var(--mail-red);
}
.cm-compose .cm-soft-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--mail-red) 22%, transparent);
}
.cm-compose .cm-soft-danger-panel {
  background: color-mix(in srgb, var(--mail-red) 8%, var(--mail-modal-bg));
  border-color: var(--mail-red);
}
@media (prefers-reduced-motion: reduce) {
  .cm-compose *, .cm-compose *::before, .cm-compose *::after {
    animation-duration: 1ms !important;
    transition-duration: 1ms !important;
  }
}`;

/* ---------- small building blocks ---------- */

function ToolButton({
  label,
  active,
  onClick,
  children
}: {
  label: string;
  active?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={Boolean(active)}
      // 保住编辑器选区：mousedown 不抢焦点，命令自己 focus()。
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={cn(
        "inline-grid h-6 min-w-[26px] shrink-0 place-items-center rounded-full px-1 text-[var(--mail-ink-2)] transition-colors",
        "hover:bg-[var(--mail-liquid-hover)] hover:text-[var(--mail-ink)]",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--mail-accent)]",
        "aria-pressed:bg-[var(--mail-accent-soft)] aria-pressed:text-[var(--mail-accent-text)]"
      )}
    >
      {children}
    </button>
  );
}

function ToolDivider() {
  return <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--mail-border)]" />;
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={cn(
        "inline-grid h-7 w-7 shrink-0 place-items-center rounded-lg text-[var(--mail-ink-2)] transition-colors",
        "hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]",
        "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--mail-accent)]"
      )}
    >
      {children}
    </button>
  );
}

/** 收件人胶囊输入（reference RecipientField.tsx 的地址标签，去掉 HeroUI/联系人联想）。 */
function ChipField({
  label,
  chips,
  input,
  setChips,
  setInput,
  placeholder,
  removeLabel,
  inputRef,
  trailing
}: {
  label: string;
  chips: string[];
  input: string;
  setChips: (next: string[]) => void;
  setInput: (next: string) => void;
  placeholder: string;
  removeLabel: (chip: string) => string;
  inputRef?: RefObject<HTMLInputElement | null>;
  trailing?: ReactNode;
}) {
  const commit = (raw: string) => {
    const parts = splitRecipients(raw);
    if (parts.length) setChips(withPending(chips, parts.join(", ")));
    setInput("");
  };

  return (
    <div className="flex items-baseline gap-2 py-1.5">
      <span className="w-12 shrink-0 text-[11.5px] text-[var(--mail-ink-3)]">{label}</span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
        {chips.map((chip) => {
          const broken = incompleteAddress(chip);
          return (
            <span
              key={chip}
              className={cn(
                "inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px]",
                broken
                  ? "bg-[var(--mail-wash-strong)] text-[var(--mail-red)]"
                  : "bg-[var(--mail-accent-soft)] text-[var(--mail-accent-text)]"
              )}
            >
              <span className="truncate" title={chip}>{chip}</span>
              <button
                type="button"
                aria-label={removeLabel(chip)}
                title={removeLabel(chip)}
                onClick={() => setChips(chips.filter((item) => item !== chip))}
                className="shrink-0 px-0.5 text-[13px] leading-none opacity-70 transition-opacity hover:opacity-100"
              >
                ×
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          value={input}
          autoComplete="off"
          spellCheck={false}
          placeholder={chips.length ? "" : placeholder}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            // 中文输入法组字期间的 Enter/逗号属于选词，不能拿去断地址。
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key === "Enter" || event.key === "," || event.key === ";" || event.key === "，") {
              event.preventDefault();
              event.stopPropagation();
              commit(input);
            } else if (event.key === "Backspace" && !input && chips.length) {
              event.preventDefault();
              setChips(chips.slice(0, -1));
            }
          }}
          onBlur={() => commit(input)}
          onPaste={(event) => {
            const pasted = event.clipboardData.getData("text");
            if (!/[,;，；\s]/.test(pasted.trim())) return;
            event.preventDefault();
            commit(`${input}${input ? ", " : ""}${pasted}`);
          }}
          className="min-w-[9ch] flex-1 bg-transparent py-0.5 text-[13px] text-[var(--mail-ink)] outline-none placeholder:text-[var(--mail-ink-3)]"
        />
      </div>
      {trailing}
    </div>
  );
}

/* ---------- the modal ---------- */

type Session = {
  /** localStorage 里的草稿键：`reply:<id>@<from>` / `new@<from>`。 */
  id: string;
  /** 「刚打开时本该是什么样」：内容没变就绝不留草稿。 */
  fresh: StoredDraft;
  fingerprint: string;
  seedHtml: string;
  seedText: string;
};

export function ComposeModal({
  open,
  onOpenChange,
  defaultFrom,
  mailboxes,
  replyTarget,
  draftId,
  replyToKey,
  initialBodyText,
  sourceId,
  onDraftSaved,
  onDraftDeleted,
  onSent
}: ComposeModalProps): JSX.Element {
  const { lang } = usePrefs();
  const L = (zh: string, en: string) => (lang === "zh" ? zh : en);

  const mode = modeOf(replyTarget);

  // 发件人：`pickedFrom` 只在用户主动换账号（或恢复的草稿指定了地址）时写入，
  // 否则跟随 defaultFrom（邮箱列表可能晚到）。它参与 fromOptions 计算，所以先声明。
  const [pickedFrom, setPickedFrom] = useState("");

  // 可选发件人 = mailboxes（多源地址）；defaultFrom / replyTarget.from 若不在其中也要能选。
  // 回复时首选 `replyTarget.from`：按 lib/reply.ts:45-58 的约定，它才是「收到这封邮件、且能发信」的地址。
  const fromOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const raw of [replyTarget?.from ?? "", defaultFrom ?? "", pickedFrom, ...mailboxes]) {
      const address = raw.trim();
      if (!address || seen.has(address.toLowerCase())) continue;
      seen.add(address.toLowerCase());
      list.push(address);
    }
    return list;
  }, [replyTarget?.from, defaultFrom, pickedFrom, mailboxes]);

  const preferredFrom = useMemo(() => {
    const wanted = ((replyTarget?.from ?? "") || (defaultFrom ?? "")).trim();
    if (!wanted) return fromOptions[0] ?? "";
    return fromOptions.find((address) => address.toLowerCase() === wanted.toLowerCase()) ?? wanted;
  }, [replyTarget?.from, defaultFrom, fromOptions]);

  const replyKey = replyTarget
    ? `${replyTarget.messageId ?? ""}|${replyTarget.from ?? ""}|${replyTarget.to}|${replyTarget.subject}`
    : "";

  const [session, setSession] = useState<Session | null>(null);
  const [fromOpen, setFromOpen] = useState(false);
  const [toChips, setToChips] = useState<string[]>([]);
  const [toInput, setToInput] = useState("");
  const [ccChips, setCcChips] = useState<string[]>([]);
  const [ccInput, setCcInput] = useState("");
  const [bccChips, setBccChips] = useState<string[]>([]);
  const [bccInput, setBccInput] = useState("");
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [bodyText, setBodyText] = useState("");
  const [fmt, setFmt] = useState<RichFmt>(NO_FMT);
  const [minimized, setMinimized] = useState(false);
  const [sending, setSending] = useState(false);
  const [guard, setGuard] = useState<{ reasons: string[] } | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [colorOpen, setColorOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkValue, setLinkValue] = useState("");
  const [ownToaster, setOwnToaster] = useState(false);

  /* ---- 服务端草稿（GET/POST/DELETE /api/drafts；无 rev、无 409、无合并弹窗） ---- */
  type SavePhase = "idle" | "saving" | "saved" | "error";
  /** 投递终态：一旦进入就不再提供发送路径（只能重试“补记”或关闭）。 */
  type DeliveryState =
    | { kind: "delivered_unrecorded"; reason: string }
    | { kind: "unknown"; reason: string };
  const [savePhase, setSavePhase] = useState<SavePhase>("idle");
  const [saveError, setSaveError] = useState("");
  const [savedAt, setSavedAt] = useState<number | null>(null);
  // 打开草稿箱条目时要先 GET 到正文才允许编辑/保存（404 绝不静默新建空稿）。
  const [draftLoaded, setDraftLoaded] = useState(!draftId);
  const [loadError, setLoadError] = useState("");
  const [discardError, setDiscardError] = useState("");
  const [draftReplyKey, setDraftReplyKey] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<DeliveryState | null>(null);

  /* ---- AI 润色（只读 assist + 显式采用；base = 发起时的正文快照） ---- */
  const [polishBusy, setPolishBusy] = useState(false);
  const [polishError, setPolishError] = useState("");
  const [polishNote, setPolishNote] = useState("");
  const [polish, setPolish] = useState<
    { text: string; tone: AssistTone; base: string; truncated: boolean } | null
  >(null);

  const editorRef = useRef<RichEditorHandle>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const toInputRef = useRef<HTMLInputElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const colorRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<HTMLDivElement>(null);

  // `pickedFrom` 只在用户主动换账号时写入，否则跟随 defaultFrom（邮箱列表可能晚到）。
  const from = pickedFrom || preferredFrom;

  // 每次渲染把最新值同步到 ref：关窗时的落草稿/丢弃判断必须读到「刚刚那一刻」的内容。
  const draftRef = useRef<StoredDraft>({ to: "", cc: "", bcc: "", subject: "", html: "" });
  draftRef.current = {
    to: withPending(toChips, toInput).join(", "),
    cc: withPending(ccChips, ccInput).join(", "),
    bcc: withPending(bccChips, bccInput).join(", "),
    subject,
    html: bodyHtml
  };
  const sessionRef = useRef<Session | null>(session);
  sessionRef.current = session;
  const discardedRef = useRef(false);
  // 编辑器第一次回报的 HTML（schema 规范化过的）才是「刚打开的正文」的准确样子；
  // 用它重建指纹，否则只打开不写的会话也会被当成「有改动」而留下草稿。
  const canonicalRef = useRef(false);

  // 服务端草稿：一个编辑会话一个 UUID；比较对象是「整份 DraftInput」，不再是打开时的种子。
  const draftUuidRef = useRef("");
  const identityRef = useRef("");
  const draftStatusRef = useRef<"editing" | "unknown" | "sent">("editing");
  /** 服务端草稿原有的 sourceId；只在 From 未更换时沿用。 */
  const loadedSourceIdRef = useRef("");
  /** 打开时的发件地址：From 一旦改变就不能再沿用旧账号的 sourceId。 */
  const loadedFromRef = useRef("");
  /** 本次会话真的编辑过（含只改 From、改完又改回初始值）：只用来跳过“从未编辑的新写”。 */
  const editedRef = useRef(false);
  /** 服务器上确实已经有这一行（加载过或 ACK 过）；决定 discard 是否要 DELETE。 */
  const serverDraftRef = useRef(false);
  /** 最近一次 ACK 的整份 payload 指纹（不是本地内容指纹）。 */
  const lastAckRef = useRef("");
  /** 唯一一条串行保存队列（promise 链）；ACK 期间又改，就再存最新整稿。 */
  const queueRef = useRef<Promise<boolean>>(Promise.resolve(true));
  /** 发送决议期间暂停自动保存；已发送/已丢弃后彻底不写回。 */
  const pausedRef = useRef(false);
  const closedRef = useRef(false);
  const loadedRef = useRef(false);
  /** 同步发送锁：在任何 await 之前置位，双击/快捷键只投递一次。 */
  const sendLockRef = useRef(false);
  const sendingRef = useRef(false);
  /** 投递态（持久显示）：已投递待补记 / 结果未知；一旦进入就不再提供发送路径。 */
  const deliveryRef = useRef<DeliveryState | null>(null);
  /** 最近一次写入失败的具体原因（给终态横幅用，不依赖下一帧的 state）。 */
  const lastWriteErrorRef = useRef("");
  /** 切封 / 关窗时递增：迟到的存稿、润色、发送回调按它丢弃。 */
  const sessionEpochRef = useRef(0);
  /** 上一次渲染时弹层是否开着：区分“同一次打开”与“重新点写邮件”。 */
  const wasOpenRef = useRef(false);
  const replyKeyRef = useRef<string | null>(null);
  const bodyHtmlRef = useRef("");
  const bodyTextRef = useRef("");
  const fromRef = useRef("");
  const saveErrorRef = useRef("");
  const recipientsRef = useRef({ to: [] as string[], cc: [] as string[], bcc: [] as string[] });

  bodyHtmlRef.current = bodyHtml;
  bodyTextRef.current = bodyText;
  fromRef.current = from;
  saveErrorRef.current = saveError;
  recipientsRef.current = {
    to: withPending(toChips, toInput),
    cc: withPending(ccChips, ccInput),
    bcc: withPending(bccChips, bccInput)
  };

  const currentStatus = (): "editing" | "unknown" | "sent" =>
    draftStatusRef.current === "sent" ? "sent" : draftStatusRef.current === "unknown" ? "unknown" : "editing";

  /** 换了发件账号就不能再沿用上一份草稿的 sourceId（否则把新账号的稿挂到旧账号下）。 */
  const resolveSourceId = (fromValue: string): string => {
    if (fromValue !== loadedFromRef.current) return fromValue.slice(0, 200);
    return (loadedSourceIdRef.current.trim() || (sourceId ?? "").trim() || fromValue).slice(0, 200);
  };

  /** 当前编辑缓冲 → 整份 DraftInput（同一 draftId 的整稿 upsert，不传 rev）。 */
  const buildDraftInput = (status: "editing" | "unknown" | "sent"): DraftInput | null => {
    const draftIdValue = draftUuidRef.current;
    const fromValue = fromRef.current.trim();
    if (!draftIdValue || !fromValue) return null;
    const recipients = recipientsRef.current;
    return {
      draftId: draftIdValue,
      sourceId: resolveSourceId(fromValue),
      from: fromValue,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: draftRef.current.subject,
      bodyText: bodyTextRef.current,
      bodyHtml: bodyHtmlRef.current,
      status,
      replyToKey: replyKeyRef.current
    };
  };

  const fingerprintOf = (payload: DraftInput | null): string => (payload ? JSON.stringify(payload) : "");

  /** 本机副本要记住的投递终态：恢复时据此继续禁重发。 */
  const mirrorStatus = (): StoredDraftMeta["status"] => {
    if (deliveryRef.current?.kind === "unknown") return "unknown";
    if (deliveryRef.current?.kind === "delivered_unrecorded") return "delivered_unrecorded";
    return "editing";
  };

  /** 「刚打开时本该是什么样」：只给“是否真的编辑过”的闸门用，不再决定“要不要存”。 */
  const isPristineNow = (): boolean => {
    const current = sessionRef.current;
    return !current || JSON.stringify(draftRef.current) === current.fingerprint;
  };

  /** 正文里有没有真正值得建稿的内容（新写被清空后不凭空建空稿）。 */
  const hasDraftContent = (): boolean => {
    const recipients = recipientsRef.current;
    return Boolean(
      recipients.to.length ||
        recipients.cc.length ||
        recipients.bcc.length ||
        draftRef.current.subject.trim() ||
        // bodyText 由编辑器 onChange 维护，不必每次渲染都去解析一遍 HTML。
        bodyTextRef.current.trim()
    );
  };

  /** 还有没写回的改动：整份 DraftInput 与最近一次 ACK 比（含 From / sourceId / 空正文）。 */
  const hasUnsavedChanges = (): boolean => {
    if (closedRef.current || !loadedRef.current) return false;
    // 从未编辑且从未建稿的新写：关闭/标脏都不算“未保存”（没有要存的东西）。
    if (!editedRef.current && !serverDraftRef.current) return false;
    const payload = buildDraftInput(currentStatus());
    return Boolean(payload) && fingerprintOf(payload) !== lastAckRef.current;
  };

  /** 自动保存的适用范围：只有“从未编辑且无服务端稿的新写”才是空的，其余一律按差异保存。 */
  const shouldAutoSave = (): boolean => {
    if (closedRef.current || pausedRef.current || !loadedRef.current) return false;
    // 投递终态（待补记 / 结果未知）：不再写回编辑内容。
    if (deliveryRef.current) return false;
    if (!editedRef.current) return false;
    if (!serverDraftRef.current && !hasDraftContent()) return false;
    return hasUnsavedChanges();
  };

  const placeholderText = L(
    `输入正文内容…（支持 ${SEND_SHORTCUT} 发送）`,
    `Write your message… (${SEND_SHORTCUT} to send)`
  );

  /** 懒加载的编辑器不一定已经挂上：有限次重试（~0.5s），出现后把光标放进正文。 */
  function focusEditorSoon(attempt = 0) {
    if (editorRef.current) {
      editorRef.current.focus();
      return;
    }
    if (attempt >= 12) return;
    window.setTimeout(() => focusEditorSoon(attempt + 1), 40);
  }

  /* ---------- session lifecycle: 每次打开都恢复 / 初始化同一份草稿 ---------- */

  /**
   * 草稿箱条目：服务端正文才是真源，本机恢复副本不覆盖它。
   * bodyHtml 为空而 bodyText 有内容时按纯文本恢复（转义后的段落），绝不把有正文的稿显示成空稿。
   */
  function applyServerDraft(loaded: Draft, localKey: string): void {
    const seedHtml = (loaded.bodyHtml ?? "").trim()
      ? loaded.bodyHtml
      : loaded.bodyText.trim()
        ? textToParagraphHtml(loaded.bodyText)
        : "";
    const seedText = loaded.bodyText.trim() || htmlToText(seedHtml);
    const fresh: StoredDraft = {
      to: loaded.to.join(", "),
      cc: loaded.cc.join(", "),
      bcc: loaded.bcc.join(", "),
      subject: loaded.subject,
      html: seedHtml
    };
    loadedSourceIdRef.current = loaded.sourceId;
    loadedFromRef.current = loaded.from.trim();
    replyKeyRef.current = loaded.replyToKey ?? replyToKey ?? null;
    setDraftReplyKey(replyKeyRef.current);
    // 服务端只把 status 当标签：读回来的 'unknown' 不能降级成 editing（那会看似可重发）。
    draftStatusRef.current = loaded.status === "unknown" ? "unknown" : "editing";
    if (loaded.status === "unknown") {
      const state: DeliveryState = {
        kind: "unknown",
        reason: L(
          "这份草稿上次投递结果未知（可能已送出）。请先到「已发送」核对；本窗口不提供重发。",
          "This draft's last delivery outcome is unknown (it may have gone out). Check Sent first; this window offers no resend."
        )
      };
      deliveryRef.current = state;
      setDelivery(state);
    }
    // 读回来的这一份就是服务端最近一次 ACK 的整份快照：用同一口径生成指纹。
    lastAckRef.current = JSON.stringify({
      draftId: draftUuidRef.current,
      sourceId: resolveSourceId(loaded.from.trim()),
      from: loaded.from,
      to: loaded.to,
      cc: loaded.cc,
      bcc: loaded.bcc,
      subject: loaded.subject,
      bodyText: seedText,
      bodyHtml: seedHtml,
      status: currentStatus(),
      replyToKey: replyKeyRef.current
    });
    setSession({ id: localKey, fresh, fingerprint: JSON.stringify(fresh), seedHtml, seedText });
    setToChips(loaded.to);
    setToInput("");
    setCcChips(loaded.cc);
    setCcInput("");
    setBccChips(loaded.bcc);
    setBccInput("");
    setShowCc(loaded.cc.length > 0);
    setShowBcc(loaded.bcc.length > 0);
    setSubject(loaded.subject);
    setBodyHtml(seedHtml);
    setBodyText(seedText);
    if (loaded.from) setPickedFrom(loaded.from);
    loadedRef.current = true;
    setDraftLoaded(true);
    editedRef.current = false;
    // 读回来的这一份就是服务端最后 ACK 的版本，直接显示“已保存 + 时间”，不伪造未保存状态。
    setSavePhase("saved");
    setSavedAt(loaded.updatedAt ?? null);
    if (loaded.to.length > 0) focusEditorSoon();
  }

  /** 一次串行写入：发送整份 payload，ACK 后记指纹并通知摘要；ACK 期间又改则续存最新。 */
  async function writeDraft(payload: DraftInput, token: string = identityRef.current): Promise<boolean> {
    const fp = fingerprintOf(payload);
    if (fp === lastAckRef.current) return true;
    // 已丢弃 / 已投递的会话不再产生编辑写入；只有终态回写（sent / unknown）还能落库。
    if (closedRef.current && payload.status === "editing") return false;
    // 上一个会话排队但未执行的写入：直接作废，绝不写进新草稿。
    if (identityRef.current !== token) return false;
    setSavePhase("saving");
    try {
      const { item } = await saveDraft(payload);
      // 列表只需要摘要：不把 bodyText/bodyHtml 塞回 shell；回调异常不影响写入事实。
      safeNotify(() => onDraftSaved?.(draftSummaryOf(item)));
      // 旧会话的迟到 ACK：不碰新编辑器的指纹/状态，也不当成新稿的已保存。
      if (identityRef.current !== token) return true;
      serverDraftRef.current = true;
      lastAckRef.current = fp;
      lastWriteErrorRef.current = "";
      setSavePhase("saved");
      setSavedAt(item.updatedAt ?? null);
      setSaveError("");
      if (payload.status === "sent") {
        serverDraftRef.current = false;
        safeNotify(() => onDraftDeleted?.(payload.draftId));
      } else if (payload.status === "unknown") {
        draftStatusRef.current = "unknown";
      }
      // ACK 期间又编辑过：立刻把最新整稿排到同一队列末尾（只续存最新值）。
      if (!closedRef.current && !pausedRef.current) {
        const latest = buildDraftInput(currentStatus());
        if (latest && fingerprintOf(latest) !== fp) void enqueue(latest);
      }
      return true;
    } catch (error) {
      if (identityRef.current !== token) return false;
      const message = error instanceof Error ? error.message : String(error);
      lastWriteErrorRef.current = message;
      // 410 = 已删除/已发送的草稿不接受迟到写入：停止写回，绝不用编辑缓存复活它。
      if (error instanceof ApiError && error.status === 410) {
        closedRef.current = true;
        setSavePhase("error");
        setSaveError(
          L(
            "这份草稿已在别处发送或删除，本窗口不再写回；内容仍在编辑器里，可复制后另存。",
            "This draft was sent or deleted elsewhere, so it is no longer written back. The text stays in the editor."
          )
        );
        return false;
      }
      setSavePhase("error");
      setSaveError(message);
      return false;
    }
  }

  /** 唯一保存入口：同一条 promise 队列串行；晚到的调用排在后面，不会插队。 */
  function enqueue(payload: DraftInput): Promise<boolean> {
    // 入队时就锁住会话：队列执行时若已切封，这笔写入直接作废。
    const token = identityRef.current;
    const task = queueRef.current
      .then(() => (identityRef.current === token ? writeDraft(payload, token) : false))
      .catch(() => false);
    queueRef.current = task;
    return task;
  }

  /** 把当前编辑缓冲存成终态（sent / unknown），始终同一个 draftId。 */
  function enqueueTerminal(status: "sent" | "unknown"): Promise<boolean> {
    const payload = buildDraftInput(status);
    return payload ? enqueue(payload) : Promise.resolve(false);
  }

  /**
   * flush 当前未保存的最快照：显式存草稿 / 收起 / 关闭 / 发送前共用同一条队列，
   * 只有 ACK 才算成功；失败时调用方必须停在编辑器里。
   */
  async function flushLatest(): Promise<boolean> {
    const payload = buildDraftInput(currentStatus());
    if (!payload) return true;
    if (fingerprintOf(payload) === lastAckRef.current) return true;
    // 从未编辑、也从未建稿的新写：没有要存的东西，不凭空建空草稿。
    if (!editedRef.current && !serverDraftRef.current) return true;
    return enqueue(payload);
  }

  /**
   * 外壳把弹层切掉（切视图 / 外壳自己的 Escape）时的最后一次 flush：
   * 外壳已同步关窗，这里无法 await；仍用同一个 draftId 把最后快照排进队列，
   * 失败只能靠本机恢复副本，绝不谎报已同步。
   */
  function flushOnClose(): void {
    if (!loadedRef.current || discardedRef.current || pausedRef.current || closedRef.current) return;
    if (deliveryRef.current) return;
    const payload = buildDraftInput(currentStatus());
    if (!payload || fingerprintOf(payload) === lastAckRef.current) return;
    if (!editedRef.current && !serverDraftRef.current) return;
    void enqueue(payload);
  }

  useEffect(() => {
    setFromOpen(false);
    setColorOpen(false);
    setLinkOpen(false);
    setGuard(null);
    setDiscardOpen(false);
    setDiscardError("");
    setSending(false);
    setMinimized(false);
    setFmt(NO_FMT);
    setSavePhase("idle");
    setSaveError("");
    setSavedAt(null);
    setPolish(null);
    setPolishError("");
    setPolishNote("");
    setPolishBusy(false);
    setLoadError("");

    if (!open) {
      // 外壳把弹层关了（Escape / 切视图）：把草稿原样留档，绝不静默丢弃；只有显式丢弃才 drop。
      // 注意：这里不改 discardedRef —— StrictMode 会把 effect 跑两次，重置它会让刚被丢弃的草稿复活。
      const previous = sessionRef.current;
      if (previous && !discardedRef.current) {
        writeStoredDraft(
          draftStorageKey(previous.id),
          { ...draftRef.current, draftId: draftUuidRef.current, acked: serverDraftRef.current, status: mirrorStatus() },
          JSON.stringify(draftRef.current) === previous.fingerprint && !serverDraftRef.current
        );
        // 外壳驱动的关窗也 flush 一次（本机副本只是兵底，不是草稿箱）。
        flushOnClose();
      }
      setSession(null);
      setDraftLoaded(!draftId);
      loadedRef.current = false;
      wasOpenRef.current = false;
      sessionEpochRef.current += 1;
      return;
    }

    discardedRef.current = false;
    canonicalRef.current = false;
    pausedRef.current = false;
    closedRef.current = false;
    sendLockRef.current = false;
    sendingRef.current = false;
    sessionEpochRef.current += 1;
    // 这一次是“重新打开”还是同一打开的后续渲染：只有前者才重新分配新写 UUID。
    const isFreshOpen = !wasOpenRef.current;
    wasOpenRef.current = true;
    editedRef.current = false;
    deliveryRef.current = null;
    setDelivery(null);

    // 会话身份：草稿箱条目按 id；回复按原信；新写每次打开都算独立新稿（不复用上一封的 UUID）。
    const identity = draftId
      ? `draft:${draftId}`
      : mode === "new"
        ? "new"
        : `${mode}:${replyToKey ?? replyKey}`;
    const localKey = `${identity}@${(from || preferredFrom).toLowerCase()}`;
    // 本机恢复副本带着草稿身份：未同步过的接着用同一个 id（同稿恢复）；已同步的归草稿箱，
    // 新写重新分配 UUID（否则关窗后再写会覆盖上一封）。投递终态（unknown / 已投递待补记）的副本
    // 必须恢复成同一份稿并禁重发，不能变成一封可再发的新稿。
    const mirror = readStoredDraft(draftStorageKey(localKey));
    const mirrorTerminal = mirror?.status === "unknown" || mirror?.status === "delivered_unrecorded";
    const adoptMirror =
      Boolean(mirror?.draftId) && (mode !== "new" || mirror?.acked !== true || mirrorTerminal);
    const freshNewOpen = mode === "new" && isFreshOpen;
    if (identityRef.current !== identity || freshNewOpen) {
      identityRef.current = identity;
      draftUuidRef.current = draftId ?? (adoptMirror ? (mirror?.draftId as string) : uuidV4());
      draftStatusRef.current = "editing";
      serverDraftRef.current = draftId ? true : adoptMirror ? Boolean(mirror?.acked) : false;
      lastAckRef.current = "";
      replyKeyRef.current = replyToKey ?? replyTarget?.replyToKey ?? null;
      loadedSourceIdRef.current = "";
      loadedFromRef.current = (from || preferredFrom).trim();
      queueRef.current = Promise.resolve(true);
    }
    setDraftReplyKey(replyKeyRef.current);
    // 打开时的发件地址：From 一旦改变就不能再沿用旧账号的 sourceId（草稿自己的 from 在载入时覆盖它）。
    loadedFromRef.current = (from || preferredFrom).trim();

    // 本机副本里记的投递终态：恢复成持续态并禁重发（不等服务端 GET 也知道不能重投）。
    if (!draftId && adoptMirror && mirrorTerminal) {
      const state: DeliveryState =
        mirror.status === "unknown"
          ? {
              kind: "unknown",
              reason: L(
                "这份草稿上次投递结果未知（可能已送出）。请先到「已发送」核对；本窗口不提供重发。",
                "This draft's last delivery outcome is unknown (it may have gone out). Check Sent first; this window offers no resend."
              )
            }
          : {
              kind: "delivered_unrecorded",
              reason: L("上次已确认投递，但草稿状态未能写完", "the mail was delivered last time, but the draft state could not be written")
            };
      deliveryRef.current = state;
      setDelivery(state);
      closedRef.current = state.kind === "delivered_unrecorded";
      // 未知态也必须继续以 unknown 落库，不能被后续编辑降回 editing。
      if (state.kind === "unknown") draftStatusRef.current = "unknown";
    }

    if (draftId) {
      // 先 GET 正文再允许编辑/发送：失败（404/网络）都不静默新建空稿，也不会用上一封的表单发送。
      loadedRef.current = false;
      setDraftLoaded(false);
      const epoch = sessionEpochRef.current;
      let cancelled = false;
      void (async () => {
        try {
          const loaded = await getDraft(draftId);
          if (cancelled || sessionEpochRef.current !== epoch) return;
          applyServerDraft(loaded, localKey);
        } catch (error) {
          if (cancelled || sessionEpochRef.current !== epoch) return;
          const missing = error instanceof ApiError && error.status === 404;
          loadedRef.current = false;
          setLoadError(
            missing
              ? L(
                  "这份草稿已不存在（可能已发送或已删除）。请回草稿箱重新选择，不会自动新建一份空草稿。",
                  "This draft no longer exists (sent or deleted). Pick another one in Drafts — no empty draft is created here."
                )
              : error instanceof Error
                ? error.message
                : String(error)
          );
          if (missing) safeNotify(() => onDraftDeleted?.(draftId));
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    const quoteHtml = replyTarget ? buildQuoteHtml(replyTarget, lang) : "";
    // AI 回复建议（"带入回复写信"）是显式动作：它作为正文种子，优先于本机恢复副本。
    const suggestion = (initialBodyText ?? replyTarget?.initialBodyText ?? "").trim();
    const suggestionHtml = suggestion ? textToParagraphHtml(suggestion) : "";
    const fresh: StoredDraft = {
      to: replyTarget ? splitRecipients(replyTarget.to).join(", ") : "",
      cc: "",
      bcc: "",
      subject: (replyTarget?.subject ?? "").trim(),
      html: `${suggestionHtml}${quoteHtml}`
    };
    const values: StoredDraft =
      mirror && adoptMirror && !suggestion
        ? { to: mirror.to, cc: mirror.cc, bcc: mirror.bcc, subject: mirror.subject, html: mirror.html }
        : fresh;
    const seedText = htmlToText(values.html);
    setSession({
      id: localKey,
      fresh,
      fingerprint: JSON.stringify(fresh),
      seedHtml: values.html,
      seedText
    });
    loadedRef.current = true;
    setDraftLoaded(true);
    setToChips(splitRecipients(values.to));
    setToInput("");
    setCcChips(splitRecipients(values.cc));
    setCcInput("");
    setBccChips(splitRecipients(values.bcc));
    setBccInput("");
    setShowCc(Boolean(values.cc.trim()));
    setShowBcc(Boolean(values.bcc.trim()));
    setSubject(values.subject);
    setBodyHtml(values.html);
    setBodyText(seedText);
    // 收件人已经填好 → 光标直接落在正文开头（参考 ComposeWindow.tsx:202-208 的同一个判断）。
    if (splitRecipients(values.to).length > 0) focusEditorSoon();
  }, [open, replyKey, draftId, replyToKey, initialBodyText, sourceId]);

  // 打字期间：本机恢复副本 + 服务端草稿（400ms 防抖，串行队列，ACK 期间又改只存最新整稿）。
  useEffect(() => {
    if (!open || !session || discardedRef.current) return;
    const timer = window.setTimeout(() => {
      writeStoredDraft(
        draftStorageKey(session.id),
        { ...draftRef.current, draftId: draftUuidRef.current, acked: serverDraftRef.current, status: mirrorStatus() },
        JSON.stringify(draftRef.current) === session.fingerprint && !serverDraftRef.current
      );
      if (shouldAutoSave()) {
        const payload = buildDraftInput(currentStatus());
        if (payload) void enqueue(payload);
      }
    }, 400);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, session, draftLoaded, bodyHtml, subject, from, toChips, toInput, ccChips, ccInput, bccChips, bccInput]);

  // 编辑印记：一旦真的改过（含只改 From / 改完又改回初始值）就永不清零。
  // 只有“从未编辑且没有服务端稿的新写”才允许跳过保存。
  useEffect(() => {
    if (!open || !session) return;
    if (editedRef.current) return;
    // 打开那一帧 bodyHtml 还是上一封的：等新内容真正落地（或编辑器已回报）再判断。
    if (bodyHtml !== session.seedHtml && !canonicalRef.current) return;
    if (!isPristineNow() || fromRef.current !== loadedFromRef.current) editedRef.current = true;
  }, [open, session, bodyHtml, subject, from, toChips, toInput, ccChips, ccInput, bccChips, bccInput]);

  // 投递中 / 已进入终态：正文冻结（contenteditable=false），避免“发出去的内容”与屏幕上后来的改动不一致。
  useEffect(() => {
    if (!open) return;
    const editable = panelRef.current?.querySelector<HTMLElement>(".rt-content");
    if (!editable) return;
    const frozen = sending || Boolean(delivery);
    editable.setAttribute("contenteditable", frozen ? "false" : "true");
    editable.setAttribute("aria-disabled", frozen ? "true" : "false");
  }, [open, sending, delivery, session?.id, draftLoaded]);

  // 打开且没收起时锁住页面滚动（弹层背后不该还能滚）。
  useEffect(() => {
    if (!open || minimized) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [open, minimized]);

  // App 可能已经在别处挂了 sonner 的 <Toaster>：只在确实没有时才自带一个，免得弹两次。
  useEffect(() => {
    if (!open) return;
    setOwnToaster(!document.querySelector("[data-sonner-toaster]"));
  }, [open]);

  // 焦点：展开时记住是谁点的（关窗还给它），并把焦点送进面板；收起/关闭时不抢。
  useEffect(() => {
    if (!open || minimized) return;
    const panel = panelRef.current;
    if (!panel) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !panel.contains(active)) openerRef.current = active;
    const frame = window.requestAnimationFrame(() => {
      const current = document.activeElement;
      if (current instanceof HTMLElement && panel.contains(current)) return;
      // 收件人还空着 → 焦点落在收件人框（回复已在会话开始时 focusEditorSoon 排到正文）。
      if (toInputRef.current && !toInputRef.current.value) {
        toInputRef.current.focus({ preventScroll: true });
        return;
      }
      const first = focusablesIn(panel)[0];
      (first ?? panel).focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, minimized]);

  // 关闭时把焦点还给当初的触发者（shell 里的「写邮件」按钮等）。
  useEffect(() => {
    if (!open) return;
    return () => {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [open]);

  // 浮层（字色/链接）点外面收起；发件人用的是 Radix Popover，自带 dismiss。
  useEffect(() => {
    if (!colorOpen && !linkOpen) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (colorOpen && colorRef.current && !colorRef.current.contains(target)) setColorOpen(false);
      if (linkOpen && linkRef.current && !linkRef.current.contains(target)) setLinkOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [colorOpen, linkOpen]);

  /* ---------- editor wiring ---------- */

  const handleEditorChange = useCallback((html: string) => {
    setBodyHtml(html);
    setBodyText(editorRef.current?.getText() ?? htmlToText(html));
    if (canonicalRef.current) return;
    canonicalRef.current = true;
    setSession((previous) => {
      if (!previous) return previous;
      const fresh = { ...previous.fresh, html };
      return { ...previous, fresh, fingerprint: JSON.stringify(fresh) };
    });
  }, []);

  const handleEditorState = useCallback((next: RichFmt) => setFmt(next), []);

  const runFormat = (cmd: string, value?: string) => {
    editorRef.current?.run(cmd, value);
  };

  const insertLink = () => {
    const raw = linkValue.trim();
    if (!raw) {
      runFormat("unlink");
      setLinkOpen(false);
      return;
    }
    // Link 扩展只接受带协议的 URL / mailto；裸域名补 https:// 之后才真能落成链接。
    const href = /^(https?:\/\/|mailto:)/i.test(raw) ? raw : `https://${raw}`;
    runFormat("createLink", href);
    setLinkOpen(false);
  };

  /* ---------- panel keyboard: Tab 循环 + 本地 Esc（外壳的 window-capture Esc 见报告） ---------- */

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      // 本地先收自己这一层：浮层 → 丢弃确认条 → 收起。
      if (fromOpen) { setFromOpen(false); return; }
      if (colorOpen) { setColorOpen(false); return; }
      if (linkOpen) { setLinkOpen(false); return; }
      if (discardOpen) { setDiscardOpen(false); return; }
      // 阻止外层 Esc 直接关窗：这里要先 flush；保存失败就停在编辑器里（不谎报已关）。
      event.preventDefault();
      event.stopPropagation();
      if (delivery || sending) return;
      void keepAndMinimize();
      return;
    }
    // 原生浮层（Radix 门户）自己管 Tab；确认条上也不该把 Tab 锁在正文里。
    if (event.key !== "Tab" || fromOpen || discardOpen) return;
    const nodes = focusablesIn(panelRef.current);
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    const inside = active instanceof HTMLElement && panelRef.current?.contains(active);
    if (event.shiftKey) {
      if (!inside || active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  /* ---------- send ---------- */

  const resolvedTo = withPending(toChips, toInput);
  const resolvedCc = withPending(ccChips, ccInput);
  const resolvedBcc = withPending(bccChips, bccInput);

  /**
   * 本站发信接口没有附件字段（src/server/routes/send.ts:6-14），所以主题/正文一旦提到附件，
   * 必须先让人看见这句话再决定。回复/转发的正文里含引用原文，故先克隆 DOM 摘掉 <blockquote>，
   * 只扫描「本次自己写的」段落 —— 既不误报，也不因为摘引用而漏掉用户新写的正文。
   */
  const attachmentWarnings = (): string[] => {
    const html = editorRef.current?.innerHTML ?? bodyHtml;
    // 只有回复/转发才会在正文里预置引用块；新写邮件里的引用是用户自己敲的，不能摘。
    const authored = htmlToText(html, mode !== "new");
    if (!ATTACHMENT_INTENT.test(`${subject}\n${authored}`)) return [];
    return [
      L(
        "主题/正文提到了附件，但本站发信接口没有附件字段 —— 对方收不到任何文件，也不会看到「已附带」。",
        "The subject/body mentions an attachment, but this send API has no attachment field — the recipient gets no file and nothing will claim one is attached."
      )
    ];
  };

  async function handleSend(force = false) {
    // 同步锁：在任何 await 之前置位；双击 / Ctrl+Enter / 附件确认都只投递一次。
    if (sendLockRef.current || sendingRef.current) return;
    // 投递终态（已投递待补记 / 结果未知）后不再提供任何发送路径。
    if (deliveryRef.current) {
      toast.error(
        L(
          "本窗口已进入「待补记 / 结果未知」状态，不会重发。请先到「已发送」核对，需要时另写一封。",
          "This window is in a delivered/unknown state and will not resend. Check Sent, then compose a new mail if needed."
        )
      );
      return;
    }
    if (!draftLoaded || loadError) {
      toast.error(L("草稿还没准备好，不能发送", "The draft is not ready to send yet"));
      return;
    }
    if (!from) {
      toast.error(L("请选择发件邮箱", "Pick a sender first"));
      return;
    }
    if (resolvedTo.length === 0) {
      toast.error(L("请至少填写一位收件人", "Add at least one recipient"));
      toInputRef.current?.focus();
      return;
    }
    const incomplete = [...resolvedTo, ...resolvedCc, ...resolvedBcc].find(incompleteAddress);
    if (incomplete) {
      toast.error(L(`请核对收件地址「${incomplete}」`, `Check the address “${incomplete}”`));
      return;
    }
    if (!subject.trim()) {
      toast.error(L("请填写主题", "Add a subject"));
      subjectRef.current?.focus();
      return;
    }
    if (!force) {
      const reasons = attachmentWarnings();
      if (reasons.length) {
        setGuard({ reasons });
        toast.warning(L("发送前请确认附件", "Confirm the attachment before sending"));
        return;
      }
    }
    setGuard(null);
    sendLockRef.current = true;
    sendingRef.current = true;
    setSending(true);
    // 发送决议期间冻结自动保存与关闭路径：只允许 queued flush → 投递 → 终态回写。
    pausedRef.current = true;
    const epoch = sessionEpochRef.current;
    const draftIdAtSend = draftUuidRef.current;
    const replyKeyAtSend = replyKeyRef.current;
    // 富文本统一按 HTML 发：/api/send 的 body + html=true 就是这个语义。
    const html = editorRef.current?.innerHTML ?? bodyHtml;
    const payload: SendMailInput = { from, to: resolvedTo, subject: subject.trim(), body: html, html: true };
    if (resolvedCc.length) payload.cc = resolvedCc;
    if (resolvedBcc.length) payload.bcc = resolvedBcc;
    // 投递事实独立记录：回调 / 终态回写出错时，绝不能回退成“未知/可重发”。
    let delivered = false;

    try {
      // 1) 先把最新整稿 ACK 到服务端（同一 draftId），ACK 失败就不投递：
      //    这样“投递成功但服务器上没有这一行/内容是旧的”不可能发生。
      const saved = await flushLatest();
      if (!saved) {
        toast.error(saveErrorRef.current || L("草稿没能保存，尚未发送", "The draft could not be saved — nothing was sent"));
        return;
      }
      if (sessionEpochRef.current !== epoch) return;   // 切封了：不投递上一封
      // 2) 单次投递。
      await sendMail(payload);
      delivered = true;
      // 3) 已明确投递：立刻锁住编辑与保存，同 id 回写 status:'sent'（哪怕之前从未 ACK 过）。
      closedRef.current = true;
      draftStatusRef.current = "sent";
      // 壳的回调抛错也不能把“已投递”变成“未知”，更不能触发第二次投递。
      safeNotify(() => onSent?.({ replyToKey: replyKeyAtSend ?? null }));
      let marked = false;
      if (draftIdAtSend) {
        marked = await enqueueTerminal("sent");
      }
      if (marked) {
        const current = sessionRef.current;
        if (current) dropStoredDraft(draftStorageKey(current.id));
        discardedRef.current = true;
        identityRef.current = "";
        toast.success(
          mode === "forward"
            ? L("转发已发送", "Forwarded")
            : mode === "reply"
              ? L("回复已发送", "Reply sent")
              : L("邮件已发送", "Mail sent")
        );
        onOpenChange(false);
        return;
      }
      // 4) 已投递但终态没写回：持久可见地留在编辑器里，只提供“重试补记”，绝不提供再发。
      const state: DeliveryState = {
        kind: "delivered_unrecorded",
        reason: lastWriteErrorRef.current || L("草稿状态回写失败", "the draft status write failed")
      };
      deliveryRef.current = state;
      setDelivery(state);
      setMinimized(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 已知的一类服务端拒绝：临时邮箱源不走 /api/send，也不接受 cc/bcc（api.ts:352-356）。
      const tempCcBcc = (resolvedCc.length > 0 || resolvedBcc.length > 0) && /cc\/bcc/i.test(message);
      // 4xx = 服务端明确拒绝，肯定没发出；其余（断网/超时/5xx）= 结果未知，绝不自动重发。
      const rejected = !delivered && (tempCcBcc || (error instanceof ApiError && error.status >= 400 && error.status < 500));
      if (delivered) {
        // 投递已确认：后续只有终端回写/回调可能抛错；绝不回退成“投递未知”，也不得重发。
        const state: DeliveryState = {
          kind: "delivered_unrecorded",
          reason: lastWriteErrorRef.current || message
        };
        deliveryRef.current = state;
        setDelivery(state);
        setMinimized(false);
        toast.warning(
          L(
            "邮件已投递，但草稿状态没写完；本窗口不会重发，只可重试补记。",
            "The mail was delivered, but the draft state did not finish; this window never resends — only the record can be retried."
          )
        );
        return;
      }
      if (!rejected) {
        // 结果未知：等 unknown 真的 ACK 后再报状态；无论成败都进入持久未知态，禁重发。
        draftStatusRef.current = "unknown";
        const recorded = draftIdAtSend ? await enqueueTerminal("unknown") : false;
        const state: DeliveryState = {
          kind: "unknown",
          reason: recorded
            ? L("投递结果未知，草稿已标为「结果未知」", "outcome unknown — the draft is marked unknown")
            : L("投递结果未知，且草稿状态也未能写回", "outcome unknown — the draft status could not be written either")
        };
        deliveryRef.current = state;
        setDelivery(state);
      }
      toast.error(
        tempCcBcc
          ? L(
              "临时邮箱源不支持抄送/密送：请清空 Cc/Bcc 后再发，或改用 claw 子邮箱。",
              "Temp-mail sources cannot take Cc/Bcc — clear them and resend, or switch to a claw mailbox."
            )
          : rejected
            ? message
            : L(
                "投递结果未知：请求在返回前中断，服务端可能已送出。请先到「已发送」核对；本窗口不会重发。",
                "Delivery outcome unknown: the request broke before a reply. Check Sent first — this window will not resend."
              )
      );
    } finally {
      // 清锁只在“没有进入终态/未投递”时允许再次发送；终态由 deliveryRef 拦住。
      if (!deliveryRef.current) pausedRef.current = false;
      sendingRef.current = false;
      sendLockRef.current = false;
      setSending(false);
    }
  }

  // 发送快捷键走 window 捕获阶段：TipTap 的 HardBreak 把 Mod-Enter 绑成了换行，
  // 只有捕获 + stopPropagation 才能在它之前接管（否则正文里会先多一个 <br>）。
  const sendRef = useRef(handleSend);
  sendRef.current = handleSend;
  useEffect(() => {
    if (!open || minimized) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      // 冻结态（投递中 / 已投递待补记 / 结果未知 / 草稿未就绪）：快捷键也不能再发一次。
      if (sendingRef.current || deliveryRef.current || !loadedRef.current) {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
      void sendRef.current(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, minimized, delivery, sending]);

  /* ---------- close paths: 显式丢弃 / 收起保稿 ---------- */

  /** 显式「存草稿」：取消防抖，flush 同一条队列，等 ACK 才报已保存。 */
  async function manualSave() {
    if (sendingRef.current || deliveryRef.current || !draftLoaded || closedRef.current) return;
    if (!editedRef.current && !serverDraftRef.current) {
      toast.info(L("先写点什么再存草稿", "Write something first"));
      return;
    }
    const hadChanges = hasUnsavedChanges();
    const ok = await flushLatest();
    if (ok) {
      toast.success(hadChanges ? L("草稿已保存", "Draft saved") : L("草稿已是最新版本", "The draft is already up to date"));
    } else {
      toast.error(saveErrorRef.current || L("草稿保存失败", "Draft save failed"));
    }
  }

  /** 收起：先 flush 等 ACK，失败就留在展开态（不把“没存上”伪装成已关窗）。 */
  async function keepAndMinimize() {
    setMinimized(false);
    const ok = await flushLatest();
    if (!ok) {
      toast.error(
        L(
          "草稿保存失败，仍在编辑器里（可点「存草稿」重试）。",
          "The draft did not save; it is still in the editor (retry with Save draft)."
        )
      );
      return;
    }
    setDiscardOpen(false);
    setMinimized(true);
  }

  /** 只重试“把 sent 写回”，绝不重发邮件；成功后关闭窗口。 */
  async function retryDeliveryRecord() {
    if (sendingRef.current) return;
    if (deliveryRef.current?.kind !== "delivered_unrecorded") return;
    const ok = await enqueueTerminal("sent");
    if (!ok) {
      const state: DeliveryState = {
        kind: "delivered_unrecorded",
        reason: lastWriteErrorRef.current || deliveryRef.current.reason
      };
      deliveryRef.current = state;
      setDelivery(state);
      toast.error(L("补记仍未成功，可稍后重试（不会重发邮件）", "The record still failed — retry later (nothing is resent)"));
      return;
    }
    const current = sessionRef.current;
    if (current) dropStoredDraft(draftStorageKey(current.id));
    discardedRef.current = true;
    identityRef.current = "";
    toast.success(L("已补记「已发送」，草稿已从草稿箱移除", "Sent state recorded; the draft left the drafts list"));
    onOpenChange(false);
  }

  /**
   * 关闭但不写回、不删除：服务端保留上一次 ACK 的版本。
   * 本机副本也保留（带 draftId/acked/终态），重开时才能接着同一份稿，而不是覆盖或另建一份。
   */
  const closeKeepingServerCopy = () => {
    const current = sessionRef.current;
    if (current) {
      writeStoredDraft(
        draftStorageKey(current.id),
        { ...draftRef.current, draftId: draftUuidRef.current, acked: serverDraftRef.current, status: mirrorStatus() },
        false
      );
    }
    discardedRef.current = true;
    closedRef.current = true;
    setDiscardOpen(false);
    setDiscardError("");
    onOpenChange(false);
  };

  /**
   * 显式丢弃 = 删除服务端草稿（若已建稿）。
   * 先排空队列（首写可能还在飞），ACK 成功后才 DELETE；删不掉就留在编辑器里。
   */
  const discardDraft = () => {
    const sentDraftId = draftUuidRef.current;
    const finish = () => {
      const current = sessionRef.current;
      if (current) dropStoredDraft(draftStorageKey(current.id));
      discardedRef.current = true;
      identityRef.current = "";
      setDiscardOpen(false);
      setDiscardError("");
      onOpenChange(false);
    };
    void (async () => {
      // 先把最新整稿排空（首写可能还在飞），ACK 成功后才允许删除，避免 DELETE 404 后留下迟到 POST。
      const drained = await flushLatest().catch(() => false);
      if (drained === false) {
        setDiscardError(
          saveErrorRef.current || L("还有改动未能保存，草稿未删除", "unsaved changes could not be written; nothing was deleted")
        );
        return;
      }
      // 排空之后才锁：既不让新的自动保存继续写，也不影响刚才那次 drain。
      closedRef.current = true;
      if (!sentDraftId || !serverDraftRef.current) {
        finish();
        return;
      }
      try {
        await deleteDraft(sentDraftId);
        serverDraftRef.current = false;
        safeNotify(() => onDraftDeleted?.(sentDraftId));
        finish();
      } catch (error) {
        // 删不掉就不能关窗：否则用户以为草稿没了，其实还在草稿箱。
        closedRef.current = false;
        setDiscardError(error instanceof Error ? error.message : String(error));
      }
    })();
  };

  /**
   * 头部/草稿条的 ×：有未写回的改动就先问一句；
   * 用户选“保存草稿，收起”时等 ACK，失败就留在编辑器里。
   */
  const requestClose = () => {
    if (sendingRef.current) {
      toast.error(L("正在发送，请等结果出来再关窗", "Sending — wait for the result before closing"));
      return;
    }
    if (!hasUnsavedChanges()) {
      // 已保存 / 未改动关闭 ≠ 删除：服务端草稿保持原样；本机副本也留着（带 draftId），
      // 重开同一份回复时才能接着同一份稿，而不是拿空表单覆盖它。
      const current = sessionRef.current;
      if (current) {
        writeStoredDraft(
          draftStorageKey(current.id),
          { ...draftRef.current, draftId: draftUuidRef.current, acked: serverDraftRef.current, status: mirrorStatus() },
          false
        );
      }
      discardedRef.current = true;
      onOpenChange(false);
      return;
    }
    // 收起状态下确认条在隐藏的卡片里，先把面板展开再问。
    setMinimized(false);
    setDiscardOpen(true);
  };

  /* ---------- AI 润色：先预览，显式采用才改稿（绝不自动写回/发送） ---------- */

  /** 把「作者正文」与「引用区」分开：引用块连同上面那句“xxx 写道：”都不送模型。 */
  const authoredHtmlNow = (): string => {
    const html = editorRef.current?.innerHTML ?? bodyHtmlRef.current;
    return mode === "new" ? html : splitAuthoredHtml(html).authored;
  };
  const authoredText = (): string => htmlToText(authoredHtmlNow());

  async function runPolish(tone: AssistTone) {
    if (polishBusy || sendingRef.current || deliveryRef.current) return;
    const snapshot = authoredText();
    if (!snapshot.trim()) {
      toast.error(L("正文还是空的，先写点内容再润色", "Write something first"));
      return;
    }
    const epoch = sessionEpochRef.current;
    const draftIdAtRequest = draftUuidRef.current;
    setPolishBusy(true);
    setPolishError("");
    setPolishNote("");
    setPolish(null);
    try {
      const truncatedInput = snapshot.length > ASSIST_MAX_CHARS;
      // 只读 assist：纯文本入纯文本出，不带 tools / 票据，也不执行任何邮件动作。
      const result = await assist({
        action: "polish",
        text: truncatedInput ? snapshot.slice(0, ASSIST_MAX_CHARS) : snapshot,
        tone
      });
      // 切封 / 关窗 / 已投递：迟到的结果直接丢弃，绝不影响新稿。
      if (sessionEpochRef.current !== epoch || draftUuidRef.current !== draftIdAtRequest) return;
      const text = (result.text ?? "").trim();
      if (!text) {
        setPolishError(L("模型没有返回可用文本，原稿未动。", "No usable text came back; the draft is unchanged."));
        return;
      }
      // 截断过的润色只能当建议：采用会丢掉后半段，所以直接禁掉采用并说明。
      const truncated = Boolean(result.truncated) || truncatedInput;
      setPolish({ text, tone, base: snapshot, truncated });
      if (truncated) {
        setPolishNote(
          L(
            "正文过长，只有前 20000 字被润色：采用会丢掉后半段，请缩短正文后重新润色。",
            "The body was too long, so only the first 20000 chars were polished; applying would drop the rest. Shorten it and polish again."
          )
        );
      }
    } catch (error) {
      if (sessionEpochRef.current !== epoch || draftUuidRef.current !== draftIdAtRequest) return;
      setPolishError(error instanceof Error ? error.message : String(error));
    } finally {
      if (sessionEpochRef.current === epoch) setPolishBusy(false);
    }
  }

  /**
   * 采用：先重新确认「请求时的正文快照」仍然等于现在的作者正文（快的编辑发生在预览之后就不覆盖），
   * 再只替换作者正文段落、原样保留后面的引用；采用后重新标脏并保存草稿。
   */
  function applyPolish() {
    if (!polish || polishBusy) return;
    if (polish.truncated) {
      toast.error(L("润色输入被截断，不能直接替换整篇；请缩短正文后重新润色", "The polish input was truncated, so it cannot replace the whole body — shorten it and re-polish"));
      return;
    }
    const currentHtml = editorRef.current?.innerHTML ?? bodyHtmlRef.current;
    const split = mode === "new" ? { authored: currentHtml, quote: "" } : splitAuthoredHtml(currentHtml);
    if (htmlToText(split.authored) !== polish.base) {
      setPolish(null);
      setPolishError(
        L(
          "正文在预览之后又改过，这次润色结果已作废；请重新生成后再采用。",
          "The body changed after this preview, so the result was discarded — regenerate before applying."
        )
      );
      return;
    }
    const nextHtml = `${textToParagraphHtml(polish.text)}${split.quote}`;
    editorRef.current?.setHTML(nextHtml);
    const finalHtml = editorRef.current?.innerHTML ?? nextHtml;
    setBodyHtml(finalHtml);
    setBodyText(editorRef.current?.getText() ?? htmlToText(finalHtml));
    setPolish(null);
    setPolishNote("");
    toast.success(L("已采用润色版本（仍是草稿，尚未发送）", "Polished text applied — still a draft, nothing sent"));
  }

  // 契约要求返回 JSX.Element，所以关闭时给一个空 fragment（不能 return null）：它在 DOM 里
  // 不会留下任何节点，下面的 hooks 也已经在前面全部跑完了。
  if (!open) return <></>;

  // 预览是否已过期：渲染时实时比对请求快照（手稿已变就禁掉采用）。
  const polishStale = polish ? authoredText() !== polish.base : false;
  // 发送/保存/关闭的冻结态：投递中或已进入终态就不再提供写路径。
  const freezing = sending || !draftLoaded || Boolean(delivery) || Boolean(loadError);

  const chars = [...bodyText.trim()].length;
  // 草稿恢复时可能只有 replyToKey（没有完整 replyTarget）：标题必须继续显示回复，而不是静默变成新写。
  const effectiveMode: ComposeMode = mode !== "new" ? mode : draftReplyKey ? "reply" : "new";
  const titleLabel =
    effectiveMode === "forward"
      ? L("转发邮件", "Forward")
      : effectiveMode === "reply"
        ? L("回复邮件", "Reply")
        : L("写邮件", "Compose");
  const subjectLabel = subject.trim() || L("（无主题）", "(no subject)");

  const toolbar = (
    <div
      role="toolbar"
      aria-label={L("正文格式", "Message formatting")}
      className="flex min-w-0 flex-wrap items-center gap-0.5 rounded-full border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] px-1 py-0.5 shadow-[var(--mail-liquid-shadow)] backdrop-blur-md backdrop-saturate-150"
    >
      <ToolButton label={L("粗体 (Ctrl+B)", "Bold (Ctrl+B)")} active={fmt.bold} onClick={() => runFormat("bold")}>
        <Bold className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("斜体 (Ctrl+I)", "Italic (Ctrl+I)")} active={fmt.italic} onClick={() => runFormat("italic")}>
        <Italic className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("下划线 (Ctrl+U)", "Underline (Ctrl+U)")} active={fmt.underline} onClick={() => runFormat("underline")}>
        <UnderlineIcon className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("删除线", "Strikethrough")} active={fmt.strike} onClick={() => runFormat("strikeThrough")}>
        <Strikethrough className="h-3.5 w-3.5" />
      </ToolButton>

      <ToolDivider />

      <ToolButton
        label={L("二级标题（再点一次取消）", "Heading 2 (click again to clear)")}
        active={fmt.block === "h2"}
        onClick={() => runFormat("formatBlock", "h2")}
      >
        <Heading2 className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton
        label={L("三级标题（再点一次取消）", "Heading 3 (click again to clear)")}
        active={fmt.block === "h3"}
        onClick={() => runFormat("formatBlock", "h3")}
      >
        <Heading3 className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton
        label={L("引用（再点一次取消）", "Quote (click again to clear)")}
        active={fmt.block === "blockquote"}
        onClick={() => runFormat("formatBlock", "blockquote")}
      >
        <Quote className="h-3.5 w-3.5" />
      </ToolButton>

      <ToolDivider />

      <ToolButton label={L("项目符号列表", "Bulleted list")} active={fmt.ul} onClick={() => runFormat("insertUnorderedList")}>
        <List className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("编号列表", "Numbered list")} active={fmt.ol} onClick={() => runFormat("insertOrderedList")}>
        <ListOrdered className="h-3.5 w-3.5" />
      </ToolButton>

      <ToolDivider />

      <span ref={linkRef} className="relative inline-flex">
        <ToolButton
          label={fmt.href ? L(`编辑链接（${fmt.href}）`, `Edit link (${fmt.href})`) : L("插入链接", "Insert link")}
          active={fmt.link || linkOpen}
          onClick={() => {
            setLinkValue(fmt.href ?? "");
            setLinkOpen((value) => !value);
          }}
        >
          <Link2 className="h-3.5 w-3.5" />
        </ToolButton>
        {linkOpen && (
          <div className="absolute bottom-[calc(100%_+_6px)] left-0 z-30 w-64 rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-2 shadow-[var(--mail-modal-shadow)]">
            <form
              onSubmit={(event) => {
                event.preventDefault();
                insertLink();
              }}
              className="flex flex-col gap-1.5"
            >
              <input
                value={linkValue}
                autoFocus
                onChange={(event) => setLinkValue(event.target.value)}
                placeholder="https://example.com"
                className="w-full rounded-lg border border-[var(--mail-border)] bg-[var(--mail-paper)] px-2 py-1 text-[12px] text-[var(--mail-ink)] outline-none focus-visible:border-[var(--mail-accent)]"
              />
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[10.5px] text-[var(--mail-ink-3)]">{L("留空 = 移除链接", "Empty = remove link")}</span>
                <button
                  type="submit"
                  className="rounded-lg border border-[var(--mail-border-strong)] bg-[var(--mail-accent-soft)] px-2 py-1 text-[11px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                >
                  {L("应用", "Apply")}
                </button>
              </div>
            </form>
          </div>
        )}
      </span>

      <span ref={colorRef} className="relative inline-flex">
        <ToolButton
          label={fmt.color ? L(`字体颜色（${fmt.color}）`, `Text colour (${fmt.color})`) : L("字体颜色", "Text colour")}
          active={Boolean(fmt.color) || colorOpen}
          onClick={() => setColorOpen((value) => !value)}
        >
          <Palette className="h-3.5 w-3.5" />
        </ToolButton>
        {colorOpen && (
          <div className="absolute bottom-[calc(100%_+_6px)] left-1/2 z-30 w-44 -translate-x-1/2 rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-2 shadow-[var(--mail-modal-shadow)]">
            <div className="grid grid-cols-5 gap-1.5">
              {TEXT_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  aria-label={color}
                  title={color}
                  aria-pressed={fmt.color === color}
                  onClick={() => {
                    runFormat("color", color);
                    setColorOpen(false);
                  }}
                  style={{ backgroundColor: color }}
                  className={cn(
                    "h-5 w-5 rounded-full ring-offset-1 ring-offset-[var(--mail-surface-elevated)] transition",
                    "hover:scale-110 aria-pressed:ring-2 aria-pressed:ring-[var(--mail-accent)]"
                  )}
                />
              ))}
            </div>
            <button
              type="button"
              onClick={() => {
                runFormat("unsetColor");
                setColorOpen(false);
              }}
              className="mt-2 flex w-full items-center justify-center gap-1 rounded-lg border border-[var(--mail-border)] px-2 py-1 text-[11px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
            >
              <Eraser className="h-3 w-3" />
              {L("恢复默认颜色", "Default colour")}
            </button>
          </div>
        )}
      </span>

      <ToolDivider />

      <ToolButton label={L("左对齐", "Align left")} active={fmt.align === "left"} onClick={() => runFormat("justifyLeft")}>
        <AlignLeft className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("居中", "Align centre")} active={fmt.align === "center"} onClick={() => runFormat("justifyCenter")}>
        <AlignCenter className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label={L("右对齐", "Align right")} active={fmt.align === "right"} onClick={() => runFormat("justifyRight")}>
        <AlignRight className="h-3.5 w-3.5" />
      </ToolButton>

      <ToolButton label={L("清除格式", "Clear formatting")} onClick={() => runFormat("removeFormat")}>
        <Eraser className="h-3.5 w-3.5" />
      </ToolButton>
    </div>
  );

  const toTrailing = (
    <div className="flex shrink-0 items-center gap-2">
      {!showCc && (
        <button
          type="button"
          onClick={() => setShowCc(true)}
          className="text-[11.5px] text-[var(--mail-ink-3)] transition-colors hover:text-[var(--mail-ink)]"
        >
          {L("抄送", "Cc")}
        </button>
      )}
      {!showBcc && (
        <button
          type="button"
          onClick={() => setShowBcc(true)}
          className="text-[11.5px] text-[var(--mail-ink-3)] transition-colors hover:text-[var(--mail-ink)]"
        >
          {L("密送", "Bcc")}
        </button>
      )}
    </div>
  );

  const addressing = (
    <div className="max-h-[42vh] shrink-0 overflow-y-auto mail-scroll divide-y divide-[var(--mail-border-subtle)] border-b border-[var(--mail-border)] px-4 py-1 text-[12.5px]">
      {/* 发件人：多源地址里选一个。弹出层走 Radix Popover 门户，才不会被这一行的 overflow 裁掉。 */}
      <div className="flex items-center gap-2 py-1.5">
        <span className="w-12 shrink-0 text-[11.5px] text-[var(--mail-ink-3)]">{L("发件人", "From")}</span>
        <Popover.Root open={fromOpen} onOpenChange={setFromOpen} modal={false}>
          <Popover.Trigger asChild>
            <button
              type="button"
              aria-haspopup="listbox"
              aria-expanded={fromOpen}
              className="-ml-1.5 flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors hover:bg-[var(--mail-wash)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--mail-accent)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Mail className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                <span className="truncate text-[13px] text-[var(--mail-ink)]">
                  {from || L("选择发件邮箱", "Pick a sender")}
                </span>
              </span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              align="start"
              sideOffset={4}
              collisionPadding={10}
              role="listbox"
              aria-label={L("发件邮箱", "Sender")}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                const items = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>("[role='option']")
                );
                if (items.length === 0) return;
                const index = items.indexOf(document.activeElement as HTMLElement);
                const next =
                  event.key === "ArrowDown"
                    ? Math.min(items.length - 1, index + 1)
                    : Math.max(0, index < 0 ? 0 : index - 1);
                items[next]?.focus();
              }}
              className="z-[250] max-h-64 w-72 max-w-[calc(100vw_-_3rem)] overflow-y-auto mail-scroll rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-1 shadow-[var(--mail-modal-shadow)]"
            >
              {fromOptions.length === 0 ? (
                <p className="px-2.5 py-2 text-[12px] text-[var(--mail-ink-3)]">{L("还没有可用邮箱", "No mailbox yet")}</p>
              ) : (
                fromOptions.map((address) => (
                  <button
                    key={address}
                    type="button"
                    role="option"
                    aria-selected={address === from}
                    onClick={() => {
                      setPickedFrom(address);
                      setFromOpen(false);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-[var(--mail-wash)] focus-visible:bg-[var(--mail-wash)] focus-visible:outline-none"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12px] font-medium text-[var(--mail-ink)]">
                        {localPart(address)}
                      </span>
                      <span className="block truncate text-[11px] text-[var(--mail-ink-3)]">{domainPart(address)}</span>
                    </span>
                    {address === from && (
                      <Check className="h-3.5 w-3.5 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
                    )}
                  </button>
                ))
              )}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>

      <ChipField
        label={L("收件人", "To")}
        chips={toChips}
        input={toInput}
        setChips={setToChips}
        setInput={setToInput}
        placeholder={L("邮箱地址", "Email address")}
        removeLabel={(chip) => L(`移除地址 ${chip}`, `Remove ${chip}`)}
        inputRef={toInputRef}
        trailing={toTrailing}
      />
      {showCc && (
        <ChipField
          label={L("抄送", "Cc")}
          chips={ccChips}
          input={ccInput}
          setChips={setCcChips}
          setInput={setCcInput}
          placeholder={L("可选", "optional")}
          removeLabel={(chip) => L(`移除地址 ${chip}`, `Remove ${chip}`)}
        />
      )}
      {showBcc && (
        <ChipField
          label={L("密送", "Bcc")}
          chips={bccChips}
          input={bccInput}
          setChips={setBccChips}
          setInput={setBccInput}
          placeholder={L("可选", "optional")}
          removeLabel={(chip) => L(`移除地址 ${chip}`, `Remove ${chip}`)}
        />
      )}

      <div className="flex items-center gap-2 py-1.5">
        <span className="w-12 shrink-0 text-[11.5px] text-[var(--mail-ink-3)]">{L("主题", "Subject")}</span>
        <input
          ref={subjectRef}
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          placeholder={L("邮件主题", "Subject")}
          className="min-w-0 flex-1 bg-transparent text-[13px] font-medium text-[var(--mail-ink)] outline-none placeholder:font-normal placeholder:text-[var(--mail-ink-3)]"
        />
      </div>
    </div>
  );

  const card = (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={titleLabel}
      data-reply-to={replyTarget?.messageId}
      // 外壳的单键快捷键按这个标记跳过整棵子树（lib/keyboard.ts isEditableTarget）。
      data-ignore-keyboard
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
      className={cn(
        "cm-compose relative flex w-full max-w-[760px] flex-col overflow-hidden outline-none",
        "h-[min(88dvh,860px)] max-sm:h-[calc(100dvh_-_1.5rem)]",
        "rounded-[18px] border border-[var(--mail-border-strong)]",
        // 参考窗口的三层叠法：卡片 --mail-modal-bg（含 modal-shadow），正文 --mail-paper，
        // 顶部条用 --mail-glass 磨砂。
        "bg-[var(--mail-modal-bg)] text-[var(--mail-ink)]",
        "shadow-[var(--mail-modal-shadow)]"
      )}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-[var(--mail-border)] bg-[var(--mail-glass)] px-4 py-2.5 backdrop-blur-xl backdrop-saturate-150">
        <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--mail-ink)]">
          {titleLabel}
        </h2>
        {effectiveMode !== "new" && replyTarget?.to ? (
          <span className="hidden max-w-[40%] truncate text-[11px] text-[var(--mail-ink-3)] sm:inline">
            {effectiveMode === "forward" ? L("收件人", "to") : L("回复", "to")} {replyTarget.to}
          </span>
        ) : null}
        {/* 草稿恢复的回复关系：只显示事实，不把原信键改写成新写。 */}
        {effectiveMode !== "new" && !replyTarget?.to && draftReplyKey ? (
          <span
            className="hidden max-w-[40%] truncate text-[11px] text-[var(--mail-ink-3)] sm:inline"
            title={draftReplyKey}
          >
            {L("恢复的回复草稿（保留原信关联）", "Restored reply draft (original message kept)")}
          </span>
        ) : null}
        <IconButton label={L("最小化", "Minimise")} onClick={() => { if (!delivery) void keepAndMinimize(); }}>
          <Minimize2 className="h-3.5 w-3.5" />
        </IconButton>
        <IconButton label={L("关闭", "Close")} onClick={requestClose}>
          <X className="h-4 w-4" />
        </IconButton>
      </header>

      {!loadError && addressing}

      {/* 纸面正文：编辑器落在 --mail-paper 上，外层玻璃壳只负责包围 */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto mail-scroll bg-[var(--mail-paper)] px-4 py-3">
        {loadError ? (
          <div role="alert" className="cm-soft-danger-panel mx-auto my-auto max-w-[420px] rounded-xl border p-4 text-center">
            <p className="text-[12.5px] font-semibold text-[var(--mail-red)]">
              {L("草稿没能打开", "Could not open the draft")}
            </p>
            <p className="mt-1 text-[12px] leading-relaxed text-[var(--mail-ink-2)]">{loadError}</p>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="mt-3 rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
            >
              {L("关闭写信框", "Close")}
            </button>
          </div>
        ) : !draftLoaded ? (
          <div className="px-1 py-2 text-[12.5px] text-[var(--mail-ink-3)]">
            {L("从草稿箱载入正文…", "Loading the draft…")}
          </div>
        ) : session ? (
          <Suspense
            fallback={
              <div className="px-1 py-2 text-[12.5px] text-[var(--mail-ink-3)]">
                {L("载入编辑器…", "Loading editor…")}
              </div>
            }
          >
            <RichTextEditor
              key={session.id}
              ref={editorRef}
              initialHTML={session.seedHtml}
              placeholder={placeholderText}
              onChange={handleEditorChange}
              onState={handleEditorState}
            />
          </Suspense>
        ) : (
          <div className="px-1 py-2 text-[12.5px] text-[var(--mail-ink-3)]">{L("准备草稿…", "Preparing draft…")}</div>
        )}
      </div>

      {guard && (
        <div
          role="alert"
          className="cm-soft-danger-panel mx-3 mb-2 shrink-0 rounded-xl border p-3"
        >
          <p className="mb-1 text-[12.5px] font-semibold text-[var(--mail-red)]">
            {L("发送前确认", "Confirm before sending")}
          </p>
          <ul className="list-disc space-y-1 pl-4 text-[12px] leading-relaxed text-[var(--mail-ink)]">
            {guard.reasons.map((reason) => <li key={reason}>{reason}</li>)}
          </ul>
          <div className="mt-2 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setGuard(null)}
              className="rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
            >
              {L("返回修改", "Go back")}
            </button>
            <button
              type="button"
              disabled={freezing}
              onClick={() => void handleSend(true)}
              className="cm-soft-danger rounded-lg border px-3 py-1 text-[12px] font-semibold transition-colors disabled:opacity-50"
            >
              {L("仍然发送", "Send anyway")}
            </button>
          </div>
        </div>
      )}

      {discardOpen && (
        <div
          role="alertdialog"
          aria-label={L("丢弃草稿确认", "Discard draft confirmation")}
          className="mx-3 mb-2 shrink-0 rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-wash)] p-3"
        >
          <p className="mb-2 text-[12.5px] font-medium text-[var(--mail-ink)]">
            {L("这封还没发出去，关闭前要怎么处理草稿？", "This message has not been sent — what should happen to the draft?")}
          </p>
          {discardError ? (
            <p role="alert" className="mb-2 text-[11.5px] leading-snug text-[var(--mail-red)]">
              {L(`草稿没删掉：${discardError}`, `The draft was not deleted: ${discardError}`)}
            </p>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setDiscardOpen(false);
                setDiscardError("");
              }}
              className="rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
            >
              {L("继续写", "Keep editing")}
            </button>
            <button
              type="button"
              disabled={savePhase === "saving"}
              onClick={() => void keepAndMinimize()}
              className="rounded-lg border border-[var(--mail-border-strong)] bg-[var(--mail-accent-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-50"
            >
              {savePhase === "saving"
                ? L("保存中…", "Saving…")
                : L("保存草稿，收起", "Save draft, minimise")}
            </button>
            <button
              type="button"
              onClick={closeKeepingServerCopy}
              className="rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
            >
              {/* 放弃本次未保存的改动，但服务端/本机那份保留（不删不写）。 */}
              {serverDraftRef.current
                ? L("关闭，保留已保存版本", "Close, keep saved copy")
                : L("关闭，本机保留（稍后可接着写）", "Close, keep it locally (resume later)")}
            </button>
            <button
              type="button"
              onClick={discardDraft}
              className="cm-soft-danger rounded-lg border px-3 py-1 text-[12px] font-semibold transition-colors"
            >
              {serverDraftRef.current ? L("删除这份草稿", "Delete this draft") : L("丢弃草稿", "Discard draft")}
            </button>
          </div>
        </div>
      )}

      {/* AI 润色预览：只展示模型给的纯文本（React 自动转义），不采用就不动正文。 */}
      {(polish || polishError || polishBusy) && (
        <div
          role="group"
          aria-label={L("AI 润色预览", "AI polish preview")}
          className="mx-3 mb-2 shrink-0 rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-wash)] p-3"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="flex items-center gap-1 text-[12.5px] font-semibold text-[var(--mail-ink)]">
              <Sparkles className="h-3.5 w-3.5 text-[var(--mail-accent-text)]" aria-hidden="true" />
              {L("AI 润色预览（未应用）", "AI polish preview (not applied)")}
            </span>
            <span className="ml-auto flex items-center gap-1">
              {(["neutral", "concise", "friendly"] as AssistTone[]).map((tone) => (
                <button
                  key={tone}
                  type="button"
                  aria-pressed={polish?.tone === tone}
                  disabled={polishBusy}
                  onClick={() => void runPolish(tone)}
                  className={cn(
                    "rounded-full px-2 py-0.5 text-[11px] transition-colors disabled:opacity-50",
                    polish?.tone === tone
                      ? "bg-[var(--mail-accent-soft)] text-[var(--mail-accent-text)]"
                      : "text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)]"
                  )}
                >
                  {tone === "neutral" ? L("中性", "Neutral") : tone === "concise" ? L("精简", "Concise") : L("友好", "Friendly")}
                </button>
              ))}
            </span>
          </div>
          {polishBusy ? (
            <p className="mt-2 flex items-center gap-1.5 text-[11.5px] text-[var(--mail-ink-3)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              {L("正在润色…（正文可继续编辑，不会自动替换）", "Polishing… you can keep typing; nothing is replaced automatically")}
            </p>
          ) : null}
          {polishError ? (
            <p role="alert" className="mt-2 text-[11.5px] leading-snug text-[var(--mail-red)]">
              {L(`润色失败：${polishError}`, `Polish failed: ${polishError}`)}
            </p>
          ) : null}
          {polish ? (
            <>
              <pre className="mail-scroll mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--mail-paper)] p-2 font-sans text-[12px] leading-relaxed text-[var(--mail-ink)]">
                {polish.text}
              </pre>
              {polishStale ? (
                <p role="alert" className="mt-1.5 text-[11px] leading-snug text-[var(--mail-amber)]">
                  {L(
                    "正文在这个预览之后又改过了：请重新生成后再采用（不会用旧文本覆盖新稿）。",
                    "The body changed after this preview — regenerate before applying (old text never overwrites new)."
                  )}
                </p>
              ) : null}
              {polishNote ? (
                <p className="mt-1.5 text-[11px] leading-snug text-[var(--mail-ink-3)]">{polishNote}</p>
              ) : null}
              <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPolish(null);
                    setPolishNote("");
                    setPolishError("");
                  }}
                  className="rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                >
                  {L("取消", "Cancel")}
                </button>
                {polishStale || polish.truncated ? (
                  <button
                    type="button"
                    disabled={polishBusy}
                    onClick={() => void runPolish(polish.tone)}
                    className="rounded-lg border border-[var(--mail-border-strong)] px-3 py-1 text-[12px] font-semibold text-[var(--mail-ink)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-50"
                  >
                    {L("重新生成", "Regenerate")}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={polishStale || polishBusy || polish.truncated}
                  title={polish.truncated ? L("输入被截断，不能直接替换整篇", "Truncated input cannot replace the whole body") : undefined}
                  onClick={applyPolish}
                  className="rounded-lg border border-[var(--mail-accent)] bg-[var(--mail-accent-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-50"
                >
                  {L("采用", "Apply")}
                </button>
              </div>
            </>
          ) : null}
        </div>
      )}

      {/* 投递终态：持久显示，不提供再发；已投递待补记只能重试“补记”。 */}
      {delivery ? (
        <div
          role="alert"
          className={cn(
            "mx-3 mb-2 shrink-0 rounded-xl border p-3",
            delivery.kind === "unknown" ? "cm-soft-danger-panel" : "border-[var(--mail-border-strong)] bg-[var(--mail-wash)]"
          )}
        >
          <p className="flex items-center gap-1.5 text-[12.5px] font-semibold">
            <TriangleAlert
              className={cn("h-3.5 w-3.5", delivery.kind === "unknown" ? "text-[var(--mail-red)]" : "text-[var(--mail-amber)]")}
              aria-hidden="true"
            />
            <span className={delivery.kind === "unknown" ? "text-[var(--mail-red)]" : "text-[var(--mail-ink)]"}>
              {delivery.kind === "unknown"
                ? L("投递结果未知（不会重发）", "Delivery outcome unknown (no resend)")
                : L("已投递，待补记", "Delivered — record pending")}
            </span>
          </p>
          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--mail-ink-2)]">
            {delivery.kind === "unknown"
              ? L(
                  "请求在返回前中断，服务端可能已经送出。请先到「已发送」核对；本窗口不会重发，需要时请另写一封。",
                  "The request broke before a reply, so it may have been sent. Check Sent first; this window never resends — compose a new mail if needed."
                )
              : L(
                  `邮件已确认投递，但草稿状态写成「已发送」失败（${delivery.reason}）。本窗口不会重发，只可重试补记。`,
                  `The mail was delivered, but writing the draft's sent state failed (${delivery.reason}). This window never resends — only the record can be retried.`
                )}
          </p>
          <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
            {delivery.kind === "delivered_unrecorded" ? (
              <button
                type="button"
                onClick={() => void retryDeliveryRecord()}
                className="rounded-lg border border-[var(--mail-border-strong)] bg-[var(--mail-accent-soft)] px-3 py-1 text-[12px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)]"
              >
                {L("重试补记", "Retry record")}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                // 终态消息关闭：本机副本保留终态标记，重开同一份稿时继续禁重发。
                const current = sessionRef.current;
                if (current) {
                  writeStoredDraft(
                    draftStorageKey(current.id),
                    { ...draftRef.current, draftId: draftUuidRef.current, acked: serverDraftRef.current, status: mirrorStatus() },
                    false
                  );
                }
                discardedRef.current = true;
                onOpenChange(false);
              }}
              className="rounded-lg border border-[var(--mail-border)] px-3 py-1 text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)]"
            >
              {L("关闭", "Close")}
            </button>
          </div>
        </div>
      ) : null}

      <footer className="shrink-0 border-t border-[var(--mail-border)] bg-[var(--mail-list-bg)] px-3 py-2">
        <div className="flex flex-col gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">{toolbar}</div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            {/* 次操作：显式存草稿 + AI 润色整理（不插第二排工具带） */}
            <button
              type="button"
              disabled={freezing || savePhase === "saving"}
              onClick={() => void manualSave()}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--mail-border-strong)] px-3 text-[12px] font-medium text-[var(--mail-ink-2)]",
                "transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] disabled:pointer-events-none disabled:opacity-50",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]"
              )}
            >
              {savePhase === "saving" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <SaveIcon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {L("存草稿", "Save draft")}
            </button>
            <button
              type="button"
              disabled={freezing || polishBusy}
              onClick={() => void runPolish(polish?.tone ?? "neutral")}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-[var(--mail-border-strong)] px-3 text-[12px] font-medium text-[var(--mail-ink-2)]",
                "transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] disabled:pointer-events-none disabled:opacity-50",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]"
              )}
            >
              {polishBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {L("AI 润色整理", "AI polish")}
            </button>
            {/* 保存事实：只有服务端 ACK 后才说“已保存” */}
            <span aria-live="polite" className="min-w-0 text-[11px] leading-snug">
              {savePhase === "saving" ? (
                <span className="text-[var(--mail-ink-3)]">{L("保存中…", "Saving…")}</span>
              ) : savePhase === "error" ? (
                <button
                  type="button"
                  title={saveError}
                  onClick={() => void manualSave()}
                  className="inline-flex max-w-full items-center gap-1 text-[var(--mail-red)] hover:underline"
                >
                  <TriangleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words text-left">
                    {L("保存失败 · 重试", "Save failed · retry")}
                  </span>
                </button>
              ) : hasUnsavedChanges() ? (
                // 有任何未写回的改动就不说“已保存”（哪怕上一次 ACK 成功过）。
                <span className="text-[var(--mail-ink-3)]">{L("未保存的改动", "Unsaved changes")}</span>
              ) : savePhase === "saved" && savedAt ? (
                <span className="text-[var(--mail-green)]">
                  {L("已保存", "Saved")}{" "}
                  {new Date(savedAt).toLocaleTimeString(lang === "zh" ? "zh-CN" : "en-US", {
                    hour: "2-digit",
                    minute: "2-digit"
                  })}
                </span>
              ) : null}
            </span>
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <span className="hidden text-[11px] tabular-nums text-[var(--mail-ink-3)] sm:inline">
                {L(`${chars} 字符`, `${chars} chars`)}
              </span>
              {/* 原版主按钮：实心蓝胶囊 + 白字，快捷键写在标签里。
                  白字是规格要求的实心底色上的前景色，不是旧版“硬编码白底按钮”那类 token 违规。 */}
              <button
                type="button"
                disabled={freezing}
                title={delivery ? L("已进入终态，本窗口不会重发", "Terminal state — this window never resends") : undefined}
                onClick={() => void handleSend(false)}
                className={cn(
                  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[var(--mail-accent)] px-4 text-[12.5px] font-semibold text-white",
                  "shadow-[var(--mail-shadow-sm)] transition-[filter] hover:brightness-110",
                  "disabled:pointer-events-none disabled:opacity-50",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--mail-accent)]"
                )}
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {sending
                    ? L("发送中…", "Sending…")
                    : delivery
                      ? L("不会重发", "No resend")
                      : L(`发送 (${SEND_SHORTCUT})`, `Send (${SEND_SHORTCUT})`)}
                </span>
              </button>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );

  return (
    <>
      <style>{SCOPED_CSS}</style>
      {/* 收起时只把浮层藏起来（display:none），卡片与 TipTap 实例继续活着 ——
          否则展开回来正文就没了（参考窗口的 autosave 在这里没有对应接口）。 */}
      <div
        className={cn(
          "cm-compose fixed inset-0 z-[210] items-end justify-center overflow-y-auto bg-black/30 p-3 backdrop-blur-[2px] sm:items-center sm:p-6",
          minimized ? "hidden" : "flex"
        )}
        onMouseDown={(event) => {
          // 点遮罩 = 先 flush 再收起（草稿留在手上），不是直接丢弃；保存失败就留在编辑器里。
          if (event.target === event.currentTarget && !delivery && !sending) void keepAndMinimize();
        }}
      >
        {card}
      </div>
      {minimized && (
        // 收起 = 右下角一张草稿条；点主体或「还原」都回到编辑状态。
        <div
          data-ignore-keyboard
          className="cm-compose fixed bottom-4 right-4 z-[210] w-[min(360px,calc(100vw_-_2rem))]"
        >
          <div className="flex items-center gap-1.5 rounded-2xl border border-[var(--mail-border-strong)] bg-[var(--mail-modal-bg)] py-1.5 pl-3 pr-1.5 shadow-[var(--mail-modal-shadow)] backdrop-blur-xl backdrop-saturate-150">
            <button
              type="button"
              onClick={() => setMinimized(false)}
              aria-label={L("展开写信窗口", "Expand the compose window")}
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              <Mail className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium text-[var(--mail-ink)]">{subjectLabel}</span>
                <span className="block truncate text-[10.5px] text-[var(--mail-ink-3)]">
                  {titleLabel}
                  {resolvedTo.length ? ` · ${resolvedTo.length}` : ""}
                </span>
              </span>
            </button>
            <IconButton label={L("还原", "Restore")} onClick={() => setMinimized(false)}>
              <Maximize2 className="h-3.5 w-3.5" />
            </IconButton>
            <IconButton label={L("关闭", "Close")} onClick={requestClose}>
              <X className="h-4 w-4" />
            </IconButton>
          </div>
        </div>
      )}
      {ownToaster && (
        <Toaster
          position="bottom-right"
          richColors
          closeButton
          toastOptions={{ style: { borderRadius: "12px", fontSize: "12.5px" } }}
        />
      )}
    </>
  );
}

/** 引用块：主题已由调用方带好 Re:/Fwd:，这里只负责把原文排进正文（行内样式，邮件客户端才认）。 */
function buildQuoteHtml(replyTarget: ReplyTarget, lang: "zh" | "en"): string {
  const quote = (replyTarget.quoteText ?? "").trim();
  // 引言作者 = `to`（按 lib/reply.ts:45-72，`from` 是我们自己的发件地址，不是对方）。
  const who = (replyTarget.to ?? "").trim();
  const header = who
    ? `${esc(who)} ${lang === "zh" ? "写道：" : "wrote:"}`
    : lang === "zh" ? "原邮件：" : "Original message:";
  const head = `<p style="color:#8c8d96;font-size:12.5px">${header}</p>`;
  if (!quote) return `<p></p>${head}`;
  const quoted = quote
    .split(/\n{2,}/)
    .map((block) => `<blockquote><p>${esc(block).replace(/\n/g, "<br>")}</p></blockquote>`)
    .join("");
  return `<p></p>${head}${quoted}`;
}
