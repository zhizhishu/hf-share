// AI 计划票据（一次性确认票据）。
//
// 背景：旧实现 /api/ai/exec 直接接受客户端回传的 plan 数组并逐条执行
// （track2 §7.1 P0-9 / 交叉评审 T2-on-T1 F5），任何拿到 ADMIN_PASSWORD 或 XSS 的
// 调用方都能绕过确认卡直接发信。本模块把「确认」变成服务端事实：
//   - chat 阶段遇到副作用动作 → 服务端把**规范化后的参数**存进票据，只把一个不透明
//     token 返回给客户端（display plan 仅用于渲染，不可执行）；
//   - exec 阶段只认 token，先原子消费票据（一次性，且在副作用之前），再执行服务端
//     保存的那份参数。
// 绑定项（缺一不可）：sourceId/kind/accountId/from + 规范化参数摘要 + 授权上下文 + TTL。
//
// 存储刻意是**进程内**的：交叉评审要求「重启可统一使未消费票据失效」，进程内 Map
// 天然满足；本服务是单进程 Fastify（无多实例共享状态的需求），因此不需要建表/迁移。
// 授权上下文用**进程级随机密钥**做 HMAC，既不落口令明文/口令哈希，又让重启自动换密钥。
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 票据默认 TTL：120s（track2 §8.8.4 拟定值）。允许 env 覆盖，便于受控验收。 */
export const DEFAULT_PLAN_TTL_MS = 120_000;
const MIN_PLAN_TTL_MS = 1_000;
const MAX_PLAN_TTL_MS = 600_000;
/** 最多同时保留多少张票据（防止恶意 chat 刷内存）。 */
const MAX_PLAN_TICKETS = 500;

export type PlanSourceKind = "claw" | "php" | "cf" | "icloud";
export type PlanActionName = "send_mail" | "reply_mail" | "mark_read" | "create_mailbox";

/** 票据里绑定到的源（AI 执行时不再相信客户端重新提交的 source）。 */
export type PlanSourceRef = {
  id: string;
  kind: PlanSourceKind;
  accountId: string | null;
};

/** 服务端保存的规范化动作（唯一可执行真源）。 */
export type PlanAction = {
  name: PlanActionName;
  /** 规范化后的参数（邮箱小写、去空白、布尔归一、正文长度上限）。 */
  args: Record<string, unknown>;
  source: PlanSourceRef;
  /** 动作主角地址（send 的 from / reply 的 mailbox / mark_read 的 mailbox / create 的 null）。 */
  address: string | null;
};

/** 仅供 UI 渲染的摘要（不含正文全文，避免票据把正文再存一份）。 */
export type PlanSummary = {
  title: string;
  sourceId: string;
  sourceKind: PlanSourceKind;
  from: string | null;
  to: string[] | null;
  subject: string | null;
  bodyPreview: string | null;
  ids: string[] | null;
  prefix: string | null;
};

export type PlanTicket = {
  token: string;
  /** 规范化动作的 sha256；客户端可回显，用于「看到的就是执行的」自证。 */
  digest: string;
  /** 授权上下文摘要（HMAC），不含口令本身。 */
  authContext: string;
  actions: PlanAction[];
  summaries: PlanSummary[];
  /** 主绑定项（票据级冗余存一份，便于审计/排障时不用解 actions）。 */
  primary: { sourceId: string; sourceKind: PlanSourceKind; accountId: string | null; from: string | null };
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
};

export type TicketErrorCode =
  | "PLAN_TOKEN_REQUIRED"
  | "PLAN_TOKEN_INVALID"
  | "PLAN_TOKEN_EXPIRED"
  | "PLAN_TOKEN_CONSUMED"
  | "PLAN_CONTEXT_MISMATCH"
  | "PLAN_DIGEST_MISMATCH"
  | "PLAN_EMPTY";

export class PlanTicketError extends Error {
  readonly code: TicketErrorCode;
  readonly status: number;
  constructor(code: TicketErrorCode, message: string, status: number) {
    super(message);
    this.name = "PlanTicketError";
    this.code = code;
    this.status = status;
  }
}

/** 规范化动作的稳定摘要：key 排序 + 丢弃 undefined，避免键顺序影响 digest。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function planDigest(actions: PlanAction[]): string {
  return createHash("sha256")
    .update(canonicalJson({ version: 1, actions: actions.map((action) => ({ name: action.name, args: action.args, source: action.source, address: action.address })) }))
    .digest("hex");
}

// 进程级随机密钥：重启即轮换 → 重启前签发的票据全部失效（交叉评审允许并要求的行为）。
const AUTH_CONTEXT_KEY = randomBytes(32);
const AUTH_CONTEXT_VERSION = "clawemail:ai-plan-auth:v1";

/**
 * 把「已经过面板鉴权的凭据」折叠成不透明授权上下文。
 * 只存 HMAC 摘要：DB/内存泄漏也不暴露口令或其直接哈希；口令轮换 → 旧票据自动失效。
 */
