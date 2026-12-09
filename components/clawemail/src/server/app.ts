// Fastify 应用工厂：把「注册路由 + 全局钩子 + 静态资源 + 启动副作用」拆开，
// 让测试可以用 app.inject() 装载同一套生产逻辑（不监听端口、不连 Supabase、不起监听器）。
// 生产入口 src/server/index.ts 只走 buildApp({ hydrate: true, startListeners: true }) + listen()，
// 行为与拆分前保持一致（同一个 esbuild bundle 入口）。
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import fastifyStatic from "@fastify/static";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ZodError } from "zod";
import { config, isAdminPasswordUnsafe } from "./config";
import { EngineHttpError } from "./cf-mail";
import "./db";
import { mailboxRoutes } from "./routes/mailboxes";
import { mailRoutes } from "./routes/mails";
import { clawOpsRoutes } from "./routes/claw-ops";
import { sendRoutes } from "./routes/send";
import { eventRoutes } from "./routes/events";
import { clawAuthRoutes } from "./routes/claw-auth";
import { cfMailRoutes } from "./routes/cf-mail";
import { aiRoutes } from "./routes/ai";
import { secretRoutes } from "./routes/secrets";
import { extCfRoutes } from "./routes/ext-cf";
import { accessRoutes } from "./routes/access";
import { sentRoutes } from "./routes/sent";
import { mailPanelRoutes } from "./routes/mail-panel";
import { getClientIp, isGloballyBlocked, isPanelBlocked, isWhitelisted, recordFail, clearFails } from "./ip-guard";
import { startAllMailboxListeners } from "./listener-manager";
import { hasClawMailConfig } from "./runtime-config";
import { hydrateFromSupabase } from "./hydrate";
import { supabaseConfigured } from "./supabase-sync";

export type BuildAppOptions = {
  /** Fastify 日志开关/配置。默认 true（与生产入口一致）。 */
  logger?: FastifyServerOptions["logger"];
  /** 反代信任跳数。默认 1（只信最近一跳，防 XFF 伪造）。 */
  trustProxy?: number | boolean;
  /** 面板口令覆盖（默认取 config.ADMIN_PASSWORD）。测试用来模拟缺失/默认/已配置三种状态。 */
  adminPassword?: string;
  /**
   * 是否强制要求面板口令「已配置且非内置默认值」。默认 = config.NODE_ENV === "production"。
   * 为 true 且口令缺失/等于内置默认 → 所有 /api/* 返回 503 ADMIN_PASSWORD_UNCONFIGURED；
   * 进程、/health、/ext（出口自带门）继续工作。非生产默认不强制，保持本地开发旧行为。
   */
  enforceAdminPasswordConfigured?: boolean;
  /** 启动时从 Supabase 灌回数据。默认 false（测试不连网）。生产入口传 true。 */
  hydrate?: boolean;
  /** 启动 claw 子邮箱监听器。默认 false（测试不起 SDK/ws）。生产入口传 true。 */
  startListeners?: boolean;
  /** 注册前端静态资源 + SPA 兜底。默认 true。测试传 false 以免依赖构建产物。 */
  serveStatic?: boolean;
  /** 静态资源根目录。默认 <components/clawemail>/src/web。 */
  webRoot?: string;
};

export type PanelAdminAuth = {
  password: string;
  /** 已配置口令不安全（缺失/空/内置默认）且处于强制模式 → /api/* 一律 503 */
  unconfigured: boolean;
  /** 强制模式是否生效（生产默认 true） */
  enforced: boolean;
};

/** 面板口令状态判定（纯函数，便于测试与日志复用）。 */
export function resolvePanelAdminAuth(options: BuildAppOptions = {}): PanelAdminAuth {
  const enforced = options.enforceAdminPasswordConfigured ?? config.NODE_ENV === "production";
  const password = options.adminPassword ?? config.ADMIN_PASSWORD;
  return { password, unconfigured: Boolean(enforced && isAdminPasswordUnsafe(password)), enforced };
}

