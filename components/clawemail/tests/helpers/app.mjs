// 统一入口：先定型环境（env.mjs），再动态 import src/server 模块。
// 静态 import 会被提升，所以这里必须用 await import 保证顺序。
import "./env.mjs";

const appModule = await import("../../src/server/app.ts");
const configModule = await import("../../src/server/config.ts");

export const { buildApp, createApp, resolvePanelAdminAuth } = appModule;
export const { config, DEFAULT_ADMIN_PASSWORD, isAdminPasswordUnsafe } = configModule;

export const dbModule = await import("../../src/server/db.ts");
export const tempProviders = await import("../../src/server/temp-providers.ts");
export const extEgress = await import("../../src/server/ext-egress.ts");
export const clawMail = await import("../../src/server/claw-mail.ts");
export const ipGuard = await import("../../src/server/ip-guard.ts");
export const cfMail = await import("../../src/server/cf-mail.ts");
