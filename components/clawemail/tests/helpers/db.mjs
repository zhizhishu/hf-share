// SQLite 状态重置：每个用例开始前清空四张表（settings 里含 IP 封禁/口令/jwt 密钥等）。
import "./env.mjs";

const { db } = await import("../../src/server/db.ts");

export function resetDb() {
  db.exec("DELETE FROM attachments; DELETE FROM mails; DELETE FROM mailboxes; DELETE FROM app_settings;");
}

export { db };