// 面板口令双通道：header x-admin-password 或 query ?token=
// （SSE / 附件直链历史通道，兼容期保留——见 track2 §6.4、交叉评审 T2-on-T1 §2）
function extractAdminPassword(request: any): string | undefined {
  const header = request.headers["x-admin-password"];
  if (typeof header === "string") return header;
  const queryPassword = request.query?.token;
  if (typeof queryPassword === "string") return queryPassword;
  return undefined;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? true,
    trustProxy: options.trustProxy ?? 1 // 只信任最近 1 跳反代(HF edge)，request.ip 取其添加的真实 IP；不信全链路防 XFF 伪造绕过封禁
  });

  const panelAuth = resolvePanelAdminAuth(options);
  if (panelAuth.unconfigured) {
    app.log.error(
      "ADMIN_PASSWORD is unset or still the built-in default: every /api/* request returns 503 ADMIN_PASSWORD_UNCONFIGURED until a unique password is configured (process, /health and /ext keep running)"
    );
  }

  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/health") return;
    const ip = getClientIp(request);
    const isPanelPath = request.url.startsWith("/api/");
    // 1) 面板口令未配置/仍是内置默认：严格优先——所有 /api/* 一律 503，
    //    不被任何 IP 封禁/黑名单抢先变成 403（否则与「ALL /api/* 503」的承诺不符，
    //    且被封 IP 无法从 /api/access 看到真实原因）。/health 已提前返回，非面板路径不受影响。
    if (isPanelPath && panelAuth.unconfigured) {
      return reply.code(503).send({ error: "ADMIN_PASSWORD_UNCONFIGURED", code: "ADMIN_PASSWORD_UNCONFIGURED" });
    }
    // 2) 全站封禁：手动黑名单 + 手动/全局封禁（白名单豁免）。自动封禁不在其中。
    if (isGloballyBlocked(ip)) {
      return reply.code(403).send({ error: "forbidden", ip });
    }
    // 面板以外的路径（/ext 外部出口、静态页、/health 已提前返回）到此为止：
    // 面板口令与「面板登录失败自动封禁」都不得连带切断 /ext。
    if (!isPanelPath) return;
    // 3) 面板自动封禁：只作用于 /api/*（不升级为 /ext 的共享拒绝策略）
    if (isPanelBlocked(ip)) {
      return reply.code(403).send({ error: "forbidden", ip });
    }
    // 4) 面板 API 鉴权 + 登录失败计数（失败 N 次自动封禁，只封 /api/*）
    const password = extractAdminPassword(request);
    if (password !== panelAuth.password) {
      if (password && !isWhitelisted(ip)) recordFail(ip); // 只对“给了但错的密码”计数
      return reply.code(401).send({ error: "unauthorized" });
    }
    clearFails(ip); // 登录成功清零
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "invalid input", details: error.issues });
    }
    // icloud 引擎业务性 4xx：同状态码透传引擎信封（code 加 ENGINE_ 前缀，message 原样）
    if (error instanceof EngineHttpError) {
      return reply.code(error.status).send({ success: false, code: `ENGINE_${error.code}`, message: error.message });
    }
    app.log.error(error);
    return reply.code(500).send({
      error: error instanceof Error ? error.message : "internal server error"
    });
  });

  app.get("/health", async () => {
    return { ok: true };
  });

  await mailboxRoutes(app);
  await mailRoutes(app);
  await clawOpsRoutes(app);
  await sendRoutes(app);
  await eventRoutes(app);
  await clawAuthRoutes(app);
  await cfMailRoutes(app);
  await aiRoutes(app);
  await secretRoutes(app);
  await extCfRoutes(app);
  await accessRoutes(app);
  await sentRoutes(app);
  await mailPanelRoutes(app);

  if (options.serveStatic ?? true) {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    await app.register(fastifyStatic, {
      root: options.webRoot ?? join(__dirname, "../web"),
      prefix: "/"
    });
    app.setNotFoundHandler(async (_request, reply) => {
      return reply.sendFile("index.html");
    });
  } else {
    // 测试/纯 API 模式：不注册静态资源，未知路径明确 404（生产不会走到这里）
    app.setNotFoundHandler(async (_request, reply) => {
      return reply.code(404).send({ error: "not found" });
    });
  }

  // 从 Supabase 灌回持久化数据（凭据/邮箱/邮件），再决定是否启动监听器。
  if (options.hydrate) {
    if (supabaseConfigured()) {
      await hydrateFromSupabase();
      app.log.info("supabase persistence enabled; hydrated local cache from cloud");
    } else {
      app.log.warn("SUPABASE_URL/SUPABASE_SERVICE_KEY not set; data will not survive restarts");
    }
  }

  if (options.startListeners) {
    if (hasClawMailConfig()) {
      startAllMailboxListeners();
    } else {
      app.log.warn("CLAW_API_KEY is not set; mailbox listeners are disabled until configured");
    }
  }

  return app;
}

/** 语义化别名：测试/工具里更常用 createApp。 */
export const createApp = buildApp;

export default buildApp;
