import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Mode } from "../shared/mail-contracts";
import { config } from "./config";
import type { AttachmentRow, MailRow, MailboxRow } from "./db";

let client: SupabaseClient | null = null;
let suspended = false;

export function supabaseConfigured(): boolean {
  return Boolean(config.SUPABASE_URL && config.SUPABASE_SERVICE_KEY);
}

function getClient(): SupabaseClient | null {
  if (!supabaseConfigured()) return null;
  if (!client) {
    client = createClient(config.SUPABASE_URL as string, config.SUPABASE_SERVICE_KEY as string, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }
  return client;
}

// hydrate 期间挂起推送，避免把灌回本地的数据又推回云端。
export function suspendSync(): void {
  suspended = true;
}
export function resumeSync(): void {
  suspended = false;
}

type PostgrestLike = PromiseLike<{ error: { message?: string } | null }>;

function bg(promise: PostgrestLike, label: string): void {
  Promise.resolve(promise)
    .then((res) => {
      if (res?.error) console.error(`[supabase] ${label} failed: ${res.error.message ?? res.error}`);
    })
    .catch((e) => console.error(`[supabase] ${label} threw: ${(e && e.message) || e}`));
}

export function pushSetting(key: string, value: string): void {
  if (suspended) return;
  const c = getClient();
  if (!c) return;
  bg(
    c.from("app_settings").upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" }),
    `setting:${key}`
  );
}

export function deleteRemoteSettings(keys: string[]): void {
  if (suspended || keys.length === 0) return;
  const c = getClient();
  if (!c) return;
  bg(c.from("app_settings").delete().in("key", keys), "settings:delete");
}

export function pushMailbox(row: MailboxRow): void {
  if (suspended) return;
  const c = getClient();
  if (!c) return;
  bg(c.from("mailboxes").upsert(row, { onConflict: "id" }), `mailbox:${row.id}`);
}

export function pushMail(row: MailRow): void {
  if (suspended) return;
  const c = getClient();
  if (!c) return;
  bg(c.from("mails").upsert(row, { onConflict: "id" }), `mail:${row.id}`);
}

export function replaceRemoteAttachments(mailId: number, rows: AttachmentRow[]): void {
  if (suspended) return;
  const c = getClient();
  if (!c) return;
  Promise.resolve(c.from("attachments").delete().eq("mail_id", mailId))
    .then(() => (rows.length ? c.from("attachments").upsert(rows, { onConflict: "id" }) : null))
    .then((res) => {
      const error = (res as { error?: { message?: string } | null } | null)?.error;
      if (error) console.error(`[supabase] attachments:${mailId} failed: ${error.message ?? error}`);
    })
    .catch((e) => console.error(`[supabase] attachments:${mailId} threw: ${(e && e.message) || e}`));
}

export function deleteRemoteMail(id: number): void {
  if (suspended) return;
  const c = getClient();
  if (!c) return;
  bg(c.from("mails").delete().eq("id", id), `mail:delete:${id}`);
}

export function deleteRemoteMailsByProvider(mailboxEmail: string, providerMailIds: string[]): void {
  if (suspended || providerMailIds.length === 0) return;
  const c = getClient();
  if (!c) return;
  bg(
    c.from("mails").delete().eq("mailbox_email", mailboxEmail).in("provider_mail_id", providerMailIds),
    "mails:delete-provider"
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 面板覆盖表（mail_states / mail_drafts）：尽力镜像，单表独立降级，不参与旧四表流程。
// SQLite 是提交真源；这里只做云端镜像与启动比对，云端写不占前台响应、失败不回滚本地。
// ─────────────────────────────────────────────────────────────────────────────

export type PanelTable = "mail_states" | "mail_drafts";
/** 该表云镜像不可用的固定分类：只用于降级判定与日志，不含任何原始消息、SQL 键或地址。 */
export type PanelFailureKind =
  | "not_configured"
  | "missing_table"
  | "forbidden"
  | "timeout"
  | "network"
  | "bad_response"
  | "remote_error"
  | "local_error";
export type PanelRow = Record<string, unknown>;
export type PanelPullResult = { ok: true; rows: PanelRow[] } | { ok: false; reason: PanelFailureKind };

const PANEL_PRIMARY_KEY: Record<PanelTable, string> = { mail_states: "mail_key", mail_drafts: "draft_id" };
// 单页小、按主键稳定排序翻到短页为止；不把 Supabase 默认行数上限当成整表。
const PANEL_PULL_PAGE = 200;
// 单次批量写的墙钟上限：悬挂请求必须被 abort 释放，链不为它滞留。
const PANEL_WRITE_TIMEOUT_MS = 8000;

// 该表当前的降级分类（null = 云镜像可用）。任何失败都只降级失败的那一张表。
const panelDegraded: Record<PanelTable, PanelFailureKind | null> = { mail_states: null, mail_drafts: null };
// 每表一条轻量 Promise 链：只排顺序、不落盘、不重试；链上任务永不 reject。
const panelChains: Record<PanelTable, Promise<void>> = {
  mail_states: Promise.resolve(),
  mail_drafts: Promise.resolve()
};
// 降级日志去重：每个「表 + 固定分类」最多一次，永不打印原始错误消息。
const panelLogged = new Set<string>();

function logPanelDegradedOnce(table: PanelTable, kind: PanelFailureKind): void {
  const tag = `${table}:${kind}`;
  if (panelLogged.has(tag)) return;
  panelLogged.add(tag);
  console.error(`[supabase] ${table} degraded to local_only (${kind})`);
}

type PanelErrorLike = { code?: unknown; message?: unknown; status?: unknown; name?: unknown };

/** 把任意失败归一成固定分类；原始消息只在这里读一次，绝不外泄。 */
function classifyPanelError(err: unknown): PanelFailureKind {
  const e = (err ?? {}) as PanelErrorLike;
  const code = String(e.code ?? "").toUpperCase();
  const status = typeof e.status === "number" ? e.status : 0;
  const name = String(e.name ?? "");
  const message = String(e.message ?? "").toLowerCase();
  if (code === "42P01" || code === "PGRST205") return "missing_table";
  if (code === "42501" || status === 401 || status === 403) return "forbidden";
  if (name === "AbortError" || name === "TimeoutError") return "timeout";
  if (message.includes("aborted") || message.includes("timeout") || message.includes("timed out")) {
    return "timeout";
  }
  if (message.includes("permission denied") || message.includes("row-level security") || message.includes("jwt")) {
    return "forbidden";
  }
  if (message.includes("fetch failed") || message.includes("network") || message.includes("econn")) {
    return "network";
  }
  return "remote_error";
}

/** 任何失败（缺表/403/网络/500/超时/坏响应/本地异常）都只降级失败表：静默、固定分类、最多一次日志。 */
export function markPanelDegraded(table: PanelTable, reason: PanelFailureKind): void {
  panelDegraded[table] = reason;
  logPanelDegradedOnce(table, reason);
}

/** 只有该表整表拉取 + 合并都成功才解除降级（回到 best_effort），并允许把本地新行补推回云。 */
export function clearPanelDegraded(table: PanelTable): void {
  panelDegraded[table] = null;
}

export function panelPersistence(table: PanelTable): Mode {
  if (!supabaseConfigured()) return "local_only";
  return panelDegraded[table] ? "local_only" : "best_effort";
}

/**
 * 本地提交成功后的镜像入口：只对本表已提交的有改动行调用，不等待云。
 * 一次批量数组 = 一次异步 upsert；失败只降级该表、不重试、不阻塞下一次提交。
 */
export function pushPanelRows(table: PanelTable, rows: PanelRow[]): void {
  if (suspended || rows.length === 0) return;
  if (panelDegraded[table]) return; // 已降级：本地成功即返回，不再排云任务
  panelChains[table] = panelChains[table].then(() => sendPanelBatch(table, rows));
}

/** 排队任务真正执行时才检查该表能力（降级后连队里未发的也一起放弃）；全程限时、不重试。 */
async function sendPanelBatch(table: PanelTable, rows: PanelRow[]): Promise<void> {
  if (panelDegraded[table]) return;
  let c: SupabaseClient | null = null;
  try {
    c = getClient();
  } catch (e) {
    markPanelDegraded(table, classifyPanelError(e));
    return;
  }
  if (!c) {
    markPanelDegraded(table, "not_configured");
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PANEL_WRITE_TIMEOUT_MS);
  try {
    const res = await c
      .from(table)
      .upsert(rows, { onConflict: PANEL_PRIMARY_KEY[table] })
      .abortSignal(controller.signal);
    if (res.error) markPanelDegraded(table, classifyPanelError(res.error));
  } catch (e) {
    markPanelDegraded(table, controller.signal.aborted ? "timeout" : classifyPanelError(e));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 启动比对用的整表拉取：主键稳定排序分页，直到短页才算读完整表。
 * 每表整体墙钟期限（原生 AbortController + 定时器）；失败/超时/坏响应一律 ok:false ——
 * 调用方不得据此比对或补推，且 abort 之后才 resolve 的慢响应不得变成成功。
 */
export async function pullPanelTable(table: PanelTable, budgetMs: number): Promise<PanelPullResult> {
  let c: SupabaseClient | null = null;
  try {
    c = getClient();
  } catch (e) {
    return { ok: false, reason: classifyPanelError(e) };
  }
  if (!c) return { ok: false, reason: "not_configured" };

  const primaryKey = PANEL_PRIMARY_KEY[table];
  const controller = new AbortController();
  let deadlineHit = false;
  const timer = setTimeout(() => {
    deadlineHit = true;
    controller.abort();
  }, Math.max(0, budgetMs));

  try {
    const rows: PanelRow[] = [];
    for (let from = 0; ; ) {
      if (deadlineHit) return { ok: false, reason: "timeout" };
      let res;
      try {
        res = await c
          .from(table)
          .select("*")
          .order(primaryKey, { ascending: true })
          .range(from, from + PANEL_PULL_PAGE - 1)
          .abortSignal(controller.signal);
      } catch (e) {
        return { ok: false, reason: deadlineHit ? "timeout" : classifyPanelError(e) };
      }
      // 晚到分支无副作用：abort 之后才返回的响应不算成功表。
      if (deadlineHit) return { ok: false, reason: "timeout" };
      if (res.error) return { ok: false, reason: classifyPanelError(res.error) };
      if (!Array.isArray(res.data)) return { ok: false, reason: "bad_response" };
      const page = res.data as PanelRow[];
      rows.push(...page);
      if (page.length < PANEL_PULL_PAGE) return { ok: true, rows };
      from += PANEL_PULL_PAGE;
    }
  } finally {
    clearTimeout(timer);
  }
}

export type RemoteSnapshot = {
  settings: Array<{ key: string; value: string; updated_at: string | null }>;
  mailboxes: MailboxRow[];
  mails: MailRow[];
  attachments: AttachmentRow[];
};

export async function pullAll(): Promise<RemoteSnapshot | null> {
  const c = getClient();
  if (!c) return null;
  const [s, m, ml, a] = await Promise.all([
    c.from("app_settings").select("*"),
    c.from("mailboxes").select("*"),
    c.from("mails").select("*").order("id", { ascending: false }).limit(3000),
    c.from("attachments").select("*").limit(8000)
  ]);
  const firstError = s.error || m.error || ml.error || a.error;
  if (firstError) {
    console.error(`[supabase] pullAll failed: ${firstError.message}`);
    return null;
  }
  return {
    settings: (s.data as RemoteSnapshot["settings"]) ?? [],
    mailboxes: (m.data as MailboxRow[]) ?? [],
    mails: (ml.data as MailRow[]) ?? [],
    attachments: (a.data as AttachmentRow[]) ?? []
  };
}
