// E1 面板线协议（`src/shared/mail-contracts.ts`）是唯一类型真源；这里只做薄封装，
// 不复制 schema、不加 counts/OTP 索引，也不把 browser 直连数据库。下面八个函数对应七条路由。
import type {
  Assist,
  Draft,
  DraftInput,
  DraftSummary,
  List,
  Loc,
  Mode,
  Op,
  Page,
  State
} from "../../shared/mail-contracts";
import { DEFAULT_PAGE_LIMIT } from "../../shared/mail-contracts";

export type Mailbox = {
  id: string;
  email: string;
  prefix: string;
  display_name: string | null;
  account_id: string | null;
  status: string;
  openclaw_status: string | null;
  install_command: string | null;
  auth_url: string | null;
  comm_level: number | null;
  ext_receive_type: number | null;
  ext_send_type: number | null;
  created_at: string;
  updated_at: string;
};

export type MailSummary = {
  id: number;
  provider_mail_id: string;
  mailbox_email: string;
  source: string | null;
  address: string | null;
  subject: string | null;
  text: string | null;
  html: string | null;
  has_attachments: number;
  received_at: string | null;
  created_at: string;
};

export type MailDetail = MailSummary & {
  parsed: any;
  attachments: Array<{
    id: number;
    mail_id: number;
    provider_part_id: string;
    filename: string | null;
    content_type: string | null;
    size: number | null;
  }>;
};

export type ClawAuthStatus = {
  connected: boolean;
  hasApiKey: boolean;
  hasDashboardCookie: boolean;
  userEmail: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  parentMailboxId: string | null;
  rootPrefix: string | null;
  domain: string | null;
  apiKeyPrefix: string | null;
  apiKeySuffix: string | null;
};

export type ListenerSnapshot = {
  email: string;
  // 旧后端根本不返回 status（只在运行时缺失）；这里保留必填字符串以兼容现有 App.tsx 的
  // `LIVE_LISTENER_STATUSES.has(item.status)`，真实状态一律走 listenerStatus() 推导。
  status: string;
  connected?: boolean;
  retry?: number;
  startedAt?: string | null;
  lastEventAt?: string | null;
  lastError?: string | null;
  error?: string | null;
};

/**
 * 监听器真实状态。服务端历史上只返回 `{email, connected, retry}`，前端类型却要求
 * status/startedAt/lastEventAt，导致诊断面板恒空 → 这里按真实字段推导，绝不虚构：
 * - 有 status 用 status（新后端）；
 * - 否则 connected=true → connected；retry>0 → retrying；connected=false → stopped。
 */
export function listenerStatus(item: ListenerSnapshot): string {
  const explicit = (item.status ?? "").trim();
  if (explicit) return explicit;
  if (item.connected === true) return "connected";
  if ((item.retry ?? 0) > 0) return "retrying";
  if (item.connected === false) return "stopped";
  return "unknown";
}

export function isListenerLive(item: ListenerSnapshot): boolean {
  const status = listenerStatus(item);
  if (item.connected === true) return true;
  return status === "connected" || status === "running" || status === "open";
}

export type RuntimeMode = "node" | "cloudflare" | "unknown";

let runtimeMode: RuntimeMode = "unknown";

let adminPassword = localStorage.getItem("adminPassword") ?? "";

export function getAdminPassword() {
  return adminPassword;
}

export function setAdminPassword(value: string) {
  adminPassword = value;
  if (value) {
    localStorage.setItem("adminPassword", value);
  } else {
    localStorage.removeItem("adminPassword");
  }
}

