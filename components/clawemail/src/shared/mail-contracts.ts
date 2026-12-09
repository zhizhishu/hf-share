// 面板线协议的唯一真源（P1 §8/§9 + 三路交叉裁决）。
// 约束：零 Node/SQLite/SDK/配置依赖，浏览器与服务端共用；只放"跨端真实用到"的类型与纯函数。
// - 状态 PATCH 传目标值：省略 = 不改，null = 清除；不接收任何内部字段（strict 对象直接拒未知键）。
// - 时间字段一律 UTC 毫秒（Ms）。
import { z } from "zod";

// ---------- 基础标量 ----------

export type Key = string;
/** UTC 毫秒。 */
export type Ms = number;
export type Mode = "local_only" | "best_effort";

export const LOCATIONS = ["inbox", "sent", "archive", "spam", "trash"] as const;
export type Loc = (typeof LOCATIONS)[number];
export type RestoreLoc = Exclude<Loc, "trash">;

export const SNAPSHOT_ORIGINS = ["inbox", "sent"] as const;
export type SnapOrigin = (typeof SNAPSHOT_ORIGINS)[number];

export const TODO_STATUSES = ["none", "open", "done"] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export const DRAFT_STATUSES = ["editing", "unknown", "sent"] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

// ---------- 硬上限（前后端口径一致，服务端按此严格校验） ----------

/** 稳定邮件键最大长度（P1 §5.1）。 */
export const MAX_MAIL_KEY_LENGTH = 2048;
/** 摘要 JSON 的 UTF-8 字节上限（P1 §5.1：2 KiB）。 */
export const MAX_SNAPSHOT_BYTES = 2048;
/** 单批 PATCH 的最大 op 数，且键必须互不相同（P1 §5.1）。 */
export const MAX_OPS_PER_BATCH = 200;
/** 单批清空废纸篓的最大键数（P1 §7）。 */
export const MAX_PURGE_KEYS_PER_BATCH = 200;
/** 送去模型的文本最大字符数（P1 §9）。 */
export const MAX_ASSIST_TEXT = 20000;
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

// ---------- DTO（P1 §8 原名） ----------

export type Snap = {
  origin: SnapOrigin;
  subject: string;
  sender: string;
  receivedAt: Ms | null;
  preview: string;
  mailbox: string;
  initialRead: boolean;
};

export type Todo = { status: TodoStatus; title: string; dueAt: Ms | null };

export type State = {
  mailKey: Key;
  location: Loc;
  restoreLocation: RestoreLoc | null;
  starred: boolean;
  isRead: boolean;
  snoozedUntil: Ms | null;
  todo: Todo;
  purgedAt: Ms | null;
  updatedAt: Ms;
  snapshot: Snap | null;
};

export type Op = {
  mailKey: Key;
  snapshot?: Snap;
  patch: {
    location?: Loc | "restore";
    isRead?: boolean;
    starred?: boolean;
    snoozedUntil?: Ms | null;
    todo?: Todo;
  };
};

export type DraftInput = {
  draftId: string;
  sourceId: string;
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string;
  status: DraftStatus;
  /** 交叉裁决补充：回复草稿指回原信（可空；无则普通新写）。存 mail_drafts.reply_to_key。 */
  replyToKey?: string | null;
};

export type Draft = DraftInput & { updatedAt: Ms; deletedAt: Ms | null };
export type DraftSummary = Omit<Draft, "bodyText" | "bodyHtml">;

export type AssistTarget = "zh-CN" | "en";
export type AssistTone = "neutral" | "concise" | "friendly";
/** 四个固定文本动作；不接受自定义 endpoint/messages/system/tools/planToken。 */
export type Assist =
  | { action: "translate"; text: string; target: AssistTarget }
  | { action: "securityReview"; text: string }
  | { action: "polish"; text: string; tone: AssistTone }
  | { action: "replySuggestion"; text: string };

