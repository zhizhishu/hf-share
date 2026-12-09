-- Supabase 持久化镜像表（对齐本地 SQLite 列名/类型；时间统一用 text 以零转换 upsert）
-- 由糯米酱接入：HF 易失存储 -> 数据沉淀到 Supabase。

create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at text
);

create table if not exists mailboxes (
  id text primary key,
  email text not null,
  prefix text,
  display_name text,
  account_id text,
  status text,
  openclaw_status text,
  install_command text,
  auth_url text,
  comm_level integer,
  ext_receive_type integer,
  ext_send_type integer,
  created_at text,
  updated_at text
);

create table if not exists mails (
  id bigint primary key,
  provider_mail_id text not null,
  mailbox_email text not null,
  source text,
  address text,
  subject text,
  text text,
  html text,
  raw_json text,
  header_raw text,
  has_attachments integer default 0,
  received_at text,
  created_at text,
  unique (mailbox_email, provider_mail_id)
);

create index if not exists idx_mails_mailbox_email on mails (mailbox_email);

create table if not exists attachments (
  id bigint primary key,
  mail_id bigint not null,
  provider_part_id text,
  filename text,
  content_type text,
  size integer,
  created_at text
);

create index if not exists idx_attachments_mail_id on attachments (mail_id);

-- 启用 RLS 且不建任何 policy：anon/publishable key 一律被拒，
-- 仅 service/secret key（绕 RLS）可读写。凭据安全。
alter table app_settings enable row level security;
alter table mailboxes enable row level security;
alter table mails enable row level security;
alter table attachments enable row level security;

-- ── 面板覆盖表（P1 方案 A）：只记人的选择与草稿，不是邮箱副本。─────────────────
-- SQLite 是提交真源；这两表是尽力镜像，可缺（缺表/无权限 → 服务端单表降级 local_only）。
-- 时间列用 bigint（UTC 毫秒，与 SQLite INTEGER 同值），JSON 文本与 SQLite 同形。
-- 无外键、无函数/触发器/锁表、无二级索引（两张表各自按主键读写）。

create table if not exists mail_states (
  mail_key text primary key,
  starred integer not null default 0,
  location text not null default 'inbox',
  restore_location text,
  is_read integer not null default 0,
  snoozed_until bigint,
  todo_status text not null default 'none',
  todo_title text not null default '',
  todo_due_at bigint,
  purged_at bigint,
  snapshot_json text,
  updated_at bigint not null
);

create table if not exists mail_drafts (
  draft_id text primary key,
  source_id text not null,
  from_addr text not null,
  recipients_json text not null,
  subject text not null default '',
  body_text text not null default '',
  body_html text not null default '',
  status text not null default 'editing',
  reply_to_key text,
  deleted_at bigint,
  updated_at bigint not null
);

-- 兼容：早期已建过 mail_drafts 的部署补列（幂等；新库上是 no-op）。
alter table mail_drafts add column if not exists reply_to_key text;

-- 同现有表：启用 RLS 且不建任何 policy → 只有 service/secret key 能读写。
alter table mail_states enable row level security;
alter table mail_drafts enable row level security;
