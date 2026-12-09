// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the 780px reading column, the flat sender header (avatar + line-1 meta + subject) and the
//     quote/link handling follow src/components/ThreadReader.tsx:290-500,1159-1320 (read-only);
//     `--waftmail-*` became `--mail-*`, there is no Tauri drag region and no product branding
//   - 面板轮（P3）重写：拆掉正文外层圆角米色套娃框与调试编号（`#1`/`#2`），整面纸到底；
//     顶栏换成液态玻璃胶囊组（写邮件 / 归档·稍后·废纸篓 / 搜索｜回复·星标·AI·翻译｜更多），
//     窄栏换行而不是把低频动作挤掉；更多菜单保底：标未读 / 加待办 / 移入垃圾 / 查看原文
//   - 发件人头部内聚在本文件：姓名加粗 + 完整淡灰 <email> 可折行不截断；收件人 / 抄送 / 密送
//     可折叠展开，只有真的返回了 Bcc 才显示密送
//   - SecurityCard 内聚在本文件：直接调用 shared/mail-contracts.ts 的 `scoreMail` 展示离线确定
//     性理由（低风险灰色耳语胶囊 / caution 琥珀 / danger 淡红卡），frame 实测的 blockedTrackers
//     与远程图片数分开呈现绝不相加；「AI 复核」走 /api/ai/assist 的 securityReview，纯文本独立
//     展示且绝不覆盖确定性评级；「移入垃圾」走同一个 onAction
//   - 所有动作统一走 E2 的 `onAction(mailKey, intent)`：只有真实结果才更新 UI，废纸篓确认与
//     回复后归档都由主壳执行一次，本文件不重复弹窗、不重复归档、不调用旧硬删
//   - 导出共享 `ReaderContent` 供 FlowView 直接复用：HTML 只挂 SandboxedEmailFrame，纯文本只
//     做转义，绝不出现第二套安全渲染路径；切封时按 mailKey 清空上一封的安全事实与 AI 结果
//   - 一键翻译与 AI 回复建议都走同一个只读 assist：译文只以纯文本 display，建议先预览，
//     用户显式点「带入回复写信」才交给 onCompose 的 initialBodyText（不是引用块）
//   - legacy 兼容：主壳重写前仍可传 `mail`/`loading`/`onClose`/`isOverlay`/`adminPassword`/
//     `attachmentHref`/`sourceLabel`/`onStatus`/`onError`；旧 `onDelete` 不再被调用（没有硬删除按钮）
// Upstream project: github.com/peng2132/WaftMail — src/components/ThreadReader.tsx (Apache-2.0).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import * as Popover from "@radix-ui/react-popover";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  AlarmClock,
  Archive,
  ArrowLeft,
  Ban,
  Check,
  ChevronDown,
  Download,
  Ellipsis,
  FileText,
  KeyRound,
  Languages,
  ListTodo,
  Mail,
  MailOpen,
  Paperclip,
  Reply,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  SquarePen,
  Star,
  Trash2,
  TriangleAlert,
  X
} from "lucide-react";

import { assist, mailAttachmentUrl } from "../api";
import { usePrefs } from "../i18n";
import { copyText } from "../lib/clipboard";
import { cn } from "../lib/cn";
import { quotePreview, replySubject } from "../lib/reply";
import { SPRING_TACTILE, TRANSITION_FAST } from "../lib/motion";
import { extractCodes } from "./CodeReadout";
import { PressButton } from "./motion/PressButton";
import { SandboxedEmailFrame, type EmailFrameSecurityState } from "./SandboxedEmailFrame";
import { SnoozePopover } from "./SnoozePopover";
import type {
  ComposeRequest,
  MailActionIntent,
  MailActionResult,
  MailPreferences,
  OnMailAction,
  ReplyTarget,
  ThreadDetailProps as FrozenThreadDetailProps
} from "../store/types";

// 冻结契约里的同一个类型（`{mode, target?, initialBodyText?}`）；不在这里另立一份。
export type { ComposeRequest };
import {
  MAX_ASSIST_TEXT,
  RISK_RULE,
  scoreMail,
  type MailLinkFact,
  type Risk,
  type State as MailState
} from "../../../shared/mail-contracts";

/* ---------------------------------------------------------------------------------------------
 * 冻结 Props（与 E2 store/types.ts 对齐）
 * ------------------------------------------------------------------------------------------- */

/** Legacy pre-panel handler: the shell used to hand over its whole `MailDetail`. The reader only
 *  forwards this argument; it never reads a field from it, so it stays opaque on purpose. */
export type LegacyMailHandler = (mail: any) => void;

/** Legacy attachment link builder: the panel shell passed `(MailDetail, attachment)`. The reader
 *  only forwards the two values it already renders, so the arguments stay opaque here. */
export type LegacyAttachmentHref = (mail: any, attachment: any) => string;

/** Where "写邮件" should land. `initialBodyText` carries an AI suggestion into a *new* draft body. */
export type OnComposeRequest = (request: ComposeRequest) => void;

/** Attachment facts as the source APIs hand them over (Claw / Sent / temp providers). */
export interface ReaderAttachment {
  id?: number | string | null;
  provider_part_id: string;
  filename?: string | null;
  content_type?: string | null;
  size?: number | null;
}

/**
 * The message facts `ReaderContent` renders. Every field is optional so a summary-only detail
 * still renders honestly ("仅留摘要") instead of inventing a body.
 */
export interface ReaderDetail {
  id?: number | string | null;
  provider_mail_id?: string | null;
  mailbox_email?: string | null;
  source?: string | null;
  address?: string | null;
  senderName?: string | null;
  senderEmail?: string | null;
  to?: string | string[] | null;
  cc?: string | string[] | null;
  bcc?: string | string[] | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  preview?: string | null;
  /** The source DTO's `parsed` blob (Claw SDK read result): the only place To/Cc/Bcc live. */
  parsed?: unknown;
  /** E2's `MailDetailData.mailKey`: the same stable identity, used when the prop is absent. */
  mailKey?: string | null;
  /** E2's `MailDetailData` marker: only a list summary exists, so no body may be invented. */
  summaryOnly?: boolean | null;
  has_attachments?: number | boolean | null;
  received_at?: string | null;
  created_at?: string | null;
  attachments?: ReaderAttachment[] | null;
}

export interface AssistOutput {
  text: string;
  truncated: boolean;
}

export interface ThreadDetailProps {
  /** 冻结契约：当前邮件详情。 */
  detail?: ReaderDetail | null;
  /** 主壳重写前的同一份详情（可读但无稳定 mailKey 时不写状态）。 */
  mail?: ReaderDetail | null;
  /** 面板的全局稳定键；缺失时所有写状态的动作保持禁用。 */
  mailKey?: string | null;
  mailState?: MailState | null;
  onAction?: OnMailAction;
  onCompose?: OnComposeRequest;
  onReply?: (target: ReplyTarget) => void;
  onOpenSearch?: () => void;
  onOpenAi?: () => void;
  preferences?: MailPreferences;
  /** legacy props kept so the pre-panel shell keeps rendering until E2 swaps the call site. */
  loading?: boolean;
  onForward?: LegacyMailHandler;
  /** Accepted for the old call site and deliberately never invoked: there is no hard delete. */
  onDelete?: LegacyMailHandler;
  onClose?: () => void;
  isOverlay?: boolean;
  adminPassword?: string;
  /** Legacy pass-through (the frozen signature is `(MailDetail, MailDetail["attachments"][n])`). */
  attachmentHref?: LegacyAttachmentHref;
  sourceLabel?: string;
  onStatus?: (message: string) => void;
  onError?: (error: unknown) => void;
  lang?: "zh" | "en";
  theme?: "light" | "dark";
}

/**
 * 编译期自检（不是运行代码）：E2 `store/types.ts` 里冻结的 `ThreadDetailProps` 必须能原样喂给本组件，
 * 字段名、可空性、`onCompose` 的请求形状（含 `initialBodyText`）都不允许漂移。
 * 任何偏差都会让下面这一行直接变成类型错误。
 */
type AssertAssignable<T extends U, U> = T;
export type ThreadDetailFrozenPropsCheck = AssertAssignable<FrozenThreadDetailProps, ThreadDetailProps>;

export interface ReaderContentProps {
  detail?: ReaderDetail | null;
  mailKey?: string | null;
  lang?: "zh" | "en";
  theme?: "light" | "dark";
  /** `reader` = 780px ordinary column; `flow` = 740px one-message flow column. */
  variant?: "reader" | "flow";
  loading?: boolean;
  /** Extra paper blocks (AI reply suggestion / translation switch) between risk card and body. */
  panels?: ReactNode;
  translatedText?: string | null;
  /** The server truncated the text it translated; say so instead of pretending it is complete. */
  translatedTruncated?: boolean;
  showTranslation?: boolean;
  onToggleTranslation?: () => void;
  translateBusy?: boolean;
  securityReview?: AssistOutput | null;
  securityReviewBusy?: boolean;
  securityReviewError?: string | null;
  onSecurityReview?: () => void;
  onMoveToSpam?: () => void;
  actionBusy?: boolean;
  attachmentHref?: LegacyAttachmentHref;
  onSecurityChange?: (state: EmailFrameSecurityState) => void;
  onStatus?: (message: string) => void;
  onError?: (error: unknown) => void;
}

