import { config as loadDotenv, type DotenvConfigOptions } from "dotenv";
import { z } from "zod";

// .env 加载：默认行为与 `import "dotenv/config"` 等价（读进程 cwd 的 .env，不覆盖已有变量；
// 继续转发 DOTENV_CONFIG_* 选项，保持旧入口行为）。
// 测试可用 CLAWEMAIL_DISABLE_DOTENV=1 完全跳过文件读取，避免仓内 .env 污染断言；
// 也可用 DOTENV_CONFIG_PATH 指定路径（dotenv 原生支持），指向空/不存在文件即等同于不加载。
function dotenvFileOptions(): DotenvConfigOptions {
  // dotenv/config 入口会把以下环境变量原样传给 config()（见 dotenv/lib/env-options.js），
  // 这里保持同样语义：只设了才转发，值不做额外转换。
  const options: DotenvConfigOptions = {};
  const path = process.env.DOTENV_CONFIG_PATH;
  if (path != null) options.path = path;
  const encoding = process.env.DOTENV_CONFIG_ENCODING;
  if (encoding != null) options.encoding = encoding as BufferEncoding;
  const override = process.env.DOTENV_CONFIG_OVERRIDE;
  if (override != null) options.override = override as unknown as boolean;
  const quiet = process.env.DOTENV_CONFIG_QUIET;
  if (quiet != null) options.quiet = quiet as unknown as boolean;
  const debug = process.env.DOTENV_CONFIG_DEBUG;
  if (debug != null) options.debug = debug as unknown as boolean;
  const dotenvKey = process.env.DOTENV_CONFIG_DOTENV_KEY;
  if (dotenvKey != null) options.DOTENV_KEY = dotenvKey;
  return options;
}

if (!process.env.CLAWEMAIL_DISABLE_DOTENV) {
  loadDotenv(dotenvFileOptions());
}

const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  // 允许显式空值进入配置（`ADMIN_PASSWORD=` 是“缺失”的常见写法）：
  // 空值/内置默认在生产环境下由 app.ts 判为 unsafe → 所有 /api/* 503 ADMIN_PASSWORD_UNCONFIGURED，
  // 进程、/health、/ext 继续运行。这里不能加 .min(1)，否则 zod 在 import 期抛错、进程直接退出。
  ADMIN_PASSWORD: z.string().default("change-me"),
  CLAW_API_KEY: z.string().optional(),
  CLAW_DASHBOARD_COOKIE: z.string().optional(),
  CLAW_WORKSPACE_ID: z.string().optional(),
  CLAW_PARENT_MAILBOX_ID: z.string().optional(),
  CLAW_ROOT_PREFIX: z.string().optional(),
  CLAW_DOMAIN: z.string().default("claw.163.com"),
  DATABASE_PATH: z.string().default("./data/app.db"),
  // CF Temp Email (webhostmost / edu.002836.xyz) second provider — optional.
  CF_TEMP_EMAIL_API_ENDPOINT: z.string().optional(),
  CF_TEMP_EMAIL_BASE_URL: z.string().optional(),
  CF_TEMP_EMAIL_DOMAIN: z.string().optional(),
  CF_TEMP_EMAIL_ADMIN_PASSWORD: z.string().optional(),
  // Supabase 持久化（可选）：把数据沉淀到 Supabase，解决 HF 易失存储重启丢数据。
  SUPABASE_URL: z.string().optional(),
  SUPABASE_SERVICE_KEY: z.string().optional(),
  // AI 助手（右下角气泡）——OpenAI 兼容端点，provider 无关。可在 UI 配置覆盖。
  AI_BASE_URL: z.string().optional(),
  AI_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional()
});

export const config = envSchema.parse(process.env);

// 内置默认口令（仅本地开发）：直接取 schema 的默认值，避免在别处再抄一份字面量。
// 生产环境缺失该变量、或值仍等于这个内置默认值 → 所有 /api/* 返回 503
// ADMIN_PASSWORD_UNCONFIGURED（判定在 app.ts；进程、/health、/ext 继续工作）。
export const DEFAULT_ADMIN_PASSWORD: string = (() => {
  try {
    return envSchema.parse({}).ADMIN_PASSWORD;
  } catch {
    return "";
  }
})();

export function isAdminPasswordUnsafe(value: string | undefined | null): boolean {
  return !value || value.trim().length === 0 || value === DEFAULT_ADMIN_PASSWORD;
}

export function requireClawApiKey(): string {
  if (!config.CLAW_API_KEY) {
    throw new Error("CLAW_API_KEY is required for mail operations");
  }
  return config.CLAW_API_KEY;
}

export function requireDashboardCookie(): string {
  if (!config.CLAW_DASHBOARD_COOKIE) {
    throw new Error("CLAW_DASHBOARD_COOKIE is required for mailbox management");
  }
  return config.CLAW_DASHBOARD_COOKIE;
}

export function normalizeMailboxEmail(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.includes("@")) {
    return trimmed;
  }
  return `${trimmed}@${config.CLAW_DOMAIN}`;
}

export function suffixToEmail(suffix: string): string {
  if (!config.CLAW_ROOT_PREFIX) {
    throw new Error("CLAW_ROOT_PREFIX is required to format mailbox addresses");
  }
  const root = config.CLAW_ROOT_PREFIX.trim().toLowerCase();
  return `${root}.${suffix}@${config.CLAW_DOMAIN}`;
}

export function cfTempMailConfigured(): boolean {
  return Boolean(
    (config.CF_TEMP_EMAIL_API_ENDPOINT || config.CF_TEMP_EMAIL_BASE_URL) &&
      config.CF_TEMP_EMAIL_ADMIN_PASSWORD
  );
}

export function cfTempMailEndpoint(): string {
  if (config.CF_TEMP_EMAIL_API_ENDPOINT) return config.CF_TEMP_EMAIL_API_ENDPOINT;
  const base = config.CF_TEMP_EMAIL_BASE_URL?.replace(/\/+$/, "");
  if (base) return `${base}/api.php`;
  throw new Error("CF_TEMP_EMAIL_API_ENDPOINT or CF_TEMP_EMAIL_BASE_URL is required");
}

export function requireCfTempMailPassword(): string {
  if (!config.CF_TEMP_EMAIL_ADMIN_PASSWORD) {
    throw new Error("CF_TEMP_EMAIL_ADMIN_PASSWORD is required for temp-mail operations");
  }
  return config.CF_TEMP_EMAIL_ADMIN_PASSWORD;
}
