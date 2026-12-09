// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the row anatomy and the "one short time per row" intent follow
//     src/components/MessageList.tsx:28-70,166-193 (read-only); the actual formatting now lives in
//     the component owner's MessageList, so this module only feeds it raw server dates
//   - changes: ClawEmail has three real mail sources behind one list column (claw `/api/mails`,
//     the merged claw+php `/api/sent`, temp providers `/api/cf/inbox`); this file normalises all
//     of them into the frozen `MailListRow`. Nothing here invents server fields.
//   - round 2: 稳定键改由 E1 的 `makeMailKey` 生成（`claw:`/`php:`/`cf:`/`icloud:`），身份不全
//     就如实 null（不再拼 `cf/<uid>` 之类会撞的键）；`id` 在有稳定键时就是 mailKey；原始 From
//     与展示名分开（`senderRaw` vs `senderName`/`senderEmail`），首写摘要只用原始事实；
//     源时间统一成 UTC 毫秒；今天/昨天按本地日历日比较，平局按稳定键字节序。
//   - round 3（集成对齐）：行里只放真实字段——发件人缺了就留空（不再拿收件地址/邮箱冒充 From），
//     主题不再写“(无主题)”这类 UI 文案（列表组件自己取 prefs）；`received_at` 解析失败才回退
//     `created_at`，0 ms 合法，负数/溢出/非安全整数一律 null（绝不把坏值交给 PATCH）；
//     `/api/sent` 不是第五个源，已发送行按调用方证明的 `sourceKey`/`clawIdentity` 归属；
//     临时源别名定位按取信请求的 alias 走，无合法 uid 就只留摘要；同 provider/别名的不同行
//     不再共享一个视图 id；快照超限时宁可留空 mailbox 也不截断成假归属。
// Upstream project: github.com/peng2132/WaftMail — src/components/MessageList.tsx (Apache-2.0).
import { MAX_SNAPSHOT_BYTES, makeMailKey } from "../../../shared/mail-contracts";
import type { Ms, Snap, State } from "../../../shared/mail-contracts";
import type {
  CfAlias,
  CfMessageDetail,
  CfMessageSummary,
  MailDetail,
  MailSummary,
  SentMailDetail,
  SentMailSummary,
  TempProviderPublic
} from "../api";
import type { MailListRow } from "../store/types";

/** 收信源 key：claw 子邮箱。临时源用 provider.id，已发送没有自己的源。 */
export const CLAW_SOURCE_KEY = "claw";
/** 已发送窗口在“没有任何来源能证明归属”时的兜底 key（调用方能证明时传真实 sourceKey）。 */
export const SENT_SOURCE_KEY = "sent";

/* ------------------------------------------------------------------ 发件人 */

/**
 * 只做一次结构拆分：`Name <addr>` / 裸地址 / 裸姓名。不做 MIME/RFC2047 二次解码。
 * 没有姓名时展示名就是地址；地址单独留字段，未知就是空串（不拿收件人/邮箱冒充发件人）。
 */
function parseSender(raw: string | null | undefined): { name: string; email: string } {
  const text = (raw ?? "").trim();
  if (!text) return { name: "", email: "" };
  const bracketed = /^(.*)<([^<>]+)>\s*$/.exec(text);
  if (bracketed) {
    const email = bracketed[2].trim();
    const name = stripQuotes(bracketed[1]);
    if (isAddress(email)) return { name, email };
    return { name: name || text, email: "" };
  }
  const bare = stripQuotes(text);
  if (isAddress(bare)) return { name: "", email: bare };
  return { name: bare, email: "" };
}

function stripQuotes(value: string): string {
  const text = value.trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1).trim();
    }
  }
  return text;
}

function isAddress(value: string): boolean {
  return /^[^\s@<>]+@[^\s@<>]+$/.test(value);
}

/** 行里的姓名与地址：没有姓名时 `senderName` 就是地址（列表据此显示），地址单独留字段。 */
function senderFacts(raw: string): Pick<MailListRow, "senderName" | "senderEmail"> {
  const parsed = parseSender(raw);
  return { senderName: parsed.name || parsed.email, senderEmail: parsed.email };
}

/* ------------------------------------------------------------------ 源时间 */