/* ---------------------------------------------------------------------------------------------
 * 文案（留在本文件，不改共享 i18n 字典）
 * ------------------------------------------------------------------------------------------- */

const COPY = {
  zh: {
    back: "返回列表",
    compose: "写邮件",
    search: "搜索",
    searchHint: "搜索 (Ctrl+K)",
    archive: "归档",
    snooze: "稍后",
    trash: "移至废纸篓",
    trashConfirm: "移至废纸篓（先确认）",
    reply: "回复",
    star: "星标",
    unstar: "取消星标",
    aiReview: "AI 复核",
    aiSuggest: "AI 回复建议",
    translate: "一键翻译",
    more: "更多操作",
    markUnread: "标未读",
    markRead: "标已读",
    addTodo: "加待办",
    todoExists: "已在待办",
    moveSpam: "移入垃圾",
    viewRaw: "查看原文",
    rawTitle: "纯文本原文",
    rawStructuredTitle: "结构化原文",
    rawEmpty: "这封邮件没有纯文本正文。",
    rawStructuredNote: "只提供结构化主题与摘要，未提供原始 MIME。",
    from: "发件人",
    to: "收件人",
    cc: "抄送",
    bcc: "密送",
    recipients: "收件人与抄送",
    moreRecipients: "+{0}",
    attachments: "附件",
    attachmentNoLink: "仅可查看，无法下载",
    codes: "验证码",
    codeCopy: "复制",
    codeCopied: "已复制",
    copyFailed: "复制失败：浏览器拒绝了剪贴板访问",
    plainLabel: "（无正文）",
    summaryOnly: "仅留摘要：这个来源只返回了主题与摘要，没有可读正文，因此没有可渲染的正文。",
    summaryPreview: "摘要",
    noSubject: "(无主题)",
    forward: "转发",
    emptyTitle: "选择一封邮件",
    emptyBody: "左侧列表里点开任意一封，正文会在这里以沙箱方式渲染。",
    loading: "正在打开邮件…",
    securityTitle: "安全与风险",
    riskLow: "离线检查：基于可见内容未发现明显风险",
    riskCaution: "需要留意",
    riskDanger: "高风险特征",
    riskScore: "离线确定性评分 {0}/100",
    riskScope: "只依据主题、正文与链接文字，未访问任何链接；也不代表发件人已通过认证。",
    ruleDangerous: "正文含有可直接执行或不安全的链接协议",
    ruleMismatch: "链接文字与实际主机不一致",
    ruleCredential: "正文催促提交口令或验证码，并带有链接",
    evidence: "证据（规则 ID）",
    trackers: "追踪像素：实测拦截 {0} 个",
    remoteImages: "远程图片：默认拦截 {0} 张",
    notMeasured: "正文尚未渲染，资源拦截数暂未测量。",
    noHtml: "这封邮件没有 HTML 正文，未做 HTML 资源检查（不等于安全通过）。",
    vendors: "命中规则：{0}",
    quotes: "历史引用已折叠，可展开",
    aiReviewTitle: "AI 辅助意见",
    aiReviewNote: "仅作辅助参考，不改变上面的确定性评级。",
    aiReviewBusy: "正在复核…",
    aiReviewFailed: "AI 复核失败：{0}",
    truncated: "内容过长，已截断。",
    suggestionTitle: "AI 回复建议（预览，未发送）",
    suggestionBusy: "正在生成回复建议…",
    suggestionFailed: "生成建议失败：{0}",
    useSuggestion: "带入回复写信",
    regenerate: "重新生成",
    dismiss: "关闭",
    suggestionNeedsCompose: "主壳还没有提供写信入口，无法带入。",
    translateBusy: "正在翻译…",
    translateFailed: "翻译失败：{0}",
    translatedNote: "机器翻译，仅供参考；原文未被改动。",
    original: "原文",
    translation: "译文",
    noIdentity: "这封邮件没有稳定标识，状态操作不可用。",
    actionFailed: "操作没有成功，请稍后重试。",
    actionCancelled: "已取消。"
  },
  en: {
    back: "Back to list",
    compose: "Write",
    search: "Search",
    searchHint: "Search (Ctrl+K)",
    archive: "Archive",
    snooze: "Snooze",
    trash: "Move to trash",
    trashConfirm: "Move to trash (confirm first)",
    reply: "Reply",
    star: "Star",
    unstar: "Unstar",
    aiReview: "AI review",
    aiSuggest: "AI reply suggestion",
    translate: "Translate",
    more: "More actions",
    markUnread: "Mark unread",
    markRead: "Mark read",
    addTodo: "Add to-do",
    todoExists: "Already a to-do",
    moveSpam: "Move to spam",
    viewRaw: "View source",
    rawTitle: "Plain-text source",
    rawStructuredTitle: "Structured source",
    rawEmpty: "This message has no plain-text body.",
    rawStructuredNote: "Only the structured subject and preview exist; no raw MIME was supplied.",
    from: "From",
    to: "To",
    cc: "Cc",
    bcc: "Bcc",
    recipients: "Recipients and copies",
    moreRecipients: "+{0}",
    attachments: "Attachments",
    attachmentNoLink: "not downloadable here",
    codes: "Verification code",
    codeCopy: "Copy",
    codeCopied: "Copied",
    copyFailed: "Copy failed: the browser refused clipboard access",
    plainLabel: "(no body)",
    summaryOnly:
      "Summary only: this source returned a subject and preview, not a readable body, so no message body is rendered.",
    summaryPreview: "Preview",
    noSubject: "(no subject)",
    forward: "Forward",
    emptyTitle: "Pick a message",
    emptyBody: "Open any row on the left and the body renders here, inside the sandbox.",
    loading: "Opening message…",
    securityTitle: "Security and risk",
    riskLow: "Offline check: nothing obvious in the visible content",
    riskCaution: "Worth checking",
    riskDanger: "High-risk signals",
    riskScore: "Deterministic offline score {0}/100",
    riskScope:
      "Based only on the subject, body and link text. No link was fetched, and this is not proof that the sender is authenticated.",
    ruleDangerous: "The body contains an executable or otherwise unsafe link scheme",
    ruleMismatch: "A link's visible text and its real host disagree",
    ruleCredential: "The body urges you to submit a code or password, and carries a link",
    evidence: "Evidence (rule IDs)",
    trackers: "{0} tracking pixels actually blocked",
    remoteImages: "{0} remote images blocked by default",
    notMeasured: "The body has not rendered yet, so blocked-resource counts are not measured.",
    noHtml: "No HTML body was supplied, so no HTML resource check ran (this is not a pass).",
    vendors: "Matched rules: {0}",
    quotes: "Quoted history is folded; it can be expanded",
    aiReviewTitle: "AI second opinion",
    aiReviewNote: "Assistive only — the deterministic rating above is unchanged.",
    aiReviewBusy: "Reviewing…",
    aiReviewFailed: "AI review failed: {0}",
    truncated: "Content was truncated.",
    suggestionTitle: "AI reply suggestion (preview, not sent)",
    suggestionBusy: "Drafting a suggestion…",
    suggestionFailed: "Could not draft a suggestion: {0}",
    useSuggestion: "Use in reply",
    regenerate: "Regenerate",
    dismiss: "Dismiss",
    suggestionNeedsCompose: "The shell has not provided a compose entry yet.",
    translateBusy: "Translating…",
    translateFailed: "Translation failed: {0}",
    translatedNote: "Machine translation for reference only; the original is untouched.",
    original: "Original",
    translation: "Translation",
    noIdentity: "This message has no stable identity, so state actions are unavailable.",
    actionFailed: "The action did not succeed. You can try again.",
    actionCancelled: "Cancelled."
  }
} as const;

type Copy = (typeof COPY)["zh"] | (typeof COPY)["en"];

/* ---------------------------------------------------------------------------------------------
 * 纯离线事实提取（不建 DOM、不加载图片、不执行邮件）
 * ------------------------------------------------------------------------------------------- */

/** Real stable keys start with E1's source prefix; synthetic row ids (`claw/12`) never match. */
const MAIL_KEY_SHAPE = /^(claw|php|cf|icloud):/;

const ANCHOR_RE = /<a\b([^>]{0,4000})>([\s\S]{0,2000}?)<\/a\s*>/gi;
const HREF_RE = /href\s*=\s*(?:"([^"]{0,4000})"|'([^']{0,4000})'|([^\s>]{0,4000}))/i;
const TAG_RE = /<[^>]*>/g;

