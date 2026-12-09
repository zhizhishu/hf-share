// /api/mail-* + /api/ai/assist —— 方案 A 的七条面板路由（P1 §7 / §8，三路交叉定稿）。
//
// 职责只有三件：严格校验线协议 → 调 db / ai-agent → 按契约回包。
//   GET    /api/mail-states              limit/offset/[location] → {items,more,persistence}（含墓碑）
//   PATCH  /api/mail-states              {ops}                   → {items,persistence}（单封也是数组）
//   POST   /api/mail-states/empty-trash  {keys}                  → {purgedCount,persistence}
//   GET    /api/drafts                   limit/offset 或 ?id=    → {items:[DraftSummary]| [Draft],more,persistence}
//   POST   /api/drafts                   整份 DraftInput         → {item,persistence}
//   DELETE /api/drafts/:id               路径 UUID                → {draftId,persistence}
//   POST   /api/ai/assist                Assist                  → {text,truncated}
//
// 边界（不允许悄悄长胖）：
//   - 鉴权仍由 app.ts 的 /api/* onRequest 钩子统一负责（header x-admin-password 或 ?token=）；
//     这里只把 ?token= 当鉴权通道从业务查询里剔掉，不当业务字段校验。
//   - 错误映射用**本插件作用域内**的 errorHandler（oversize 413 / 非法 400 / 墓碑 410），不复制全局钩子。
//   - AI 只走 ai-agent.assistText（单次、无 tools、无票据）；本文件不写库、不发信、不签票。
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  assistSchema,
  draftInputSchema,
  emptyTrashSchema,
  locSchema,
  patchStatesSchema
} from "../../shared/mail-contracts";
import {
  deleteDraft,
  emptyTrash,
  getDraft,
  listDrafts,
  listStates,
  patchStates,
  saveDraft
} from "../db";
import { panelPersistence } from "../supabase-sync";
import { aiConfigured } from "../runtime-config";
import { AgentLlmError, assistText } from "../ai-agent";

/** DraftInput.draftId 的线协议形状（直接复用共享契约，不另写一套 UUID 正则）。 */
const draftIdSchema = draftInputSchema.shape.draftId;

const pageFields = {
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  offset: z.coerce.number().int().min(0).default(0)
};

/** 状态列表：limit/offset + 可选 location；不传 location = 全局 overlay（含墓碑）。 */
const statesQuerySchema = z.strictObject({
  ...pageFields,
  location: locSchema.optional()
});

/** 草稿列表：limit/offset；带 id 时退化为「取一份正文」。 */
const draftsQuerySchema = z.strictObject({
  ...pageFields,
  id: draftIdSchema.optional()
});

/** 空确认清单（keys: []）也合法：严格校验结构，但不允许其他键。 */
const emptyPurgeBatchSchema = z.strictObject({ keys: z.array(z.string()).max(0) });

/**
 * 业务查询参数：?token= 是 SSE/附件历史通道（app.ts onRequest 已消费），不是业务字段。
 * 其余严格 frozen optional：只有「字段未提供」才是未提供——?location= / ?id= 空串不是本次语义，
 * 交给 schema 当非法值 400（不能被猜测性兼容成「整箱列表」）。
 */
function businessQuery(request: FastifyRequest): Record<string, unknown> {
  const raw: Record<string, unknown> = { ...((request.query as Record<string, unknown> | undefined) ?? {}) };
  delete raw.token;
  return raw;
}

