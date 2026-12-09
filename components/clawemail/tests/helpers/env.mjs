// 测试环境引导（hermetic by default）。被 helpers/*.mjs 与测试文件最先 import，
// 从而保证在任何 src/server 模块被求值之前完成环境定型：
//   - 不读仓内 .env（CLAWEMAIL_DISABLE_DOTENV + DOTENV_CONFIG_PATH 双保险，见 src/server/config.ts）
//   - 不连 Supabase（清空 SUPABASE_*，除非显式 CLAWEMAIL_TEST_AMBIENT=1）
//   - SQLite 落在系统临时目录（每个测试进程一份），不污染仓内 data/
//   - claw 身份用固定 fixture（getMailClient 需要 api key；域/根前缀确定可断言）
// 需要真实环境变量的 worker：在 import 本文件前设 CLAWEMAIL_TEST_AMBIENT=1。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const testTmpDir = mkdtempSync(join(tmpdir(), "clawemail-test-"));
const ambient = process.env.CLAWEMAIL_TEST_AMBIENT === "1";

// 1) 关掉 dotenv 文件读取
process.env.CLAWEMAIL_DISABLE_DOTENV = "1";
process.env.DOTENV_CONFIG_PATH = join(testTmpDir, "dotenv-disabled.env");

// 2) NODE_ENV 默认测试态（生产语义用例在 import 前自行设 production）
if (!process.env.NODE_ENV) process.env.NODE_ENV = "test";

// 3) 隔离 SQLite（db.ts 在 import 时 mkdir + 打开）
process.env.DATABASE_PATH = join(testTmpDir, "app.db");

if (!ambient) {
  // 4) 清掉可能把测试拖去真实网络/真实凭据的配置
  for (const key of [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_KEY",
    "CF_TEMP_EMAIL_API_ENDPOINT",
    "CF_TEMP_EMAIL_BASE_URL",
    "CF_TEMP_EMAIL_DOMAIN",
    "CF_TEMP_EMAIL_ADMIN_PASSWORD",
    "AI_BASE_URL",
    "AI_API_KEY",
    "AI_MODEL",
    "CLAW_DASHBOARD_COOKIE",
    "CLAW_WORKSPACE_ID",
    "CLAW_PARENT_MAILBOX_ID"
  ]) {
    delete process.env[key];
  }
}

// 5) claw fixture 身份
process.env.CLAW_API_KEY = "fixture-claw-api-key";
process.env.CLAW_DOMAIN = "claw-fixture.test";
process.env.CLAW_ROOT_PREFIX = "rootbox";