const NAIVE_SQLITE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?$/;
/** 末尾明确给出时区才算“知道时刻”：`Z`、`±HH:MM`/`±HHMM`，或 GMT/UTC/UT 名字。 */
const HAS_ZONE = /(?:[zZ]|\b(?:GMT|UTC|UT)|[+-]\d{2}:?\d{2})\s*(?:\([^()]*\))?\s*$/;
const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/;

/**
 * ISO 形状的串先查日历合法性：`Date.parse` 会把 `2024-02-31T00:00:00Z` 静默滚到 3 月 2 日，
 * 那样会把一个不存在的时刻当成事实写进 PATCH。非 ISO 形状（RFC 头）交给 `Date.parse`。
 */
function validIsoCalendarDate(text: string): boolean {
  const match = ISO_DATE_PREFIX.exec(text);
  if (!match) return true;
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  return (
    check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d
  );
}

/** PATCH 只接受 UTC 毫秒（`Ms`）：安全整数、非负、不溢出；其余一律 null，绝不交给服务器。 */
function patchSafeMs(value: number | null | undefined): Ms | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * 来源时间 → UTC 毫秒；无法确定就是 `null`（排序放末尾，界面标“时间未知”）。
 * - SQLite `YYYY-MM-DD[ HH:MM:SS[.sss]]`（没有时区）按 UTC 解释，并校验日历合法性；
 *   只有日期没有钟点时按 UTC 零点（已知到“日”这一粒度）；
 * - 带 `Z` / `±HH:MM` / GMT·UTC 的 ISO 与 RFC 头交给 `Date.parse`；
 * - 没有时区又不是上述形状的字符串一律 null：绝不用浏览器本地时区猜一个时刻。
 * - `0` 是合法毫秒（1970-01-01T00:00:00Z）；负数/浮点/超出 `Number.MAX_SAFE_INTEGER` 一律 null。
 */