function statusCodeOf(error: unknown): number | undefined {
  const value = (error as { statusCode?: unknown } | null | undefined)?.statusCode;
  return typeof value === "number" && value >= 400 && value <= 599 ? value : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  const value = (error as { code?: unknown } | null | undefined)?.code;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Zod issue 是否属于「体积过大」：字符串上限（文本/摘要字段/键/正文）→ 413；数组批数仍是 400。 */
function isOversizeIssue(issue: { code?: unknown; origin?: unknown; message?: unknown }): boolean {
  if (issue.code === "too_big" && issue.origin === "string") return true;
  // 契约里 snapshot 的 2 KiB 字节上限是自定义 issue（不是字段 max），语义同样属于体积过大
  return issue.code === "custom" && typeof issue.message === "string" && /exceeds\s+\d+\s+bytes/i.test(issue.message);
}

export async function mailPanelRoutes(app: FastifyInstance): Promise<void> {
  // 独立封装上下文：局部 errorHandler 只覆盖这七条路由，不动全局钩子/健康检查//ext。
  app.register(async (panel) => {
    panel.setErrorHandler((error, request, reply) => {
      // 体积类（string too_big / 摘要字节上限）→ 413；结构/枚举/页码/批数/空批 → 400。
      // 两者都不回显请求载荷，413 连字段级细节也不给。
      if (error instanceof ZodError) {
        if (error.issues.some((issue) => isOversizeIssue(issue))) {
          return reply.code(413).send({ error: "payload too large", code: "PAYLOAD_TOO_LARGE" });
        }
        return reply.code(400).send({ error: "invalid input", details: error.issues });
      }
      const status = statusCodeOf(error);
      // 请求体超限（Fastify bodyLimit）→ 413。
      if (status === 413) {
        return reply.code(413).send({ error: "payload too large", code: "PAYLOAD_TOO_LARGE" });
      }
      // db 的业务错误以 statusCode 携带 400/404/410（墓碑 410、缺稿 404、非法 400）。
      if (status && status < 500) {
        const code = errorCodeOf(error);
        return reply.code(status).send({
          error: error instanceof Error ? error.message : "invalid request",
          ...(code ? { code } : {})
        });
      }
      // 不记 request.url（可能带 ?token=）、不记完整错误/载荷：只留路由模式与错误名。
      panel.log.error(
        { route: request.routeOptions?.url ?? null, error: error instanceof Error ? error.name : typeof error },
        "mail panel request failed"
      );
      return reply.code(500).send({ error: "internal server error" });
    });

    // ---------- 1. 状态列表（含墓碑） ----------
    panel.get("/api/mail-states", async (request) => {
      const query = statesQuerySchema.parse(businessQuery(request));
      const page = listStates(query.limit, query.offset, query.location);
      return { items: page.items, more: page.more, persistence: panelPersistence("mail_states") };
    });

    // ---------- 2. 集合 PATCH（单封 = 长度 1 的数组；服务端事务内原子） ----------
    panel.patch("/api/mail-states", async (request) => {
      const body = patchStatesSchema.parse(request.body);
      return { items: patchStates(body.ops), persistence: panelPersistence("mail_states") };
    });

    // ---------- 3. 清空废纸篓（只写确认清单里仍在 trash 的键；空清单合法=0；绝不调上游删除） ----------
    panel.post("/api/mail-states/empty-trash", async (request) => {
      const raw = request.body as { keys?: unknown } | null | undefined;
      const isEmptyBatch =
        raw !== null && typeof raw === "object" && Array.isArray((raw as { keys?: unknown }).keys) &&
        ((raw as { keys: unknown[] }).keys.length === 0);
      const keys = (isEmptyBatch ? emptyPurgeBatchSchema.parse(raw) : emptyTrashSchema.parse(raw)).keys;
      const purgedCount = keys.length === 0 ? 0 : emptyTrash(keys);
      return { purgedCount, persistence: panelPersistence("mail_states") };
    });

    // ---------- 4. 草稿列表 / 单份正文（同路径，?id= 才带正文） ----------
    panel.get("/api/drafts", async (request, reply) => {
      const query = draftsQuerySchema.parse(businessQuery(request));
      if (query.id) {
        const draft = getDraft(query.id);
        if (!draft) {
          return reply.code(404).send({ error: "draft not found" });
        }
        return { items: [draft], more: false, persistence: panelPersistence("mail_drafts") };
      }
      const page = listDrafts(query.limit, query.offset);
      return { items: page.items, more: page.more, persistence: panelPersistence("mail_drafts") };
    });

    // ---------- 5. 整份草稿 upsert（同一 draftId 覆盖；墓碑/已发送拒绝复活） ----------
    panel.post("/api/drafts", async (request) => {
      const input = draftInputSchema.parse(request.body);
      return { item: saveDraft(input), persistence: panelPersistence("mail_drafts") };
    });

    // ---------- 6. 软删除（只写 deleted_at） ----------
    panel.delete("/api/drafts/:id", async (request) => {
      const id = draftIdSchema.parse((request.params as { id?: unknown } | undefined)?.id);
      deleteDraft(id);
      return { draftId: id, persistence: panelPersistence("mail_drafts") };
    });

    // ---------- 7. AI 文本加工（只读、单次、无 tools） ----------
    panel.post("/api/ai/assist", async (request, reply) => {
      const input = assistSchema.parse(request.body);
      if (!aiConfigured()) {
        return reply.code(503).send({
          error: "AI 未配置：请先在设置里填入模型端点(base_url)和 key",
          code: "AI_NOT_CONFIGURED"
        });
      }
      try {
        return await assistText(input);
      } catch (error) {
        if (error instanceof AgentLlmError) {
          const timedOut = error.code === "AI_TIMEOUT" || error.code === "AI_BUDGET_EXCEEDED";
          // 不回显原始上游报错/请求头：只给稳定中文说明 + 我们自己的错误码。
          return reply.code(timedOut ? 504 : 502).send({
            error: timedOut ? "AI 处理超时，请缩短文本后重试" : "AI 上游返回错误或格式不正确",
            code: error.code
          });
        }
        throw error;
      }
    });
  });
}