export type Page = { limit?: number; offset?: number };
export type List<T> = { items: T[]; more: boolean; persistence: Mode };
export type RiskLevel = "low" | "caution" | "danger";
export type Risk = { score: number; level: RiskLevel; rules: string[] };

// ---------- Zod 输入约束（strict：未知字段一律 400，内部字段写不进来） ----------

const msValueSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const locSchema = z.enum(LOCATIONS);

const snapSchema = z
  .strictObject({
    origin: z.enum(SNAPSHOT_ORIGINS),
    // 摘要各文本字段不做单项上限：2 KiB 总字节才是硬约束（501 字节的主题只要总量合格就必须能存）。
    subject: z.string(),
    sender: z.string(),
    receivedAt: msValueSchema.nullable(),
    preview: z.string(),
    mailbox: z.string(),
    initialRead: z.boolean()
  })
  .superRefine((value, ctx) => {
    const bytes = utf8Length(JSON.stringify(value));
    if (bytes > MAX_SNAPSHOT_BYTES) {
      // too_big + origin:'string' 是「实际文本超长」的可区分标记（路由据此映 413，而不是 400）。
      ctx.addIssue({
        code: "too_big",
        origin: "string",
        maximum: MAX_SNAPSHOT_BYTES,
        inclusive: true,
        message: `snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes (got ${bytes})`
      });
    }
  });

const todoSchema = z.strictObject({
  status: z.enum(TODO_STATUSES),
  title: z.string().max(500),
  dueAt: msValueSchema.nullable()
});

const opSchema = z.strictObject({
  mailKey: z.string().min(1).max(MAX_MAIL_KEY_LENGTH),
  snapshot: snapSchema.optional(),
  patch: z.strictObject({
    location: z.union([locSchema, z.literal("restore")]).optional(),
    isRead: z.boolean().optional(),
    starred: z.boolean().optional(),
    snoozedUntil: msValueSchema.nullable().optional(),
    todo: todoSchema.optional()
  })
});

export const patchStatesSchema = z
  .strictObject({
    ops: z.array(opSchema).min(1).max(MAX_OPS_PER_BATCH)
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const op of value.ops) {
      if (seen.has(op.mailKey)) {
        ctx.addIssue({ code: "custom", message: `duplicate mailKey in batch: ${op.mailKey}` });
        return;
      }
      seen.add(op.mailKey);
    }
  });

// 清空只限每批 ≤200；空清单是合法的幂等 0（PATCH 仍为 1..200）。
export const emptyTrashSchema = z.strictObject({
  keys: z.array(z.string().min(1).max(MAX_MAIL_KEY_LENGTH)).max(MAX_PURGE_KEYS_PER_BATCH)
});

const addressSchema = z.string().trim().max(320);

export const draftInputSchema = z.strictObject({
  draftId: z.string().uuid(),
  sourceId: z.string().min(1).max(200),
  from: addressSchema,
  to: z.array(addressSchema).max(100),
  cc: z.array(addressSchema).max(100),
  bcc: z.array(addressSchema).max(100),
  subject: z.string().max(2000),
  bodyText: z.string().max(200_000),
  bodyHtml: z.string().max(200_000),
  status: z.enum(DRAFT_STATUSES),
  replyToKey: z.string().min(1).max(MAX_MAIL_KEY_LENGTH).nullable().optional()
});

const assistTextSchema = z.string().min(1).max(MAX_ASSIST_TEXT);

export const assistSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("translate"),
    text: assistTextSchema,
    target: z.enum(["zh-CN", "en"])
  }),
  z.strictObject({
    action: z.literal("securityReview"),
    text: assistTextSchema
  }),
  z.strictObject({
    action: z.literal("polish"),
    text: assistTextSchema,
    tone: z.enum(["neutral", "concise", "friendly"])
  }),
  z.strictObject({
    action: z.literal("replySuggestion"),
    text: assistTextSchema
  })
]);

// ---------- 稳定邮件键（P1 §3：能确定才持久化） ----------