function sourceTimeMs(value: string | number | null | undefined): Ms | null {
  if (typeof value === "number") return patchSafeMs(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;

  const naive = NAIVE_SQLITE.exec(text);
  if (naive) {
    const [, y, mo, d, h = "00", mi = "00", s = "00"] = naive;
    const ms = Date.UTC(
      Number(y),
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      // 小数秒补到毫秒（多余位数按截断处理，不四舍五入到下一秒）。
      Number((naive[7] ?? "").padEnd(3, "0").slice(0, 3))
    );
    const check = new Date(ms);
    // 2 月 31 日之类的“日历上不存在”的值不能悄悄滚到下个月。
    if (
      check.getUTCFullYear() !== Number(y) ||
      check.getUTCMonth() !== Number(mo) - 1 ||
      check.getUTCDate() !== Number(d) ||
      check.getUTCHours() !== Number(h) ||
      check.getUTCMinutes() !== Number(mi) ||
      check.getUTCSeconds() !== Number(s)
    ) {
      return null;
    }
    return patchSafeMs(ms);
  }

  if (!HAS_ZONE.test(text)) return null;
  if (!validIsoCalendarDate(text)) return null;
  return patchSafeMs(Date.parse(text));
}

/** 列里按顺序取第一个能解析的时间：`received_at` 失败才回退 `created_at`。 */
function firstSourceTime(...values: Array<string | number | null | undefined>): Ms | null {
  for (const value of values) {
    const ms = sourceTimeMs(value);
    if (ms !== null) return ms;
  }
  return null;
}

/* ------------------------------------------------------------------ 行构造 */

/** First line of a plain-text body, capped, or "" — summaries stay one line tall. */
function firstLine(value: string | null | undefined, max = 160): string {
  const text = (value ?? "").replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * 旧签名保留的 `emptySubject`：**不再写进行里**。行只放真实主题，`(无主题)` 这类文案由
 * 列表/待办/Flow 组件按自己的 prefs 渲染；首写摘要因此也不会把 UI 文案当事实存下来。
 */
export interface RowCopyOptions {
  /** @deprecated 行的 subject 只放真实主题；UI 文案由组件自己取。 */
  emptySubject?: string;
}

export interface InboxRowOptions extends RowCopyOptions {
  tag?: string;
  /**
   * 读态由调用方从 E1 `State.isRead` 派生（shellMail 只拿到来源窗口，没有服务端读标志）。
   * 缺省按未读：缺席的 state 不代表这封信已被读过。
   */
  unread?: boolean;
}

/** Row for a mirrored claw message. 身份完整时 `id` 就是 mailKey。 */
export function inboxRow(mail: MailSummary, options: InboxRowOptions): MailListRow {
  const mailbox = mail.mailbox_email ?? "";
  // `source` 是发件人（服务端把 From 存这里）；缺失就是未知，绝不拿收件地址或邮箱顶替。
  const senderRaw = mail.source || "";
  const mailKey = makeMailKey({
    kind: "claw",
    mailbox,
    providerMailId: mail.provider_mail_id
  });
  const unread = options.unread ?? true;
  return {
    id: mailKey ?? `claw/${mail.id}`,
    mailKey,
    sourceKey: CLAW_SOURCE_KEY,
    mailbox,
    origin: "inbox",
    ...senderFacts(senderRaw),
    subject: mail.subject ?? "",
    preview: firstLine(mail.text),
    text: mail.text ?? null,
    // 优先 `received_at`；解析不出来才试 `created_at`（两者都不可信就是 null）。
    receivedAtMs: firstSourceTime(mail.received_at, mail.created_at),
    unread,
    // 0/1 来自服务端，是已知事实；不是“按主题猜附件”。
    hasAttachments: Boolean(mail.has_attachments),
    tag: options.tag,
    locator: { kind: "claw", id: mail.id },
    senderRaw,
    initialRead: !unread
  };
}

export interface SentRowOptions extends RowCopyOptions {
  unified: boolean;
  /**
   * 这封已发送邮件的归属来源：`claw` 或 php provider id。`/api/sent` 只是 claw+php 的合并窗口，
   * 不是第五个源——调用方用已管理的 Claw 邮箱/别名证明归属后传真实 key，别把整窗口都记 `sent`。
   */
  sourceKey?: string;
  /**
   * true = 该 mailbox 已确认是 Claw SDK 命名空间（App 依据已管理子邮箱/工作区域名判定），
   * 才能用 `makeMailKey({kind:"claw"})` 写状态；否则这行只读（mailKey=null）。
   */
  clawIdentity?: boolean;
}

/**
 * Row for a message in the merged Sent window (read-only upstream: claw SDK + php provider).
 * 没有可证明的 Claw 身份时 `mailKey` 如实为 null：能读、能被选中，但不能写面板状态、不能进 Flow。
 */
export function sentRow(mail: SentMailSummary, options: SentRowOptions): MailListRow {
  const mailbox = (mail.mailbox_email ?? "").trim();
  const senderRaw = mail.from || "";
  const mailKey =
    options.clawIdentity === true
      ? makeMailKey({ kind: "claw", mailbox, providerMailId: mail.id })
      : null;
  const at = mailbox.lastIndexOf("@");
  return {
    id: mailKey ?? `sent/${encodeURIComponent(mailbox)}/${encodeURIComponent(mail.id)}`,
    mailKey,
    sourceKey: options.sourceKey || SENT_SOURCE_KEY,
    mailbox,
    origin: "sent",
    ...senderFacts(senderRaw),
    subject: mail.subject ?? "",
    preview: "",
    text: null,
    receivedAtMs: sourceTimeMs(mail.date),
    // 自己发出的信不存在“未读”。
    unread: false,
    // SentMailSummary 没有附件字段：未知就是 undefined，不当作“已知没有附件”。
    tag: options.unified ? (at > 0 ? mailbox.slice(0, at) : mailbox) : undefined,
    locator: { kind: "sent", mailbox, id: mail.id },
    senderRaw,
    initialRead: true
  };
}

export interface CfRowOptions extends RowCopyOptions {
  tag?: string;
  /** 临时源配置：稳定键必须用真实 providerId / accountId，不能用显示名补。 */
  provider: TempProviderPublic;
  /**
   * 取信请求用的别名记录。php/cf 的定位用 `alias.local`（`/api/cf/message?alias=` 吃的是它）；
   * iCloud 的 alias 只是 recipientHint，用明确的完整地址更忠实。
   */
  alias: CfAlias;
  unread?: boolean;
}

/**
 * Row for a temp-provider message (uid is only unique inside one provider+alias window).
 * 没有稳定键时视图 id 也必须带 provider/别名，否则不同源的同 uid 行会串详情与图片授权。
 */
export function cfRow(mail: CfMessageSummary, options: CfRowOptions): MailListRow {
  const { provider, alias } = options;
  const requestAlias = provider.type === "icloud" ? alias.address || alias.local : alias.local || alias.address;
  // 收件事实：这条窗口取信时用的完整别名地址；拿不到就留空（绝不按账号猜归属）。
  const mailbox = alias.address || "";
  const senderRaw = mail.from || "";
  const uid = typeof mail.uid === "number" && Number.isSafeInteger(mail.uid) && mail.uid > 0 ? mail.uid : null;
  const mailKey = uid === null ? null : tempMailKey(provider, alias, uid);
  const unread = options.unread ?? true;
  const idPart =
    uid !== null ? String(uid) : `no-uid-${encodeURIComponent(mail.messageId ?? "")}`;
  return {
    id:
      mailKey ??
      `temp/${encodeURIComponent(provider.id)}/${encodeURIComponent(requestAlias)}/${idPart}`,
    mailKey,
    sourceKey: provider.id,
    mailbox,
    origin: "inbox",
    ...senderFacts(senderRaw),
    subject: mail.subject ?? "",
    preview: firstLine(mail.preview),
    text: mail.preview ?? null,
    receivedAtMs: sourceTimeMs(mail.date),
    unread,
    // 服务端只在真的看到附件数组时才给 `attachments`；缺席 = 未知（iCloud 摘要就是这样）。
    hasAttachments:
      mail.attachments === undefined ? undefined : mail.attachments.length > 0,
    tag: options.tag,
    // 没有合法 uid 或取信别名就没有可读定位：这行只留摘要，绝不给服务器送 0 或下标。
    locator:
      uid !== null && requestAlias
        ? { kind: "temp", providerId: provider.id, alias: requestAlias, uid }
        : undefined,
    senderRaw,
    initialRead: !unread
  };
}

/** 四源稳定键：php/cf 用别名地址，iCloud 用真实 accountId（未暴露就是 null）。 */
function tempMailKey(provider: TempProviderPublic, alias: CfAlias, uid: number): string | null {
  const address = alias.address || "";
  switch (provider.type) {
    case "php":
      return makeMailKey({ kind: "php", providerId: provider.id, alias: address, uid });
    case "cf":
      return makeMailKey({ kind: "cf", providerId: provider.id, address, id: uid });
    case "icloud":
      return provider.accountId
        ? makeMailKey({
            kind: "icloud",
            providerId: provider.id,
            accountId: provider.accountId,
            uid
          })
        : null;
    default:
      return null;
  }
}

/**
 * 只有摘要的行（来源窗口已翻不回来时）：`state.snapshot` 是首写时记下的事实。
 * 没有摘要就没有行（null）——不拿 mailKey 反推主题/发件人，也不伪造正文。
 */
export function snapshotRow(state: State): MailListRow | null {
  const snap = state.snapshot;
  if (!snap) return null;
  const mailKey = state.mailKey;
  return {
    id: mailKey,
    mailKey,
    sourceKey: sourceKeyOf(mailKey),
    mailbox: snap.mailbox ?? "",
    origin: snap.origin,
    ...senderFacts(snap.sender),
    subject: snap.subject ?? "",
    preview: snap.preview ?? "",
    text: null,
    receivedAtMs: snap.receivedAt,
    unread: !state.isRead,
    // 只留摘要：locator / 附件都如实留空，面板必须显示“仅留摘要”。
    senderRaw: snap.sender,
    initialRead: snap.initialRead
  };
}

function sourceKeyOf(mailKey: string): string {
  const colon = mailKey.indexOf(":");
  const prefix = colon < 0 ? mailKey : mailKey.slice(0, colon);
  if (prefix === CLAW_SOURCE_KEY) return CLAW_SOURCE_KEY;
  if (prefix === "php" || prefix === "cf" || prefix === "icloud") {
    const segment = mailKey.split(":")[1];
    try {
      return segment ? decodeURIComponent(segment) : prefix;
    } catch {
      return prefix;
    }
  }
  // 未知前缀：如实返回前缀，不假装是四源之一。
  return prefix;
}

/**
 * 首写摘要（PATCH 的 `snapshot`）：只写真实知道的事实，且 JSON ≤ 2048 字节。
 * - `subject` 是行里的真实主题（不含 UI 文案），`sender` 用原始 From（不含展示名）；
 * - `initialRead` 用首次看到的那次读态，不随后续读态变化；
 * - `receivedAt` 只接受 PATCH 合法的 UTC 毫秒，坏值写 null；
 * - 超限时按 preview → subject → sender 截断；身份展示字段 mailbox 宁可留空，也不截成假归属。
 */
export function snapshotForRow(row: MailListRow): Snap {
  const base: Snap = {
    origin: row.origin,
    subject: row.subject ?? "",
    sender: row.senderRaw ?? row.senderEmail ?? row.senderName ?? "",
    receivedAt: patchSafeMs(row.receivedAtMs),
    preview: row.preview ?? "",
    mailbox: row.mailbox ?? "",
    initialRead: row.initialRead ?? !row.unread
  };
  return fitSnapshot(base);
}

type SnapTextField = "preview" | "subject" | "sender";

function withField(snap: Snap, field: SnapTextField, value: string): Snap {
  if (field === "preview") return { ...snap, preview: value };
  if (field === "subject") return { ...snap, subject: value };
  return { ...snap, sender: value };
}

function fitsSnapshot(snap: Snap): boolean {
  return utf8Bytes(JSON.stringify(snap)) <= MAX_SNAPSHOT_BYTES;
}

function fitSnapshot(base: Snap): Snap {
  let snap = base;
  if (fitsSnapshot(snap)) return snap;
  // 确定性收缩：先砍正文预览，再砍主题，最后才砍原始发件人。
  for (const field of ["preview", "subject", "sender"] as const) {
    const original = snap[field];
    if (!fitsSnapshot(withField(snap, field, ""))) {
      snap = withField(snap, field, "");
      continue;
    }
    return withField(snap, field, longestFitting(snap, field, original));
  }
  // mailbox 是“这封信收在哪”的归属证据：截断会造出假地址，宁可留空。
  return { ...snap, mailbox: "" };
}

/** 二分出“截断到多少字节仍放得下”的最长前缀（按码点切，不留半个字符）。 */
function longestFitting(snap: Snap, field: SnapTextField, original: string): string {
  let lo = 0;
  let hi = utf8Bytes(original);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsSnapshot(withField(snap, field, truncateToBytes(original, mid)))) lo = mid;
    else hi = mid - 1;
  }
  return truncateToBytes(original, lo);
}

