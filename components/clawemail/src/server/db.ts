import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config";
import {
  deleteRemoteMail,
  deleteRemoteMailsByProvider,
  deleteRemoteSettings,
  pushMail,
  pushMailbox,
  pushPanelRows,
  pushSetting,
  replaceRemoteAttachments
} from "./supabase-sync";
import {
  DEFAULT_PAGE_LIMIT,
  DRAFT_STATUSES,
  LOCATIONS,
  MAX_PAGE_LIMIT,
  draftInputSchema,
  emptyTrashSchema,
  patchStatesSchema,
  type Draft,
  type DraftInput,
  type DraftStatus,
  type DraftSummary,
  type Loc,
  type Op,
  type Snap,
  type SnapOrigin,
  type State,
  type TodoStatus
} from "../shared/mail-contracts";

mkdirSync(dirname(config.DATABASE_PATH), { recursive: true });

export const db = new Database(config.DATABASE_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  display_name TEXT,
  account_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  openclaw_status TEXT,
  install_command TEXT,
  auth_url TEXT,
  comm_level INTEGER,
  ext_receive_type INTEGER,
  ext_send_type INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_mailboxes_email ON mailboxes(email);
CREATE INDEX IF NOT EXISTS idx_mailboxes_status ON mailboxes(status);

CREATE TABLE IF NOT EXISTS mails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_mail_id TEXT NOT NULL,
  mailbox_email TEXT NOT NULL,
  source TEXT,
  address TEXT,
  subject TEXT,
  text TEXT,
  html TEXT,
  raw_json TEXT NOT NULL,
  header_raw TEXT,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  received_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(mailbox_email, provider_mail_id)
);

CREATE INDEX IF NOT EXISTS idx_mails_mailbox_email ON mails(mailbox_email);
CREATE INDEX IF NOT EXISTS idx_mails_created_at ON mails(created_at);

CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mail_id INTEGER NOT NULL,
  provider_part_id TEXT NOT NULL,
  filename TEXT,
  content_type TEXT,
  size INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(mail_id) REFERENCES mails(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_attachments_mail_id ON attachments(mail_id);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

function ensureColumn(table: string, column: string, definition: string): void {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (rows.some((row) => row.name === column)) return;
  db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
}

ensureColumn("mailboxes", "comm_level", "INTEGER");
ensureColumn("mailboxes", "ext_receive_type", "INTEGER");
ensureColumn("mailboxes", "ext_send_type", "INTEGER");

// 面板两表（P1 §4）：只记人的选择，不复制邮箱。SQLite 布尔用 0/1，JSON 只装有界校验过的值，无跨表外键。
// 一张固定列定义同时驱动：建表、早期库补列、云镜像行白名单/类型绑定（不建额外表/索引）。
type PanelColumnType = "TEXT" | "INTEGER";
type PanelColumnDef = {
  name: string;
  type: PanelColumnType;
  primaryKey?: boolean;
  /** 允许 NULL（列不存在 NOT NULL）。 */
  nullable?: boolean;
  /** SQL 默认值字面量；有默认值的列在建表时为 NOT NULL DEFAULT x。 */
  default?: string;
  /** 0/1 布尔列（云端 JSON 可能是 true/false）。 */
  flag?: boolean;
  /** 只允许的枚举值（云端行校验）。 */
  oneOf?: readonly string[];
};

type PanelTableSpec = {
  table: PanelTable;
  primaryKey: string;
  columns: readonly PanelColumnDef[];
};

const MAIL_STATE_COLUMNS: readonly PanelColumnDef[] = [
  { name: "mail_key", type: "TEXT", primaryKey: true },
  { name: "starred", type: "INTEGER", default: "0", flag: true },
  { name: "location", type: "TEXT", default: "'inbox'", oneOf: LOCATIONS },
  { name: "restore_location", type: "TEXT", nullable: true },
  { name: "is_read", type: "INTEGER", default: "0", flag: true },
  { name: "snoozed_until", type: "INTEGER", nullable: true },
  { name: "todo_status", type: "TEXT", default: "'none'" },
  { name: "todo_title", type: "TEXT", default: "''" },
  { name: "todo_due_at", type: "INTEGER", nullable: true },
  { name: "purged_at", type: "INTEGER", nullable: true },
  { name: "snapshot_json", type: "TEXT", nullable: true },
  { name: "updated_at", type: "INTEGER" }
];

const MAIL_DRAFT_COLUMNS: readonly PanelColumnDef[] = [
  { name: "draft_id", type: "TEXT", primaryKey: true },
  { name: "source_id", type: "TEXT" },
  { name: "from_addr", type: "TEXT" },
  { name: "recipients_json", type: "TEXT" },
  { name: "subject", type: "TEXT", default: "''" },
  { name: "body_text", type: "TEXT", default: "''" },
  { name: "body_html", type: "TEXT", default: "''" },
  { name: "status", type: "TEXT", default: "'editing'", oneOf: DRAFT_STATUSES },
  { name: "reply_to_key", type: "TEXT", nullable: true },
  { name: "deleted_at", type: "INTEGER", nullable: true },
  { name: "updated_at", type: "INTEGER" }
];

const PANEL_SPECS: Record<PanelTable, PanelTableSpec> = {
  mail_states: { table: "mail_states", primaryKey: "mail_key", columns: MAIL_STATE_COLUMNS },
  mail_drafts: { table: "mail_drafts", primaryKey: "draft_id", columns: MAIL_DRAFT_COLUMNS }
};

function columnDefinitionSql(column: PanelColumnDef): string {
  if (column.default !== undefined) return `${column.type} NOT NULL DEFAULT ${column.default}`;
  if (column.nullable) return column.type;
  return `${column.type} NOT NULL`;
}

function createTableSql(spec: PanelTableSpec): string {
  const columns = spec.columns.map((column) =>
    column.primaryKey ? `${column.name} ${column.type} PRIMARY KEY NOT NULL` : `${column.name} ${columnDefinitionSql(column)}`
  );
  return `CREATE TABLE IF NOT EXISTS ${spec.table} (\n  ${columns.join(",\n  ")}\n);`;
}

db.exec(
  `${createTableSql(PANEL_SPECS.mail_states)}\n\n${createTableSql(PANEL_SPECS.mail_drafts)}`
);

// 列兼容：早期库只有部分列（如早期 mail_states 无 purged_at、早期 mail_drafts 无 deleted_at/reply_to_key），
// 按同一份固定定义幂等补列。
for (const spec of Object.values(PANEL_SPECS)) {
  for (const column of spec.columns) {
    if (column.primaryKey) continue;
    ensureColumn(spec.table, column.name, columnDefinitionSql(column));
  }
}

export type MailboxRow = {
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

export type MailRow = {
  id: number;
  provider_mail_id: string;
  mailbox_email: string;
  source: string | null;
  address: string | null;
  subject: string | null;
  text: string | null;
  html: string | null;
  raw_json: string;
  header_raw: string | null;
  has_attachments: number;
  received_at: string | null;
  created_at: string;
};

export type AttachmentRow = {
  id: number;
  mail_id: number;
  provider_part_id: string;
  filename: string | null;
  content_type: string | null;
  size: number | null;
  created_at: string;
};

export function upsertMailbox(input: {
  id: string;
  email: string;
  prefix: string;
  displayName?: string | null;
  accountId?: string | null;
  status?: string | null;
  openclawStatus?: string | null;
  installCommand?: string | null;
  authUrl?: string | null;
  commLevel?: number | null;
  extReceiveType?: number | null;
  extSendType?: number | null;
}): MailboxRow {
  db.prepare(`
    INSERT INTO mailboxes
      (
        id, email, prefix, display_name, account_id, status, openclaw_status,
        install_command, auth_url, comm_level, ext_receive_type, ext_send_type
      )
    VALUES
      (
        @id, @email, @prefix, @displayName, @accountId, @status, @openclawStatus,
        @installCommand, @authUrl, @commLevel, @extReceiveType, @extSendType
      )
    ON CONFLICT(id) DO UPDATE SET
      email = excluded.email,
      prefix = excluded.prefix,
      display_name = excluded.display_name,
      account_id = excluded.account_id,
      status = excluded.status,
      openclaw_status = excluded.openclaw_status,
      install_command = excluded.install_command,
      auth_url = excluded.auth_url,
      comm_level = excluded.comm_level,
      ext_receive_type = excluded.ext_receive_type,
      ext_send_type = excluded.ext_send_type,
      updated_at = CURRENT_TIMESTAMP
    ON CONFLICT(email) DO UPDATE SET
      id = excluded.id,
      prefix = excluded.prefix,
      display_name = excluded.display_name,
      account_id = excluded.account_id,
      status = excluded.status,
      openclaw_status = excluded.openclaw_status,
      install_command = excluded.install_command,
      auth_url = excluded.auth_url,
      comm_level = excluded.comm_level,
      ext_receive_type = excluded.ext_receive_type,
      ext_send_type = excluded.ext_send_type,
      updated_at = CURRENT_TIMESTAMP
  `).run({
    ...input,
    status: input.status ?? "active",
    displayName: input.displayName ?? null,
    accountId: input.accountId ?? null,
    openclawStatus: input.openclawStatus ?? null,
    installCommand: input.installCommand ?? null,
    authUrl: input.authUrl ?? null,
    commLevel: input.commLevel ?? null,
    extReceiveType: input.extReceiveType ?? null,
    extSendType: input.extSendType ?? null
  });
  const saved = getMailboxById(input.id)!;
  pushMailbox(saved);
  return saved;
}

export function listMailboxes(includeDeleted = false): MailboxRow[] {
  const sql = includeDeleted
    ? "SELECT * FROM mailboxes ORDER BY created_at DESC, email ASC"
    : "SELECT * FROM mailboxes WHERE status != 'deleted' ORDER BY created_at DESC, email ASC";
  return db.prepare(sql).all() as MailboxRow[];
}

export function listActiveMailboxes(): MailboxRow[] {
  return db.prepare("SELECT * FROM mailboxes WHERE status = 'active' ORDER BY email ASC").all() as MailboxRow[];
}

export function getMailboxById(id: string): MailboxRow | undefined {
  return db.prepare("SELECT * FROM mailboxes WHERE id = ?").get(id) as MailboxRow | undefined;
}

export function getMailboxByEmail(email: string): MailboxRow | undefined {
  return db.prepare("SELECT * FROM mailboxes WHERE email = ? AND status != 'deleted'").get(email) as MailboxRow | undefined;
}

export function markMailboxDeleted(id: string): void {
  db.prepare("UPDATE mailboxes SET status = 'deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(id);
  const deleted = getMailboxById(id);
  if (deleted) pushMailbox(deleted);
}

export function updateMailboxCommSettings(id: string, input: {
  commLevel: number;
  extReceiveType?: number | null;
  extSendType?: number | null;
}): MailboxRow | undefined {
  db.prepare(`
    UPDATE mailboxes
    SET
      comm_level = @commLevel,
      ext_receive_type = @extReceiveType,
      ext_send_type = @extSendType,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({
    id,
    commLevel: input.commLevel,
    extReceiveType: input.extReceiveType ?? null,
    extSendType: input.extSendType ?? null
  });
  const updated = getMailboxById(id);
  if (updated) pushMailbox(updated);
  return updated;
}

export function markMailboxesMissingDeleted(remoteEmails: string[]): MailboxRow[] {
  const remoteEmailSet = new Set(remoteEmails.map((email) => email.trim().toLowerCase()));
  const missing = listActiveMailboxes().filter((mailbox) => !remoteEmailSet.has(mailbox.email.toLowerCase()));
  const transaction = db.transaction(() => {
    const statement = db.prepare("UPDATE mailboxes SET status = 'deleted', updated_at = CURRENT_TIMESTAMP WHERE id = ?");
    for (const mailbox of missing) {
      statement.run(mailbox.id);
    }
  });
  transaction();
  for (const mailbox of missing) {
    const row = getMailboxById(mailbox.id);
    if (row) pushMailbox(row);
  }
  return missing;
}

export function saveMail(input: {
  providerMailId: string;
  mailboxEmail: string;
  source?: string | null;
  address?: string | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  rawJson: string;
  headerRaw?: string | null;
  hasAttachments?: boolean;
  receivedAt?: string | null;
  attachments?: Array<{
    providerPartId: string;
    filename?: string | null;
    contentType?: string | null;
    size?: number | null;
  }>;
}): MailRow {
  const transaction = db.transaction(() => {
    db.prepare(`
      INSERT INTO mails
        (provider_mail_id, mailbox_email, source, address, subject, text, html, raw_json, header_raw, has_attachments, received_at)
      VALUES
        (@providerMailId, @mailboxEmail, @source, @address, @subject, @text, @html, @rawJson, @headerRaw, @hasAttachments, @receivedAt)
      ON CONFLICT(mailbox_email, provider_mail_id) DO UPDATE SET
        source = excluded.source,
        address = excluded.address,
        subject = excluded.subject,
        text = excluded.text,
        html = excluded.html,
        raw_json = excluded.raw_json,
        header_raw = excluded.header_raw,
        has_attachments = excluded.has_attachments,
        received_at = excluded.received_at
    `).run({
      ...input,
      source: input.source ?? null,
      address: input.address ?? null,
      subject: input.subject ?? null,
      text: input.text ?? null,
      html: input.html ?? null,
      headerRaw: input.headerRaw ?? null,
      hasAttachments: input.hasAttachments ? 1 : 0,
      receivedAt: input.receivedAt ?? null
    });

    const row = db.prepare(`
      SELECT * FROM mails WHERE mailbox_email = ? AND provider_mail_id = ?
    `).get(input.mailboxEmail, input.providerMailId) as MailRow;

    db.prepare("DELETE FROM attachments WHERE mail_id = ?").run(row.id);
    const insertAttachment = db.prepare(`
      INSERT INTO attachments (mail_id, provider_part_id, filename, content_type, size)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const attachment of input.attachments ?? []) {
      insertAttachment.run(
        row.id,
        attachment.providerPartId,
        attachment.filename ?? null,
        attachment.contentType ?? null,
        attachment.size ?? null
      );
    }

    return row;
  });

  const saved = transaction();
  pushMail(saved);
  replaceRemoteAttachments(saved.id, listAttachments(saved.id));
  return saved;
}

export function listMails(input: {
  mailboxEmail?: string;
  limit: number;
  offset: number;
}): { items: MailRow[]; count: number } {
  const where = input.mailboxEmail ? "WHERE mailbox_email = ?" : "";
  const params = input.mailboxEmail ? [input.mailboxEmail] : [];
  const items = db.prepare(`
    SELECT * FROM mails ${where}
    ORDER BY created_at DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(...params, input.limit, input.offset) as MailRow[];
  const count = db.prepare(`SELECT COUNT(*) AS count FROM mails ${where}`).get(...params) as { count: number };
  return { items, count: count.count };
}

export function listMailProviderIds(mailboxEmail: string): string[] {
  const rows = db.prepare("SELECT provider_mail_id FROM mails WHERE mailbox_email = ?")
    .all(mailboxEmail) as Array<{ provider_mail_id: string }>;
  return rows.map((row) => row.provider_mail_id);
}

export function getMailById(id: number): MailRow | undefined {
  return db.prepare("SELECT * FROM mails WHERE id = ?").get(id) as MailRow | undefined;
}

export function getMailByProviderId(mailboxEmail: string, providerMailId: string): MailRow | undefined {
  return db.prepare("SELECT * FROM mails WHERE mailbox_email = ? AND provider_mail_id = ?")
    .get(mailboxEmail, providerMailId) as MailRow | undefined;
}

export function deleteMailById(id: number): boolean {
  const result = db.prepare("DELETE FROM mails WHERE id = ?").run(id);
  if (result.changes > 0) deleteRemoteMail(id);
  return result.changes > 0;
}

export function deleteMailsByProviderIds(mailboxEmail: string, providerMailIds: string[]): number {
  if (providerMailIds.length === 0) return 0;
  const transaction = db.transaction(() => {
    const statement = db.prepare("DELETE FROM mails WHERE mailbox_email = ? AND provider_mail_id = ?");
    let count = 0;
    for (const providerMailId of providerMailIds) {
      count += statement.run(mailboxEmail, providerMailId).changes;
    }
    return count;
  });
  const removed = transaction();
  deleteRemoteMailsByProvider(mailboxEmail, providerMailIds);
  return removed;
}

export function listAttachments(mailId: number): AttachmentRow[] {
  return db.prepare("SELECT * FROM attachments WHERE mail_id = ? ORDER BY id ASC").all(mailId) as AttachmentRow[];
}

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  db.prepare(`
    INSERT INTO app_settings (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = CURRENT_TIMESTAMP
  `).run(key, value);
  pushSetting(key, value);
}

export function deleteSettings(keys: string[]): void {
  const transaction = db.transaction(() => {
    const statement = db.prepare("DELETE FROM app_settings WHERE key = ?");
    for (const key of keys) {
      statement.run(key);
    }
  });
  transaction();
  deleteRemoteSettings(keys);
}

// =====================================================================================
// 面板两表：mail_states / mail_drafts（P1 §4/§5，本机提交即真源）
// - 一个同步 SQLite 事务完成读现值→合并指定字段→写回；任一非法整批回滚。
// - 事务提交后才把「有改动的完整行」交给 supabase-sync 尽力镜像（不等云，失败不回滚）。
// - 响应只做一次行映射（snake_case → P1 §8 DTO），不另造一套 DTO。
// =====================================================================================

export type PanelTable = "mail_states" | "mail_drafts";

export type MailStateRow = {
  mail_key: string;
  starred: number;
  location: string;
  restore_location: string | null;
  is_read: number;
  snoozed_until: number | null;
  todo_status: string;
  todo_title: string;
  todo_due_at: number | null;
  purged_at: number | null;
  snapshot_json: string | null;
  updated_at: number;
};

export type MailDraftRow = {
  draft_id: string;
  source_id: string;
  from_addr: string;
  recipients_json: string;
  subject: string;
  body_text: string;
  body_html: string;
  status: string;
  reply_to_key: string | null;
  deleted_at: number | null;
  updated_at: number;
};

/** 面板业务错误：400 非法输入 / 404 不存在 / 410 墓碑（已清空或已删草稿）拒改。 */
export class MailPanelError extends Error {
  readonly statusCode: 400 | 404 | 410;

  constructor(statusCode: 400 | 404 | 410, message: string) {
    super(message);
    this.name = "MailPanelError";
    this.statusCode = statusCode;
  }
}

// ---------- 行映射（DB 行 → 线协议，唯一一处） ----------

function coerceMs(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : null;
}

function locationOf(value: unknown, fallback: Loc = "inbox"): Loc {
  return typeof value === "string" && (LOCATIONS as readonly string[]).includes(value) ? (value as Loc) : fallback;
}

function draftStatusOf(value: unknown): DraftStatus {
  return typeof value === "string" && (DRAFT_STATUSES as readonly string[]).includes(value)
    ? (value as DraftStatus)
    : "unknown";
}

function todoStatusOf(value: unknown): TodoStatus {
  return value === "open" || value === "done" ? value : "none";
}

function snapshotOriginOf(snapshotJson: string | null): SnapOrigin {
  if (!snapshotJson) return "inbox";
  try {
    const raw = JSON.parse(snapshotJson) as { origin?: unknown };
    return raw?.origin === "sent" ? "sent" : "inbox";
  } catch {
    return "inbox";
  }
}

function parseSnapshot(snapshotJson: string | null): Snap | null {
  if (!snapshotJson) return null;
  try {
    const raw = JSON.parse(snapshotJson) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    return {
      origin: raw.origin === "sent" ? "sent" : "inbox",
      subject: typeof raw.subject === "string" ? raw.subject : "",
      sender: typeof raw.sender === "string" ? raw.sender : "",
      receivedAt: coerceMs(raw.receivedAt),
      preview: typeof raw.preview === "string" ? raw.preview : "",
      mailbox: typeof raw.mailbox === "string" ? raw.mailbox : "",
      initialRead: raw.initialRead === true
    };
  } catch {
    return null;
  }
}

function parseRecipients(recipientsJson: string | null): { to: string[]; cc: string[]; bcc: string[] } {
  const empty = { to: [] as string[], cc: [] as string[], bcc: [] as string[] };
  if (!recipientsJson) return empty;
  try {
    const raw = JSON.parse(recipientsJson) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return empty;
    const strings = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    return { to: strings(raw.to), cc: strings(raw.cc), bcc: strings(raw.bcc) };
  } catch {
    return empty;
  }
}

function rowToState(row: MailStateRow): State {
  const restore = row.restore_location;
  return {
    mailKey: row.mail_key,
    location: locationOf(row.location),
    restoreLocation: restore && restore !== "trash" ? (locationOf(restore) as Exclude<Loc, "trash">) : null,
    starred: row.starred === 1,
    isRead: row.is_read === 1,
    snoozedUntil: coerceMs(row.snoozed_until),
    todo: {
      status: todoStatusOf(row.todo_status),
      title: row.todo_title ?? "",
      dueAt: coerceMs(row.todo_due_at)
    },
    purgedAt: coerceMs(row.purged_at),
    updatedAt: coerceMs(row.updated_at) ?? 0,
    snapshot: parseSnapshot(row.snapshot_json)
  };
}

type MailDraftSummaryRow = Omit<MailDraftRow, "body_text" | "body_html">;

function summaryFields(row: MailDraftSummaryRow): DraftSummary {
  const recipients = parseRecipients(row.recipients_json);
  return {
    draftId: row.draft_id,
    sourceId: row.source_id,
    from: row.from_addr,
    to: recipients.to,
    cc: recipients.cc,
    bcc: recipients.bcc,
    subject: row.subject,
    status: draftStatusOf(row.status),
    replyToKey: row.reply_to_key,
    updatedAt: coerceMs(row.updated_at) ?? 0,
    deletedAt: coerceMs(row.deleted_at)
  };
}

function rowToDraftSummary(row: MailDraftSummaryRow): DraftSummary {
  return summaryFields(row);
}

function rowToDraft(row: MailDraftRow): Draft {
  return { ...summaryFields(row), bodyText: row.body_text, bodyHtml: row.body_html };
}

// ---------- 状态：读取 ----------

function clampPage(limit: number, offset: number): { limit: number; offset: number } {
  const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_PAGE_LIMIT;
  const safeOffset = Number.isFinite(offset) ? Math.trunc(offset) : 0;
  return { limit: Math.min(Math.max(1, safeLimit), MAX_PAGE_LIMIT), offset: Math.max(0, safeOffset) };
}

/** 包含墓碑（purged）行的状态页；全局 overlay 不传 location。 */
export function listStates(limit: number, offset: number, location?: Loc): { items: State[]; more: boolean } {
  const page = clampPage(limit, offset);
  const where = location ? "WHERE location = ?" : "";
  const params: unknown[] = location ? [location] : [];
  const rows = db
    .prepare(`SELECT * FROM mail_states ${where} ORDER BY mail_key ASC LIMIT ? OFFSET ?`)
    .all(...params, page.limit + 1, page.offset) as MailStateRow[];
  return { items: rows.slice(0, page.limit).map(rowToState), more: rows.length > page.limit };
}

// ---------- 状态：合并写（整批原子） ----------

const STATE_COMPARE_KEYS = [
  "starred",
  "location",
  "restore_location",
  "is_read",
  "snoozed_until",
  "todo_status",
  "todo_title",
  "todo_due_at",
  "purged_at",
  "snapshot_json"
] as const;

function sameStateColumns(a: MailStateRow, b: MailStateRow): boolean {
  return STATE_COMPARE_KEYS.every((key) => a[key] === b[key]);
}

/** 合并一条 op：首次写可从摘要取位置/原始读标志；之后只合并 patch 指定的目标值。 */
function mergeStateColumns(current: MailStateRow | null, op: Op, now: number): MailStateRow {
  const patch = op.patch;
  const snapshotJson = op.snapshot ? JSON.stringify(op.snapshot) : null;

  const next: MailStateRow = current
    ? { ...current }
    : {
        mail_key: op.mailKey,
        starred: 0,
        location: op.snapshot?.origin ?? "inbox",
        restore_location: null,
        is_read: op.snapshot?.initialRead ? 1 : 0,
        snoozed_until: null,
        todo_status: "none",
        todo_title: "",
        todo_due_at: null,
        purged_at: null,
        snapshot_json: snapshotJson,
        updated_at: now
      };

  // 摘要只在首次写决定位置/读标志；后续提供给摘要只刷新摘要本身。
  if (current && snapshotJson) next.snapshot_json = snapshotJson;

  // 位置：trash 记录离开的位置（重复 trash 不覆盖）；restore 只对 trash 有效，缺值回摘要原文件夹。
  const target = patch.location;
  if (target === "restore") {
    if (next.location === "trash") {
      const fallback = next.restore_location ?? snapshotOriginOf(next.snapshot_json);
      next.location = fallback === "trash" ? "inbox" : fallback;
      next.restore_location = null;
    }
  } else if (target) {
    if (target === "trash") {
      if (next.location !== "trash") next.restore_location = next.location;
      next.location = "trash";
    } else {
      next.location = target;
      next.restore_location = null;
    }
  }

  // 稍后：明确提交 snoozedUntil（连 null）时，结果位置必须是 inbox，否则 400；
  // 单纯移动离开 inbox（未提 snoozedUntil）照常自动清除（到期由读视图按时间判断，不写墓碑）。
  if (patch.snoozedUntil !== undefined) {
    if (next.location !== "inbox") {
      throw new MailPanelError(400, "snooze is only allowed in inbox");
    }
    if (patch.snoozedUntil !== null && patch.snoozedUntil <= now) {
      throw new MailPanelError(400, "snooze requires a future time");
    }
    next.snoozed_until = patch.snoozedUntil;
  }
  if (next.location !== "inbox") next.snoozed_until = null;

  // 待办与位置独立；todo=none 同时清标题和到期。
  if (patch.todo) {
    if (patch.todo.status === "none") {
      next.todo_status = "none";
      next.todo_title = "";
      next.todo_due_at = null;
    } else {
      next.todo_status = patch.todo.status;
      next.todo_title = patch.todo.title;
      next.todo_due_at = patch.todo.dueAt;
    }
  }

  if (patch.isRead !== undefined) next.is_read = patch.isRead ? 1 : 0;
  if (patch.starred !== undefined) next.starred = patch.starred ? 1 : 0;

  return next;
}

/**
 * 批量提交状态目标值：1–200 个互不相同的键，单事务原子。
 * 重复提交同值不刷新 updated_at；purged 墓碑拒改（410）。返回按 op 顺序的权威状态。
 */
export function patchStates(ops: Op[]): State[] {
  const parsed = patchStatesSchema.parse({ ops });
  const transaction = db.transaction(() => {
    const now = Date.now();
    const select = db.prepare("SELECT * FROM mail_states WHERE mail_key = ?");
    const insert = db.prepare(`
      INSERT INTO mail_states
        (mail_key, starred, location, restore_location, is_read, snoozed_until, todo_status, todo_title, todo_due_at, purged_at, snapshot_json, updated_at)
      VALUES
        (@mail_key, @starred, @location, @restore_location, @is_read, @snoozed_until, @todo_status, @todo_title, @todo_due_at, @purged_at, @snapshot_json, @updated_at)
    `);
    const update = db.prepare(`
      UPDATE mail_states SET
        starred = @starred, location = @location, restore_location = @restore_location,
        is_read = @is_read, snoozed_until = @snoozed_until, todo_status = @todo_status,
        todo_title = @todo_title, todo_due_at = @todo_due_at, purged_at = @purged_at,
        snapshot_json = @snapshot_json, updated_at = @updated_at
      WHERE mail_key = @mail_key
    `);

    const states: State[] = [];
    const changed: MailStateRow[] = [];
    for (const op of parsed.ops as Op[]) {
      const existing = select.get(op.mailKey) as MailStateRow | undefined;
      if (existing && existing.purged_at !== null) {
        throw new MailPanelError(410, `mail state is purged: ${op.mailKey}`);
      }
      const merged = mergeStateColumns(existing ?? null, op, now);
      if (!existing) {
        insert.run(merged);
        changed.push(merged);
        states.push(rowToState(merged));
        continue;
      }
      if (sameStateColumns(existing, merged)) {
        states.push(rowToState(existing));
        continue;
      }
      const next: MailStateRow = { ...merged, updated_at: Math.max(now, existing.updated_at + 1) };
      update.run(next);
      changed.push(next);
      states.push(rowToState(next));
    }
    return { states, changed };
  });

  const result = transaction();
  if (result.changed.length > 0) {
    pushPanelRows("mail_states", result.changed as unknown as Record<string, unknown>[]);
  }
  return result.states;
}

/**
 * 软清空：只对确认清单里当前仍在 trash 且未 purged 的行写 purged_at，清摘要与待办文本。
 * 绝不调用上游永久删除；重复清空计数为零；返回实际清空行数。
 */
export function emptyTrash(keys: string[]): number {
  const parsed = emptyTrashSchema.parse({ keys });
  const unique = [...new Set(parsed.keys)];
  const transaction = db.transaction(() => {
    const now = Date.now();
    const select = db.prepare("SELECT * FROM mail_states WHERE mail_key = ?");
    const update = db.prepare(`
      UPDATE mail_states SET
        purged_at = @purged_at, snapshot_json = NULL,
        todo_status = 'none', todo_title = '', todo_due_at = NULL,
        updated_at = @updated_at
      WHERE mail_key = @mail_key
    `);
    const changed: MailStateRow[] = [];
    for (const key of unique) {
      const row = select.get(key) as MailStateRow | undefined;
      if (!row) continue;
      if (row.location !== "trash" || row.purged_at !== null) continue;
      const next: MailStateRow = {
        ...row,
        purged_at: now,
        snapshot_json: null,
        todo_status: "none",
        todo_title: "",
        todo_due_at: null,
        updated_at: Math.max(now, row.updated_at + 1)
      };
      update.run({ mail_key: next.mail_key, purged_at: next.purged_at, updated_at: next.updated_at });
      changed.push(next);
    }
    return changed;
  });

  const changed = transaction();
  if (changed.length > 0) {
    pushPanelRows("mail_states", changed as unknown as Record<string, unknown>[]);
  }
  return changed.length;
}

// ---------- 草稿 ----------

const DRAFT_COMPARE_KEYS = [
  "source_id",
  "from_addr",
  "recipients_json",
  "subject",
  "body_text",
  "body_html",
  "status",
  "reply_to_key",
  "deleted_at"
] as const;

/** 草稿摘要页：只取摘要列，不加载正文；按 updated_at DESC, draft_id，排除已删/已发送。 */
export function listDrafts(limit: number, offset: number): { items: DraftSummary[]; more: boolean } {
  const page = clampPage(limit, offset);
  const rows = db
    .prepare(`
      SELECT draft_id, source_id, from_addr, recipients_json, subject, status, reply_to_key, updated_at, deleted_at
      FROM mail_drafts
      WHERE deleted_at IS NULL AND status IN ('editing', 'unknown')
      ORDER BY updated_at DESC, draft_id ASC
      LIMIT ? OFFSET ?
    `)
    .all(page.limit + 1, page.offset) as MailDraftSummaryRow[];
  return { items: rows.slice(0, page.limit).map(rowToDraftSummary), more: rows.length > page.limit };
}

/** 取整份草稿正文；不存在或已软删返回 undefined（路由 404）。 */
export function getDraft(id: string): Draft | undefined {
  const row = db.prepare("SELECT * FROM mail_drafts WHERE draft_id = ? AND deleted_at IS NULL").get(id) as
    | MailDraftRow
    | undefined;
  return row ? rowToDraft(row) : undefined;
}

/**
 * 整稿 upsert（新建与保存同一路径）：按原 draftId 覆盖，不接收 rev。
 * 已软删 / 已发送的草稿被迟到 POST 复活 → 410；status='sent' 由服务端写软删。
 * 内容与状态都未变时不刷新 updated_at、不推云。
 */
export function saveDraft(input: DraftInput): Draft {
  const parsed = draftInputSchema.parse(input);
  const transaction = db.transaction(() => {
    const now = Date.now();
    const select = db.prepare("SELECT * FROM mail_drafts WHERE draft_id = ?");
    const insert = db.prepare(`
      INSERT INTO mail_drafts
        (draft_id, source_id, from_addr, recipients_json, subject, body_text, body_html, status, reply_to_key, deleted_at, updated_at)
      VALUES
        (@draft_id, @source_id, @from_addr, @recipients_json, @subject, @body_text, @body_html, @status, @reply_to_key, @deleted_at, @updated_at)
    `);
    const update = db.prepare(`
      UPDATE mail_drafts SET
        source_id = @source_id, from_addr = @from_addr, recipients_json = @recipients_json,
        subject = @subject, body_text = @body_text, body_html = @body_html, status = @status,
        reply_to_key = @reply_to_key, deleted_at = @deleted_at, updated_at = @updated_at
      WHERE draft_id = @draft_id
    `);

    const existing = select.get(parsed.draftId) as MailDraftRow | undefined;
    if (existing && (existing.deleted_at !== null || existing.status === "sent")) {
      throw new MailPanelError(410, "draft is deleted or already sent");
    }

    const next: MailDraftRow = {
      draft_id: parsed.draftId,
      source_id: parsed.sourceId,
      from_addr: parsed.from,
      recipients_json: JSON.stringify({ to: parsed.to, cc: parsed.cc, bcc: parsed.bcc }),
      subject: parsed.subject,
      body_text: parsed.bodyText,
      body_html: parsed.bodyHtml,
      status: parsed.status,
      reply_to_key: parsed.replyToKey ?? null,
      deleted_at: parsed.status === "sent" ? now : null,
      updated_at: now
    };

    if (!existing) {
      insert.run(next);
      return { row: next, changed: next as MailDraftRow | null };
    }
    if (DRAFT_COMPARE_KEYS.every((key) => existing[key] === next[key])) {
      return { row: existing, changed: null };
    }
    next.updated_at = Math.max(now, existing.updated_at + 1);
    update.run(next);
    return { row: next, changed: next as MailDraftRow | null };
  });

  const result = transaction();
  if (result.changed) pushPanelRows("mail_drafts", [result.changed as unknown as Record<string, unknown>]);
  return rowToDraft(result.row);
}

/** 软删除：只写 deleted_at；不存在 404，重复删除幂等。 */
export function deleteDraft(id: string): void {
  const transaction = db.transaction(() => {
    const now = Date.now();
    const select = db.prepare("SELECT * FROM mail_drafts WHERE draft_id = ?");
    const update = db.prepare(
      "UPDATE mail_drafts SET deleted_at = @deleted_at, updated_at = @updated_at WHERE draft_id = @draft_id"
    );
    const existing = select.get(id) as MailDraftRow | undefined;
    if (!existing) throw new MailPanelError(404, "draft not found");
    if (existing.deleted_at !== null) return null;
    const next: MailDraftRow = {
      ...existing,
      deleted_at: now,
      updated_at: Math.max(now, existing.updated_at + 1)
    };
    update.run({ draft_id: next.draft_id, deleted_at: next.deleted_at, updated_at: next.updated_at });
    return next;
  });

  const changed = transaction();
  if (changed) pushPanelRows("mail_drafts", [changed as unknown as Record<string, unknown>]);
}

// ---------- 启动 LWW 合并（hydrate 专用；不推云、等时不写、幂等） ----------

function panelColumnKind(column: PanelColumnDef): "text" | "text?" | "int" | "int?" | "flag" {
  if (column.flag) return "flag";
  if (column.type === "INTEGER") return column.nullable ? "int?" : "int";
  return column.nullable ? "text?" : "text";
}

/**
 * 云端行 → 固定列白名单的参数绑定对象（严格）：缺列、缺主键、类型不对、updated_at 不可用
 * 一律抛错。绝不能把这类行当成「云端缺行」再回推本地，也不能把非空正文默默当成空串覆盖。
 */
function panelRowFromRemote(spec: PanelTableSpec, raw: unknown, index: number): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${spec.table} 云端第 ${index} 行不是对象`);
  }
  const source = raw as Record<string, unknown>;
  const row: Record<string, unknown> = {};
  for (const column of spec.columns) {
    if (!(column.name in source)) {
      throw new Error(`${spec.table} 云端第 ${index} 行缺少列 ${column.name}`);
    }
    const value = source[column.name];
    switch (panelColumnKind(column)) {
      case "text":
        if (typeof value !== "string") throw new Error(`${spec.table}.${column.name} 不是字符串`);
        row[column.name] = value;
        break;
      case "text?":
        if (value !== null && typeof value !== "string") {
          throw new Error(`${spec.table}.${column.name} 不是字符串或 null`);
        }
        row[column.name] = value;
        break;
      case "int":
      case "int?": {
        if (value === null && column.nullable) {
          row[column.name] = null;
          break;
        }
        const ms = coerceMs(value);
        if (ms === null) throw new Error(`${spec.table}.${column.name} 不是 UTC 毫秒`);
        row[column.name] = ms;
        break;
      }
      case "flag": {
        if (value === true || value === 1 || value === "1") row[column.name] = 1;
        else if (value === false || value === 0 || value === "0") row[column.name] = 0;
        else throw new Error(`${spec.table}.${column.name} 不是 0/1`);
        break;
      }
    }
    if (column.oneOf && !column.oneOf.includes(row[column.name] as string)) {
      throw new Error(`${spec.table}.${column.name} 不是已知取值`);
    }
  }
  const primaryKey = row[spec.primaryKey];
  if (typeof primaryKey !== "string" || primaryKey === "") {
    throw new Error(`${spec.table} 云端第 ${index} 行缺少主键 ${spec.primaryKey}`);
  }
  return row;
}

/**
 * 启动恢复用的单表 LWW 合并（真实同步事务）：
 * - 先把云端整表行完整收齐、严格校验；任何一行不可解析就整体抛错（不灌回、不补推）。
 * - 云端较新 / 仅云端有：本地 upsert，含墓碑原样覆盖；
 * - 本地较新 / 仅本地有：返回本地完整行，由调用方补推云端；
 * - 时间相等：同一版本，不写也不推。
 * 本函数绝不调用 push，也绝不改写 updated_at；重复执行同一份输入结果稳定（幂等）。
 */
export function mergePanelRows(table: PanelTable, remote: Record<string, unknown>[]): Record<string, unknown>[] {
  const spec = PANEL_SPECS[table];
  if (!spec) throw new Error(`unknown panel table: ${String(table)}`);
  if (!Array.isArray(remote)) throw new Error(`mergePanelRows(${table}) 需要云端行数组`);

  // 先收齐再动库：缺列/坏值（含 updated_at 无法判定 LWW）不是「云端缺行」。
  const remoteRows = remote.map((raw, index) => panelRowFromRemote(spec, raw, index));
  const columnNames = spec.columns.map((column) => column.name);

  const transaction = db.transaction(() => {
    const selectOne = db.prepare(`SELECT * FROM ${table} WHERE ${spec.primaryKey} = ?`);
    const upsert = db.prepare(`
      INSERT INTO ${table} (${columnNames.join(", ")})
      VALUES (${columnNames.map((column) => `@${column}`).join(", ")})
      ON CONFLICT(${spec.primaryKey}) DO UPDATE SET ${columnNames
        .filter((column) => column !== spec.primaryKey)
        .map((column) => `${column} = excluded.${column}`)
        .join(", ")}
    `);

    const toPush: Record<string, unknown>[] = [];
    const pushed = new Set<string>();
    const remoteKeys = new Set<string>();

    for (const row of remoteRows) {
      const key = row[spec.primaryKey] as string;
      remoteKeys.add(key);
      const local = selectOne.get(key) as Record<string, unknown> | undefined;
      if (!local) {
        upsert.run(row);
        continue;
      }
      const localMs = coerceMs(local.updated_at) ?? 0;
      const remoteMs = row.updated_at as number;
      if (remoteMs > localMs) {
        upsert.run(row);
      } else if (remoteMs < localMs && !pushed.has(key)) {
        pushed.add(key);
        toPush.push(local);
      }
    }

    const localRows = db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    for (const local of localRows) {
      const key = local[spec.primaryKey];
      if (typeof key !== "string" || remoteKeys.has(key) || pushed.has(key)) continue;
      pushed.add(key);
      toPush.push(local);
    }
    return toPush;
  });

  return transaction();
}