export type MailKeyInput =
  | { kind: "claw"; mailbox: string; providerMailId: string }
  | { kind: "php"; providerId: string; alias: string; uid: number | string }
  | { kind: "cf"; providerId: string; address: string; id: string | number }
  | { kind: "icloud"; providerId: string; accountId: string; uid: number | string };

/**
 * 生成面板状态用的稳定键：`<prefix>:<seg>:<seg>[...]`，每段 encodeURIComponent 后以冒号连接。
 * 身份不足以确定时返回 null（可读不可写状态）；运行时缺字段/类型错/孤立代理一律 null，绝不抛。
 * - Claw：mailbox 明确 trim+lowercase；providerMailId 是非空 SDK 字符串，原样逐段编码（不 trim、不合并）。
 * - providerId / accountId：按真实配置原样（非空，不折叠大小写）。
 * - PHP/iCloud/CF 的数字 UID：只收正安全整数（0、负数、溢出、非数字一律 null）。
 * - PHP alias / CF address：适配器给的完整规范邮箱原样使用，不折叠区分大小写的本地部分。
 */
export function makeMailKey(input: MailKeyInput): string | null {
  if (!input || typeof input !== "object") return null;
  const fields = input as Record<string, unknown>;
  switch (fields.kind) {
    case "claw":
      return joinMailKey("claw", [canonicalClawMailbox(fields.mailbox), opaqueId(fields.providerMailId)]);
    case "php":
      return joinMailKey("php", [opaqueId(fields.providerId), exactEmail(fields.alias), canonicalUid(fields.uid)]);
    case "cf":
      return joinMailKey("cf", [opaqueId(fields.providerId), exactEmail(fields.address), canonicalUid(fields.id)]);
    case "icloud":
      return joinMailKey("icloud", [
        opaqueId(fields.providerId),
        opaqueId(fields.accountId),
        canonicalUid(fields.uid)
      ]);
    default:
      return null;
  }
}

function joinMailKey(prefix: string, segments: Array<string | null>): string | null {
  const encoded: string[] = [prefix];
  for (const segment of segments) {
    if (!segment) return null;
    try {
      encoded.push(encodeURIComponent(segment));
    } catch {
      // 孤立代理等无法编码的字符串：身份不可确定。
      return null;
    }
  }
  const key = encoded.join(":");
  return key.length > MAX_MAIL_KEY_LENGTH ? null : key;
}

/** Claw 邮箱：唯一允许 trim + lowercase 的段。 */
function canonicalClawMailbox(value: unknown): string | null {
  return typeof value === "string" ? exactEmail(value.trim().toLowerCase()) : null;
}

/** 完整规范邮箱：必须有非空本地部分与域；不改写、不折叠大小写。 */
function exactEmail(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 320) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null;
  const at = value.lastIndexOf("@");
  if (at <= 0 || at === value.length - 1) return null;
  return value;
}

/** 配置 ID / 账户 ID / 上游 opaque 字符串 ID：非空、原样（不 trim、不改大小写）。 */
function opaqueId(value: unknown, max = 512): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/** 数字 UID：只接受已知的正安全整数（数字或纯数字字符串）。 */
function canonicalUid(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const numeric = Number(trimmed);
  return Number.isSafeInteger(numeric) && numeric > 0 ? String(numeric) : null;
}

// ---------- 离线确定性风险评分（P1 §9） ----------

/** 稳定规则 ID：UI 只做文案映射，不重写评分器。 */
export const RISK_RULE = {
  dangerousProtocol: "dangerous-link-protocol",
  displayHostMismatch: "display-host-mismatch",
  credentialUrgingLink: "credential-urging-link"
} as const;
export type RiskRuleId = (typeof RISK_RULE)[keyof typeof RISK_RULE];