const textEncoder = new TextEncoder();

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).length;
}

function truncateToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(value) <= maxBytes) return value;
  const chars = Array.from(value);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(chars.slice(0, mid).join("")) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("");
}

/* ------------------------------------------------------------------ 排序 */

/**
 * 全部来源共用的行排序：`receivedAtMs` 降序 → 未知时间在最后 → 平局按稳定键
 * （`mailKey ?? id`）的代码单元序（固定、不随语言/区域设置变化）。
 */
export function compareMailRows(a: MailListRow, b: MailListRow): number {
  const at = typeof a.receivedAtMs === "number" && Number.isFinite(a.receivedAtMs) ? a.receivedAtMs : null;
  const bt = typeof b.receivedAtMs === "number" && Number.isFinite(b.receivedAtMs) ? b.receivedAtMs : null;
  if (at !== null && bt !== null) {
    if (at !== bt) return bt - at;
  } else if (at !== null) {
    return -1;
  } else if (bt !== null) {
    return 1;
  }
  const ak = a.mailKey ?? a.id;
  const bk = b.mailKey ?? b.id;
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}

/* ------------------------------------------------------------------ 日历日 / 相对时间 */

const TIME_COPY = {
  zh: { today: "今天", yesterday: "昨天", unknown: "时间未知" },
  en: { today: "Today", yesterday: "Yesterday", unknown: "Time unknown" }
} as const;