export function credentialAuthContext(credential: string): string {
  return createHmac("sha256", AUTH_CONTEXT_KEY)
    .update(`${AUTH_CONTEXT_VERSION}:${credential ?? ""}`)
    .digest("hex");
}

export function planTtlMs(): number {
  const raw = Number(process.env.AI_PLAN_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_PLAN_TTL_MS;
  return Math.min(MAX_PLAN_TTL_MS, Math.max(MIN_PLAN_TTL_MS, Math.round(raw)));
}

const tickets = new Map<string, PlanTicket>();

function prune(now: number): void {
  if (tickets.size <= MAX_PLAN_TICKETS) return;
  for (const [token, ticket] of tickets) {
    if (tickets.size <= MAX_PLAN_TICKETS / 2) break;
    const dead = ticket.consumedAt !== null || now > ticket.expiresAt + MAX_PLAN_TTL_MS;
    if (dead) tickets.delete(token);
  }
  // 仍然超限（大量未过期票据）→ 按创建时间丢最旧的，保证内存有界。
  while (tickets.size > MAX_PLAN_TICKETS) {
    const oldest = tickets.keys().next();
    if (oldest.done) break;
    tickets.delete(oldest.value);
  }
}

export type IssuePlanInput = {
  actions: PlanAction[];
  summaries: PlanSummary[];
  authContext: string;
  now?: number;
  ttlMs?: number;
};

/** 签发一次性票据；返回给客户端的只有 token / 摘要 / 过期时间。 */
export function issuePlanTicket(input: IssuePlanInput): {
  token: string;
  digest: string;
  expiresAt: number;
  createdAt: number;
} {
  if (input.actions.length === 0) {
    throw new PlanTicketError("PLAN_EMPTY", "计划为空：没有可确认的副作用动作", 400);
  }
  const now = input.now ?? Date.now();
  const ttl = Math.min(MAX_PLAN_TTL_MS, Math.max(MIN_PLAN_TTL_MS, input.ttlMs ?? planTtlMs()));
  const first = input.actions[0];
  const ticket: PlanTicket = {
    token: randomBytes(32).toString("base64url"),
    digest: planDigest(input.actions),
    authContext: input.authContext,
    actions: input.actions.map((action) => ({ ...action, args: { ...action.args }, source: { ...action.source } })),
    summaries: input.summaries.map((summary) => ({ ...summary })),
    primary: {
      sourceId: first.source.id,
      sourceKind: first.source.kind,
      accountId: first.source.accountId,
      from: first.name === "send_mail" ? (first.address ?? null) : null
    },
    createdAt: now,
    expiresAt: now + ttl,
    consumedAt: null
  };
  tickets.set(ticket.token, ticket);
  prune(now);
  return { token: ticket.token, digest: ticket.digest, expiresAt: ticket.expiresAt, createdAt: ticket.createdAt };
}

export type ConsumePlanInput = {
  token: string;
  authContext: string;
  /** 可选：客户端回显的摘要。给了就必须一致（防「确认卡显示的」与「服务端存的」漂移）。 */
  digest?: string;
  now?: number;
};

/**
 * 校验并**原子消费**票据。任何一项校验失败都不会消费（客户端可用正确上下文重试）；
 * 校验通过后立刻标记 consumed，副作用随后执行 —— 失败也算消费过，绝不能重放。
 */
export function consumePlanTicket(input: ConsumePlanInput): PlanTicket {
  const token = (input.token ?? "").trim();
  if (!token) throw new PlanTicketError("PLAN_TOKEN_REQUIRED", "缺少 planToken：请用 /api/ai/chat 返回的票据确认后执行", 400);
  const ticket = tickets.get(token);
  if (!ticket) throw new PlanTicketError("PLAN_TOKEN_INVALID", "planToken 无效或已被清理，请重新生成计划", 400);
  const now = input.now ?? Date.now();
  if (ticket.consumedAt !== null) {
    throw new PlanTicketError("PLAN_TOKEN_CONSUMED", "planToken 已使用过：计划只允许执行一次（若结果未知，请先查证再重新计划）", 409);
  }
  if (now > ticket.expiresAt) {
    tickets.delete(token);
    throw new PlanTicketError("PLAN_TOKEN_EXPIRED", "planToken 已过期，请重新生成计划", 410);
  }
  const given = Buffer.from(input.authContext ?? "", "utf8");
  const expected = Buffer.from(ticket.authContext, "utf8");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new PlanTicketError("PLAN_CONTEXT_MISMATCH", "planToken 与当前授权上下文不匹配（口令可能已变更），请重新生成计划", 409);
  }
  if (input.digest && input.digest.trim() !== ticket.digest) {
    throw new PlanTicketError("PLAN_DIGEST_MISMATCH", "计划摘要与确认卡不一致，已拒绝执行", 400);
  }
  ticket.consumedAt = now;
  return ticket;
}

/** 只读查看（测试/排障用，不消费）。 */
export function peekPlanTicket(token: string): PlanTicket | undefined {
  return tickets.get((token ?? "").trim());
}

/** 清空票据（仅测试隔离用；生产重启天然清空）。 */
export function resetPlanTickets(): void {
  tickets.clear();
}