// API base prefix for mounting under a sub-path (e.g. "/clawemail" when
// co-located behind FusionSearch). Empty by default → standalone deploy is
// unaffected. Injected at build time via VITE_API_BASE; used by every API
// call, the SSE stream, and attachment links.
//
// 规范化：既接受 ""（独立部署）也接受 "/clawemail" / "clawemail/"，
// 统一成「以 / 开头、不带尾斜杠」；空串保持空串，避免拼出 "//api/..."。
function normalizeApiBase(raw: string | undefined | null): string {
  const value = (raw ?? "").trim();
  if (!value || value === "/") return "";
  if (/^[a-z]+:\/\//i.test(value)) return value.replace(/\/+$/, "");
  const withLead = value.startsWith("/") ? value : `/${value}`;
  return withLead.replace(/\/+$/, "");
}

export const API_BASE = normalizeApiBase((import.meta as any).env?.VITE_API_BASE ?? "");

export function apiUrl(path: string): string {
  if (/^[a-z]+:\/\//i.test(path)) return path;
  const p = path.startsWith("/") ? path : `/${path}`;
  return `${API_BASE}${p}`;
}

// 给需要贴给外部调用者的地址（出口 API base、文档示例）用：绝对 origin + 前缀。
export function apiAbsoluteUrl(path: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return `${origin}${apiUrl(path)}`;
}

// 出口 pathPrefix 规范化："ext" / "/ext" / "/ext/" 都归一成 "/ext"。
export function normalizePathPrefix(prefix: string | null | undefined, fallback = "/ext"): string {
  const value = (prefix ?? "").trim();
  const base = value || fallback;
  const withLead = base.startsWith("/") ? base : `/${base}`;
  return withLead.replace(/\/+$/, "") || fallback;
}

/** 出口 API 的绝对地址：origin + 规范化 API_BASE + ext.pathPrefix（/clawemail 下不再漏前缀）。 */
export function extBaseUrl(pathPrefix?: string | null): string {
  return apiAbsoluteUrl(normalizePathPrefix(pathPrefix));
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  adminPasswordOverride = adminPassword
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("x-admin-password", adminPasswordOverride);
  if (init.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const response = await fetch(apiUrl(path), {
    ...init,
    headers
  });
  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // 反代/SPA 兜底可能把错误页当 200 的 HTML 返回来；不能让它冒成 SyntaxError。
      const isHtml = /^\s*</.test(text) || (response.headers.get("content-type") ?? "").includes("text/html");
      const detail = isHtml
        ? `服务器返回了 HTML 而不是 JSON（HTTP ${response.status}）——可能被反代/SPA 兜底拦截，或登录态已失效`
        : `服务器返回了非 JSON 响应（HTTP ${response.status}）`;
      throw new ApiError(detail, response.status);
    }
  }
  if (!response.ok) {
    throw new ApiError(
      data?.error ?? data?.message ?? `HTTP ${response.status}`,
      response.status,
      typeof data?.code === "string" ? data.code : undefined
    );
  }
  return data as T;
}

export async function verifyAdminPassword(value: string): Promise<ClawAuthStatus> {
  return requestJson<ClawAuthStatus>("/api/auth/claw/status", {}, value);
}

export async function fetchMailboxes(sync = false): Promise<Mailbox[]> {
  const data = await requestJson<{ items: Mailbox[] }>(`/api/mailboxes${sync ? "?sync=true" : ""}`);
  return data.items;
}

export async function createMailbox(suffix: string): Promise<Mailbox> {
  return requestJson<Mailbox>("/api/mailboxes", {
    method: "POST",
    body: JSON.stringify({ suffix })
  });
}

export async function deleteMailbox(id: string): Promise<void> {
  await requestJson<{ success: boolean }>(`/api/mailboxes/${encodeURIComponent(id)}`, {
    method: "DELETE"
  });
}

export type CommunicationSettingsInput = {
  commLevel: 0 | 1 | 2;
  extReceiveType?: 0 | 1;
  extSendType?: 0 | 1;
};

export async function updateMailboxCommunicationSettings(
  id: string,
  input: CommunicationSettingsInput
): Promise<Mailbox> {
  return requestJson<Mailbox>(`/api/mailboxes/${encodeURIComponent(id)}/comm-settings`, {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function fetchMails(
  mailbox?: string,
  limit = 50,
  offset = 0,
  sync = false
): Promise<{ items: MailSummary[]; count: number }> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (mailbox) params.set("mailbox", mailbox);
  if (sync) params.set("sync", "true");
  return requestJson(`/api/mails?${params.toString()}`);
}

export async function fetchMail(id: number): Promise<MailDetail> {
  return requestJson(`/api/mails/${id}`);
}

/**
 * 附件下载地址（token 通道）。
 *
 * `/api/mails/:id/attachments/:partId` 是浏览器直接发起的导航请求，带不了
 * `x-admin-password` 头；服务端 app.ts:69-74 本来就有第二条通道：`?token=`。
 * 这里复用同一个前缀函数 `apiUrl()`（VITE_API_BASE 双基址：独立部署 ""、
 * 挂在 FusionSearch 下 "/clawemail"），绝不在组件里手拼路径或前缀。
 * 口令仍然只从模块内的 adminPassword 读取（与 SSE `createEventSource()` 同源），
 * 不额外落 localStorage 副本。
 */
export function mailAttachmentUrl(mailId: number, partId: string): string {
  const token = encodeURIComponent(adminPassword);
  const path = `/api/mails/${encodeURIComponent(String(mailId))}/attachments/${encodeURIComponent(partId)}`;
  return `${apiUrl(path)}${token ? `?token=${token}` : ""}`;
}

export async function deleteMail(id: number): Promise<void> {
  await requestJson<{ success: boolean }>(`/api/mails/${id}`, {
    method: "DELETE"
  });
}

// ---- 发件箱（只读，实时读 Claw「已发送」文件夹）----
export type SentMailSummary = {
  id: string; mailbox_email: string; from: string | null; subject: string | null; date: string | null; size: number | null;
};
export type SentMailDetail = {
  id: string; mailbox_email: string; from: string[]; to: string[]; cc: string[]; bcc: string[];
  subject: string | null; date: string | null; text: string | null; html: string | null;
  hasAttachments: boolean;
  attachments: Array<{ id: string; filename: string | null; contentType: string | null; size: number | null }>;
};
export async function fetchSentMails(
  mailbox?: string,
  limit = 50
): Promise<{ items: SentMailSummary[]; count: number; errors: Array<{ mailbox: string; error: string }> }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (mailbox) params.set("mailbox", mailbox);
  return requestJson(`/api/sent?${params.toString()}`);
}
export async function fetchSentMail(mailbox: string, id: string): Promise<SentMailDetail> {
  return requestJson(`/api/sent/${encodeURIComponent(mailbox)}/${encodeURIComponent(id)}`);
}

export type SendMailInput = {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  html?: boolean;
};

// ---- 四源发信 ----
// `/api/send` 只接受本应用管理的 claw 子邮箱（routes/send.ts:23-27 对未管理地址回 400）；
// php / cf / icloud 这些临时源一直走 `/api/cf/send`（routes/cf-mail.ts:229-234）。
// R3 的 ComposeModal 只有 `sendMail()` 一个入口，所以在这里按域名把临时源地址路由过去，
// 既不改 R3 组件，也不丢既有能力。缓存只用来免掉每次发信的一次 /api/cf/providers 读。
let tempProviderCache: { at: number; items: TempProviderPublic[] } | null = null;

/** 源 CRUD 之后立即失效（新建/删除别名后马上就能用它发信）。 */
export function invalidateTempProviderCache(): void {
  tempProviderCache = null;
}

async function tempProvidersForSend(): Promise<TempProviderPublic[]> {
  if (tempProviderCache && Date.now() - tempProviderCache.at < 15_000) {
    return tempProviderCache.items;
  }
  try {
    const items = await fetchCfProviders();
    tempProviderCache = { at: Date.now(), items };
    return items;
  } catch {
    return [];
  }
}

function providerForAddress(
  providers: TempProviderPublic[],
  address: string
): TempProviderPublic | undefined {
  const domain = address.split("@").pop()?.trim().toLowerCase() ?? "";
  if (!domain) return undefined;
  const byDomain = providers.find(
    (provider) => provider.domain.trim().toLowerCase() === domain
  );
  if (byDomain) return byDomain;
  // iCloud 隐藏邮箱（HME）的地址由引擎发放，provider 行上不一定填了 domain；
  // 只有 Apple 的三种域名才回落到唯一的 icloud 源，别把普通地址误路由过去。
  if (/^(icloud\.com|me\.com|mac\.com)$/.test(domain)) {
    const icloud = providers.filter((provider) => provider.type === "icloud");
    if (icloud.length === 1) return icloud[0];
  }
  return undefined;
}

export async function sendMail(input: SendMailInput) {
  try {
    return await requestJson<{ status: "sent" }>("/api/send", {
      method: "POST",
      body: JSON.stringify(input)
    });
  } catch (error) {
    // 只接管“发件地址不归本应用管理”这一种 400；其余错误（校验、口令、claw 侧失败）原样抛。
    const unmanaged =
      error instanceof ApiError &&
      error.status === 400 &&
      /not managed by this app/i.test(error.message);
    if (!unmanaged) throw error;
    const provider = providerForAddress(await tempProvidersForSend(), input.from);
    if (!provider) throw error;
    // /api/cf/send 的入参没有 cc/bcc（routes/cf-mail.ts:39-47），宁可直接报错，也不静默丢收件人。
    if ((input.cc?.length ?? 0) > 0 || (input.bcc?.length ?? 0) > 0) {
      throw new ApiError("temp-mail providers do not accept cc/bcc", 400);
    }
    await requestJson("/api/cf/send", {
      method: "POST",
      body: JSON.stringify({
        from: input.from,
        to: input.to,
        subject: input.subject,
        body: input.body,
        html: input.html,
        provider: provider.id
      })
    });
    return { status: "sent" as const };
  }
}

export type ReplyMailInput = {
  mailId: number;
  body?: string;
  html?: boolean;
  toAll?: boolean;
};

export async function replyMail(input: ReplyMailInput) {
  return requestJson<{ status: "sent" }>("/api/reply", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export function createEventSource(): EventSource {
  return new EventSource(apiUrl(`/api/events?token=${encodeURIComponent(adminPassword)}`));
}

export function getRuntimeMode(): RuntimeMode {
  return runtimeMode;
}

export function setRuntimeMode(value: RuntimeMode) {
  runtimeMode = value;
}

export async function fetchClawAuthStatus(): Promise<ClawAuthStatus> {
  return requestJson<ClawAuthStatus>("/api/auth/claw/status");
}

export async function sendClawLoginCode(email: string): Promise<void> {
  await requestJson<{ success: boolean }>("/api/auth/claw/send-code", {
    method: "POST",
    body: JSON.stringify({ email })
  });
}

export async function verifyClawLoginCode(email: string, code: string): Promise<{
  auth: ClawAuthStatus;
  syncedMailboxes: number;
}> {
  return requestJson("/api/auth/claw/verify-code", {
    method: "POST",
    body: JSON.stringify({ email, code })
  });
}

export async function refreshClawConnection(): Promise<{
  auth: ClawAuthStatus;
  syncedMailboxes: number;
}> {
  return requestJson("/api/auth/claw/refresh", {
    method: "POST"
  });
}

export async function disconnectClaw(): Promise<ClawAuthStatus> {
  return requestJson("/api/auth/claw/logout", {
    method: "POST"
  });
}

export async function fetchListeners(): Promise<ListenerSnapshot[]> {
  const data = await requestJson<{ items: ListenerSnapshot[] }>("/api/listeners");
  return data.items;
}

// ---------- CF Temp Email (edu.002836.xyz) second provider ----------

export type CfAlias = {
  address: string;
  local: string;
  createdAt: string | null;
  forwardEnabled?: boolean;
  forwardTo?: string[];
};

export type CfMessageSummary = {
  uid: number;
  subject: string | null;
  from: string | null;
  to: string | null;
  date: string | null;
  preview: string | null;
  /**
   * 服务端 canonical passthrough（src/server/cf-mail.ts:34-36,136-155）：php/cf 的 parsed_mails
   * 带 message_id/attachments，iCloud 摘要根本没有这两个字段。
   * 缺席 = 未知，不是“已知没有附件”；过滤器只能把 `attachments.length > 0` 当“有附件”。
   */
  messageId?: string;
  attachments?: Array<{ filename: string; mimeType: string; size: number }>;
};

export type CfMessageDetail = CfMessageSummary & {
  recipientHint?: string | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
};

export type CfStatus = {
  configured: boolean;
  domain: string | null;
  error?: string;
  status?: any;
};

export type CfSendInput = {
  from: string;
  to: string[];
  subject?: string;
  body?: string;
  html?: boolean;
};

// 多 provider：所有临时邮箱函数都接受可选 providerId；不传 = 主源（兼容旧调用）。
export type TempProviderType = "php" | "cf" | "icloud";
export type TempProviderPublic = {
  id: string;
  name: string;
  type: TempProviderType;
  endpoint: string;
  domain: string;
  hasPassword: boolean;
  accountId?: string;
};

function pq(provider?: string): string {
  return provider ? `&provider=${encodeURIComponent(provider)}` : "";
}

export async function fetchCfProviders(): Promise<TempProviderPublic[]> {
  const data = await requestJson<{ items: TempProviderPublic[] }>("/api/cf/providers");
  return data.items;
}

export async function addCfProvider(input: {
  name: string;
  type?: TempProviderType;
  endpoint: string;
  domain?: string;
  password: string;
  accountId?: string;
}): Promise<TempProviderPublic> {
  invalidateTempProviderCache();
  return requestJson<TempProviderPublic>("/api/cf/providers", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function updateCfProvider(
  id: string,
  patch: { name?: string; type?: TempProviderType; endpoint?: string; domain?: string; password?: string; accountId?: string }
): Promise<TempProviderPublic> {
  invalidateTempProviderCache();
  return requestJson<TempProviderPublic>(`/api/cf/providers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch)
  });
}

export async function deleteCfProvider(id: string): Promise<void> {
  invalidateTempProviderCache();
  await requestJson(`/api/cf/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function fetchCfStatus(provider?: string): Promise<CfStatus> {
  return requestJson<CfStatus>(`/api/cf/status?_=1${pq(provider)}`);
}

export async function fetchCfAliases(provider?: string): Promise<CfAlias[]> {
  const data = await requestJson<{ items: CfAlias[] }>(`/api/cf/aliases?_=1${pq(provider)}`);
  return data.items;
}

export async function createCfAlias(local: string, provider?: string): Promise<CfAlias> {
  return requestJson<CfAlias>("/api/cf/aliases", {
    method: "POST",
    body: JSON.stringify({ local, provider })
  });
}

export async function deleteCfAlias(local: string, provider?: string): Promise<void> {
  await requestJson<{ success: boolean }>(`/api/cf/aliases/${encodeURIComponent(local)}?_=1${pq(provider)}`, {
    method: "DELETE"
  });
}

export async function fetchCfInbox(alias: string, provider?: string): Promise<CfMessageSummary[]> {
  const data = await requestJson<{ items: CfMessageSummary[] }>(
    `/api/cf/inbox?alias=${encodeURIComponent(alias)}${pq(provider)}`
  );
  return data.items;
}

export async function fetchCfMessage(alias: string, uid: number, provider?: string): Promise<CfMessageDetail> {
  return requestJson<CfMessageDetail>(
    `/api/cf/message?alias=${encodeURIComponent(alias)}&uid=${uid}${pq(provider)}`
  );
}

export async function sendCfMail(input: CfSendInput & { provider?: string }) {
  return requestJson("/api/cf/send", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export type CfForwarding = {
  enabled: boolean;
  forwardTo: string[];
  forwardedUids?: number[];
};

export async function fetchCfGlobalForwarding(provider?: string): Promise<CfForwarding> {
  return requestJson<CfForwarding>(`/api/cf/forwarding/global?_=1${pq(provider)}`);
}

export async function updateCfAliasForwarding(
  address: string,
  enabled: boolean,
  forwardTo: string[],
  provider?: string
): Promise<CfAlias[]> {
  const data = await requestJson<{ items: CfAlias[] }>("/api/cf/forwarding/alias", {
    method: "POST",
    body: JSON.stringify({ address, enabled, forwardTo, provider })
  });
  return data.items;
}

export async function updateCfGlobalForwarding(
  enabled: boolean,
  forwardTo: string[],
  provider?: string
): Promise<CfForwarding> {
  return requestJson<CfForwarding>("/api/cf/forwarding/global", {
    method: "POST",
    body: JSON.stringify({ enabled, forwardTo, provider })
  });
}

export type CfConfigStatus = {
  configured: boolean;
  endpoint: string;
  domain: string;
  hasPassword: boolean;
  source: "ui" | "env" | "none";
};

export async function fetchCfConfig(): Promise<CfConfigStatus> {
  return requestJson<CfConfigStatus>("/api/cf/config");
}

export async function saveCfConfig(input: {
  endpoint: string;
  domain?: string;
  password?: string;
}): Promise<CfConfigStatus> {
  return requestJson<CfConfigStatus>("/api/cf/config", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export async function clearCfConfig(): Promise<void> {
  await requestJson("/api/cf/config", { method: "DELETE" });
}

// ---------- AI 助手（右下角气泡） ----------

export type AiChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type AiConfigStatus = {
  configured: boolean;
  baseUrl: string;
  model: string;
  hasKey: boolean;
  source: "ui" | "env" | "none";
};

export async function fetchAiConfig(): Promise<AiConfigStatus> {
  return requestJson<AiConfigStatus>("/api/ai/config");
}

export async function saveAiConfig(input: {
  baseUrl: string;
  model?: string;
  apiKey?: string;
}): Promise<AiConfigStatus> {
  return requestJson<AiConfigStatus>("/api/ai/config", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

export type SecretBundle = {
  temp: Array<{ id: string; name: string; type: TempProviderType; endpoint: string; domain: string; password: string | null }>;
  claw: { apiKey: string | null; hasCookie: boolean };
  ai: { apiKey: string | null };
};

export async function fetchSecrets(): Promise<SecretBundle> {
  return requestJson<SecretBundle>("/api/secrets");
}

export type ExtConfig = {
  pathPrefix: string;
  adminToken: string;
  sitePassword: string;
  webhookUrl: string;
  sendLimit: number;
  domains: string[];
};

export async function fetchExtConfig(): Promise<ExtConfig> {
  return requestJson<ExtConfig>("/api/ext/config");
}

export async function saveExtConfig(input: { regen?: boolean; sitePassword?: string; webhookUrl?: string; sendLimit?: number }): Promise<ExtConfig> {
  return requestJson<ExtConfig>("/api/ext/config", { method: "POST", body: JSON.stringify(input) });
}

export type AccessState = {
  failLimit: number;
  whitelist: string[];
  blacklist: string[];
  banned: Array<{ ip: string; at: number; reason: string }>;
  fails: Record<string, number>;
  currentIp: string;
};

export async function fetchAccess(): Promise<AccessState> {
  return requestJson<AccessState>("/api/access");
}

export async function accessAction(action: string, ip?: string): Promise<AccessState> {
  return requestJson<AccessState>("/api/access", { method: "POST", body: JSON.stringify({ action, ip }) });
}

export async function fetchAiModels(baseUrl?: string, apiKey?: string): Promise<string[]> {
  const data = await requestJson<{ models: string[] }>("/api/ai/models", {
    method: "POST",
    body: JSON.stringify({ baseUrl, apiKey })
  });
  return data.models;
}

export type ToolUndo = { tool: string; args: any; label_zh: string; label_en: string } | null;
export type ToolTraceItem = { name: string; args: any; result?: any; ok: boolean; undo?: ToolUndo };
export type ToolPlanItem = { name: string; args: any };

export type AiChatResult = {
  reply: string;
  toolTrace: ToolTraceItem[];
  /** 展示用计划；真正可执行的是 planToken 对应的服务端票据。 */
  plan?: ToolPlanItem[];
  planToken?: string;
  /** 服务端票据摘要：exec 时必须原样回传，否则服务端的摘要校验形同虚设。 */
  planDigest?: string;
  planExpiresAt?: number;
  confirmationRequired?: boolean;
};

/** AI 配置变更广播：设置页与气泡共享同一份服务端配置，必须互通。 */
export const AI_CONFIG_CHANGED_EVENT = "clawemail:ai-config-changed";
export function notifyAiConfigChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(AI_CONFIG_CHANGED_EVENT));
}

export async function aiChat(messages: AiChatMessage[], dryRun = true): Promise<AiChatResult> {
  return requestJson("/api/ai/chat", {
    method: "POST",
    body: JSON.stringify({ messages, dryRun })
  });
}

export type PlanActionStatus = "ok" | "unknown" | "failed";
export type PlanExecResult = {
  status: PlanActionStatus;
  planDigest?: string;
  toolTrace: ToolTraceItem[];
  results?: Array<{ name: string; status: PlanActionStatus; code?: string; error?: string }>;
  /** 新后端明确回标：客户端 plan 数组被忽略（只执行票据）。 */
  clientPlanIgnored?: boolean;
};

// 确认后执行：发送 {planToken, planDigest, plan}。新后端只认 planToken + digest（plan 仅供旧后端兼容），
// 绝不会因为带了 plan 而跳过票据校验；digest 不符会被服务端拒绝。
export async function aiExec(plan: ToolPlanItem[], planToken?: string, planDigest?: string): Promise<PlanExecResult> {
  const payload: { plan: ToolPlanItem[]; planToken?: string; planDigest?: string } = { plan };
  if (planToken) payload.planToken = planToken;
  if (planDigest) payload.planDigest = planDigest;
  return requestJson("/api/ai/exec", { method: "POST", body: JSON.stringify(payload) });
}

export async function clearAiConfig(): Promise<AiConfigStatus> {
  return requestJson<AiConfigStatus>("/api/ai/config", { method: "DELETE" });
}

// 直连标记已读/未读（AI 撤销 mark_read 走这个，不绕 LLM）
export async function markMails(mailbox: string, ids: string[], read: boolean): Promise<void> {
  await requestJson("/api/claw/mark", { method: "POST", body: JSON.stringify({ mailbox, ids, read }) });
}

// ---------- E1 面板七条路由（八个薄函数；见 src/server/routes/mail-panel.ts:1-10） ----------
//
// 线协议要点（全部来自 E1 契约，前端不猜）：
// - 时间是 UTC 毫秒；`State` 缺席 ≠ 邮件不存在，只是还没写入 overlay。
// - PATCH 传目标值（省略=不改，null=清除），单封也是长度 1 的数组；每批最多 200 个互不相同的键。
// - ACK 是权威回包（`items` / `item` / `purgedCount`），没有 rev、没有乐观回滚、没有第二次提交。
// - 读来源的调用才带可选 `AbortSignal`（切范围时废弃旧请求）；写调用不带，绝不自动重放。

/** `GET /api/mail-states` 的查询条件：可选 `location`，不传 = 全局 overlay（含墓碑）。 */
export type StatesPageQuery = Page & { location?: Loc };

export type StatesPatchAck = { items: State[]; persistence: Mode };
export type DraftSaveAck = { item: Draft; persistence: Mode };
export type DraftDeleteAck = { draftId: string; persistence: Mode };
export type EmptyTrashAck = { purgedCount: number; persistence: Mode };
export type AssistResult = { text: string; truncated: boolean };

function pageParams(page: Page): URLSearchParams {
  return new URLSearchParams({
    limit: String(page.limit ?? DEFAULT_PAGE_LIMIT),
    offset: String(page.offset ?? 0)
  });
}

/** 读稀疏状态页（`limit`/`offset`/可选 `location`）；只读，可取消。 */
export async function listStates(
  page: StatesPageQuery = {},
  signal?: AbortSignal
): Promise<List<State>> {
  const params = pageParams(page);
  if (page.location) params.set("location", page.location);
  return requestJson<List<State>>(`/api/mail-states?${params.toString()}`, signal ? { signal } : {});
}

/** 集合 PATCH：写目标值，每批 1–200 个不同键；回按 op 顺序的权威状态。 */
export async function patchStates(ops: Op[]): Promise<StatesPatchAck> {
  return requestJson<StatesPatchAck>("/api/mail-states", {
    method: "PATCH",
    body: JSON.stringify({ ops })
  });
}

/** 清空废纸篓：只对确认清单里仍在 trash 的键写墓碑，绝不调上游删除；返回实际清空数。 */
export async function emptyTrash(keys: string[]): Promise<EmptyTrashAck> {
  return requestJson<EmptyTrashAck>("/api/mail-states/empty-trash", {
    method: "POST",
    body: JSON.stringify({ keys })
  });
}

/** 草稿摘要页（无正文）；只读，可取消。 */
export async function listDrafts(page: Page = {}, signal?: AbortSignal): Promise<List<DraftSummary>> {
  return requestJson<List<DraftSummary>>(
    `/api/drafts?${pageParams(page).toString()}`,
    signal ? { signal } : {}
  );
}

/** 取整份草稿：同路径 `?id=`，解包 `items[0]`；已删/不存在是 404（不静默新建空稿）。 */
export async function getDraft(id: string, signal?: AbortSignal): Promise<Draft> {
  const data = await requestJson<List<Draft>>(
    `/api/drafts?id=${encodeURIComponent(id)}`,
    signal ? { signal } : {}
  );
  const draft = data.items[0];
  if (!draft) throw new ApiError("draft not found", 404);
  return draft;
}

/** 整稿 upsert（新建与保存同一路）：按原 draftId 覆盖，不接收 rev。 */
export async function saveDraft(input: DraftInput): Promise<DraftSaveAck> {
  return requestJson<DraftSaveAck>("/api/drafts", {
    method: "POST",
    body: JSON.stringify(input)
  });
}

/** 软删除草稿（只写 deletedAt）；已删/重复删除由服务端幂等处理。 */
export async function deleteDraft(id: string): Promise<DraftDeleteAck> {
  return requestJson<DraftDeleteAck>(`/api/drafts/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** 固定四种文本动作的 AI 加工：只回 `{text,truncated}`，无 tools、无票据、不改任何状态。 */
export async function assist(input: Assist): Promise<AssistResult> {
  return requestJson<AssistResult>("/api/ai/assist", {
    method: "POST",
    body: JSON.stringify(input)
  });
}
