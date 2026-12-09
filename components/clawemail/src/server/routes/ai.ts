// /api/ai/* —— 右下角 AI 气泡的后端：跑助手 + 配置 LLM 端点 + 确认票据执行。
//
// 契约（track2 §8.8，交叉评审 T2-on-T1 F5）：
//   POST /api/ai/chat  {messages, dryRun?} → {reply, toolTrace, plan?, planToken?, planExpiresAt?, confirmationRequired?}
//     兼容旧字段；副作用动作只返回「展示用 plan + 服务端签发的 planToken」，不执行。
//   POST /api/ai/exec  {planToken, planDigest?} → {status, planDigest, toolTrace[], results[]}
//     **只认 planToken**：旧的 {plan:[...]} 一律 400 PLAN_TOKEN_REQUIRED，不存在"信任客户端 plan"的回退路径。
//   GET/POST/DELETE /api/ai/config、POST /api/ai/models 语义与优先级完全不变。
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  AgentLlmError,
  executePlanTicket,
  listModels,
  runAgent,
  type AgentServices,
  type ChatMessage
} from "../ai-agent";
import { aiConfigured, getAiConfigStatus, saveAiConfig, clearAiConfig } from "../runtime-config";
import { PlanTicketError, credentialAuthContext } from "../ai-plan-tickets";

const chatBody = z.object({
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "tool", "system"]),
      content: z.string()
    })
  ).min(1).max(40),
  dryRun: z.boolean().optional() // 兼容旧字段；true/false 都不直接执行副作用动作
});

const configBody = z.object({
  baseUrl: z.string().min(1),
  model: z.string().optional(),
  apiKey: z.string().optional()
});

/** 与 app.ts 的双通道鉴权同源：header x-admin-password 或 query ?token=。 */
function presentedCredential(request: FastifyRequest): string {
  const header = request.headers["x-admin-password"];
  if (typeof header === "string" && header.length > 0) return header;
  const queryPassword = (request.query as { token?: unknown } | undefined)?.token;
  if (typeof queryPassword === "string" && queryPassword.length > 0) return queryPassword;
  // 走到这里说明面板鉴权钩子没跑（路由单测/内嵌场景）。空凭据只会得到稳定上下文，不会放开任何权限。
  return "";
}

function llmErrorStatus(error: AgentLlmError): number {
  switch (error.code) {
    case "AI_TIMEOUT":
    case "AI_BUDGET_EXCEEDED":
      return 504;
    default:
      return 502;
  }
}

export type AiRouteOptions = {
  /**
   * 应用工厂注入口（测试用）。不传 → ai-agent 默认服务层（claw SDK / 临时源 HTTP / dashboard）。
   * 路由级注入只影响本 app 实例，不触碰全局。
   */
  services?: AgentServices;
};

export async function aiRoutes(app: FastifyInstance, options: AiRouteOptions = {}): Promise<void> {
  app.get("/api/ai/config", async () => {
    return getAiConfigStatus();
  });

  app.post("/api/ai/config", async (request) => {
    const body = configBody.parse(request.body);
    saveAiConfig(body);
    return getAiConfigStatus();
  });

  app.delete("/api/ai/config", async () => {
    clearAiConfig();
    return getAiConfigStatus();
  });

  app.post("/api/ai/models", async (request, reply) => {
    const body = (request.body ?? {}) as { baseUrl?: string; apiKey?: string };
    try {
      return { models: await listModels(body.baseUrl, body.apiKey) };
    } catch (error) {
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/ai/chat", async (request, reply) => {
    if (!aiConfigured()) {
      return reply.code(409).send({ error: "AI 未配置：请先在设置里填入模型端点(base_url)和 key" });
    }
    const body = chatBody.parse(request.body);
    const authContext = credentialAuthContext(presentedCredential(request));
    try {
      const result = await runAgent(body.messages as ChatMessage[], {
        dryRun: body.dryRun !== false,
        authContext,
        ...(options.services ? { services: options.services } : {})
      });
      // 审计（§8.8.8）：只记工具/源/摘要/过期时间，不记 token、正文或凭据。
      if (result.planToken && result.plan && result.plan.length > 0) {
        app.log.info(
          { tool: result.plan[0].name, sourceId: result.plan[0].sourceId, digest: result.planDigest, expiresAt: result.planExpiresAt },
          "ai plan issued (awaiting user confirmation)"
        );
      }
      return result;
    } catch (error) {
      if (error instanceof AgentLlmError) {
        return reply.code(llmErrorStatus(error)).send({ error: error.message, code: error.code });
      }
      return reply.code(502).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // 确认后执行：只接受服务端签发的 planToken，执行服务端保存的规范化计划。
  app.post("/api/ai/exec", async (request, reply) => {
    const raw = (request.body ?? {}) as Record<string, unknown>;
    const planToken = typeof raw.planToken === "string" ? raw.planToken.trim() : "";
    if (!planToken) {
      const legacyPlan = raw.plan !== undefined;
      return reply.code(400).send({
        error: "缺少 planToken：副作用动作必须用 /api/ai/chat 返回的一次性 planToken 确认执行",
        code: "PLAN_TOKEN_REQUIRED",
        ...(legacyPlan ? { clientPlanIgnored: true, hint: "客户端 plan 数组不再被执行；请改用 {planToken} 提交确认" } : {})
      });
    }
    const planDigest = typeof raw.planDigest === "string" ? raw.planDigest.trim() : undefined;
    const authContext = credentialAuthContext(presentedCredential(request));
    try {
      const result = await executePlanTicket({
        token: planToken,
        authContext,
        ...(planDigest ? { digest: planDigest } : {}),
        ...(options.services ? { services: options.services } : {})
      });
      // 旧客户端可能同时带着 plan 数组：明确标注已被忽略，便于排障（绝不执行）。
      app.log.info(
        { status: result.status, digest: result.planDigest, tools: result.results.map((item) => `${item.name}:${item.status}`) },
        "ai plan executed (server-saved actions only)"
      );
      return raw.plan !== undefined ? { ...result, clientPlanIgnored: true } : result;
    } catch (error) {
      if (error instanceof PlanTicketError) {
        app.log.warn({ code: error.code, status: error.status }, "ai plan rejected");
        return reply.code(error.status).send({ error: error.message, code: error.code });
      }
      return reply.code(500).send({ error: error instanceof Error ? error.message : String(error) });
    }
  });
}