const CLOCK_OPTIONS: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
const DAY_OPTIONS: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
const DAY_OPTIONS_ZH: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" };
const DAY_YEAR_OPTIONS: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "numeric" };
const DAY_YEAR_OPTIONS_ZH: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "long",
  day: "numeric"
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale}|${options.year ?? ""}|${options.month ?? ""}|${options.day ?? ""}|${options.hour ?? ""}`;
  const cached = formatters.get(key);
  if (cached) return cached;
  const next = new Intl.DateTimeFormat(locale, options);
  formatters.set(key, next);
  return next;
}

function localeOf(lang: "zh" | "en"): string {
  return lang === "zh" ? "zh-CN" : "en-US";
}

/** 用户时区的日历日边界（不是 now-24h，跨午夜/夏令时都不会错）。 */
function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function addLocalDays(ms: number, days: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

function calendarDayLabel(ms: number, now: number, lang: "zh" | "en"): string {
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear();
  const locale = localeOf(lang);
  const options = sameYear
    ? lang === "zh"
      ? DAY_OPTIONS_ZH
      : DAY_OPTIONS
    : lang === "zh"
      ? DAY_YEAR_OPTIONS_ZH
      : DAY_YEAR_OPTIONS;
  return formatter(locale, options).format(ms);
}

/**
 * 分组标题（列表的分段头）：今天 / 昨天 / 具体日历日；`null` → “时间未知”。
 * 同一轮渲染应传入同一个 `now`，且只在跨午夜/恢复可见时更新。
 */
export function dayGroup(ms: number | null, now: number, lang: "zh" | "en"): string {
  const copy = TIME_COPY[lang];
  if (ms === null || !Number.isFinite(ms)) return copy.unknown;
  const day = startOfLocalDay(ms);
  if (day === startOfLocalDay(now)) return copy.today;
  if (day === startOfLocalDay(addLocalDays(now, -1))) return copy.yesterday;
  return calendarDayLabel(ms, now, lang);
}

/**
 * 单行尾部时间：今天 → 时钟；昨天 → “昨天”；同年 → 月/日；跨年 → 年/月/日；
 * `null` → “时间未知”。与 `dayGroup` 共用同一个日历日判定。
 */
export function relativeMailTime(ms: number | null, now: number, lang: "zh" | "en"): string {
  const copy = TIME_COPY[lang];
  if (ms === null || !Number.isFinite(ms)) return copy.unknown;
  const day = startOfLocalDay(ms);
  if (day === startOfLocalDay(now)) return formatter(localeOf(lang), CLOCK_OPTIONS).format(ms);
  if (day === startOfLocalDay(addLocalDays(now, -1))) return copy.yesterday;
  return calendarDayLabel(ms, now, lang);
}

/* ------------------------------------------------------------------ 详情适配（既有能力，保留） */

/**
 * Adapt a sent message to the MailDetail contract ThreadDetail renders. Sent mail is
 * read-only here; `id: 0` is deliberate ("not a local mirrored row"), and the attachment
 * ids are the provider part ids, not the local attachment table ids.
 */
export function sentToMailDetail(detail: SentMailDetail): MailDetail {
  const sender = detail.from[0] ?? detail.mailbox_email;
  return {
    id: 0,
    provider_mail_id: detail.id,
    mailbox_email: detail.mailbox_email,
    source: sender,
    address: detail.to[0] ?? detail.mailbox_email,
    subject: detail.subject,
    text: detail.text,
    html: detail.html,
    has_attachments: detail.hasAttachments ? 1 : 0,
    received_at: detail.date,
    created_at: detail.date ?? "",
    parsed: {
      from: detail.from,
      to: detail.to,
      cc: detail.cc,
      bcc: detail.bcc
    },
    attachments: detail.attachments.map((item, index) => ({
      id: index + 1,
      mail_id: 0,
      provider_part_id: item.id,
      filename: item.filename,
      content_type: item.contentType,
      size: item.size
    }))
  };
}

/**
 * Adapt a temp-provider message to MailDetail. Temp providers send plain text and html
 * with no attachment list, so those fields stay empty rather than being invented.
 */
export function cfToMailDetail(detail: CfMessageDetail, address: string): MailDetail {
  return {
    id: 0,
    provider_mail_id: String(detail.uid),
    mailbox_email: address,
    source: detail.from,
    address: detail.to || address,
    subject: detail.subject,
    text: detail.bodyText ?? detail.preview ?? null,
    html: detail.bodyHtml ?? null,
    has_attachments: 0,
    received_at: detail.date,
    created_at: detail.date ?? "",
    parsed: {
      from: detail.from,
      to: detail.to,
      recipientHint: detail.recipientHint
    },
    attachments: []
  };
}