function stripTags(value: string): string {
  return value.replace(TAG_RE, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
}

/** Plain body text, derived from the HTML string only — never from a live document. */
export function bodyTextOf(detail: ReaderDetail | null | undefined): string {
  if (!detail) return "";
  const text = typeof detail.text === "string" ? detail.text.trim() : "";
  if (text) return text;
  const html = typeof detail.html === "string" ? detail.html : "";
  if (!html) return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** The list preview is *not* a body: it only ever appears under an explicit "summary" label. */
function previewOf(detail: ReaderDetail | null | undefined): string {
  return typeof detail?.preview === "string" ? detail.preview.trim() : "";
}

/**
 * Link facts for `scoreMail`: one regex pass over the raw HTML. No DOM, no image request, no
 * script execution — the score only ever sees text the reader can already see.
 */
function extractLinkFacts(html: string | null | undefined): MailLinkFact[] {
  if (!html) return [];
  const facts: MailLinkFact[] = [];
  ANCHOR_RE.lastIndex = 0;
  let match: RegExpExecArray | null = null;
  while ((match = ANCHOR_RE.exec(html)) !== null && facts.length < 80) {
    const attrs = match[1] ?? "";
    const hrefMatch = HREF_RE.exec(attrs);
    const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "").trim();
    if (!href) continue;
    const colon = href.indexOf(":");
    facts.push({
      protocol: colon > 0 ? href.slice(0, colon).toLowerCase() : undefined,
      displayHost: stripTags(match[2] ?? ""),
      targetHost: href
    });
  }
  return facts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Split a raw address header on `,`/`;` only — never on spaces. Quotes and `<…>` are respected,
 * so `"Doe, John" <j@x>` stays one recipient.
 */
function splitAddressHeader(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuote = false;
  let inAngle = false;
  for (const char of value) {
    if (char === '"') inQuote = !inQuote;
    else if (char === "<" && !inQuote) inAngle = true;
    else if (char === ">" && !inQuote) inAngle = false;
    if ((char === "," || char === ";" || char === "，" || char === "；") && !inQuote && !inAngle) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** The real mailbox inside any address spelling; "" when the text carries no address. */
function emailOf(value: string): string {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  if (angle) return angle[1].trim();
  const bare = /[^\s<>,"';:]+@[^\s<>,"';:]+/.exec(value);
  return bare ? bare[0].trim() : "";
}

/** One parsed address entry (string / `{name,address}` / `{value:[…]}` / array) → display text. */
function addressEntry(value: unknown, depth = 0): string[] {
  if (depth > 3 || value == null) return [];
  if (typeof value === "string") {
    return splitAddressHeader(value)
      .map((part) => {
        const email = emailOf(part);
        if (!email) return "";
        const name = part.replace(/<[^<>]*>/g, "").replace(/^["']|["']$/g, "").trim();
        return name && !name.includes(email) ? `${name} <${email}>` : email;
      })
      .filter(Boolean);
  }
  if (Array.isArray(value)) return value.flatMap((entry) => addressEntry(entry, depth + 1));
  if (isRecord(value)) {
    if (Array.isArray(value.value)) return addressEntry(value.value, depth + 1);
    if (typeof value.value === "string") return addressEntry(value.value, depth + 1);
    const email =
      (typeof value.address === "string" && value.address.trim()) ||
      (typeof value.email === "string" && value.email.trim()) ||
      "";
    const name = typeof value.name === "string" ? value.name.trim() : "";
    if (email && email.includes("@")) return [name && !name.includes(email) ? `${name} <${email}>` : email];
    if (name) return addressEntry(name, depth + 1);
  }
  return [];
}

/** Deduplicated address list from the `parsed` DTO; entries without an address are dropped. */
function addressList(value: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of addressEntry(value)) {
    const key = (emailOf(entry) || entry).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function parsedField(detail: ReaderDetail | null | undefined, field: string): unknown {
  return isRecord(detail?.parsed) ? detail.parsed[field] : undefined;
}

/** `"Name <a@b>"` → name + address; a bare address is shown once, never twice. */
function splitAddress(raw: string): { name: string; email: string } {
  const value = (raw ?? "").trim();
  const angle = /^(.*?)<([^<>]+)>$/.exec(value);
  if (angle) {
    const name = angle[1].trim().replace(/^["']|["']$/g, "");
    const email = angle[2].trim();
    // 只有真的像地址才加尖括号；否则整段就是名字，不能伪装成邮箱。
    return email.includes("@") ? { name, email } : { name: name || email, email: "" };
  }
  return value.includes("@") ? { name: "", email: value } : { name: value, email: "" };
}

function asList(value: string | string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value.map((item) => item.trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/[,;，；]/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function formatDateTime(value: string | null | undefined, locale: string): string {
  if (!value) return "";
  const text = String(value).trim();
  if (!text) return "";
  const normalized = /[zZ]$|[+\-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return text;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

/** The sender's display text, preferring the top-level fields and falling back to `parsed.from`. */
function senderTextOf(detail: ReaderDetail | null | undefined): string {
  const top = (detail?.senderEmail || detail?.source || "").trim();
  if (top) return top;
  const parsed = addressList(parsedField(detail, "from"))[0] ?? "";
  return parsed || (detail?.address || detail?.mailbox_email || "").trim();
}

/**
 * The reply target for one message (shared by the ordinary reader and the flow view).
 * The `to` is the *actual mailbox* extracted from the sender header — a display name alone
 * never becomes a recipient, and an unknown address means no reply target at all.
 * Subject/quotation handling is the existing `lib/reply` implementation, not a second copy.
 */
export function buildReaderReplyTarget(
  detail: ReaderDetail | null | undefined,
  mailKey?: string | null
): ReplyTarget | null {
  if (!detail) return null;
  const sender = senderTextOf(detail);
  const self = (detail.mailbox_email || "").trim().toLowerCase();
  const senderEmail = emailOf(sender);
  const selfEmail = emailOf(self);
  const to = senderEmail && senderEmail.toLowerCase() !== selfEmail ? senderEmail : emailOf(detail.address || "");
  if (!to) return null;
  const quote = quotePreview(bodyTextOf(detail), 6, 900);
  return {
    from: self || undefined,
    to,
    subject: replySubject(detail.subject),
    messageId: (detail.provider_mail_id || "").trim() || undefined,
    quoteText: quote || undefined,
    replyToKey: mailKey ?? null
  };
}

function clampAssistText(value: string): string {
  const text = (value ?? "").trim();
  return text.length > MAX_ASSIST_TEXT ? text.slice(0, MAX_ASSIST_TEXT) : text;
}

/* ---------------------------------------------------------------------------------------------
 * 同文件内的局部组件
 * ------------------------------------------------------------------------------------------- */

function RiskPill({ copy, risk }: { copy: Copy; risk: Risk }) {
  const level = risk.level;
  const tone =
    level === "danger"
      ? "var(--mail-red)"
      : level === "caution"
        ? "var(--mail-amber)"
        : "var(--mail-ink-3)";
  const Icon = level === "low" ? ShieldCheck : TriangleAlert;
  const headline = level === "danger" ? copy.riskDanger : level === "caution" ? copy.riskCaution : copy.riskLow;
  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium"
      style={{
        color: tone,
        borderColor:
          level === "low" ? "var(--mail-border-subtle)" : `color-mix(in srgb, ${tone} 32%, transparent)`,
        background:
          level === "low" ? "var(--mail-wash)" : `color-mix(in srgb, ${tone} 8%, transparent)`
      }}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{headline}</span>
    </span>
  );
}

function ruleText(rule: string, copy: Copy): string {
  switch (rule) {
    case RISK_RULE.dangerousProtocol:
      return copy.ruleDangerous;
    case RISK_RULE.displayHostMismatch:
      return copy.ruleMismatch;
    case RISK_RULE.credentialUrgingLink:
      return copy.ruleCredential;
    default:
      return rule;
  }
}

interface SecurityCardProps {
  copy: Copy;
  risk: Risk;
  frame: EmailFrameSecurityState | null;
  hasHtml: boolean;
  securityReview: AssistOutput | null;
  securityReviewBusy: boolean;
  securityReviewError: string | null;
  onSecurityReview?: () => void;
  onMoveSpam?: () => void;
  actionBusy: boolean;
}

function SecurityCard({
  copy,
  risk,
  frame,
  hasHtml,
  securityReview,
  securityReviewBusy,
  securityReviewError,
  onSecurityReview,
  onMoveSpam,
  actionBusy
}: SecurityCardProps) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const level = risk.level;
  const container =
    level === "danger"
      ? {
          borderColor: "color-mix(in srgb, var(--mail-red) 28%, transparent)",
          background: "color-mix(in srgb, var(--mail-red) 6%, transparent)"
        }
      : level === "caution"
        ? {
            borderColor: "color-mix(in srgb, var(--mail-amber) 28%, transparent)",
            background: "color-mix(in srgb, var(--mail-amber) 6%, transparent)"
          }
        : { borderColor: "transparent", background: "transparent" };
  return (
    <section
      aria-label={copy.securityTitle}
      className="mb-4 rounded-xl border px-3 py-2.5"
      style={container}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <RiskPill copy={copy} risk={risk} />
        <span className="text-[10.5px] text-[var(--mail-ink-3)]">{copy.riskScore.replace("{0}", String(risk.score))}</span>
      </div>

      {risk.rules.length > 0 ? (
        <ul className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-[var(--mail-ink-2)]">
          {risk.rules.slice(0, 3).map((rule) => (
            <li key={rule} className="flex items-start gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "mt-[6px] h-1 w-1 shrink-0 rounded-full",
                  level === "danger" ? "bg-[var(--mail-red)]" : "bg-[var(--mail-amber)]"
                )}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">{ruleText(rule, copy)}</span>
            </li>
          ))}
        </ul>
      ) : null}

      <p className="mt-1.5 text-[10.5px] leading-snug text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
        {copy.riskScope}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10.5px] text-[var(--mail-ink-3)]">
        {frame ? (
          <>
            <span className="tabular-nums">{copy.trackers.replace("{0}", String(frame.blockedTrackers))}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{copy.remoteImages.replace("{0}", String(frame.blockedImages))}</span>
          </>
        ) : (
          <span>{hasHtml ? copy.notMeasured : copy.noHtml}</span>
        )}
      </div>

      {frame && frame.vendors.length > 0 ? (
        <p className="mt-1 font-mono text-[10px] text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
          {copy.vendors.replace("{0}", frame.vendors.join(", "))}
        </p>
      ) : null}
      {frame?.hasQuotes ? <p className="mt-1 text-[10.5px] text-[var(--mail-ink-3)]">{copy.quotes}</p> : null}

      {risk.rules.length > 0 ? (
        <div className="mt-1.5">
          <button
            type="button"
            aria-expanded={evidenceOpen}
            onClick={() => setEvidenceOpen((open) => !open)}
            className="inline-flex items-center gap-1 rounded text-[10.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:text-[var(--mail-ink)]"
          >
            <ChevronDown
              aria-hidden="true"
              className={cn("h-3 w-3 transition-transform", evidenceOpen && "rotate-180")}
            />
            {copy.evidence}
          </button>
          {evidenceOpen ? (
            <p className="mt-1 font-mono text-[10px] text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
              {risk.rules.join(", ")}
            </p>
          ) : null}
        </div>
      ) : null}

      {onSecurityReview || onMoveSpam ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {onSecurityReview ? (
            <button
              type="button"
              disabled={securityReviewBusy}
              onClick={() => onSecurityReview()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] disabled:opacity-50"
            >
              <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
              {securityReviewBusy ? copy.aiReviewBusy : copy.aiReview}
            </button>
          ) : null}
          {onMoveSpam ? (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => onMoveSpam()}
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] disabled:opacity-50"
            >
              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
              {copy.moveSpam}
            </button>
          ) : null}
        </div>
      ) : null}

      {securityReviewError ? (
        <p role="alert" className="mt-2 text-[11px] leading-snug text-[var(--mail-red)] [overflow-wrap:anywhere]">
          {securityReviewError}
        </p>
      ) : null}
      {securityReview ? (
        <div className="mt-2 rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[var(--mail-ink-3)]">
            <Sparkles className="h-3 w-3" aria-hidden="true" />
            {copy.aiReviewTitle}
          </div>
          <p className="mt-1 whitespace-pre-wrap text-[11.5px] leading-relaxed text-[var(--mail-ink-2)] [overflow-wrap:anywhere]">
            {securityReview.text}
          </p>
          {securityReview.truncated ? (
            <p className="mt-1 text-[10px] text-[var(--mail-ink-3)]">{copy.truncated}</p>
          ) : null}
          <p className="mt-1 text-[10px] text-[var(--mail-ink-3)]">{copy.aiReviewNote}</p>
        </div>
      ) : null}
    </section>
  );
}

/* ---------------------------------------------------------------------------------------------
 * 共享 AI 安全复核（普通阅读器与逐封处理器共用同一实现，绝不复制第二套）
 * ------------------------------------------------------------------------------------------- */

export interface SecurityReviewHandle {
  result: AssistOutput | null;
  busy: boolean;
  error: string | null;
  review: () => Promise<void>;
}

/**
 * `token` 代表“这封邮件 + 这份内容”。发起时捕获 token、源文本与代次；响应、错误和 finally
 * 都只在三者仍然一致时生效，所以旧请求既不会贴到下一封邮件，也不会解开新请求的锁。
 */
export function useSecurityReview(
  token: string,
  text: string,
  lang: "zh" | "en",
  onError?: (error: unknown) => void
): SecurityReviewHandle {
  const copy = COPY[lang];
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const generationRef = useRef(0);
  const [result, setResult] = useState<AssistOutput | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    generationRef.current += 1;
    setResult(null);
    setError(null);
    setBusy(false);
  }, [token]);

  const review = useCallback(async () => {
    if (!text || busy) return;
    const generation = ++generationRef.current;
    setBusy(true);
    setError(null);
    try {
      const output = await assist({ action: "securityReview", text });
      if (generation !== generationRef.current || tokenRef.current !== token) return;
      setResult({ text: output.text, truncated: output.truncated });
    } catch (caught) {
      if (generation !== generationRef.current || tokenRef.current !== token) return;
      const message = caught instanceof Error && caught.message ? caught.message : String(caught ?? "");
      setError(copy.aiReviewFailed.replace("{0}", message || "—"));
      onError?.(caught);
    } finally {
      if (generation === generationRef.current) setBusy(false);
    }
  }, [busy, copy.aiReviewFailed, onError, text, token]);

  return { result, busy, error, review };
}

/* ---------------------------------------------------------------------------------------------
 * ReaderContent — 唯一正文面（普通阅读器与 FlowView 共用）
 * ------------------------------------------------------------------------------------------- */

export function ReaderContent({
  detail = null,
  mailKey = null,
  lang = "zh",
  theme = "light",
  variant = "reader",
  loading = false,
  panels,
  translatedText = null,
  translatedTruncated = false,
  showTranslation = false,
  onToggleTranslation,
  translateBusy = false,
  securityReview = null,
  securityReviewBusy = false,
  securityReviewError = null,
  onSecurityReview,
  onMoveToSpam,
  actionBusy = false,
  attachmentHref,
  onSecurityChange,
  onStatus,
  onError
}: ReaderContentProps) {
  const copy = COPY[lang];
  const locale = lang === "zh" ? "zh-CN" : "en";
  const isDark = theme === "dark";

  // The frame reports the *content it rendered*. Keep the report keyed by that identity instead
  // of clearing it in a parent effect: the child's report effect runs first, so a later reset
  // would erase the first real measurement and leave the card "not measured" forever.
  const htmlText = typeof detail?.html === "string" ? detail.html : "";
  // Remote images need a *real* stable identity (E1 makeMailKey: `claw:`/`php:`/`cf:`/`icloud:`).
  // The shell's `activeKey` may be a synthetic row id (`claw/12`, `sent/...`) and `detail.mailKey`
  // may be null, so: an explicit null disables, a mismatch disables, and a key without a real
  // prefix shape is never upgraded into a permission. No key is generated here.
  const detailKeyRaw = detail?.mailKey;
  const detailKey = typeof detailKeyRaw === "string" && detailKeyRaw.trim() ? detailKeyRaw.trim() : null;
  const propKey = typeof mailKey === "string" && mailKey.trim() ? mailKey.trim() : null;
  const imageKey = (() => {
    if (detailKeyRaw === null) return null;
    if (detailKey && propKey && detailKey !== propKey) return null;
    const candidate = detailKey ?? propKey;
    if (!candidate || !MAIL_KEY_SHAPE.test(candidate)) return null;
    return candidate;
  })();
  const frameIdentity = `${imageKey ?? ""}|${htmlText.length}`;
  const [frameReport, setFrameReport] = useState<{ identity: string; state: EmailFrameSecurityState } | null>(null);
  const frameSecurity = frameReport && frameReport.identity === frameIdentity ? frameReport.state : null;
  const [codeCopied, setCodeCopied] = useState(false);

  // Only the transient bits reset with a message; the measurement above is identity-keyed.
  useEffect(() => {
    setCodeCopied(false);
  }, [mailKey, detail?.id]);

  const subject = (detail?.subject || "").trim() || copy.noSubject;
  const plainBody = useMemo(() => (detail?.summaryOnly === true ? "" : bodyTextOf(detail)), [detail]);
  const previewText = useMemo(() => previewOf(detail), [detail]);
  const risk = useMemo<Risk>(
    () =>
      scoreMail({
        subject: detail?.subject ?? "",
        text: plainBody,
        links: extractLinkFacts(detail?.html)
      }),
    [detail, plainBody]
  );

  // The real DTO keeps To/Cc/Bcc in `parsed` (Claw SDK read result); the top level only has the
  // first sender/recipient. Prefer `parsed`, fall back to the flat fields, never invent a Bcc.
  const parsedFrom = useMemo(() => addressList(parsedField(detail, "from")), [detail]);
  const parsedTo = useMemo(() => addressList(parsedField(detail, "to")), [detail]);
  const parsedCc = useMemo(() => addressList(parsedField(detail, "cc")), [detail]);
  const parsedBcc = useMemo(() => addressList(parsedField(detail, "bcc")), [detail]);

  const senderRaw = (detail?.senderEmail || detail?.source || parsedFrom[0] || detail?.address || detail?.mailbox_email || "").trim();
  const senderParsed = splitAddress(senderRaw);
  // `source` is often just the address; the display name only exists in `parsed.from`.
  const parsedSender = parsedFrom.find(
    (entry) => emailOf(entry).toLowerCase() === senderParsed.email.toLowerCase()
  ) ?? parsedFrom[0] ?? "";
  const parsedSenderSplit = parsedSender ? splitAddress(parsedSender) : { name: "", email: "" };
  const senderName = (detail?.senderName || "").trim() || senderParsed.name || parsedSenderSplit.name;
  const senderEmail = (detail?.senderEmail || "").trim() || senderParsed.email || parsedSenderSplit.email;
  const dateText = formatDateTime(detail?.received_at || detail?.created_at, locale);

  const toList = useMemo(() => {
    if (parsedTo.length > 0) return parsedTo;
    const explicit = asList(detail?.to);
    if (explicit.length > 0) return explicit;
    const fallback = asList(detail?.address);
    if (fallback.length > 0) return fallback;
    return asList(detail?.mailbox_email);
  }, [detail, parsedTo]);
  const ccList = useMemo(() => {
    if (parsedCc.length > 0) return parsedCc;
    return asList(detail?.cc);
  }, [detail, parsedCc]);
  const bccList = useMemo(() => {
    if (parsedBcc.length > 0) return parsedBcc;
    return asList(detail?.bcc);
  }, [detail, parsedBcc]);

  const code = useMemo(
    () => (detail ? extractCodes(detail.subject ?? "", plainBody).code : null),
    [detail, plainBody]
  );

  const attachments = detail?.attachments ?? [];
  const summaryOnly = detail?.summaryOnly === true;
  const hasHtml = !summaryOnly && typeof detail?.html === "string" && detail.html.trim().length > 0;

  const copyCode = useCallback(async () => {
    if (!code) return;
    const ok = await copyText(code);
    if (!ok) {
      onError?.(new Error(copy.copyFailed));
      return;
    }
    setCodeCopied(true);
    onStatus?.(copy.codeCopied);
    window.setTimeout(() => setCodeCopied(false), 1600);
  }, [code, copy.codeCopied, copy.copyFailed, onError, onStatus]);

  // Only a real, downloadable attachment gets a link: the authenticated `mailAttachmentUrl`
  // (token channel) for a real numeric mail id, or the caller's own builder. No
  // `/api/mails/0` and no unauthenticated URL is ever invented.
  const attachmentUrl = useCallback(
    (attachment: ReaderAttachment): string | null => {
      if (!attachment.provider_part_id) return null;
      // The download route needs the local mirrored mail id. Read-only sources carry `id: 0`
      // (see shellMail.sentToMailDetail), so they get an honest non-link chip instead of a
      // fabricated `/api/mails/0` URL — even when the caller supplied its own builder.
      const id = detail?.id;
      if (typeof id !== "number" || !Number.isFinite(id) || id <= 0) return null;
      if (attachmentHref) return attachmentHref(detail, attachment);
      return mailAttachmentUrl(id, attachment.provider_part_id);
    },
    [attachmentHref, detail]
  );

  const column = variant === "flow" ? "max-w-[740px] px-7" : "max-w-[780px] px-8";
  // "仅留摘要" 只在真的只剩摘要时出现：有 summaryOnly 标记，或确实只有列表 preview 可用。
  const hasSummaryOnly = detail !== null && !hasHtml && !plainBody && (summaryOnly || previewText.length > 0);
  return (
    <div className={cn("mx-auto w-full pb-10", column)}>
      {loading || detail === null ? (
        <div className="flex min-h-[240px] flex-col items-center justify-center gap-2 py-16 text-center">
          <div className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--mail-wash)] text-[var(--mail-ink-3)]">
            {loading ? (
              <SquarePen className="h-5 w-5 animate-pulse" aria-hidden="true" />
            ) : (
              <Mail className="h-5 w-5" aria-hidden="true" />
            )}
          </div>
          <div className="text-[13.5px] font-semibold text-[var(--mail-ink-2)]">
            {loading ? copy.loading : copy.emptyTitle}
          </div>
          <div className="max-w-[36ch] text-[11.5px] leading-relaxed text-[var(--mail-ink-3)]">
            {loading ? "" : copy.emptyBody}
          </div>
        </div>
      ) : (
        <>
          {/* Flat sender header: name in ink, the full <email> in grey and never truncated. */}
          <header className="mb-3.5 pt-1">
            <div className="flex min-w-0 items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  {senderName ? (
                    <span className="text-[14px] font-semibold leading-snug text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                      {senderName}
                    </span>
                  ) : null}
                  {senderEmail ? (
                    <span className="min-w-0 break-all font-mono text-[11.5px] leading-snug text-[var(--mail-ink-3)]">
                      &lt;{senderEmail}&gt;
                    </span>
                  ) : (
                    <span className="text-[11.5px] text-[var(--mail-ink-3)]">{copy.from}</span>
                  )}
                </div>
                <h2 className="mail-selectable mt-1 text-[15px] font-medium leading-[1.4] tracking-[-0.012em] text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                  {subject}
                </h2>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 pt-1 text-[11.5px] tabular-nums text-[var(--mail-ink-3)]">
                {attachments.length > 0 ? (
                  <span
                    role="img"
                    aria-label={copy.attachments}
                    title={copy.attachments}
                    className="inline-flex items-center gap-0.5"
                  >
                    <Paperclip className="size-3.5" aria-hidden="true" />
                    <span>{attachments.length}</span>
                  </span>
                ) : null}
                <span>{dateText}</span>
              </div>
            </div>

            <RecipientLine copy={copy} to={toList} cc={ccList} bcc={bccList} />
          </header>

          {code ? (
            <div className="mb-4 inline-flex items-center gap-2.5 rounded-lg border border-[var(--mail-border)] bg-[var(--mail-wash)] px-3 py-1.5">
              <KeyRound className="h-3.5 w-3.5 text-[var(--mail-accent)]" aria-hidden="true" />
              <span className="text-[12px] text-[var(--mail-ink-2)]">{copy.codes}</span>
              <span className="font-mono text-[14px] font-bold tracking-widest text-[var(--mail-ink)]">{code}</span>
              <button
                type="button"
                onClick={() => void copyCode()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-accent-soft)] press-scale cursor-default"
              >
                <AnimatePresence mode="wait" initial={false}>
                  {codeCopied ? (
                    <motion.span
                      key="ok"
                      initial={{ scale: 0.6, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      exit={{ scale: 0.6, opacity: 0 }}
                      transition={SPRING_TACTILE}
                      className="inline-flex items-center gap-1 text-[var(--mail-green)]"
                    >
                      <Check className="h-3 w-3" aria-hidden="true" />
                      <span>{copy.codeCopied}</span>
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
                      <span>{copy.codeCopy}</span>
                    </motion.span>
                  )}
                </AnimatePresence>
              </button>
            </div>
          ) : null}

          <SecurityCard
            copy={copy}
            risk={risk}
            frame={frameSecurity}
            hasHtml={hasHtml}
            securityReview={securityReview}
            securityReviewBusy={securityReviewBusy}
            securityReviewError={securityReviewError}
            onSecurityReview={onSecurityReview}
            onMoveSpam={onMoveToSpam}
            actionBusy={actionBusy}
          />

          {onToggleTranslation ? (
            <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--mail-ink-3)]">
              <Languages className="h-3.5 w-3.5" aria-hidden="true" />
              <button
                type="button"
                aria-pressed={!showTranslation}
                onClick={() => showTranslation && onToggleTranslation()}
                className={cn(
                  "rounded-full px-2 py-0.5 transition-colors",
                  !showTranslation
                    ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
                    : "hover:bg-[var(--mail-wash)]"
                )}
              >
                {copy.original}
              </button>
              <button
                type="button"
                aria-pressed={showTranslation}
                disabled={!translatedText}
                onClick={() => !showTranslation && onToggleTranslation()}
                className={cn(
                  "rounded-full px-2 py-0.5 transition-colors disabled:opacity-45",
                  showTranslation
                    ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
                    : "hover:bg-[var(--mail-wash)]"
                )}
              >
                {translateBusy ? copy.translateBusy : copy.translation}
              </button>
              {translatedText ? <span>{copy.translatedNote}</span> : null}
            </div>
          ) : null}

          {panels}

          {/* The paper is the body: no rounded card, no tinted wrapper, no extra padding layer. */}
          {showTranslation && translatedText ? (
            <>
              <p className="mb-2 text-[10.5px] text-[var(--mail-ink-3)]">
                {copy.translatedNote}
                {translatedTruncated ? ` · ${copy.truncated}` : ""}
              </p>
              <pre className="mail-selectable m-0 whitespace-pre-wrap break-words bg-transparent text-[13.5px] leading-[1.75] text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                {translatedText}
              </pre>
            </>
          ) : hasHtml ? (
            <SandboxedEmailFrame
              html={htmlText}
              messageKey={imageKey ?? undefined}
              title={subject}
              dark={isDark}
              pagePadding={false}
              onSecurityChange={(next) => {
                setFrameReport({ identity: frameIdentity, state: next });
                onSecurityChange?.(next);
              }}
            />
          ) : plainBody ? (
            <pre className="mail-selectable m-0 whitespace-pre-wrap break-words bg-transparent text-[13.5px] leading-[1.75] text-[var(--mail-ink)] [overflow-wrap:anywhere]">
              {plainBody}
            </pre>
          ) : (
            <div className="space-y-2 text-[12px] leading-relaxed text-[var(--mail-ink-3)]">
              <p>{hasSummaryOnly ? copy.summaryOnly : copy.plainLabel}</p>
              {previewText ? (
                <p className="rounded-lg bg-[var(--mail-wash)] px-2.5 py-2 text-[11.5px] text-[var(--mail-ink-2)] [overflow-wrap:anywhere]">
                  <span className="mr-1 font-mono text-[10px] uppercase tracking-[0.04em] text-[var(--mail-ink-3)]">
                    {copy.summaryPreview}
                  </span>
                  {previewText}
                </p>
              ) : null}
            </div>
          )}

          {attachments.length > 0 ? (
            <div className="mt-5 flex flex-wrap gap-1.5">
              <span className="w-full font-mono text-[10.5px] uppercase tracking-[0.04em] text-[var(--mail-ink-3)]">
                {copy.attachments} · {attachments.length}
              </span>
              {attachments.map((attachment, index) => {
                const href = attachmentUrl(attachment);
                const name = attachment.filename || attachment.content_type || attachment.provider_part_id;
                const chipClass =
                  "inline-flex max-w-full items-center gap-1.5 rounded-[7px] border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--mail-ink)]";
                return href ? (
                  <a
                    key={`${attachment.provider_part_id}-${index}`}
                    href={href}
                    className={cn(chipClass, "no-underline transition-colors hover:border-[var(--mail-border-strong)] hover:bg-[var(--mail-card-raised-hover)]")}
                    download={attachment.filename ?? undefined}
                  >
                    <Download className="h-[13px] w-[13px] shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                    <span className="min-w-0 break-all">{name}</span>
                    {typeof attachment.size === "number" && attachment.size > 0 ? (
                      <span className="shrink-0 text-[var(--mail-ink-3)]">
                        {Math.max(1, Math.round(attachment.size / 1024))} KB
                      </span>
                    ) : null}
                  </a>
                ) : (
                  <span key={`${attachment.provider_part_id}-${index}`} className={cn(chipClass, "text-[var(--mail-ink-2)]")}>
                    <Paperclip className="h-[13px] w-[13px] shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                    <span className="min-w-0 break-all">{name}</span>
                    <span className="shrink-0 text-[10.5px] text-[var(--mail-ink-3)]">{copy.attachmentNoLink}</span>
                  </span>
                );
              })}
            </div>
          ) : attachments.length === 0 && detail.has_attachments ? (
            <div className="mt-5 inline-flex items-center gap-1.5 text-[11.5px] text-[var(--mail-ink-3)]">
              <Paperclip className="h-3 w-3" aria-hidden="true" />
              {copy.attachments}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** To / Cc / Bcc: collapsed shows the first recipient plus counts; the list is the real one. */
function RecipientLine({
  copy,
  to,
  cc,
  bcc
}: {
  copy: Copy;
  to: string[];
  cc: string[];
  bcc: string[];
}) {
  const total = to.length + cc.length + bcc.length;
  if (total === 0) return null;
  const first = to[0] ?? cc[0] ?? bcc[0] ?? "";
  const extra = total - 1;
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          title={copy.recipients}
          className="group mt-1 flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded text-left text-[11.5px] leading-snug text-[var(--mail-ink-3)] hover:text-[var(--mail-ink)] focus-visible:outline-2 focus-visible:outline-[var(--mail-accent)]"
        >
          <span className="shrink-0 text-[var(--mail-ink-2)]">{copy.to}</span>
          <span className="min-w-0 break-all">{first}</span>
          {extra > 0 ? <span className="shrink-0 tabular-nums">{copy.moreRecipients.replace("{0}", String(extra))}</span> : null}
          {cc.length > 0 ? (
            <span className="shrink-0">
              · {copy.cc} {cc.length}
            </span>
          ) : null}
          {bcc.length > 0 ? (
            <span className="shrink-0">
              · {copy.bcc} {bcc.length}
            </span>
          ) : null}
          <ChevronDown aria-hidden="true" className="size-3 shrink-0 group-data-[state=open]:rotate-180" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          aria-label={copy.recipients}
          align="start"
          sideOffset={5}
          collisionPadding={12}
          data-ignore-keyboard
          className="mail-popover-content mail-scroll z-[150] w-80 max-w-[calc(100vw-24px)] max-h-[min(22rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-3.5 shadow-[var(--mail-modal-shadow)]"
        >
          <dl className="mail-selectable grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[11.5px] leading-[1.45]">
            {[
              { label: copy.to, items: to },
              { label: copy.cc, items: cc },
              { label: copy.bcc, items: bcc }
            ]
              .filter((group) => group.items.length > 0)
              .map((group) => (
                <div key={group.label} className="contents">
                  <dt className="font-medium text-[var(--mail-ink-2)]">{group.label}</dt>
                  <dd>
                    <ul className="space-y-1">
                      {group.items.map((item, index) => (
                        <li key={`${item}-${index}`} className="break-all text-[var(--mail-ink)]">
                          {item}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
              ))}
          </dl>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ---------------------------------------------------------------------------------------------
 * ThreadDetail — 普通阅读器
 * ------------------------------------------------------------------------------------------- */

export function ThreadDetail({
  detail,
  mail,
  mailKey,
  mailState = null,
  onAction,
  onCompose,
  onReply,
  onOpenSearch,
  onOpenAi,
  preferences,
  loading = false,
  onForward,
  onClose,
  isOverlay = false,
  attachmentHref,
  sourceLabel,
  onStatus,
  onError,
  lang,
  theme
}: ThreadDetailProps) {
  const prefs = usePrefs();
  const resolvedLang: "zh" | "en" = lang ?? (prefs.lang === "en" ? "en" : "zh");
  const resolvedTheme: "light" | "dark" = theme ?? (prefs.theme === "dark" ? "dark" : "light");
  const copy = COPY[resolvedLang];
  const locale = resolvedLang === "zh" ? "zh-CN" : "en";

  const current = detail ?? mail ?? null;
  // 稳定键优先取主壳传的；`MailDetailData.mailKey` 是同一份事实的兜底，仍然缺失就按“无身份”处理。
  const stableKey =
    (typeof mailKey === "string" && mailKey.trim()) ||
    (typeof current?.mailKey === "string" && current.mailKey.trim()) ||
    null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Mail actions carry the same guard as AI answers: one message + one generation. A late ACK
  // for a message the reader already left must not paint a notice on the new one or drop the
  // new action's lock.
  const keyRef = useRef<string | null>(stableKey);
  keyRef.current = stableKey;
  const actionGenRef = useRef(0);
  const actionLockRef = useRef(false);
  const [busyAction, setBusyAction] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [rawOpen, setRawOpen] = useState(false);
  const [translation, setTranslation] = useState<AssistOutput | null>(null);
  const [showTranslation, setShowTranslation] = useState(false);
  const [translateBusy, setTranslateBusy] = useState(false);
  const [suggestion, setSuggestion] = useState<(AssistOutput & { token: string }) | null>(null);
  const [suggestionBusy, setSuggestionBusy] = useState(false);
  const [suggestionError, setSuggestionError] = useState<string | null>(null);

  // The plain-source sheet is a real modal layer: Escape closes it and never leaves the reader.
  useEffect(() => {
    if (!rawOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setRawOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rawOpen]);

  // A new message: drop the in-flight action lock and the transient chrome. AI state is keyed by
  // the content token below, so two messages that share a null key never inherit each other.
  useEffect(() => {
    actionGenRef.current += 1;
    actionLockRef.current = false;
    setBusyAction(false);
    setNotice(null);
    setRawOpen(false);
    scrollRef.current?.scrollTo({ top: 0 });
  }, [stableKey, current?.id]);

  const subject = (current?.subject || "").trim() || copy.noSubject;
  const plainBody = useMemo(() => bodyTextOf(current), [current]);
  const assistSource = useMemo(() => clampAssistText(`${current?.subject ?? ""}\n\n${plainBody}`), [current, plainBody]);
  const replyTarget = useMemo(() => buildReaderReplyTarget(current, stableKey), [current, stableKey]);

  // “这封邮件 + 这份内容”：两封同为 null 键、或同键内容刷新时都能区分，旧 AI 结果不会串封。
  const contentToken = useMemo(
    () =>
      [
        stableKey ?? "",
        String(current?.id ?? ""),
        current?.mailKey ?? "",
        current?.subject ?? "",
        plainBody.length,
        (current?.html ?? "").length
      ].join("|"),
    [current, plainBody, stableKey]
  );
  const tokenRef = useRef(contentToken);
  tokenRef.current = contentToken;
  // Did the panel have to cut the outgoing text itself? Then every AI answer below is partial
  // and must say so, even when the server reports `truncated: false`.
  const assistComplete = useMemo(
    () => `${current?.subject ?? ""}\n\n${plainBody}`.trim().length <= MAX_ASSIST_TEXT,
    [current, plainBody]
  );
  const translateGenRef = useRef(0);
  const suggestionGenRef = useRef(0);
  const securityReview = useSecurityReview(contentToken, assistSource, resolvedLang, onError);

  // A different mail/content drops every derived AI answer (the hook clears its own result).
  useEffect(() => {
    translateGenRef.current += 1;
    suggestionGenRef.current += 1;
    setTranslation(null);
    setShowTranslation(false);
    setTranslateBusy(false);
    setSuggestion(null);
    setSuggestionError(null);
    setSuggestionBusy(false);
  }, [contentToken]);
  const starred = mailState?.starred === true;
  const isRead = mailState?.isRead !== false;
  const todoOpen = mailState?.todo?.status === "open";
  const hasAction = Boolean(stableKey && onAction);

  const reportResult = useCallback(
    (result: MailActionResult) => {
      if (result === "failed") {
        setNotice(copy.actionFailed);
        onError?.(new Error(copy.actionFailed));
      } else if (result === "cancelled") {
        setNotice(copy.actionCancelled);
      } else {
        setNotice(null);
      }
    },
    [copy.actionCancelled, copy.actionFailed, onError]
  );

  /** One action at a time; the result is what the caller waits for — never optimistic. The ref
   *  lock (not just state) also covers two clicks inside the same tick. */
  const runAction = useCallback(
    async (intent: MailActionIntent): Promise<MailActionResult | "unavailable"> => {
      if (!stableKey || !onAction) {
        setNotice(copy.noIdentity);
        return "unavailable";
      }
      if (actionLockRef.current) return "unavailable";
      actionLockRef.current = true;
      const actKey = stableKey;
      const generation = ++actionGenRef.current;
      const live = () => generation === actionGenRef.current && keyRef.current === actKey;
      setBusyAction(true);
      try {
        const result = await onAction(actKey, intent);
        if (live()) reportResult(result);
        return result;
      } catch (error) {
        if (live()) {
          setNotice(copy.actionFailed);
          onError?.(error);
        }
        return "failed";
      } finally {
        if (generation === actionGenRef.current) {
          actionLockRef.current = false;
          setBusyAction(false);
        }
      }
    },
    [copy.actionFailed, copy.noIdentity, onAction, onError, reportResult, stableKey]
  );

  const translate = useCallback(async () => {
    if (translation) {
      setShowTranslation((value) => !value);
      return;
    }
    const textAtStart = assistSource;
    const tokenAtStart = contentToken;
    if (!textAtStart || translateBusy) return;
    const generation = ++translateGenRef.current;
    setTranslateBusy(true);
    try {
      const output = await assist({
        action: "translate",
        text: textAtStart,
        target: resolvedLang === "zh" ? "zh-CN" : "en"
      });
      if (generation !== translateGenRef.current || tokenRef.current !== tokenAtStart) return;
      setTranslation({ text: output.text, truncated: output.truncated });
      setShowTranslation(true);
    } catch (error) {
      if (generation !== translateGenRef.current || tokenRef.current !== tokenAtStart) return;
      const message = error instanceof Error && error.message ? error.message : String(error ?? "");
      setNotice(copy.translateFailed.replace("{0}", message || "—"));
      onError?.(error);
    } finally {
      if (generation === translateGenRef.current) setTranslateBusy(false);
    }
  }, [assistSource, contentToken, copy.translateFailed, onError, resolvedLang, translateBusy, translation]);

  const askSuggestion = useCallback(async () => {
    const textAtStart = assistSource;
    const tokenAtStart = contentToken;
    if (!textAtStart || suggestionBusy) return;
    const generation = ++suggestionGenRef.current;
    setSuggestionBusy(true);
    setSuggestionError(null);
    try {
      const output = await assist({ action: "replySuggestion", text: textAtStart });
      if (generation !== suggestionGenRef.current || tokenRef.current !== tokenAtStart) return;
      setSuggestion({ text: output.text, truncated: output.truncated, token: tokenAtStart });
    } catch (error) {
      if (generation !== suggestionGenRef.current || tokenRef.current !== tokenAtStart) return;
      const message = error instanceof Error && error.message ? error.message : String(error ?? "");
      setSuggestionError(copy.suggestionFailed.replace("{0}", message || "—"));
      onError?.(error);
    } finally {
      if (generation === suggestionGenRef.current) setSuggestionBusy(false);
    }
  }, [assistSource, contentToken, copy.suggestionFailed, onError, suggestionBusy]);

  const openReply = useCallback(
    (initialBodyText?: string) => {
      if (!replyTarget) return;
      if (onReply) {
        onReply(replyTarget);
        return;
      }
      onCompose?.({ mode: "reply", target: replyTarget, initialBodyText });
    },
    [onCompose, onReply, replyTarget]
  );

  const useSuggestion = useCallback(() => {
    // Only a suggestion generated for *this* mail/content may be handed to compose.
    if (!suggestion || suggestion.token !== contentToken || !replyTarget) return;
    if (!onCompose) {
      setNotice(copy.suggestionNeedsCompose);
      return;
    }
    onCompose({ mode: "reply", target: replyTarget, initialBodyText: suggestion.text });
    setSuggestion(null);
  }, [contentToken, copy.suggestionNeedsCompose, onCompose, replyTarget, suggestion]);

  const trashLabel = preferences?.confirmBeforeTrash ? copy.trashConfirm : copy.trash;
  const actionDisabled = !hasAction || busyAction;

  const suggestionPanel = suggestion ? (
    <section
      aria-label={copy.suggestionTitle}
      className="mb-4 rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface)] px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-semibold text-[var(--mail-ink)]">
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--mail-accent)]" aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{copy.suggestionTitle}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={useSuggestion}
            disabled={!replyTarget}
            className="rounded-full bg-[var(--mail-accent)] px-2.5 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {copy.useSuggestion}
          </button>
          <button
            type="button"
            onClick={() => void askSuggestion()}
            className="rounded-full border border-[var(--mail-border)] px-2.5 py-1 text-[11px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
          >
            {copy.regenerate}
          </button>
          <button
            type="button"
            aria-label={copy.dismiss}
            onClick={() => setSuggestion(null)}
            className="grid h-6 w-6 place-items-center rounded-md text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
      <pre className="mail-selectable mt-2 max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words bg-transparent font-[inherit] text-[12px] leading-relaxed text-[var(--mail-ink-2)] [overflow-wrap:anywhere]">
        {suggestion.text}
      </pre>
      {suggestion.truncated || !assistComplete ? (
        <p className="mt-1 text-[10px] text-[var(--mail-ink-3)]">{copy.truncated}</p>
      ) : null}
    </section>
  ) : suggestionBusy ? (
    <p className="mb-3 text-[11.5px] text-[var(--mail-ink-3)]">{copy.suggestionBusy}</p>
  ) : suggestionError ? (
    <p role="alert" className="mb-3 text-[11.5px] text-[var(--mail-red)] [overflow-wrap:anywhere]">
      {suggestionError}
    </p>
  ) : null;

  return (
    <Tooltip.Provider delayDuration={380}>
      <section
        className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[var(--mail-paper)] max-[963px]:w-full"
        aria-label={subject}
      >
        {/* Floating capsule toolbar: the pills carry the glass, never the paper. */}
        <div className="sticky top-0 z-20 shrink-0 bg-[var(--mail-paper)] px-4 pb-1 pt-2">
          <div className="mx-auto flex w-full max-w-[780px] flex-wrap items-center gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              {isOverlay && onClose ? (
                <PressButton
                  size="icon"
                  tooltip={copy.back}
                  onClick={onClose}
                  className="mail-liquid-pill h-8 w-8 shrink-0 p-0 hover:bg-[var(--mail-liquid-hover)]"
                >
                  <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                </PressButton>
              ) : null}

              <PressButton
                tooltip={copy.compose}
                onClick={() => onCompose?.({ mode: "new" })}
                disabled={!onCompose}
                className="mail-liquid-pill h-8 shrink-0 gap-1 px-3 text-[12px] text-[var(--mail-ink)] hover:bg-[var(--mail-liquid-hover)]"
              >
                <SquarePen className="h-[15px] w-[15px]" aria-hidden="true" />
                <span>{copy.compose}</span>
              </PressButton>

              <div className="mail-liquid-pill h-8 shrink-0 gap-0.5 px-0.5">
                <PressButton
                  size="icon"
                  tooltip={copy.archive}
                  disabled={actionDisabled}
                  onClick={() => void runAction({ type: "archive" })}
                  className="mail-liquid-seg w-8 p-0"
                >
                  <Archive className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
                <SnoozePopover
                  lang={resolvedLang}
                  current={mailState?.snoozedUntil ?? null}
                  disabled={actionDisabled}
                  trigger={
                    <button
                      type="button"
                      aria-label={copy.snooze}
                      title={copy.snooze}
                      disabled={actionDisabled}
                      className="mail-liquid-seg inline-flex w-8 items-center justify-center p-0 disabled:opacity-45"
                    >
                      <AlarmClock className="h-[15px] w-[15px]" aria-hidden="true" />
                    </button>
                  }
                  onPick={async (until) => (await runAction({ type: "snooze", until })) !== "failed"}
                />
                <span className="mail-liquid-divider" />
                <PressButton
                  size="icon"
                  tooltip={trashLabel}
                  variant="danger"
                  disabled={actionDisabled}
                  onClick={() => void runAction({ type: "trash" })}
                  className="mail-liquid-seg w-8 p-0"
                >
                  <Trash2 className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
              </div>

              <PressButton
                tooltip={copy.searchHint}
                shortcut="Ctrl K"
                onClick={() => onOpenSearch?.()}
                disabled={!onOpenSearch}
                className="mail-liquid-pill h-8 shrink-0 gap-1 px-2.5 text-[12px] text-[var(--mail-ink-2)] hover:bg-[var(--mail-liquid-hover)]"
              >
                <Search className="h-[15px] w-[15px]" aria-hidden="true" />
                <span className="hidden sm:inline">{copy.search}</span>
                <kbd className="hidden shrink-0 rounded bg-[var(--mail-wash-strong)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--mail-ink-3)] lg:inline">
                  Ctrl K
                </kbd>
              </PressButton>
            </div>

            <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5">
              <div className="mail-liquid-pill h-8 shrink-0 gap-0.5 px-0.5">
                <PressButton
                  size="icon"
                  tooltip={copy.reply}
                  disabled={!replyTarget}
                  onClick={() => openReply()}
                  className="mail-liquid-seg w-8 p-0"
                >
                  <Reply className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
                <PressButton
                  size="icon"
                  tooltip={starred ? copy.unstar : copy.star}
                  disabled={actionDisabled}
                  onClick={() => void runAction({ type: "star", value: !starred })}
                  className={cn("mail-liquid-seg w-8 p-0", starred && "text-[var(--mail-amber)]")}
                >
                  <Star className={cn("h-[15px] w-[15px]", starred && "fill-current")} aria-hidden="true" />
                </PressButton>
                <span className="mail-liquid-divider" />
                <PressButton
                  size="icon"
                  tooltip={copy.aiReview}
                  disabled={securityReview.busy || !assistSource}
                  onClick={() => void securityReview.review()}
                  className="mail-liquid-seg w-8 p-0"
                >
                  <ShieldAlert className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
                <PressButton
                  size="icon"
                  tooltip={copy.aiSuggest}
                  disabled={suggestionBusy || !assistSource}
                  onClick={() => void askSuggestion()}
                  className="mail-liquid-seg w-8 p-0"
                >
                  <Sparkles className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
                <span className="mail-liquid-divider" />
                <PressButton
                  size="icon"
                  tooltip={copy.translate}
                  disabled={translateBusy || !assistSource}
                  onClick={() => void translate()}
                  className={cn("mail-liquid-seg w-8 p-0", showTranslation && "text-[var(--mail-accent)]")}
                >
                  <Languages className="h-[15px] w-[15px]" aria-hidden="true" />
                </PressButton>
              </div>

              <Popover.Root>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    aria-label={copy.more}
                    title={copy.more}
                    className="mail-liquid-pill h-8 w-8 shrink-0 items-center justify-center text-[var(--mail-ink-2)] hover:bg-[var(--mail-liquid-hover)]"
                  >
                    <Ellipsis className="h-[15px] w-[15px]" aria-hidden="true" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    data-ignore-keyboard
                    aria-label={copy.more}
                    className="mail-popover-content mail-reader-menu z-[240] w-[220px] rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-1 shadow-[var(--mail-modal-shadow)]"
                  >
                    <div className="px-2 py-1 font-mono text-[10px] uppercase tracking-[0.04em] text-[var(--mail-ink-3)]">
                      {sourceLabel || copy.more}
                    </div>
                    <MenuItem
                      icon={<MailOpen className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={isRead ? copy.markUnread : copy.markRead}
                      disabled={actionDisabled}
                      onClick={() => void runAction({ type: "read", value: !isRead })}
                    />
                    <MenuItem
                      icon={<ListTodo className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={todoOpen ? copy.todoExists : copy.addTodo}
                      disabled={actionDisabled || todoOpen}
                      onClick={() =>
                        void runAction({
                          type: "todo",
                          todo: { status: "open", title: subject, dueAt: null }
                        })
                      }
                    />
                    <MenuItem
                      icon={<Ban className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={copy.moveSpam}
                      disabled={actionDisabled}
                      onClick={() => void runAction({ type: "spam" })}
                    />
                    <div className="my-1 h-px bg-[var(--mail-border)]" />
                    <MenuItem
                      icon={<FileText className="h-3.5 w-3.5" aria-hidden="true" />}
                      label={copy.viewRaw}
                      disabled={!current}
                      onClick={() => setRawOpen(true)}
                    />
                    {onForward ? (
                      <MenuItem
                        icon={<Mail className="h-3.5 w-3.5" aria-hidden="true" />}
                        label={copy.forward}
                        disabled={!current}
                        onClick={() => onForward(current)}
                      />
                    ) : null}
                    {onOpenAi ? (
                      <MenuItem
                        icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                        label={resolvedLang === "zh" ? "打开 AI 助手" : "Open AI assistant"}
                        onClick={onOpenAi}
                      />
                    ) : null}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>
          </div>

          {notice ? (
            <div className="mx-auto mt-1.5 max-w-[780px]">
              <p
                role="status"
                className="rounded-lg bg-[var(--mail-wash)] px-2.5 py-1 text-[11px] text-[var(--mail-ink-2)] [overflow-wrap:anywhere]"
              >
                {notice}
              </p>
            </div>
          ) : null}
        </div>

        <div ref={scrollRef} className="mail-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <ReaderContent
            key={stableKey ?? "reader"}
            detail={current}
            mailKey={stableKey}
            lang={resolvedLang}
            theme={resolvedTheme}
            variant="reader"
            loading={loading}
            panels={suggestionPanel}
            translatedText={translation?.text ?? null}
            translatedTruncated={(translation?.truncated ?? false) || !assistComplete}
            showTranslation={showTranslation}
            onToggleTranslation={() => setShowTranslation((value) => !value)}
            translateBusy={translateBusy}
            securityReview={
              securityReview.result
                ? { ...securityReview.result, truncated: securityReview.result.truncated || !assistComplete }
                : null
            }
            securityReviewBusy={securityReview.busy}
            securityReviewError={securityReview.error}
            onSecurityReview={assistSource ? () => void securityReview.review() : undefined}
            onMoveToSpam={hasAction ? () => void runAction({ type: "spam" }) : undefined}
            actionBusy={busyAction}
            attachmentHref={attachmentHref}
            onStatus={onStatus}
            onError={onError}
          />
        </div>

        {/* Plain-text source sheet: escaped text only, never the message HTML. */}
        <AnimatePresence>
          {rawOpen ? (
            <motion.div
              key="raw-source"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={TRANSITION_FAST}
              onClick={() => setRawOpen(false)}
              className="fixed inset-0 z-[230] flex items-center justify-center bg-black/40 p-6 backdrop-blur-xs"
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 6 }}
                transition={{ duration: 0.18 }}
                onClick={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-label={plainBody ? copy.rawTitle : copy.rawStructuredTitle}
                data-ignore-keyboard
                className="flex max-h-[80vh] w-full max-w-[560px] flex-col rounded-2xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-5 shadow-[var(--mail-modal-shadow)]"
              >
                <div className="flex items-start justify-between gap-3">
                  <h2 className="text-[14px] font-semibold text-[var(--mail-ink)]">
                    {plainBody ? copy.rawTitle : copy.rawStructuredTitle}
                  </h2>
                  <button
                    type="button"
                    aria-label={copy.dismiss}
                    onClick={() => setRawOpen(false)}
                    className="grid h-7 w-7 place-items-center rounded-md text-[var(--mail-ink-3)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
                <div className="mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  {plainBody ? (
                    <pre className="mail-selectable whitespace-pre-wrap break-words bg-transparent font-mono text-[11.5px] leading-relaxed text-[var(--mail-ink-2)] [overflow-wrap:anywhere]">
                      {plainBody}
                    </pre>
                  ) : (
                    <div className="space-y-1.5 text-[11.5px] leading-relaxed text-[var(--mail-ink-2)]">
                      <p>{copy.rawEmpty}</p>
                      <p className="text-[var(--mail-ink-3)]">{copy.rawStructuredNote}</p>
                      <p className="break-all font-mono text-[10.5px] text-[var(--mail-ink-3)]">
                        {subject} · {formatDateTime(current?.received_at || current?.created_at, locale)}
                      </p>
                    </div>
                  )}
                </div>
              </motion.div>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </section>
    </Tooltip.Provider>
  );
}

function MenuItem({
  icon,
  label,
  onClick,
  disabled
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--mail-accent)] disabled:opacity-45"
    >
      <span className="shrink-0 text-[var(--mail-ink-3)]">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

export default ThreadDetail;