export type MailLinkFact = {
  /** 链接协议（如 "https"、"javascript"）；缺省视为无法判断。 */
  protocol?: string;
  /** 用户可见文本里的主机或整条 URL（"点此查看"/"Read more"/"Click" 这类文案不算域名）。 */
  displayHost?: string;
  /** 真实 href 的主机或整条 URL。 */
  targetHost?: string;
};

export type MailScanInput = {
  subject?: string;
  text?: string;
  links?: MailLinkFact[];
};

const DANGEROUS_PROTOCOLS = new Set(["javascript", "vbscript", "data", "file"]);
/** 口令/凭据词：没有这类词就不算「催促提交口令」。 */
const CREDENTIAL_TERMS =
  /\b(passwords?|passcodes?|credentials?|verification code|one-time code|otp|pin)\b|(密码|口令|验证码|凭据|动态码|动态密码)/i;
/** 索要/催交动作词：单独的「账户」「urgent」「password policy」没有动作，不得加分。 */
const CREDENTIAL_REQUEST_ACTIONS =
  /\b(verify|confirm|submit|enter|re-?enter|provide|send|update|reset|validate|sign[-\s]?in|log[-\s]?in)\b|(验证|确认|提交|输入|填写|提供|发送|更新|重设|重置|登录|索要|催交|补交)/;

/**
 * 纯函数、零网络：只看可见文本与调用方已解析的链接事实，同输入同分。
 * 规则每条只计一次，总分封顶 100：危险协议 +70；展示主机与真实主机不同 +35；催促提交口令且有链接 +35。
 */
export function scoreMail(input: MailScanInput = {}): Risk {
  const facts = input && typeof input === "object" ? input : {};
  const links = Array.isArray(facts.links)
    ? facts.links.filter((link): link is MailLinkFact => Boolean(link) && typeof link === "object")
    : [];
  const rules: string[] = [];
  let score = 0;

  if (links.some((link) => DANGEROUS_PROTOCOLS.has(normalizeProtocol(link.protocol)))) {
    score += 70;
    rules.push(RISK_RULE.dangerousProtocol);
  }
  if (links.some((link) => hasHostMismatch(link))) {
    score += 35;
    rules.push(RISK_RULE.displayHostMismatch);
  }
  const subject = typeof facts.subject === "string" ? facts.subject : "";
  const text = typeof facts.text === "string" ? facts.text : "";
  const haystack = `${subject}\n${text}`;
  // 必须同时有凭据词与索要/催交动作，并且确实带链接；单独一个词不加分。
  if (
    links.length > 0 &&
    CREDENTIAL_TERMS.test(haystack) &&
    CREDENTIAL_REQUEST_ACTIONS.test(haystack)
  ) {
    score += 35;
    rules.push(RISK_RULE.credentialUrgingLink);
  }

  score = Math.min(100, score);
  const level: RiskLevel = score >= 70 ? "danger" : score >= 30 ? "caution" : "low";
  return { score, level, rules };
}

function normalizeProtocol(protocol: unknown): string {
  return typeof protocol === "string" ? protocol.trim().toLowerCase().replace(/:+$/, "") : "";
}

const URL_WITH_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * 用 WHATWG URL 解析主机名（小写、去末点；Unicode 与 punycode 自动等价）。
 * 只接受能当真域名/IP 的值：普通文案（点此查看 / Read more / Click）一律 null。
 */
function parseHostname(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!raw || /\s/.test(raw)) return null;
  const candidate = URL_WITH_SCHEME.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return null;
  // 至少一个点（域名/IPv4）或 IPv6 字面量；否则只是普通文本。
  if (!host.includes(".") && !host.startsWith("[")) return null;
  return host;
}

function hasHostMismatch(link: MailLinkFact): boolean {
  const display = parseHostname(link.displayHost);
  const target = parseHostname(link.targetHost);
  return Boolean(display && target && display !== target);
}

// ---------- 内部工具 ----------

const textEncoder = new TextEncoder();

function utf8Length(value: string): number {
  return textEncoder.encode(value).length;
}
