import express from 'express';
import cors from 'cors';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { randomBytes, randomUUID } from 'crypto';
import path from 'node:path';
import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { executeSearch, resolveQuery, buildSummaryLines } from './searchClient.js';
import {
  API_MODEL_FIELD_ALIASES,
  DEFAULT_API_MODEL,
  DEFAULT_API_MODEL_SYSTEM_PROMPT,
  DEFAULT_API_MODEL_WEB_SEARCH_PROMPT,
  normalizeApiModelConfig,
  normalizeApiModelWebSearch,
  buildFusionConfigInfo,
  executeFirecrawlFetch,
  executeApiModelWebSearch,
  executeTavilyExtractOnly,
  executeTavilyFetch,
  executeTavilyMap,
  executeSmartMap,
  executeTavilySearchOnly,
  fetchAvailableModels,
  getFusionPublicConfig
} from './fusionClients.js';
import { executeSerperSearch, getSerperPublicConfig } from './serperClient.js';
import { executeExaSearch, getExaPublicConfig } from './exaClient.js';
import {
  API_MODEL_ENV_NAMES,
  normalizeServiceId,
  buildKeyReveal,
  buildKeyStatus,
  buildMonitoringSnapshot,
  createMonitoringState,
  maskSecret,
  MONITOR_PROVIDER_IDS,
  runMonitoringProbe
} from './monitoring.js';
import { defaultProviderHealth, describeProviderFailure } from './providerHealth.js';
import { getAllProviderProfiles, getProviderProfile } from './providerProfiles.js';
import { supabaseEnabled, backupMonitorHistory } from './supabaseStore.js';
import {
  executeSmartFetch,
  executeSmartResearch,
  formatSmartFetchResult,
  formatSmartResearchResult
} from './smartRouter.js';
import { SourceCache, mergeSources, newSessionId } from './sourceCache.js';
import { SMART_STRATEGY_IDS } from './smartStrategies.js';
import { createMcpProgressReporter } from './progressReporter.js';
import { createAuth, resolveAdminAuthConfiguration } from './auth.js';
import { createSiteGate } from './siteGate.js';
import { configureLogger, getLogFilePath, getRecentMemoryLogs, logEvent, matchesLogFilter, readLogEntries, subscribeLogs } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_DIR = path.resolve(__dirname, '../public/admin');
const ADMIN_TEST_TIMEOUT_MS = 15_000;

export const DEFAULT_CONFIG = {
  serverName: 'fusionsearch-mcp',
  serverVersion: '1.0.0',
  searchEndpoint: '',
  searchShChatEndpoint: '',
  searchShApiKey: '',
  searchShProjectUrl: 'https://github.com/lza6/Search-2api',
  apiModelUrl: '',
  apiModelKey: '',
  apiModel: DEFAULT_API_MODEL,
  apiModelWebSearch: 'search',
  apiModelReasoningEffort: 'high',
  apiModelTotalTimeoutMs: 180_000,
  apiModelIdleTimeoutMs: 30_000,
  apiModelTtfbTimeoutMs: 60_000,
  apiModelFallbackUrl: '',
  apiModelFallbackKey: '',
  apiModelFallbackModel: '',
  apiModelSystemPrompt: DEFAULT_API_MODEL_SYSTEM_PROMPT,
  tavilyEnabled: true,
  tavilyProvider: 'rest',
  tavilyApiUrl: 'https://api.tavily.com',
  tavilyApiKey: '',
  tavilyMcpUrl: '',
  tavilyMcpToken: '',
  tavilyMcpSearchTool: '',
  tavilyMcpExtractTool: '',
  tavilyMcpMapTool: '',
  firecrawlApiUrl: 'https://api.firecrawl.dev/v2',
  firecrawlApiKey: '',
  serperEnabled: true,
  serperApiUrl: 'https://google.serper.dev',
  serperApiKey: '',
  exaEnabled: true,
  exaApiUrl: 'https://api.exa.ai',
  exaApiKey: '',
  hfEndpoint: 'https://huggingface.co',
  hfSpaceId: '',
  defaultParams: {
    categories: 'general',
    pageno: '1',
    language: 'auto',
    time_range: '',
    safesearch: '0',
    format: 'json'
  }
};

const SEARCH_2API_REPO_API = 'https://api.github.com/repos/lza6/Search-2api/commits/main';
const SEARCH_2API_STALE_DAYS = 180;
const HF_SECRET_OPTIONS = [
  { key: 'ADMIN_TOKEN', label: 'Admin login token', multiline: false },
  { key: 'SESSION_SECRET', label: 'Session signing secret', multiline: false },
  { key: 'MCP_AUTH_TOKEN', label: 'MCP bearer token', multiline: false },
  { key: 'SEARCH_ENDPOINT', label: 'LibreSearch/SearXNG endpoint', multiline: false },
  { key: 'SEARCH_SH_COOKIE', label: 'search.sh cookie', multiline: true },
  { key: 'SEARCH_SH_USER_AGENT', label: 'search.sh User-Agent', multiline: true },
  { key: 'API_MASTER_KEY', label: 'Search-2api bearer token', multiline: false },
  { key: 'SEARCH_SH_API_KEY', label: 'External Search-2api bearer token', multiline: false },
  { key: 'SEARCH_SH_CHAT_ENDPOINT', label: 'Search-2api chat endpoint', multiline: false },
  { key: 'API_MODEL_URL', label: 'API Model/OpenAI-compatible URL', multiline: false },
  { key: 'API_MODEL_KEY', label: 'API Model API key', multiline: false },
  { key: 'API_MODEL', label: 'API Model priority list', multiline: false },
  { key: 'API_MODEL_WEB_SEARCH', label: 'API Model web search: search/synthesis/both/off', multiline: false },
  { key: 'API_MODEL_REASONING_EFFORT', label: 'API Model reasoning effort: low/medium/high/xhigh/off', multiline: false },
  { key: 'API_MODEL_SUMMARY_TIMEOUT_MS', label: 'API Model synthesis total timeout ms (default 180000)', multiline: false },
  { key: 'API_MODEL_IDLE_TIMEOUT_MS', label: 'API Model stream idle timeout ms (default 30000)', multiline: false },
  { key: 'API_MODEL_TTFB_TIMEOUT_MS', label: 'API Model first byte timeout ms (default 60000)', multiline: false },
  { key: 'API_MODEL_FALLBACK_URL', label: 'API Model fallback URL', multiline: false },
  { key: 'API_MODEL_FALLBACK_KEY', label: 'API Model fallback API key', multiline: false },
  { key: 'API_MODEL_FALLBACK_MODEL', label: 'API Model fallback models', multiline: false },
  { key: 'API_MODEL_SYSTEM_PROMPT', label: 'API Model system prompt', multiline: true },
  { key: 'TAVILY_ENABLED', label: 'Tavily enabled', multiline: false },
  { key: 'TAVILY_PROVIDER', label: 'Tavily provider: rest or mcp', multiline: false },
  { key: 'TAVILY_API_URL', label: 'Tavily REST API URL', multiline: false },
  { key: 'TAVILY_API_KEY', label: 'Tavily REST API key', multiline: false },
  { key: 'TAVILY_MCP_URL', label: 'Custom Tavily MCP URL', multiline: false },
  { key: 'TAVILY_MCP_TOKEN', label: 'Tavily MCP bearer token', multiline: false },
  { key: 'TAVILY_HIKARI_TOKEN', label: 'Tavily Hikari bearer token alias', multiline: false },
  { key: 'TAVILY_MCP_SEARCH_TOOL', label: 'Tavily MCP search tool override', multiline: false },
  { key: 'TAVILY_MCP_EXTRACT_TOOL', label: 'Tavily MCP extract tool override', multiline: false },
  { key: 'TAVILY_MCP_MAP_TOOL', label: 'Tavily MCP map tool override', multiline: false },
  { key: 'FIRECRAWL_API_URL', label: 'Firecrawl API URL', multiline: false },
  { key: 'FIRECRAWL_API_KEY', label: 'Firecrawl API key', multiline: false },
  { key: 'SERPER_API_URL', label: 'Serper API base URL (protocol-only, no browser)', multiline: false },
  { key: 'SERPER_API_KEY', label: 'Serper API key', multiline: false },
  { key: 'EXA_API_URL', label: 'Exa API base URL (protocol-only semantic search)', multiline: false },
  { key: 'EXA_API_KEY', label: 'Exa API key', multiline: false },
  { key: 'PERPLEXITY_TOKEN_CONFIG', label: 'Perplexity token config (JSON)', multiline: true },
  { key: 'RUNTIME_CONFIG_PATH', label: 'Runtime config path', multiline: false },
  { key: 'HF_WRITE_TOKEN', label: 'HF write token for future secret edits', multiline: false },
  { key: 'SEARCH_SH_BASE_URL', label: 'Search-2api search.sh 反代 URL (resin, 含平台/出口)', multiline: true },
  { key: 'SEARXNG_ENGINE_PROXY_URL', label: 'SearXNG 挑IP引擎代理出口 (resin, 逗号分隔)', multiline: true },
  { key: 'SEARXNG_PROXY_URL', label: 'SearXNG 全局代理 fallback 出口 (resin, 逗号分隔)', multiline: true }
];
const HF_SECRET_KEYS = HF_SECRET_OPTIONS.map((item) => item.key);

// A name shared by HF Variables and Secrets prevents the Space from starting.
// API Model writes require a verified type, including when a legacy name is supplied.
const HF_VARIABLE_KEYS = new Set([
  'API_MODEL_URL',
  'API_MODEL',
  'APIMODEL',
  'API_MODEL_WEB_SEARCH',
  'API_MODEL_REASONING_EFFORT',
  'API_MODEL_SUMMARY_TIMEOUT_MS',
  'API_MODEL_IDLE_TIMEOUT_MS',
  'API_MODEL_TTFB_TIMEOUT_MS',
  'API_MODEL_FALLBACK_URL',
  'API_MODEL_FALLBACK_MODEL',
  'GROK_API_URL',
  'GROK_MODEL',
  'GROK_REASONING_EFFORT',
  'GROK_SUMMARY_TIMEOUT_MS',
  'GROK_IDLE_TIMEOUT_MS',
  'GROK_TTFB_TIMEOUT_MS',
  'GROK_FALLBACK_API_URL',
  'GROK_FALLBACK_MODEL',
  'SERPER_API_URL',
  'EXA_API_URL'
]);

// Single source of truth for the unified key center (PUT /api/admin/keys). Maps each
// buildKeyStatus row id to how it is applied. kind:
//   'plain'    → runtime config only, NOT written to HF Secrets (endpoints belong in
//                Variables; writing them as Secrets would risk a name collision).
//   'secret'   → runtime config + (default) HF Secret write-back.
//   'env-only' → no runtime field; HF write-back only (needs restart to apply).
//   'variable' → runtime field + HF Variables write-back (endpoints/models are not secrets;
//                writing them as Secrets collides with the existing Variable and bricks the Space).
//   'admin'    → admin login token: runtime + auth.update + session rotation + re-login.
//   'mcp'      → MCP bearer: runtime + auth.update; clearable to disable MCP auth.
const KEY_CENTER_FIELDS = {
  libresearchEndpoint: { configField: 'searchEndpoint', hfKey: 'SEARCH_ENDPOINT', kind: 'plain' },
  search2apiBearer: { configField: 'searchShApiKey', hfKey: 'SEARCH_SH_API_KEY', kind: 'secret' },
  search2apiCookie: { configField: null, hfKey: 'SEARCH_SH_COOKIE', kind: 'env-only' },
  apiModelUrl: { configField: 'apiModelUrl', hfKey: 'API_MODEL_URL', kind: 'variable' },
  apiModel: { configField: 'apiModel', hfKey: 'API_MODEL', kind: 'variable' },
  apiModelWebSearch: { configField: 'apiModelWebSearch', hfKey: 'API_MODEL_WEB_SEARCH', kind: 'variable' },
  apiModelReasoningEffort: { configField: 'apiModelReasoningEffort', hfKey: 'API_MODEL_REASONING_EFFORT', kind: 'variable' },
  apiModelKey: { configField: 'apiModelKey', hfKey: 'API_MODEL_KEY', kind: 'secret' },
  apiModelFallbackUrl: { configField: 'apiModelFallbackUrl', hfKey: 'API_MODEL_FALLBACK_URL', kind: 'variable' },
  apiModelFallbackModel: { configField: 'apiModelFallbackModel', hfKey: 'API_MODEL_FALLBACK_MODEL', kind: 'variable' },
  apiModelFallbackKey: { configField: 'apiModelFallbackKey', hfKey: 'API_MODEL_FALLBACK_KEY', kind: 'secret' },
  tavilyApiKey: { configField: 'tavilyApiKey', hfKey: 'TAVILY_API_KEY', kind: 'secret' },
  tavilyMcpToken: { configField: 'tavilyMcpToken', hfKey: 'TAVILY_MCP_TOKEN', kind: 'secret' },
  firecrawlApiKey: { configField: 'firecrawlApiKey', hfKey: 'FIRECRAWL_API_KEY', kind: 'secret' },
  serperApiUrl: { configField: 'serperApiUrl', hfKey: 'SERPER_API_URL', kind: 'variable' },
  serperApiKey: { configField: 'serperApiKey', hfKey: 'SERPER_API_KEY', kind: 'secret' },
  exaApiUrl: { configField: 'exaApiUrl', hfKey: 'EXA_API_URL', kind: 'variable' },
  exaApiKey: { configField: 'exaApiKey', hfKey: 'EXA_API_KEY', kind: 'secret' },
  adminToken: { configField: 'adminToken', hfKey: 'ADMIN_TOKEN', kind: 'admin' },
  mcpAuthToken: { configField: 'mcpAuthToken', hfKey: 'MCP_AUTH_TOKEN', kind: 'mcp' },
  // resin 代理出口：env-only(改后写 HF Secret、需重启生效；无 runtime 热更，因 SearXNG 在 start.sh 启动注入)
  search2apiBaseUrl: { configField: null, hfKey: 'SEARCH_SH_BASE_URL', kind: 'env-only' },
  searxngEngineProxy: { configField: null, hfKey: 'SEARXNG_ENGINE_PROXY_URL', kind: 'env-only' },
  searxngProxy: { configField: null, hfKey: 'SEARXNG_PROXY_URL', kind: 'env-only' }
};
const legacyAdminFields = {
  ...API_MODEL_FIELD_ALIASES,
  clearGrokApiKey: 'clearApiModelKey',
  clearGrokFallbackApiKey: 'clearApiModelFallbackKey',
  syncGrokHfSecrets: 'syncApiModelHfSecrets',
  grokHfToken: 'apiModelHfToken'
};
for (const [legacy, field] of Object.entries(API_MODEL_FIELD_ALIASES)) {
  if (KEY_CENTER_FIELDS[field]) KEY_CENTER_FIELDS[legacy] = KEY_CENTER_FIELDS[field];
}

// Keep intentional empty values (e.g. reset the prompt); validate aliases exactly like primary names.
function normalizeAdminFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const next = { ...input };
  for (const [legacy, field] of Object.entries(legacyAdminFields)) {
    if (!Object.hasOwn(next, legacy)) continue;
    if (next[field] == null || (typeof next[field] === 'string' && !next[field].trim())) next[field] = next[legacy];
  }
  return next;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

const searchOptionShape = {
  page: z
    .number()
    .int()
    .min(1)
    .describe('页码，对应原始 API 的 pageno 参数')
    .optional(),
  language: z.string().describe('语言代码，例如 auto/en/zh-CN').optional(),
  time_range: z.string().describe('时间范围过滤，例如 day/week/month').optional(),
  safesearch: z
    .enum(['0', '1', '2'])
    .describe('安全搜索级别，对应 API 的 safesearch 参数')
    .optional(),
  categories: z
    .string()
    .describe('SearXNG 搜索分类，例如 general/images/news/videos/it')
    .optional(),
  category_general: z.string().describe('兼容旧接口的 category_general 参数').optional(),
  extraParams: z
    .record(z.string())
    .describe('自定义传递给搜索 API 的其它查询参数，键值都为字符串')
    .optional()
};
const searchOptionSchema = z.object(searchOptionShape);

const adminDefaultParamsSchema = z.object({
  categories: z.string().trim().optional(),
  pageno: z.string().trim().optional(),
  language: z.string().trim().optional(),
  time_range: z.string().trim().optional(),
  safesearch: z.enum(['0', '1', '2']).optional(),
  format: z.enum(['json', 'html', 'csv', 'rss']).optional(),
  category_general: z.string().trim().optional()
});

// Endpoints are public variables; never accept embedded credentials.
function validApiModelUrl(value) {
  return !value || Boolean(getFusionPublicConfig({ apiModelFallbackUrl: value }).apiModelFallbackUrl);
}

const webSearchMode = z.enum(['search', 'synthesis', 'both', 'off']);
const adminConfigUpdateSchema = z.preprocess(normalizeAdminFields, z.object({
  searchEndpoint: z.string().trim().url().optional(),
  searchShChatEndpoint: z.union([z.string().trim().url(), z.literal('')]).optional(),
  searchShApiKey: z.string().optional(),
  clearSearchShApiKey: z.boolean().optional(),
  apiModelUrl: z.string().trim().refine(validApiModelUrl).optional(),
  apiModelKey: z.string().optional(),
  clearApiModelKey: z.boolean().optional(),
  apiModel: z.string().trim().optional(),
  apiModelWebSearch: webSearchMode.optional(),
  apiModelReasoningEffort: z.enum(['low', 'medium', 'high', 'xhigh', 'off']).optional(),
  apiModelTotalTimeoutMs: z.number().int().min(3000).max(600_000).optional(),
  apiModelIdleTimeoutMs: z.number().int().min(2000).max(600_000).optional(),
  apiModelTtfbTimeoutMs: z.number().int().min(2000).max(600_000).optional(),
  apiModelFallbackUrl: z.string().trim().refine(validApiModelUrl).optional(),
  apiModelFallbackKey: z.string().optional(),
  clearApiModelFallbackKey: z.boolean().optional(),
  apiModelFallbackModel: z.string().trim().optional(),
  syncApiModelHfSecrets: z.boolean().optional(),
  apiModelHfToken: z.string().trim().optional(),
  apiModelSystemPrompt: z.string().trim().optional(),
  tavilyEnabled: z.boolean().optional(),
  tavilyProvider: z.enum(['rest', 'mcp']).optional(),
  tavilyApiUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
  tavilyApiKey: z.string().optional(),
  clearTavilyApiKey: z.boolean().optional(),
  tavilyMcpUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
  tavilyMcpToken: z.string().optional(),
  clearTavilyMcpToken: z.boolean().optional(),
  tavilyMcpSearchTool: z.string().trim().optional(),
  tavilyMcpExtractTool: z.string().trim().optional(),
  tavilyMcpMapTool: z.string().trim().optional(),
  firecrawlApiUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
  firecrawlApiKey: z.string().optional(),
  clearFirecrawlApiKey: z.boolean().optional(),
  serperApiUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
  serperApiKey: z.string().optional(),
  clearSerperApiKey: z.boolean().optional(),
  exaApiUrl: z.union([z.string().trim().url(), z.literal('')]).optional(),
  exaApiKey: z.string().optional(),
  clearExaApiKey: z.boolean().optional(),
  perplexityModel: z.string().trim().optional(),
  defaultParams: adminDefaultParamsSchema.optional()
}));

const optionalTokenSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional()
);

const adminSecurityUpdateSchema = z.object({
  currentAdminToken: z.string().optional(),
  newAdminToken: optionalTokenSchema,
  newMcpAuthToken: optionalTokenSchema,
  clearMcpAuthToken: z.boolean().optional(),
  rotateSessionSecret: z.boolean().optional(),
  syncHfSecrets: z.boolean().optional(),
  hfToken: z.string().trim().optional()
}).refine((input) => (
  Boolean(input.newAdminToken || input.newMcpAuthToken || input.clearMcpAuthToken || input.rotateSessionSecret)
), {
  message: '至少需要提交一个安全变更'
});

const adminLogsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(120),
  level: z.enum(['', 'debug', 'info', 'warn', 'error']).default(''),
  scope: z.string().trim().max(80).default(''),
  q: z.string().trim().max(120).default('')
});

const monitoringProbeSchema = z.object({
  force: z.boolean().default(false), deep: z.boolean().default(false), batchId: z.string().uuid().optional()
}).strict();

const adminTestProviders = Object.freeze({
  search: 'libresearch', 'search-sh': 'search2api', 'search2api-status': 'search2api', apimodel: 'apimodel', grok: 'apimodel',
  'tavily-search': 'tavily', 'tavily-fetch': 'tavily', 'fusion-fetch': 'tavily', 'firecrawl-fetch': 'firecrawl',
  'fusion-map': 'tavily', perplexity: 'perplexity', serper: 'serper', exa: 'exa', 'fusion-models': 'apimodel'
});

function trackAdminTest(action, res) {
  const start = Date.now();
  let passed = false;
  const json = res.json;
  res.json = function (payload) {
    passed = payload?.ok === true && (action !== 'fusion-map' || payload.source === 'tavily')
      && (action !== 'search2api-status' || (payload.upstream?.ok === true && payload.runtime?.models?.ok === true));
    return json.call(this, payload);
  };
  let logged = false;
  const finish = (completed) => {
    if (logged) return;
    logged = true;
    const ok = completed && res.statusCode < 400 && passed;
    logEvent(ok ? 'info' : 'warn', 'admin-test', ok ? '管理员测试完成' : '管理员测试未通过', {
      provider: adminTestProviders[action], action, status: ok ? 'ok' : 'failed', httpStatus: res.statusCode,
      reason: ok ? 'passed' : res.statusCode === 400 ? 'invalid_input' : 'operation_failed', responseTimeMs: Date.now() - start
    });
  };
  res.once('finish', () => finish(true));
  res.once('close', () => finish(false));
}

// Older admin clients may submit an old HF name. Never write back to that namespace.
const legacyHfNames = new Map(Object.values(API_MODEL_ENV_NAMES).flatMap(([key, ...aliases]) =>
  aliases.map((alias) => [alias, key])));

const hfSecretUpdateSchema = z.object({
  hfToken: z.string().trim().optional(),
  secrets: z
    .array(
      z.object({
        key: z.preprocess((key) => legacyHfNames.get(key) ?? key, z.enum(HF_SECRET_KEYS)),
        value: z.string().min(1).max(50_000),
        description: z.string().trim().max(300).optional()
      }).refine((edit) => !['API_MODEL_URL', 'API_MODEL_FALLBACK_URL'].includes(edit.key) || validApiModelUrl(edit.value))
        .refine((edit) => edit.key !== 'API_MODEL_WEB_SEARCH' || webSearchMode.safeParse(edit.value).success)
    )
    .min(1)
    .max(HF_SECRET_KEYS.length)
});

const keyCenterUpdateSchema = z.object({
  edits: z
    .array(
      z.object({
        id: z.enum(Object.keys(KEY_CENTER_FIELDS)),
        value: z.string().max(50_000).optional(),
        clear: z.boolean().optional()
      }).refine((edit) => !['apiModelUrl', 'apiModelFallbackUrl'].includes(KEY_CENTER_FIELDS[edit.id].configField)
        || edit.clear || validApiModelUrl(edit.value))
        .refine((edit) => KEY_CENTER_FIELDS[edit.id].configField !== 'apiModelWebSearch' || (!edit.clear && webSearchMode.safeParse(edit.value).success))
    )
    .max(Object.keys(KEY_CENTER_FIELDS).length)
    .optional()
    .default([]),
  rotateSessionSecret: z.boolean().optional(),
  writeHf: z.boolean().optional().default(true),
  hfToken: z.string().trim().optional()
});

const adminSearchTestSchema = z.object({
  query: z.string().trim().min(1).default('test'),
  categories: z.string().trim().optional(),
  page: z.number().int().min(1).optional(),
  language: z.string().trim().optional(),
  time_range: z.string().trim().optional(),
  safesearch: z.enum(['0', '1', '2']).optional()
});

const adminSearchShTestSchema = z.object({
  prompt: z.string().trim().min(1).default('test'),
  model: z.string().trim().optional()
});

const adminApiModelTestSchema = z.object({
  query: z.string().trim().min(1).default('test'),
  platform: z.string().trim().optional(),
  model: z.string().trim().optional(),
  extraSources: z.number().int().min(0).max(10).optional(),
  webSearch: z.boolean().default(false)
});

const adminTavilySearchTestSchema = z.object({
  query: z.string().trim().min(1).default('test'),
  maxResults: z.number().int().min(1).max(20).optional()
});

const adminFetchTestSchema = z.object({
  url: z.string().trim().url()
});

const adminMapTestSchema = z.object({
  url: z.string().trim().url(),
  instructions: z.string().trim().optional(),
  maxDepth: z.number().int().min(1).max(5).optional(),
  maxBreadth: z.number().int().min(1).max(500).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  timeout: z.number().int().min(10).max(150).optional()
});

const adminLoginSchema = z.object({
  token: z.string().min(1)
});

function asyncHandler(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      next(error);
    }
  };
}

const ENABLED_FLAG_VALUES = new Set(['true', '1', 'yes', 'on']);

function flagState(value) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  return ENABLED_FLAG_VALUES.has(text.toLowerCase());
}

function envEnabled(name, fallback = false) {
  const state = flagState(process.env[name]);
  return state === undefined ? fallback : state;
}

function mountEnabledIn(env, name) {
  const state = flagState(env?.[name]);
  return state === true;
}

// Same helper as mountEnabledIn(process.env, ...) so readiness checks and the
// actual proxy registrations cannot drift on whitespace/case/truthy spelling.
function mountEnabled(name) {
  return mountEnabledIn(process.env, name);
}

function normalizeBaseUrl(value, fallback) {
  const base = (value || fallback).trim();
  return base.endsWith('/') ? base.slice(0, -1) : base;
}

// ---------------------------------------------------------------------------
// Machine readiness (/readyz).
//
// Contract: public JSON, no secrets, bounded probes, and only services that are
// actually enabled for this deployment are allowed to make the aggregate fail.
// A reverse-proxy lock page / SPA fallback returning HTTP 200 HTML is explicitly
// NOT healthy: every HTTP probe must answer application/json with the expected
// shape before it counts.
// ---------------------------------------------------------------------------

const READINESS_DEFAULT_TIMEOUT_MS = 2_500;
const READINESS_MIN_TIMEOUT_MS = 50;
const READINESS_MAX_TIMEOUT_MS = 10_000;
const READINESS_MAX_BODY_CHARS = 64 * 1024;
const CLOUDSPACE_RESTORE_STATUS_VALUES = new Set(['disabled', 'pending', 'restored', 'empty', 'failed']);
const CLOUDSPACE_RESTORE_DEFAULT_PATH = '/opt/app/data/restore-status.json';

function envFlagFrom(env, name) {
  return flagState(env?.[name]);
}

function readinessProbeTimeoutMs(env = process.env) {
  const parsed = Number.parseInt(env?.READINESS_PROBE_TIMEOUT_MS ?? '', 10);
  if (!Number.isFinite(parsed)) return READINESS_DEFAULT_TIMEOUT_MS;
  return Math.min(READINESS_MAX_TIMEOUT_MS, Math.max(READINESS_MIN_TIMEOUT_MS, parsed));
}

function stampSha(value, fallback) {
  return /^[a-f0-9]{40}$/i.test(value ?? '') ? value.toLowerCase() : fallback;
}

// Same validation as /health so both endpoints report one build stamp pair.
function buildHealthStamps(env = process.env) {
  const gitSha = stampSha(env.APP_GIT_SHA, 'dev');
  const icloudHmeSha = stampSha(env.ICLOUD_HME_SHA, 'unknown');
  const timestamp = env.APP_BUILT_AT ?? '';
  const builtAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(timestamp) ? timestamp : 'unknown';
  return {
    gitSha,
    gitShortSha: gitSha.length === 40 ? gitSha.slice(0, 7) : gitSha,
    icloudHmeSha,
    icloudHmeShortSha: icloudHmeSha.length === 40 ? icloudHmeSha.slice(0, 7) : icloudHmeSha,
    builtAt
  };
}

function readinessPort(env, name, fallback) {
  const raw = String(env?.[name] ?? '').trim();
  return /^\d{1,5}$/.test(raw) ? raw : fallback;
}

// Effective restore switch copied from the all-in-one shell contract:
//   ${SUPABASE_RESTORE_ON_START:-${SUPABASE_BACKUP_ENABLED:-false}}
// An explicit false on SUPABASE_RESTORE_ON_START wins; an empty value falls
// through exactly like the shell `${VAR:-default}` expansion.
export function resolveCloudspaceRestoreRequested({ env = process.env } = {}) {
  const explicitRestore = envFlagFrom(env, 'SUPABASE_RESTORE_ON_START');
  if (explicitRestore !== undefined) return explicitRestore;
  const backup = envFlagFrom(env, 'SUPABASE_BACKUP_ENABLED');
  return backup !== undefined ? backup : false;
}

function readinessBaseUrl(env, name, fallback) {
  const raw = String(env?.[name] ?? '').trim().replace(/\/+$/, '');
  return raw || fallback;
}

// Probe targets are derived from mount flags, never hard-coded to loopback as a
// rule. 127.0.0.1 is only the all-in-one default for the co-located subprocesses;
// split-container deployments override the *_HEALTH_URL variables (for example
// ICLOUD_HEALTH_URL=http://icloud:8081/api/accounts) without any local validation
// rejecting a non-loopback address.
//
// Core gateway checks are enabled exactly when the gateway proxy itself is enabled
// (ENABLE_GATEWAY_PROXY, default false standalone). Perplexity is enabled exactly
// when start.sh would start the local optional service (PERPLEXITY_TOKEN_CONFIG
// non-empty). These are public, cheap, side-effect-free health contracts:
//   SearXNG      GET /healthz -> text/plain "OK" (or a JSON /config override)
//   Search-2api  GET /        -> {message:"Welcome to Search-2api",version}
//   Perplexity   GET /health  -> {status:"healthy",service:"perplexity-mcp"}
export function buildReadinessTargets({ env = process.env } = {}) {
  const targets = {
    fusion: { enabled: true, kind: 'self' }
  };

  if (mountEnabledIn(env, 'ENABLE_GATEWAY_PROXY')) {
    const libreBase = readinessBaseUrl(env, 'LIBRESEARCH_BASE_URL', 'http://127.0.0.1:8080');
    targets.libresearch = {
      enabled: true,
      kind: 'http',
      validate: 'libresearch',
      responseKind: 'json-or-text',
      url: String(env.LIBRESEARCH_HEALTH_URL ?? '').trim() || `${libreBase}/healthz`,
      headers: {}
    };
    const search2apiBase = readinessBaseUrl(env, 'SEARCH2API_BASE_URL', 'http://127.0.0.1:8000');
    targets.search2api = {
      enabled: true,
      kind: 'http',
      validate: 'search2api',
      responseKind: 'json',
      url: String(env.SEARCH2API_HEALTH_URL ?? '').trim() || `${search2apiBase}/`,
      headers: {}
    };
  } else {
    targets.libresearch = { enabled: false, kind: 'http' };
    targets.search2api = { enabled: false, kind: 'http' };
  }

  if (String(env.PERPLEXITY_TOKEN_CONFIG ?? '').trim()) {
    const perplexityApi = String(env.PERPLEXITY_API_URL ?? '').trim().replace(/\/+$/, '');
    const perplexityBase = perplexityApi.replace(/\/v1$/i, '') || 'http://127.0.0.1:8001';
    targets.perplexity = {
      enabled: true,
      kind: 'http',
      validate: 'perplexity',
      responseKind: 'json',
      url: String(env.PERPLEXITY_HEALTH_URL ?? '').trim() || `${perplexityBase}/health`,
      headers: {}
    };
  } else {
    targets.perplexity = { enabled: false, kind: 'http' };
  }

  if (mountEnabledIn(env, 'MOUNT_MAIL')) {
    const mailBase = String(env.MAIL_UPSTREAM ?? '').trim().replace(/\/+$/, '');
    targets.clawemail = {
      enabled: true,
      kind: 'http',
      validate: 'clawemail',
      responseKind: 'json',
      url:
        String(env.MAIL_HEALTH_URL ?? '').trim() ||
        `${mailBase || `http://127.0.0.1:${readinessPort(env, 'MAIL_PORT', '3100')}`}/health`,
      headers: {}
    };
  } else {
    targets.clawemail = { enabled: false, kind: 'http' };
  }

  if (mountEnabledIn(env, 'MOUNT_ICLOUD')) {
    const gatePassword = String(env.GATE_PASSWORD ?? '');
    const icloudUrl =
      String(env.ICLOUD_HEALTH_URL ?? '').trim() ||
      `http://127.0.0.1:${readinessPort(env, 'ICLOUD_PORT', '8081')}/api/accounts`;
    targets.icloud = {
      enabled: true,
      kind: 'http',
      validate: 'icloud',
      responseKind: 'json',
      url: icloudUrl,
      headers: gatePassword ? { Authorization: `Basic ${Buffer.from(`claw:${gatePassword}`).toString('base64')}` } : {}
    };
  } else {
    targets.icloud = { enabled: false, kind: 'http' };
  }

  if (mountEnabledIn(env, 'MOUNT_SUBSTORE')) {
    const healthPath = String(env.CLOUDSPACE_HEALTH_PATH ?? '').trim() || '/__cloudspace/health';
    const cloudBase = String(env.SUBSTORE_UPSTREAM ?? '').trim().replace(/\/+$/, '');
    targets.cloudspace = {
      enabled: true,
      kind: 'http',
      validate: 'cloudspace',
      responseKind: 'json',
      url:
        String(env.CLOUDSPACE_HEALTH_URL ?? '').trim() ||
        `${cloudBase || `http://127.0.0.1:${readinessPort(env, 'SUBSTORE_GATEWAY_PORT', '7861')}`}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`,
      headers: {}
    };
  } else {
    targets.cloudspace = { enabled: false, kind: 'http' };
  }

  return targets;
}

function sanitizeRestoreReason(value, fallback) {
  const code = String(value ?? '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : fallback;
}

function isIso8601(value) {
  const text = String(value ?? '');
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(text) && Number.isFinite(Date.parse(text));
}

function readFileBounded(readFile, file, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error('restore status read timed out'), { code: 'READINESS_TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
    Promise.resolve()
      .then(() => readFile(file))
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
  });
}

// Shared CloudSpace restore contract (owned by the CloudSpace stack, read-only here):
// CLOUDSPACE_RESTORE_STATUS_FILE (default /opt/app/data/restore-status.json)
// {status: disabled|pending|restored|empty|failed, reason: <fixed non-secret code>, updatedAt: <ISO8601>}.
// Required only when restore is effectively requested. "empty" is the explicitly
// approved first-bucket initialization and counts as ready. A disabled status is
// neutral when restore was not requested and contradictory (not ready) when it was.
// Only the status enum, a sanitized reason code and the timestamp are echoed; the
// raw file (which may contain unrelated fields) is never returned or logged here.
export async function readCloudspaceRestoreStatus({
  env = process.env,
  readFile = (file) => fs.promises.readFile(file, 'utf8'),
  timeoutMs = 1_000
} = {}) {
  const requested = resolveCloudspaceRestoreRequested({ env });
  const filePath = String(env.CLOUDSPACE_RESTORE_STATUS_FILE ?? '').trim() || CLOUDSPACE_RESTORE_DEFAULT_PATH;
  if (!requested) {
    return { requested: false, ok: true, status: 'not_required', reason: 'not_requested' };
  }

  let raw;
  try {
    raw = await readFileBounded(readFile, filePath, Math.max(READINESS_MIN_TIMEOUT_MS, Math.min(timeoutMs, READINESS_MAX_TIMEOUT_MS)));
  } catch {
    return { requested: true, ok: false, status: 'missing', reason: 'restore_status_missing' };
  }
  if (typeof raw !== 'string' || raw.length > READINESS_MAX_BODY_CHARS) {
    return { requested: true, ok: false, status: 'invalid', reason: 'restore_status_invalid' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { requested: true, ok: false, status: 'invalid', reason: 'restore_status_invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { requested: true, ok: false, status: 'invalid', reason: 'restore_status_invalid' };
  }

  const status = String(parsed.status ?? '').trim();
  if (!CLOUDSPACE_RESTORE_STATUS_VALUES.has(status)) {
    return { requested: true, ok: false, status: 'invalid', reason: 'restore_status_invalid' };
  }
  if (!isIso8601(parsed.updatedAt)) {
    return { requested: true, ok: false, status, reason: 'restore_status_invalid' };
  }

  const updatedAt = new Date(parsed.updatedAt).toISOString();
  if (status === 'restored' || status === 'empty') {
    return { requested: true, ok: true, status, reason: 'ok', updatedAt };
  }
  if (status === 'pending') {
    return { requested: true, ok: false, status, reason: sanitizeRestoreReason(parsed.reason, 'restore_pending'), updatedAt };
  }
  if (status === 'failed') {
    return { requested: true, ok: false, status, reason: sanitizeRestoreReason(parsed.reason, 'restore_failed'), updatedAt };
  }
  // status === 'disabled' while restore was requested: the stack and the launch
  // config disagree, so this is not a ready state.
  return { requested: true, ok: false, status, reason: 'restore_disabled', updatedAt };
}

function classifyProbeFailure(error) {
  const name = String(error?.name ?? '');
  if (name === 'TimeoutError' || name === 'AbortError' || error?.code === 'ABORT_ERR') return 'timeout';
  return 'unreachable';
}

function contentTypeAllowed(kind, contentType) {
  if (kind === 'json-or-text') {
    // SearXNG /healthz returns the literal body "OK"; Flask may label it
    // text/html. The exact-body check below keeps real cover HTML a failure.
    return (
      contentType.includes('application/json') ||
      contentType.includes('text/plain') ||
      contentType.includes('text/html')
    );
  }
  return contentType.includes('application/json');
}

async function discardResponseBody(response) {
  try {
    const body = response?.body;
    if (body && typeof body.cancel === 'function') await body.cancel();
  } catch {
    // Discarding an unread body is best effort; it must not become a readiness error.
  }
}

// Read at most maxChars from the response, cancelling the stream as soon as the
// limit is crossed. A declared oversized Content-Length is rejected without
// allocating the body at all.
async function readResponseTextBounded(response, maxChars) {
  const declared = Number.parseInt(response?.headers?.get?.('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxChars) {
    await discardResponseBody(response);
    return { tooLarge: true };
  }
  const body = response?.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    return typeof text === 'string' && text.length <= maxChars ? { text } : { tooLarge: true };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > maxChars) {
        try {
          await reader.cancel();
        } catch {
          // ignore cancel failures
        }
        return { tooLarge: true };
      }
    }
    text += decoder.decode();
    return text.length <= maxChars ? { text } : { tooLarge: true };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release failures
    }
  }
}

function evaluateProbeBody(service, httpStatus, contentType, payload, bodyText) {
  if (httpStatus === 401 || httpStatus === 403) return { ok: false, reason: 'unauthorized' };
  if (httpStatus < 200 || httpStatus >= 300) return { ok: false, reason: 'http_error' };

  if (service === 'libresearch') {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      // SearXNG /config JSON: accept only known top-level markers.
      const knownConfig = ['default_locale', 'engines', 'categories', 'server', 'brand'];
      return knownConfig.some((key) => Object.hasOwn(payload, key))
        ? { ok: true, reason: 'ok' }
        : { ok: false, reason: 'unhealthy' };
    }
    if (typeof bodyText === 'string' && bodyText.trim().toUpperCase() === 'OK') return { ok: true, reason: 'ok' };
    return { ok: false, reason: contentType.includes('text/html') ? 'non_json_response' : 'unhealthy' };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, reason: 'invalid_json' };

  if (service === 'search2api') {
    const message = typeof payload.message === 'string' ? payload.message : '';
    return message.includes('Search-2api') || typeof payload.version === 'string' || Array.isArray(payload.data)
      ? { ok: true, reason: 'ok' }
      : { ok: false, reason: 'unhealthy' };
  }
  if (service === 'perplexity') {
    return payload.status === 'healthy' || payload.ok === true
      ? { ok: true, reason: 'ok' }
      : { ok: false, reason: 'unhealthy' };
  }
  if (service === 'clawemail') {
    return payload.ok === true || payload.status === 'ok' || payload.status === 'healthy'
      ? { ok: true, reason: 'ok' }
      : { ok: false, reason: 'unhealthy' };
  }
  if (service === 'icloud') {
    if (payload.success === false || payload.ok === false) return { ok: false, reason: 'unhealthy' };
    return payload.success === true || payload.ok === true || Array.isArray(payload.data)
      ? { ok: true, reason: 'ok' }
      : { ok: false, reason: 'invalid_json' };
  }
  if (service === 'cloudspace') {
    if (payload.ok !== true) return { ok: false, reason: 'unhealthy' };
    // CloudSpace exposes optional components explicitly. A deliberately disabled
    // optional component must not fail readiness; an enabled-but-down one must.
    if (payload.stratus && payload.stratus.enabled === true && payload.stratus.ok !== true) {
      return { ok: false, reason: 'component_unhealthy' };
    }
    return { ok: true, reason: 'ok' };
  }
  return { ok: false, reason: 'invalid_json' };
}

async function probeReadinessService(name, target, { fetchImpl = fetch, timeoutMs, now = Date.now } = {}) {
  const startedAt = now();
  const checkedAt = new Date(now()).toISOString();
  try {
    const response = await fetchImpl(target.url, {
      method: 'GET',
      headers: target.headers ?? {},
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const latencyMs = Math.max(0, now() - startedAt);
    const httpStatus = response.status;
    const base = { enabled: true, httpStatus, checkedAt, latencyMs };

    if (httpStatus === 401 || httpStatus === 403) {
      await discardResponseBody(response);
      return { ...base, ok: false, reason: 'unauthorized' };
    }
    if (httpStatus < 200 || httpStatus >= 300) {
      await discardResponseBody(response);
      return { ...base, ok: false, reason: 'http_error' };
    }

    const contentType = String(response?.headers?.get?.('content-type') ?? '').toLowerCase();
    const responseKind = target.responseKind ?? 'json';
    // A lock page / SPA fallback / cover returning 200 text/html is the classic
    // false positive; discard its body and reject before reading it.
    if (!contentTypeAllowed(responseKind, contentType)) {
      await discardResponseBody(response);
      return { ...base, ok: false, reason: 'non_json_response' };
    }

    const bounded = await readResponseTextBounded(response, READINESS_MAX_BODY_CHARS);
    if (bounded.tooLarge) return { ...base, ok: false, reason: 'response_too_large' };
    let payload = null;
    if (contentType.includes('application/json')) {
      try {
        payload = JSON.parse(bounded.text);
      } catch {
        return { ...base, ok: false, reason: 'invalid_json' };
      }
    }
    return { ...base, ...evaluateProbeBody(name, httpStatus, contentType, payload, bounded.text) };
  } catch (error) {
    return {
      enabled: true,
      ok: false,
      reason: classifyProbeFailure(error),
      checkedAt,
      latencyMs: Math.max(0, now() - startedAt)
    };
  }
}

// Never throws: every failure is folded into `ok:false` so a readiness consumer
// learns the truth without the process (PID1 or this Node process) dying.
export async function collectReadiness({ env = process.env, fetchImpl = fetch, readFile, now = Date.now } = {}) {
  const targets = buildReadinessTargets({ env });
  const timeoutMs = readinessProbeTimeoutMs(env);
  const checkedAt = new Date(now()).toISOString();
  // Keep a stable key set/order for every deployment; disabled services are
  // neutral (ok:null) and never make the aggregate fail.
  const services = {};
  for (const name of Object.keys(targets)) {
    if (targets[name].kind === 'self') {
      services[name] = { enabled: true, ok: true, reason: 'ok', checkedAt, latencyMs: 0 };
    } else if (!targets[name].enabled) {
      services[name] = { enabled: false, ok: null, reason: 'disabled' };
    }
  }

  const enabledNames = Object.keys(targets).filter((name) => targets[name].enabled && targets[name].kind === 'http');
  const entries = await Promise.all(
    enabledNames.map(async (name) => {
      if (name !== 'cloudspace') {
        return [name, await probeReadinessService(name, targets[name], { fetchImpl, timeoutMs, now })];
      }
      // Probe and status-file read run concurrently so the whole /readyz stays
      // bounded by one probe timeout, not the sum.
      const [probe, restore] = await Promise.all([
        probeReadinessService(name, targets[name], { fetchImpl, timeoutMs, now }),
        readCloudspaceRestoreStatus({ env, readFile, timeoutMs })
      ]);
      const service = { ...probe, restore };
      if (probe.ok && restore.requested && !restore.ok) {
        service.ok = false;
        service.reason = restore.reason;
      }
      return [name, service];
    })
  );
  for (const [name, service] of entries) services[name] = service;

  const ok = Object.values(services).every((service) => service.enabled !== true || service.ok === true);
  return {
    ok,
    services,
    stamps: { ...buildHealthStamps(env), generatedAt: checkedAt }
  };
}

function buildMountedPath(req, keepBase = false) {
  const url = req.url || '/';
  if (!keepBase) return url;
  if (url === '/') return req.baseUrl || '/';
  if (url.startsWith('/?')) return `${req.baseUrl}${url.slice(1)}`;
  return `${req.baseUrl}${url}`;
}

function buildExactSearchPath(req) {
  const suffix = req.originalUrl.slice('/search'.length);
  return `/search${suffix}`;
}

function buildProxyUrl(baseUrl, pathAndQuery) {
  const relative = (pathAndQuery || '/').replace(/^\/+/, '');
  return new URL(relative, `${baseUrl}/`).toString();
}

function copyProxyRequestHeaders(req) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lowerKey = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lowerKey) || lowerKey === 'host' || lowerKey === 'content-length') {
      continue;
    }
    headers[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  headers['x-forwarded-host'] = req.headers.host || '';
  headers['x-forwarded-proto'] = req.protocol || 'http';
  return headers;
}

function copyProxyResponseHeaders(upstream, res) {
  upstream.headers.forEach((value, key) => {
    const lowerKey = key.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lowerKey) ||
      lowerKey === 'content-length' ||
      lowerKey === 'content-encoding'
    ) {
      return;
    }
    res.setHeader(key, value);
  });
}

async function proxyRequest(req, res, { baseUrl, pathAndQuery }) {
  const targetUrl = buildProxyUrl(baseUrl, pathAndQuery);
  const init = {
    method: req.method,
    headers: copyProxyRequestHeaders(req),
    redirect: 'manual'
  };

  if (!['GET', 'HEAD'].includes(req.method.toUpperCase())) {
    const contentType = String(req.headers['content-type'] ?? '');
    if (req.body !== undefined && contentType.includes('application/json')) {
      init.body = JSON.stringify(req.body);
      init.headers['content-type'] = contentType;
    } else {
      init.body = req;
      init.duplex = 'half';
    }
  }

  let upstream;
  try {
    upstream = await fetch(targetUrl, init);
  } catch (error) {
    res.status(502).json({
      error: {
        code: 'UPSTREAM_UNAVAILABLE',
        message: `上游服务暂时不可用: ${baseUrl}`,
        detail: error instanceof Error ? error.message : String(error)
      }
    });
    return;
  }

  res.status(upstream.status);
  copyProxyResponseHeaders(upstream, res);
  if (!upstream.body) {
    res.end();
    return;
  }
  Readable.fromWeb(upstream.body).pipe(res);
}

function registerGatewayProxy(app) {
  if (!mountEnabled('ENABLE_GATEWAY_PROXY')) return;

  const libresearchBaseUrl = normalizeBaseUrl(process.env.LIBRESEARCH_BASE_URL, 'http://127.0.0.1:8080');
  const search2apiBaseUrl = normalizeBaseUrl(process.env.SEARCH2API_BASE_URL, 'http://127.0.0.1:8000');

  app.use('/search2api', asyncHandler(async (req, res) => {
    await proxyRequest(req, res, {
      baseUrl: search2apiBaseUrl,
      pathAndQuery: buildMountedPath(req)
    });
  }));

  app.all('/search', asyncHandler(async (req, res) => {
    await proxyRequest(req, res, {
      baseUrl: libresearchBaseUrl,
      pathAndQuery: buildExactSearchPath(req)
    });
  }));

  app.use('/search/', asyncHandler(async (req, res) => {
    await proxyRequest(req, res, {
      baseUrl: libresearchBaseUrl,
      pathAndQuery: buildMountedPath(req)
    });
  }));

  app.use('/static', asyncHandler(async (req, res) => {
    await proxyRequest(req, res, {
      baseUrl: libresearchBaseUrl,
      pathAndQuery: buildMountedPath(req, true)
    });
  }));

  app.use(asyncHandler(async (req, res) => {
    await proxyRequest(req, res, {
      baseUrl: libresearchBaseUrl,
      pathAndQuery: req.originalUrl || '/'
    });
  }));
}

function sendAdminError(error, res) {
  if (error?.type === 'entity.parse.failed') {
    logEvent('warn', 'admin', 'Invalid admin JSON payload');
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: '请求 JSON 格式无效'
      }
    });
    return;
  }

  if (error instanceof z.ZodError) {
    logEvent('warn', 'admin', 'Invalid admin input', {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message
      }))
    });
    res.status(400).json({
      error: {
        code: 'INVALID_ADMIN_INPUT',
        message: '配置参数无效',
        issues: error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message
        }))
      }
    });
    return;
  }

  logEvent('error', 'admin', 'Admin internal error', {
    message: error instanceof Error ? error.message : String(error)
  });
  res.status(500).json({
    error: {
      code: 'ADMIN_INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error)
    }
  });
}

function createTimeoutSignal(timeoutMs = ADMIN_TEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timeout)
  };
}

function formatAdminTestError(error, fallbackMessage) {
  const aborted = error?.name === 'AbortError' || error?.cause?.name === 'AbortError';
  return {
    message: aborted ? '测试请求超时，请稍后重试或检查目标接口' : fallbackMessage,
    status: error?.status,
    body: error?.body
  };
}

function createSecret() {
  return randomBytes(32).toString('base64url');
}

function getSearch2ApiBaseUrl(endpoint) {
  if (!endpoint) return '';
  try {
    const url = new URL(endpoint);
    if (url.pathname.endsWith('/v1/chat/completions')) {
      url.pathname = url.pathname.slice(0, -'/v1/chat/completions'.length) || '/';
    }
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

async function fetchStatusWithTimeout(url, { timeoutMs = 8000, headers } = {}) {
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    const response = await fetch(url, {
      headers,
      signal: timeout.signal
    });
    await response.body?.cancel().catch(() => {});
    return {
      ok: response.ok,
      status: response.status,
      statusText: STATUS_CODES[response.status] || '',
      text: ''
    };
  } finally {
    timeout.clear();
  }
}

function resolveHfSpaceId(config) {
  return config.hfSpaceId || process.env.HF_SPACE_ID || process.env.SPACE_ID || '';
}

function resolveHfEndpoint(config) {
  return (config.hfEndpoint || process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/u, '');
}

function resolveHfWriteToken(inputToken = '') {
  return inputToken || process.env.HF_WRITE_TOKEN || '';
}

function createHfHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

function createHfConfigUrl(config, kind = 'secret') {
  const repoId = resolveHfSpaceId(config);
  if (!repoId) return '';
  const section = kind === 'variable' ? 'variables' : 'secrets';
  return `${resolveHfEndpoint(config)}/api/spaces/${repoId}/${section}`;
}

// Raw rows from either endpoint, whitelist NOT applied — collision detection needs to see
// keys this app does not manage too.
function normalizeHfRows(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const source = Array.isArray(payload)
    ? payload
    : Object.entries(payload).map(([key, value]) => ({
        key,
        ...(value && typeof value === 'object' ? value : {})
      }));
  return source
    .map((item) => ({
      key: item?.key || item?.name,
      description: item?.description || '',
      updatedAt: item?.updatedAt || item?.updated_at || item?.updatedAtTimestamp || null
    }))
    .filter((item) => item.key);
}

function normalizeHfSecretRows(payload) {
  return normalizeHfRows(payload).filter((item) => HF_SECRET_KEYS.includes(item.key));
}

// HF 只有集合端点：GET/POST/DELETE 都是 /api/spaces/{repo}/secrets|variables，
// 删除靠 body `{"key": name}`，没有 /secrets/{key} 这种子路径
// （见 huggingface_hub `delete_space_secret` / `delete_space_variable`）。
async function requestHfJson(config, { method = 'GET', token, body, kind = 'secret' } = {}) {
  const url = createHfConfigUrl(config, kind);
  if (!url) {
    const error = new Error('HF_SPACE_ID is not configured');
    error.status = 400;
    throw error;
  }
  if (!token) {
    const error = new Error('HF_WRITE_TOKEN is not configured');
    error.status = 400;
    throw error;
  }

  const response = await fetch(url, {
    method,
    headers: createHfHeaders(token),
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = { text };
  }
  if (!response.ok) {
    const error = new Error(`Hugging Face API responded ${response.status} ${response.statusText}`);
    error.status = response.status;
    error.body = text.slice(0, 600);
    throw error;
  }
  return payload;
}

// For strict entries (including API Model), skip writes on any type conflict or incomplete listing.
// Other entries keep the existing HF repair policy. Read once per call which
// keys live as secrets and as variables, then:
//   1. when a key exists on both sides the Space is already collided — keep the semantically
//      right side (HF_VARIABLE_KEYS → variable) and DELETE the twin, otherwise HF keeps
//      refusing to inject config (runtime.stage = CONFIG_ERROR);
//   2. otherwise follow the side the key already lives on, so a write never creates a collision;
//   3. POST to the matching endpoint, defaulting to HF_VARIABLE_KEYS for brand-new keys.
export async function writeHfEntries(config, { token, entries }) {
  const results = [];
  let known = null;
  const loadKnown = async () => {
    const state = { secret: new Set(), variable: new Set(), complete: true };
    for (const kind of ['secret', 'variable']) {
      try {
        const payload = await requestHfJson(config, { token, kind });
        const rows = normalizeHfRows(payload);
        if (!payload || typeof payload !== 'object' || typeof payload.text === 'string'
            || rows.length !== Object.keys(payload).length) state.complete = false;
        state[kind] = new Set(rows.map((row) => row.key));
      } catch (error) {
        state.complete = false;
        logEvent('warn', 'hf-secrets', 'HF config listing failed', {
          kind,
          error: String(error?.message || error)
        });
      }
    }
    return state;
  };

  for (const item of entries) {
    const strictKind = /^(?:API_MODEL(?:_|$)|APIMODEL$|GROK_)/u.test(item.key) || item.requireVariable === true;
    try {
      known = known ?? (await loadKnown());
      const preferred = HF_VARIABLE_KEYS.has(item.key) ? 'variable' : 'secret';
      const twin = preferred === 'variable' ? 'secret' : 'variable';
      // Never follow a mistyped variable with a secret, create a collision, or
      // let an MCP model switch delete a pre-existing secret.
      if (strictKind && (!known.complete || known[twin].has(item.key))) {
        results.push({ key: item.key, ok: false, error: { code: known.complete ? 'HF_TYPE_CONFLICT' : 'HF_LIST_FAILED' } });
        continue;
      }
      if (known[preferred].has(item.key) && known[twin].has(item.key)) {
        await requestHfJson(config, { method: 'DELETE', token, kind: twin, body: { key: item.key } });
        known[twin].delete(item.key);
        logEvent('warn', 'hf-secrets', 'Removed duplicate HF config entry (name collision)', {
          key: item.key,
          removedKind: twin
        });
      }
      const kind = known[preferred].has(item.key) ? preferred : known[twin].has(item.key) ? twin : preferred;
      await requestHfJson(config, {
        method: 'POST',
        token,
        kind,
        body: {
          key: item.key,
          value: item.value,
          description: item.description || HF_SECRET_OPTIONS.find((option) => option.key === item.key)?.label || ''
        }
      });
      known[kind].add(item.key);
      results.push({ key: item.key, ok: true, type: kind });
    } catch (error) {
      results.push({ key: item.key, ok: false,
        error: strictKind ? { message: describeProviderFailure(error) } : formatHfApiError(error) });
    }
  }
  return results;
}

function formatHfApiError(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    status: error?.status,
    body: error?.body
  };
}

function extractSearch2ApiSseText(raw) {
  let content = '';
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^data:\s*(.*)$/);
    if (!match) continue;
    const payloadStr = match[1];
    if (!payloadStr || payloadStr === '[DONE]') continue;
    try {
      const obj = JSON.parse(payloadStr);
      const delta = obj?.choices?.[0]?.delta?.content ?? obj?.choices?.[0]?.message?.content;
      if (typeof delta === 'string') {
        content += delta;
      } else if (Array.isArray(delta)) {
        content += delta.join('');
      }
    } catch {
      content += payloadStr + '\n';
    }
  }
  return content.trim();
}

function extractSearch2ApiJsonText(payload) {
  const choices = Array.isArray(payload?.choices) ? payload.choices : [];
  return choices[0]?.message?.content ?? payload?.content ?? '';
}

function buildErrorResponse({ query, error, params }) {
  const details = [
    `❌ 搜索失败: ${error instanceof Error ? error.message : String(error)}`,
    query ? `查询关键词: ${query}` : '查询关键词: （未提供，已使用随机词）'
  ];

  if (params) {
    details.push(`使用参数: ${JSON.stringify(params)}`);
  }

  if (error?.cause) {
    details.push(`错误原因: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`);
  }

  details.push('请稍后再试，或指定更明确的关键词。');

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: details.join('\n')
      }
    ]
  };
}

function isNotConfiguredErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /未配置|not configured|已关闭|disabled|missing key|missing token/iu.test(message);
}

function createSearchTool(server, config) {
  const searchToolShape = {
    ...searchOptionShape,
    query: z
      .string()
      .trim()
      .min(1, '搜索关键词不能为空')
      .describe('搜索关键词，缺省时自动生成随机 UUID')
      .optional()
  };
  const searchToolSchema = z.object(searchToolShape);

  server.registerTool(
    'libresearch_search',
    {
      title: 'LibreSearch 引擎',
      description: '调用 Hugging Face LibreSearch/SearXNG JSON 搜索 API 返回结构化结果',
      inputSchema: searchToolShape
    },
    async (input) => {
      const {
        query: rawQuery,
        page,
        language,
        time_range,
        safesearch,
        categories,
        category_general,
        extraParams
      } = (await searchToolSchema.parseAsync(input));
      const query = resolveQuery(rawQuery);

      const overrides = {
        ...(extraParams ?? {}),
        pageno: page?.toString(),
        language,
        time_range,
        safesearch,
        categories,
        category_general
      };
      await server.sendLoggingMessage({ level: 'info', data: `sousuo_search 开始: ${query}` });

      let payload;
      let params;
      try {
        ({ payload, params } = await executeSearch({
          endpoint: config.searchEndpoint,
          defaultParams: config.defaultParams,
          query,
          overrides
        }));
      } catch (error) {
        await server.sendLoggingMessage({ level: 'error', data: `sousuo_search 失败: ${error instanceof Error ? error.message : String(error)}` });
        return buildErrorResponse({ query, error, params: { ...config.defaultParams, ...overrides } });
      }

      const lines = buildSummaryLines({ query, params, payload });

      await server.sendLoggingMessage({
        level: 'info',
        data: `sousuo_search 成功: ${query}, 返回 ${Array.isArray(payload?.results) ? payload.results.length : 0} 条结果`
      });

      return {
        content: [
          {
            type: 'text',
            text: lines.join('\n')
          },
          {
            type: 'text',
            text: `\n\n原始 JSON:\n${JSON.stringify(payload, null, 2)}`
          }
        ]
      };
    }
  );
}

function createBatchSearchTool(server, config) {
  const batchSearchShape = {
    ...searchOptionShape,
    queries: z
      .array(
        z
          .string()
          .trim()
          .min(1, '搜索关键词不能为空')
      )
      .min(1, '至少需要一个搜索词'),
    maxQueries: z
      .number()
      .int()
      .min(1)
      .max(20)
      .describe('限制本次批量搜索的查询数量，默认全部执行')
      .optional()
  };
  const batchSearchSchema = z.object(batchSearchShape);

  server.registerTool(
    'libresearch_batch_search',
    {
      title: 'LibreSearch 批量查询',
      description: '对多个搜索词逐一调用聚合搜索 API，返回整理后的多路结果',
      inputSchema: batchSearchShape
    },
    async (input) => {
      const {
        queries,
        maxQueries,
        page,
        language,
        time_range,
        safesearch,
        categories,
        category_general,
        extraParams
      } = await batchSearchSchema.parseAsync(input);

      const limitedQueries = queries.slice(0, maxQueries ?? queries.length);
      const overrides = {
        ...(extraParams ?? {}),
        pageno: page?.toString(),
        language,
        time_range,
        safesearch,
        categories,
        category_general
      };

      const blocks = [];
      const rawOutputs = {};

      for (const [index, rawQuery] of limitedQueries.entries()) {
        const query = resolveQuery(rawQuery);
        await server.sendLoggingMessage({ level: 'info', data: `sousuo_batch_search(${index + 1}) 开始: ${query}` });

        try {
          const { payload, params } = await executeSearch({
            endpoint: config.searchEndpoint,
            defaultParams: config.defaultParams,
            query,
            overrides
          });

          const summaryLines = buildSummaryLines({ query, params, payload });
          const blockLines = [`## 查询 ${index + 1}: ${query}`];
          blockLines.push(...summaryLines.slice(1));
          blocks.push(blockLines.join('\n'));

          rawOutputs[query] = { params, payload };

          await server.sendLoggingMessage({
            level: 'info',
            data: `sousuo_batch_search(${index + 1}) 成功: ${query}`
          });
        } catch (error) {
          const rowParams = { ...config.defaultParams, ...overrides };
          const failureText = buildErrorResponse({ query, error, params: rowParams }).content[0].text;
          blocks.push(`## 查询 ${index + 1}: ${query}\n${failureText}`);
          rawOutputs[query] = { error: error instanceof Error ? error.message : String(error), params: rowParams };

          await server.sendLoggingMessage({
            level: 'error',
            data: `sousuo_batch_search(${index + 1}) 失败: ${error instanceof Error ? error.message : String(error)}`
          });
        }
      }

      const aggregatedText = blocks.join('\n\n---\n\n');

      return {
        content: [
          {
            type: 'text',
            text: aggregatedText
          },
          {
            type: 'text',
            text: `\n\n批量原始 JSON:\n${JSON.stringify(rawOutputs, null, 2)}`
          }
        ]
      };
    }
  );
}

function createTopLinksTool(server, config) {
  const topLinksShape = {
    ...searchOptionShape,
    query: z
      .string()
      .trim()
      .min(1, '搜索关键词不能为空')
      .describe('搜索关键词，缺省时自动生成随机 UUID')
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10)
      .describe('返回的结果数量，默认 5，最多 10 条')
      .optional()
  };
  const topLinksSchema = z.object(topLinksShape);

  server.registerTool(
    'libresearch_search_toplinks',
    {
      title: 'LibreSearch 前 N 条链接',
      description: '调用搜索 API，仅返回前 N 条站点标题+链接，可选摘要',
      inputSchema: topLinksShape
    },
    async (input) => {
      const {
        query: rawQuery,
        page,
        language,
        time_range,
        safesearch,
        categories,
        category_general,
        extraParams,
        limit
      } = await topLinksSchema.parseAsync(input);

      const query = resolveQuery(rawQuery);
      const overrides = {
        ...(extraParams ?? {}),
        pageno: page?.toString(),
        language,
        time_range,
        safesearch,
        categories,
        category_general
      };

      await server.sendLoggingMessage({ level: 'info', data: `sousuo_search_toplinks 开始: ${query}` });

      let payload;
      let params;
      try {
        ({ payload, params } = await executeSearch({
          endpoint: config.searchEndpoint,
          defaultParams: config.defaultParams,
          query,
          overrides
        }));
      } catch (error) {
        await server.sendLoggingMessage({
          level: 'error',
          data: `sousuo_search_toplinks 失败: ${error instanceof Error ? error.message : String(error)}`
        });
        return buildErrorResponse({ query, error, params: { ...config.defaultParams, ...overrides } });
      }

      const results = Array.isArray(payload?.results) ? payload.results : [];
      const maxItems = limit ?? 5;
      const selected = results.slice(0, maxItems);

      const lines = [`# 搜索词: ${query}`, `API 参数: ${JSON.stringify(params)}`];

      if (selected.length === 0) {
        lines.push('\n未找到站点结果。');
      } else {
        lines.push(`\n## 前 ${selected.length} 条站点结果`);
        selected.forEach((item, index) => {
          const title = item?.title || `结果 ${index + 1}`;
          const snippetSource = item?.content ?? item?.snippet ?? '';
          const snippet = typeof snippetSource === 'string' ? snippetSource.replace(/\s+/g, ' ').trim() : '';
          const url = item?.url || item?.href || item?.link || '(无链接)';

          lines.push(`- ${title}`);
          lines.push(`  链接: ${url}`);
          if (snippet) {
            lines.push(`  摘要: ${snippet}`);
          }
        });
      }

      await server.sendLoggingMessage({
        level: 'info',
        data: `sousuo_search_toplinks 成功: ${query}, 返回 ${selected.length} 条`
      });

      return {
        content: [
          {
            type: 'text',
            text: lines.join('\n')
          }
        ]
      };
    }
  );
}

function createAnswersTool(server, config) {
  const answersShape = {
    ...searchOptionShape,
    query: z
      .string()
      .trim()
      .min(1, '搜索关键词不能为空')
      .describe('搜索关键词，缺省时自动生成随机 UUID')
      .optional()
  };
  const answersSchema = z.object(answersShape);

  server.registerTool(
    'libresearch_search_answers',
    {
      title: 'LibreSearch 直接答案',
      description: '调用搜索 API，仅返回 answers 段（若存在），可选附首条站点链接作为兜底',
      inputSchema: answersShape
    },
    async (input) => {
      const {
        query: rawQuery,
        page,
        language,
        time_range,
        safesearch,
        categories,
        category_general,
        extraParams
      } = await answersSchema.parseAsync(input);

      const query = resolveQuery(rawQuery);
      const overrides = {
        ...(extraParams ?? {}),
        pageno: page?.toString(),
        language,
        time_range,
        safesearch,
        categories,
        category_general
      };

      await server.sendLoggingMessage({ level: 'info', data: `libresearch_search_answers 开始: ${query}` });

      let payload;
      let params;
      try {
        ({ payload, params } = await executeSearch({
          endpoint: config.searchEndpoint,
          defaultParams: config.defaultParams,
          query,
          overrides
        }));
      } catch (error) {
        await server.sendLoggingMessage({
          level: 'error',
          data: `libresearch_search_answers 失败: ${error instanceof Error ? error.message : String(error)}`
        });
        return buildErrorResponse({ query, error, params: { ...config.defaultParams, ...overrides } });
      }

      const answers = Array.isArray(payload?.answers) ? payload.answers : [];
      const results = Array.isArray(payload?.results) ? payload.results : [];

      const lines = [`# 搜索词: ${query}`, `API 参数: ${JSON.stringify(params)}`];

      if (answers.length > 0) {
        lines.push('\n## 直接答案');
        answers.forEach((item, index) => {
          const answerText = typeof item?.answer === 'string' ? item.answer : '';
          const url = item?.url;
          lines.push(`- (${index + 1}) ${answerText}`.trim());
          if (url) {
            lines.push(`  链接: ${url}`);
          }
        });
      } else {
        lines.push('\n无直接答案。');
        if (results.length > 0) {
          const first = results[0];
          const fallbackTitle = first?.title ?? '结果 1';
          const fallbackUrl = first?.url || first?.href || first?.link;
          const snippetSource = first?.content ?? first?.snippet ?? '';
          const snippet = typeof snippetSource === 'string' ? snippetSource.replace(/\s+/g, ' ').trim() : '';

          lines.push('\n## 兜底：首条站点');
          lines.push(`- ${fallbackTitle}`);
          if (fallbackUrl) {
            lines.push(`  链接: ${fallbackUrl}`);
          }
          if (snippet) {
            lines.push(`  摘要: ${snippet}`);
          }
        }
      }

      await server.sendLoggingMessage({
        level: 'info',
        data: `libresearch_search_answers 成功: ${query}, answers ${answers.length}`
      });

      return {
        content: [
          {
            type: 'text',
            text: lines.join('\n')
          }
        ]
      };
    }
  );
}

function createFetchHtmlTool(server) {
  const fetchShape = {
    url: z.string().url('请输入合法的 URL'),
    timeoutMs: z
      .number()
      .int()
      .min(500)
      .max(20000)
      .describe('可选超时时间，毫秒，默认 10000')
      .optional(),
    maxBytes: z
      .number()
      .int()
      .min(1000)
      .max(200000)
      .describe('可选内容截断长度，字节数，默认 10000')
      .optional(),
    userAgent: z
      .string()
      .describe('可选自定义 User-Agent，默认模拟 Chrome on macOS')
      .optional(),
    referer: z.string().url('可选 Referer，需为合法 URL').optional(),
    cookie: z.string().describe('可选 Cookie 头，按目标站需求传入').optional()
  };
  const fetchSchema = z.object(fetchShape);

  server.registerTool(
    'libresearch_fetch_html',
    {
      title: 'Fetch HTML',
      description: '直接抓取指定 URL 的 HTML/文本内容，带超时与内容截断保护',
      inputSchema: fetchShape
    },
    async (input) => {
      const { url, timeoutMs, maxBytes, userAgent, referer, cookie } = await fetchSchema.parseAsync(input);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs ?? 10000);
      const byteLimit = maxBytes ?? 10000;

      let response;
      try {
        response = await fetch(url, {
          signal: controller.signal,
          headers: {
            Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
            'User-Agent':
              userAgent ??
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
            ...(referer ? { Referer: referer } : {}),
            ...(cookie ? { Cookie: cookie } : {})
          }
        });
      } catch (error) {
        clearTimeout(timer);
        const causeMsg = error instanceof Error ? error.message : String(error);
        const err = new Error(`抓取失败: ${causeMsg}`);
        return buildErrorResponse({ query: url, error: err });
      }

      clearTimeout(timer);

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const err = new Error(`Fetch responded with ${response.status} ${response.statusText}`);
        err.body = text;
        return buildErrorResponse({ query: url, error: err });
      }

      let body = await response.text();
      const originalLength = body.length;
      if (body.length > byteLimit) {
        body = body.slice(0, byteLimit) + `\n\n[内容已截断，原始长度 ${originalLength} 字符]`;
      }

      const lines = [
        `# Fetch: ${url}`,
        `状态: ${response.status}`,
        `Content-Type: ${response.headers.get('content-type') ?? '(无)'}`,
        `长度: ${originalLength} 字符，返回上限 ${byteLimit} 字符`
      ];

      return {
        content: [
          {
            type: 'text',
            text: lines.join('\n') + '\n\n' + body
          }
        ]
      };
    }
  );
}

function createSearchShTool(server, config) {
  const searchShShape = {
    prompt: z
      .string()
      .trim()
      .min(1, '查询内容不能为空')
      .describe('要提交给 search.sh 代理的用户问题'),
    model: z.string().describe('可选模型，默认为 search-sh-ai').optional(),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(60000)
      .describe('超时时间，毫秒，默认 30000')
      .optional()
  };
  const searchShSchema = z.object(searchShShape);

  server.registerTool(
    'libresearch_search_sh',
    {
      title: 'Search.sh 代理 (via Search-2api)',
      description: '将提示发送到 Search-2api /v1/chat/completions，返回 OpenAI 风格答案',
      inputSchema: searchShShape
    },
    async (input) => {
      const { prompt, model, timeoutMs } = await searchShSchema.parseAsync(input);

      const endpoint = config.searchShChatEndpoint;
      if (!endpoint) {
        return buildErrorResponse({
          query: prompt,
          error: new Error('未配置 SEARCH_SH_CHAT_ENDPOINT，无法调用 search.sh 代理')
        });
      }

      const body = {
        model: model ?? 'search-sh-ai',
        messages: [{ role: 'user', content: prompt }],
        stream: true
      };

      const fetchOnce = async (useStream) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs ?? 30000);

        try {
          const response = await fetch(endpoint, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: config.searchShApiKey ? `Bearer ${config.searchShApiKey}` : undefined
            },
            body: JSON.stringify({ ...body, stream: useStream })
          });
          clearTimeout(timer);

          if (!response.ok) {
            const text = await response.text().catch(() => '');
            return {
              ok: false,
              error: new Error(`search.sh 代理响应 ${response.status} ${response.statusText}${text ? `: ${text}` : ''}`)
            };
          }

          // 流式解析：提取 data: 行的增量内容
          if (useStream) {
            const reader = response.body?.getReader();
            if (!reader) {
              return { ok: false, error: new Error('流式响应缺少可读流') };
            }
            let raw = '';
            const decoder = new TextDecoder();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              raw += decoder.decode(value, { stream: true });
            }
            raw += decoder.decode();

            const text = extractSearch2ApiSseText(raw);
            if (!text) {
              return { ok: false, error: new Error('流式响应未返回有效内容') };
            }
            return { ok: true, text };
          }

          // 非流式：JSON choices
          const payload = await response.json().catch(() => null);
          const first = extractSearch2ApiJsonText(payload) || JSON.stringify(payload);
          return { ok: true, text: first || '收到空响应' };
        } catch (error) {
          clearTimeout(timer);
          return {
            ok: false,
            error: new Error(`请求 search.sh 代理失败: ${error instanceof Error ? error.message : String(error)}`)
          };
        }
      };

      // 优先流式，失败或空内容时自动回退非流式
      let result = await fetchOnce(true);
      if (!result.ok) {
        await server.sendLoggingMessage({
          level: 'warn',
          data: `libresearch_search_sh 流式失败，回退非流: ${result.error?.message ?? result.error}`
        });
        result = await fetchOnce(false);
      }

      if (!result.ok) {
        return buildErrorResponse({ query: prompt, error: result.error });
      }

      return {
        content: [
          {
            type: 'text',
            text: `# search.sh 代理结果\n模型: ${body.model}\n\n${result.text}`
          }
        ]
      };
    }
  );
}

function createDualSearchTool(server, config) {
  const dualShape = {
    ...searchOptionShape,
    query: z
      .string()
      .trim()
      .min(1, '搜索关键词不能为空')
      .describe('搜索关键词，缺省时自动生成随机 UUID')
      .optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(10)
      .describe('每个源的结果数量，默认 3，最多 10 条')
      .optional(),
    timeoutMs: z
      .number()
      .int()
      .min(2000)
      .max(20000)
      .describe('每路请求超时毫秒数，默认 8000')
      .optional()
  };
  const dualSchema = z.object(dualShape);

  server.registerTool(
    'libresearch_search_dual',
    {
      title: '双源搜索 (LibreSearch + search.sh)',
      description: '并行调用 Hugging Face LibreSearch 和 search.sh(通过 Search-2api)，标注来源并返回前 N 条结果',
      inputSchema: dualShape
    },
    async (input) => {
      const { query: rawQuery, limit, timeoutMs, ...rest } = await dualSchema.parseAsync(input);
      const query = resolveQuery(rawQuery);
      const maxItems = limit ?? 3;
      const perTimeout = timeoutMs ?? 8000;

      const overrides = {
        ...(rest.extraParams ?? {}),
        pageno: rest.page?.toString(),
        language: rest.language,
        time_range: rest.time_range,
        safesearch: rest.safesearch,
        categories: rest.categories,
        category_general: rest.category_general
      };

      const fetchWithTimeout = async (fn) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), perTimeout);
        try {
          return await fn(controller);
        } finally {
          clearTimeout(timer);
        }
      };

      const tasks = {
        LibreSearch: fetchWithTimeout(async (controller) => {
          const { payload, params } = await executeSearch({
            endpoint: config.searchEndpoint,
            defaultParams: config.defaultParams,
            query,
            overrides,
            signal: controller.signal
          });
          return { payload, params };
        }),
        'search.sh': fetchWithTimeout(async (controller) => {
          if (!config.searchShChatEndpoint) {
            throw new Error('未配置 search.sh 代理 endpoint');
          }
          const body = {
            model: 'search-sh-ai',
            messages: [{ role: 'user', content: query }],
            stream: false
          };
          const res = await fetch(config.searchShChatEndpoint, {
            method: 'POST',
            signal: controller.signal,
            headers: {
              'Content-Type': 'application/json',
              Authorization: config.searchShApiKey ? `Bearer ${config.searchShApiKey}` : undefined
            },
            body: JSON.stringify(body)
          });
          if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(`search.sh 响应 ${res.status} ${res.statusText}${txt ? `: ${txt}` : ''}`);
          }
          const payload = await res.json().catch(() => ({}));
          return { payload, params: { model: body.model } };
        })
      };

      const results = {};
      for (const [source, promise] of Object.entries(tasks)) {
        try {
          results[source] = { ok: true, ...(await promise) };
        } catch (error) {
          results[source] = { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      }

      const lines = [`# 双源搜索: ${query}`];

      const renderLibreSearch = () => {
        const row = results.LibreSearch;
        if (!row?.ok) {
          lines.push('\n## LibreSearch');
          lines.push(`- 失败: ${row?.error ?? '未知错误'}`);
          return;
        }
        const payload = row.payload;
        const params = row.params;
        const items = Array.isArray(payload?.results) ? payload.results.slice(0, maxItems) : [];
        lines.push('\n## LibreSearch');
        lines.push(`API 参数: ${JSON.stringify(params)}`);
        if (items.length === 0) {
          lines.push('- 未找到结果');
        } else {
          items.forEach((item, index) => {
            const title = item?.title || `结果 ${index + 1}`;
            const url = item?.url || item?.href || item?.link || '(无链接)';
            const snippetSource = item?.content ?? item?.snippet ?? '';
            const snippet = typeof snippetSource === 'string' ? snippetSource.replace(/\s+/g, ' ').trim() : '';
            lines.push(`- ${title}`);
            lines.push(`  链接: ${url}`);
            if (snippet) {
              lines.push(`  摘要: ${snippet}`);
            }
          });
        }
        const answers = Array.isArray(payload?.answers) ? payload.answers : [];
        if (answers.length > 0) {
          lines.push('  直答:');
          answers.forEach((a, i) => {
            const text = typeof a?.answer === 'string' ? a.answer : '';
            lines.push(`  - (${i + 1}) ${text}`);
            if (a?.url) lines.push(`    链接: ${a.url}`);
          });
        }
      };

      const renderSearchSh = () => {
        const row = results['search.sh'];
        lines.push('\n## search.sh (via Search-2api)');
        if (!row?.ok) {
          lines.push(`- 失败: ${row?.error ?? '未知错误'}`);
          return;
        }
        const payload = row.payload;
        const choices = Array.isArray(payload?.choices) ? payload.choices : [];
        const content = choices[0]?.message?.content ?? payload?.content;
        if (typeof content === 'string' && content.trim()) {
          lines.push(`- 回答: ${content.trim()}`);
        } else {
          lines.push('- 无内容或解析失败');
          lines.push(`  原始: ${JSON.stringify(payload)}`);
        }
      };

      renderLibreSearch();
      renderSearchSh();

      return {
        content: [
          {
            type: 'text',
            text: lines.join('\n')
          }
        ]
      };
    }
  );
}

function getLibreResultItems(payload, limit = 5) {
  return Array.isArray(payload?.results)
    ? payload.results.slice(0, limit).map((item, index) => ({
        title: item?.title || `结果 ${index + 1}`,
        url: item?.url || item?.href || item?.link || '',
        description: typeof (item?.content ?? item?.snippet) === 'string'
          ? (item.content ?? item.snippet).replace(/\s+/g, ' ').trim()
          : ''
      }))
    : [];
}

function formatLibreEvidence({ query, payload, params, limit = 5 }) {
  const lines = [`## LibreSearch`, `查询: ${query}`, `参数: ${JSON.stringify(params)}`];
  const answers = Array.isArray(payload?.answers) ? payload.answers : [];
  if (answers.length > 0) {
    lines.push('直接答案:');
    answers.slice(0, limit).forEach((item, index) => {
      const text = typeof item?.answer === 'string' ? item.answer : '';
      lines.push(`- (${index + 1}) ${text}`);
      if (item?.url) lines.push(`  链接: ${item.url}`);
    });
  }
  const items = getLibreResultItems(payload, limit);
  if (items.length > 0) {
    lines.push('站点结果:');
    items.forEach((item, index) => {
      lines.push(`- (${index + 1}) ${item.title}`);
      if (item.url) lines.push(`  链接: ${item.url}`);
      if (item.description) lines.push(`  摘要: ${item.description}`);
    });
  }
  if (answers.length === 0 && items.length === 0) {
    lines.push('未找到可用结果。');
  }
  return lines.join('\n');
}

async function callSearch2Api(config, { prompt, model = 'search-sh-ai', timeoutMs = 45_000, stream = true }) {
  if (!config.searchShChatEndpoint) {
    throw new Error('未配置 SEARCH_SH_CHAT_ENDPOINT，无法调用 Search-2api');
  }

  const fetchOnce = async (useStream) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(config.searchShChatEndpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(config.searchShApiKey ? { Authorization: `Bearer ${config.searchShApiKey}` } : {})
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          stream: useStream
        })
      });

      const text = await response.text();
      if (!response.ok) {
        throw new Error(`Search-2api 响应 ${response.status} ${response.statusText}${text ? `: ${text.slice(0, 1200)}` : ''}`);
      }

      if (useStream) {
        const content = extractSearch2ApiSseText(text);
        if (!content) throw new Error('Search-2api 流式响应未返回有效内容');
        return { model, mode: 'stream', content, raw: text.slice(0, 4000) };
      }

      const payload = text ? JSON.parse(text) : {};
      const content = extractSearch2ApiJsonText(payload);
      if (!content) throw new Error('Search-2api 非流式响应未返回有效内容');
      return { model, mode: 'non-stream', content, payload };
    } finally {
      clearTimeout(timer);
    }
  };

  if (!stream) return fetchOnce(false);
  try {
    return await fetchOnce(true);
  } catch (streamError) {
    const fallback = await fetchOnce(false);
    return { ...fallback, fallback: streamError instanceof Error ? streamError.message : String(streamError) };
  }
}

function createPrecisionTools(server, config, sourceCache, { includeSearch = true, includeFusion = true, monitoring = null } = {}) {
  if (includeSearch) {
    const libreSearchShape = {
      ...searchOptionShape,
      query: z.string().trim().min(1, '搜索关键词不能为空').describe('搜索关键词，缺省时自动生成随机 UUID').optional(),
      limit: z.number().int().min(1).max(10).describe('返回结果数量，默认 5').optional()
    };
    const libreSearchSchema = z.object(libreSearchShape);
    server.registerTool(
      'libre_search',
      {
        title: 'LibreSearch 精简搜索',
        description: '推荐工具：调用 LibreSearch/SearXNG JSON API，返回结构化搜索摘要和前 N 条结果',
        inputSchema: libreSearchShape
      },
      async (input) => {
        const { query: rawQuery, limit, page, language, time_range, safesearch, categories, category_general, extraParams } =
          await libreSearchSchema.parseAsync(input);
        const query = resolveQuery(rawQuery);
        const overrides = {
          ...(extraParams ?? {}),
          pageno: page?.toString(),
          language,
          time_range,
          safesearch,
          categories,
          category_general
        };
        try {
          const { payload, params } = await executeSearch({
            endpoint: config.searchEndpoint,
            defaultParams: config.defaultParams,
            query,
            overrides
          });
          return {
            content: [{ type: 'text', text: formatLibreEvidence({ query, payload, params, limit: limit ?? 5 }) }]
          };
        } catch (error) {
          return buildErrorResponse({ query, error, params: { ...config.defaultParams, ...overrides } });
        }
      }
    );

    const search2ApiShape = {
      prompt: z.string().trim().min(1, '查询内容不能为空').describe('提交给 Search-2api/search.sh 的问题'),
      model: z.string().trim().describe('模型，默认 search-sh-ai').optional(),
      timeoutMs: z.number().int().min(5000).max(120000).describe('超时时间，毫秒，默认 45000').optional()
    };
    const search2ApiSchema = z.object(search2ApiShape);
    server.registerTool(
      'search2api_chat',
      {
        title: 'Search-2api 答案搜索',
        description: '推荐工具：调用内置或外置 Search-2api，将 search.sh 答案转为 OpenAI-compatible 内容',
        inputSchema: search2ApiShape
      },
      async (input) => {
        const parsed = await search2ApiSchema.parseAsync(input);
        try {
          const result = await callSearch2Api(config, {
            prompt: parsed.prompt,
            model: parsed.model || 'search-sh-ai',
            timeoutMs: parsed.timeoutMs ?? 45_000
          });
          return {
            content: [
              {
                type: 'text',
                text: `# Search-2api\n模型: ${result.model}\n模式: ${result.mode}${result.fallback ? `\n回退原因: ${result.fallback}` : ''}\n\n${result.content}`
              }
            ]
          };
        } catch (error) {
          return buildErrorResponse({ query: parsed.prompt, error });
        }
      }
    );
  }

  if (includeFusion) {
    const mapShape = {
      url: z.string().trim().url().describe('起始 URL'),
      instructions: z.string().trim().describe('自然语言过滤指令').optional(),
      maxDepth: z.number().int().min(1).max(5).describe('最大深度').optional(),
      maxBreadth: z.number().int().min(1).max(500).describe('每页最大跟踪链接数').optional(),
      limit: z.number().int().min(1).max(500).describe('总链接上限').optional(),
      timeout: z.number().int().min(10).max(150).describe('超时秒数').optional()
    };
    const mapSchema = z.object(mapShape);
    server.registerTool(
      'web_map',
      {
        title: 'Web Map (Tavily)',
        description: '推荐工具：通过 Tavily Map 探测站点结构和链接',
        inputSchema: mapShape
      },
      async (input) => {
        const parsed = await mapSchema.parseAsync(input);
        try {
          const result = await executeSmartMap({ config, ...parsed });
          monitoring?.record('tavily', {
            ok: true,
            message: 'web_map 调用成功',
            source: 'mcp-tool'
          });
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (error) {
          monitoring?.record('tavily', {
            status: isNotConfiguredErrorMessage(error) ? 'paused' : 'down',
            error,
            source: 'mcp-tool'
          });
          return buildErrorResponse({ query: parsed.url, error });
        }
      }
    );

    const smartFetchShape = {
      url: z.string().trim().min(1).describe('网页 URL，可省略 https:// 但需要像 example.com/path 这样的域名'),
      question: z.string().trim().describe('可选：针对网页内容要回答的问题').optional(),
      summarize: z.boolean().describe('是否让 API Model 基于抓取内容总结，默认 false').optional(),
      timeoutMs: z.number().int().min(5000).max(240000).describe('每个 provider 请求超时毫秒数').optional()
    };
    const smartFetchSchema = z.object(smartFetchShape);
    server.registerTool(
      'smart_fetch',
      {
        title: 'Smart Fetch',
        description: 'Fusion Orchestrator 网页证据管线：Tavily Extract -> Firecrawl Scrape -> HTML fetch，归一化正文证据并可让 API Model 总结',
        inputSchema: smartFetchShape
      },
      async (input, extra) => {
        const parsed = await smartFetchSchema.parseAsync(input);
        // MCP progress：有 progressToken 才真实发送，否则是零成本 noop；caller signal 向下传递。
        const progress = createMcpProgressReporter(extra, 'smart_fetch');
        const result = await executeSmartFetch({
          config,
          url: parsed.url,
          question: parsed.question || '',
          summarize: Boolean(parsed.summarize),
          timeoutMs: parsed.timeoutMs,
          signal: extra?.signal,
          progress,
          monitor: monitoring
        });
        return {
          content: [
            {
              type: 'text',
              text: formatSmartFetchResult(result)
            },
            {
              type: 'text',
              text: `\n\n原始状态 JSON:\n${JSON.stringify({
                ok: result.ok,
                mode: result.mode,
                provider: result.provider,
                providers: result.providers,
                attempts: result.attempts
              }, null, 2)}`
            }
          ]
        };
      }
    );

    const smartResearchShape = {
      input: z.string().trim().min(1).describe('关键词、自然语言问题或 URL'),
      question: z.string().trim().describe('当 input 是 URL 时，可填写针对该网页的问题').optional(),
      strategy: z.enum(SMART_STRATEGY_IDS).describe('搜索档位预设，缺省时保持现状默认（等价 fast）；fast=轻量多源、deep=多源+抓正文、url_fetch=偏向 URL 提取、news_time=偏新闻近一周、it_docs=偏技术文档。显式 limit/deep/summarize 优先于档位').optional(),
      limit: z.number().int().min(1).max(20).describe('每个搜索源最多采用的结果数量，默认 5；调大可拿到更广信源（类似 extra_sources），20 接近上限。显式给出时覆盖档位预设').optional(),
      deep: z.boolean().describe('是否抓取前 2 个候选网页正文，默认 false 以节省额度。显式给出时覆盖档位预设').optional(),
      // SmartSearch v2 契约 §4：兼容布尔的同时接受 'true'/'false'/'auto' 字符串（auto=按问题
      // 与证据量自动决定是否汇总）。扁平 union 不用嵌套 schema，老客户端传 boolean 不受影响。
      summarize: z.union([z.boolean(), z.enum(['true', 'false', 'auto'])]).describe('是否交给 API Model 汇总，默认 true；可传布尔或 "true"/"false"/"auto"（auto=自动判断）。API Model 失败时仍返回证据。显式给出时覆盖档位预设').optional(),
      timeoutMs: z.number().int().min(5000).max(240000).describe('请求超时毫秒数').optional()
    };
    const smartResearchSchema = z.object(smartResearchShape);
    server.registerTool(
      'smart_research',
      {
        title: 'Smart Research',
        description: 'Fusion Orchestrator 研究入口：自动识别 URL/问题，多源检索、证据归一、去重排序、交叉验证，再由 API Model 合成答案',
        inputSchema: smartResearchShape
      },
      async (input, extra) => {
        const parsed = await smartResearchSchema.parseAsync(input);
        const progress = createMcpProgressReporter(extra, 'smart_research');
        const result = await executeSmartResearch({
          config,
          input: parsed.input,
          question: parsed.question || '',
          // 透传原始（可能为 undefined）值，由 executeSmartResearch 结合 strategy 做缺省合并；
          // 未指定 strategy 时缺省等价于现状（limit=5, deep=false, summarize=true）。
          limit: parsed.limit,
          deep: parsed.deep,
          summarize: parsed.summarize,
          strategy: parsed.strategy,
          timeoutMs: parsed.timeoutMs,
          signal: extra?.signal,
          progress,
          monitor: monitoring
        });
        const sessionId = newSessionId();
        sourceCache.set(sessionId, Array.isArray(result.sources) ? result.sources : []);
        return {
          content: [
            {
              type: 'text',
              text: [
                `session_id: ${sessionId}`,
                formatSmartResearchResult(result)
              ].join('\n')
            },
            {
              type: 'text',
              text: `\n\n原始状态 JSON:\n${JSON.stringify({
                ok: result.ok,
                mode: result.mode,
                providers: result.providers,
                attempts: result.attempts,
                fetched: result.fetched || []
              }, null, 2)}`
            }
          ]
        };
      }
    );

    const statusShape = {
      includeKeys: z.boolean().describe('是否包含脱敏 Key 状态，默认 true').optional()
    };
    const statusSchema = z.object(statusShape);
    server.registerTool(
      'fusion_status',
      {
        title: 'FusionSearch Status',
        description: '返回 LibreSearch、Search-2api、API Model、Tavily、Firecrawl 的最近健康状态和脱敏 Key 状态',
        inputSchema: statusShape
      },
      async (input) => {
        const parsed = await statusSchema.parseAsync(input ?? {});
        const snapshot = buildMonitoringSnapshot(config, monitoring);
        if (parsed.includeKeys === false) {
          delete snapshot.keyStatus;
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(snapshot, null, 2)
            }
          ]
        };
      }
    );
  }
}

function createFusionSearchTools(server, config, sourceCache, persistConfig, canSyncHf) {
  const configShape = {
    testConnection: z.boolean().describe('是否测试 API Model /models 连接').optional()
  };
  const configSchema = z.object(configShape);
  server.registerTool(
    'fusion_config',
    {
      title: 'FusionSearch 配置诊断',
      description: '返回 API Model/Tavily/Firecrawl 配置状态，API Key 自动脱敏',
      inputSchema: configShape
    },
    async (input) => {
      const { testConnection } = await configSchema.parseAsync(input ?? {});
      const info = await buildFusionConfigInfo({ config, testConnection: Boolean(testConnection) });
      return { content: [{ type: 'text', text: JSON.stringify(info, null, 2) }] };
    }
  );

  const switchModelShape = {
    model: z.string().trim().min(1).describe('新的默认 API Model 模型 ID'),
    syncHf: z.boolean().optional().describe('显式同步到 HF Variable API_MODEL（需启用 MCP 鉴权）')
  };
  const switchModelSchema = z.object(switchModelShape);
  server.registerTool(
    'fusion_switch_model',
    {
      title: 'FusionSearch 模型切换',
      description: '切换默认 API Model 模型并持久化到 runtime 配置',
      inputSchema: switchModelShape
    },
    async (input, extra) => {
      const { model, syncHf } = await switchModelSchema.parseAsync(input);
      const previous = config.apiModel;
      config.apiModel = model;
      await persistConfig();
      defaultProviderHealth.clearCooldown('apimodel');
      let hfSync;
      if (syncHf) {
        const token = resolveHfWriteToken();
        // requireMcp permits anonymous calls when no MCP token is configured.
        // Such a call must never exercise the server's HF write credential.
        if (!canSyncHf(extra?.requestInfo?.headers)) hfSync = { ok: false, error: { code: 'MCP_AUTH_REQUIRED' } };
        else if (!resolveHfSpaceId(config)) hfSync = { ok: false, error: { code: 'HF_SPACE_ID_MISSING' } };
        else if (!token) hfSync = { ok: false, error: { code: 'HF_WRITE_TOKEN_MISSING' } };
        else [hfSync] = await writeHfEntries(config, { token, entries: [{ key: 'API_MODEL', value: model, requireVariable: true }] });
      }
      const modelEnv = API_MODEL_ENV_NAMES.apiModel.find((name) => process.env[name]?.trim());
      const overridden = !hfSync?.ok && modelEnv && process.env[modelEnv].trim() !== model;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                previous_model: previous,
                current_model: model,
                message: `模型已从 ${previous} 切换到 ${model}`,
                hf_sync: hfSync,
                warning: overridden ? `当前进程存在环境变量 ${modelEnv}，重启后会被覆盖，建议同步 HF Variable API_MODEL` : undefined
              },
              null,
              2
            )
          }
        ]
      };
    }
  );
}

function registerResources(server, config) {
  server.registerResource(
    'search-endpoint',
    'search://config/endpoint',
    {
      title: 'Search Endpoint 配置',
      description: '当前使用的搜索 API 终端',
      mimeType: 'application/json'
    },
    async () => ({
      contents: [
        {
          uri: 'search://config/endpoint',
          text: JSON.stringify(
            {
              endpoint: config.searchEndpoint,
              defaultParams: config.defaultParams
            },
            null,
            2
          )
        }
      ]
    })
  );
}

// 统一渠道视图（SmartSearch v2 契约 §4）：把 8 个渠道的画像、实时状态、冷却状态、
// 当前配置地址/模型与**脱敏后**的密钥行合并成一份，让新版 Admin UI 一张卡片直管单个渠道。
// 红线：secrets 只输出 buildKeyStatus 的 masked 形式或长度摘要，绝不回显明文；
// configValues 只含非机密的 URL/模型/开关（与 /api/admin/config 既有暴露面一致，不扩大）。
function buildProvidersAdminPayload(config, monitoring) {
  const snapshot = buildMonitoringSnapshot(config, monitoring);
  const keyRowsById = new Map((snapshot.keyStatus || []).map((row) => [row.id, row]));
  const fusion = getFusionPublicConfig(config);
  const serper = getSerperPublicConfig(config);
  const exa = getExaPublicConfig(config);

  const pickKeyRows = (ids) => ids
    .map((keyId) => keyRowsById.get(keyId))
    .filter(Boolean)
    .map((row) => ({
      id: row.id,
      label: row.label,
      configured: row.configured,
      masked: row.masked,
      source: row.source
    }));

  // Perplexity 的凭据不进 buildKeyStatus（cookie 池在 env-only 的 PERPLEXITY_TOKEN_CONFIG），
  // 这里手工造两行脱敏状态：cookie 只报长度，访问 Key 走统一 maskSecret。
  const perplexitySecretRows = () => {
    const tokenConfig = process.env.PERPLEXITY_TOKEN_CONFIG || '';
    const poolKey = config.perplexityApiKey || '';
    return [
      {
        id: 'perplexityTokenConfig',
        label: 'Perplexity 账号 Cookie 池',
        configured: Boolean(tokenConfig),
        masked: tokenConfig ? `cookies=****; len ${tokenConfig.length}` : '',
        source: tokenConfig ? 'PERPLEXITY_TOKEN_CONFIG' : 'missing'
      },
      {
        id: 'perplexityApiKey',
        label: 'Perplexity 池访问 Key',
        configured: Boolean(poolKey),
        masked: poolKey ? maskSecret(poolKey) : '',
        source: poolKey ? (process.env.PERPLEXITY_API_KEY ? 'PERPLEXITY_API_KEY' : 'runtime') : 'missing'
      }
    ];
  };

  const configValuesFor = (id) => {
    if (id === 'libresearch') {
      return { url: config.searchEndpoint || '', model: '' };
    }
    if (id === 'search2api') {
      return {
        url: config.searchShChatEndpoint || '',
        model: '',
        extra: {
          baseUrl: getSearch2ApiBaseUrl(config.searchShChatEndpoint),
          projectUrl: config.searchShProjectUrl || ''
        }
      };
    }
    if (id === 'apimodel') {
      return { url: fusion.apiModelUrl || '', model: fusion.apiModel || '' };
    }
    if (id === 'tavily') {
      return {
        url: fusion.tavilyApiUrl || '',
        model: '',
        extra: {
          enabled: fusion.tavilyEnabled,
          provider: fusion.tavilyProvider,
          mcpUrl: fusion.tavilyMcpUrl || ''
        }
      };
    }
    if (id === 'firecrawl') {
      return { url: fusion.firecrawlApiUrl || '', model: '' };
    }
    if (id === 'perplexity') {
      let url = '';
      try {
        const endpoint = new URL(config.perplexityApiUrl);
        if (endpoint.protocol === 'https:' || endpoint.protocol === 'http:') url = endpoint.origin;
      } catch {
        // Missing or invalid endpoint: keep the compatibility field empty.
      }
      return { url, model: config.perplexityModel || '' };
    }
    if (id === 'serper') {
      return { url: serper.serperApiUrl || '', model: '', extra: { enabled: serper.serperEnabled } };
    }
    if (id === 'exa') {
      return { url: exa.exaApiUrl || '', model: '', extra: { enabled: exa.exaEnabled } };
    }
    return { url: '', model: '' };
  };

  const secretsFor = (id) => {
    if (id === 'perplexity') return perplexitySecretRows();
    const profile = getProviderProfile(id);
    return pickKeyRows(profile?.fields?.secretKeys || []);
  };

  const providers = snapshot.services.map((service) => ({
    id: service.id,
    name: service.name,
    profile: getProviderProfile(service.id),
    configured: service.configured,
    status: service.status,
    statusLabel: service.statusLabel,
    message: service.message,
    responseTimeMs: service.responseTimeMs,
    checkedAt: service.checkedAt,
    source: service.source,
    uptime24h: service.uptime24h,
    inCooldown: service.inCooldown,
    cooldown: service.cooldown,
    errorType: service.errorType,
    configValues: configValuesFor(service.id),
    secrets: secretsFor(service.id)
  }));

  return {
    ok: true,
    count: providers.length,
    ids: getAllProviderProfiles().map((profile) => profile.id),
    providers
  };
}

export function createApp(userConfig = {}) {
  configureLogger({ logDir: userConfig.logDir });
  const {
    defaultParams: userDefaultParams,
    runtimeConfigPath,
    saveRuntimeConfig,
    ...restUserConfig
  } = normalizeApiModelConfig(userConfig);

  const sanitizedConfig = Object.fromEntries(
    Object.entries(restUserConfig).filter(([, value]) => value !== undefined)
  );

  const config = {
    ...DEFAULT_CONFIG,
    ...sanitizedConfig,
    apiModelWebSearch: normalizeApiModelWebSearch(sanitizedConfig.apiModelWebSearch),
    defaultParams: {
      ...DEFAULT_CONFIG.defaultParams,
      ...(userDefaultParams ?? {})
    }
  };

  // ---- P0-7 startup fail-closed checks (before any timer / listener exists) ----
  // Explicitly enabling a gate without its secret must abort startup instead of
  // silently serving anonymous traffic. Messages list variable NAMES only.
  // Resolve undefined platform fields from the environment the same way server.js
  // does, so direct createApp() callers cannot bypass the fail-closed check.
  if (config.adminAuthEnabled === undefined) config.adminAuthEnabled = envEnabled('ADMIN_AUTH_ENABLED');
  if (config.adminToken === undefined) config.adminToken = String(process.env.ADMIN_TOKEN ?? '');
  const adminAuthState = resolveAdminAuthConfiguration({
    adminAuthEnabled: config.adminAuthEnabled,
    adminToken: config.adminToken
  });
  const siteGatePassword = String(config.siteGatePassword ?? process.env.SITE_GATE_PASSWORD ?? '');
  const siteGateExplicitlyEnabled = Boolean(config.siteGateEnabled) || envEnabled('SITE_GATE_ENABLED');
  if (siteGateExplicitlyEnabled && !siteGatePassword) {
    const error = new Error(
      'Refusing to start: SITE_GATE_ENABLED is on but SITE_GATE_PASSWORD is empty. ' +
        'Set SITE_GATE_PASSWORD or turn SITE_GATE_ENABLED off. Variables: SITE_GATE_ENABLED, SITE_GATE_PASSWORD.'
    );
    error.name = 'SiteGateConfigurationError';
    error.code = 'SITE_GATE_MISCONFIGURED';
    error.variables = ['SITE_GATE_ENABLED', 'SITE_GATE_PASSWORD'];
    error.missing = ['SITE_GATE_PASSWORD'];
    throw error;
  }
  if (!adminAuthState.enabled) {
    logEvent('warn', 'security', 'Admin auth is disabled: set ADMIN_AUTH_ENABLED=true and ADMIN_TOKEN to protect /admin and /api/admin/*', {
      variables: ['ADMIN_AUTH_ENABLED', 'ADMIN_TOKEN']
    });
  }
  if (!siteGatePassword) {
    // Explicitly declared as off: this must never be read as "protected".
    logEvent('warn', 'security', 'Site cover gate is disabled (SITE_GATE_PASSWORD not set)', {
      gateState: 'disabled',
      variables: ['SITE_GATE_PASSWORD', 'SITE_GATE_ENABLED']
    });
  }
  const sourceCache = new SourceCache();
  const monitoring = createMonitoringState();

  // Auto-probe all sources every 30 minutes so the history ring fills without manual intervention.
  // force:true bypasses the 10-min manual cooldown; unref so the timer does not block process exit.
  // Gated by FUSIONSEARCH_AUTO_PROBE_ENABLED (default on): set to 'false' to disable the periodic
  // outbound probing — reduces machine-room outbound traffic that can look scanner-like / trip HF flags.
  const _autoProbeEnabled = String(process.env.FUSIONSEARCH_AUTO_PROBE_ENABLED ?? '').toLowerCase() !== 'false';
  const _autoProbeTimer = _autoProbeEnabled
    ? setInterval(() => {
        runMonitoringProbe({ config, monitor: monitoring, force: true, deep: false })
          .then(() => {
            if (supabaseEnabled()) {
              backupMonitorHistory(monitoring.exportHistory()).catch((err) =>
                logEvent('warn', 'supabase', 'Monitor history backup failed', { error: String(err?.message || err) })
              );
            }
          })
          .catch((err) => logEvent('warn', 'monitoring', 'Scheduled auto-probe failed', { error: String(err?.message || err) }));
      }, 30 * 60 * 1000)
    : null;
  _autoProbeTimer?.unref?.();
  if (!_autoProbeEnabled) logEvent('info', 'monitoring', 'Auto-probe disabled via FUSIONSEARCH_AUTO_PROBE_ENABLED=false');

  const publicConfig = () => ({
    serverName: config.serverName,
    serverVersion: config.serverVersion,
    searchEndpoint: config.searchEndpoint,
    searchShChatEndpoint: config.searchShChatEndpoint,
    searchShProjectUrl: config.searchShProjectUrl,
    searchShBaseUrl: getSearch2ApiBaseUrl(config.searchShChatEndpoint),
    hasSearchShApiKey: Boolean(config.searchShApiKey),
    fusion: getFusionPublicConfig(config),
    keyStatus: buildKeyStatus(config),
    defaultParams: config.defaultParams,
    perplexityModel: config.perplexityModel,
    perplexityConfigured: Boolean(config.perplexityApiUrl),
    perplexityCookieConfigured: Boolean(process.env.PERPLEXITY_TOKEN_CONFIG),
    serper: getSerperPublicConfig(config),
    exa: getExaPublicConfig(config),
    runtimeConfigPath: runtimeConfigPath ?? null,
    envOverrides: {
      searchEndpoint: Boolean(process.env.SEARCH_ENDPOINT),
      searchShChatEndpoint: Boolean(process.env.SEARCH_SH_CHAT_ENDPOINT),
      searchShApiKey: Boolean(process.env.SEARCH_SH_API_KEY),
      adminToken: Boolean(process.env.ADMIN_TOKEN),
      sessionSecret: Boolean(process.env.SESSION_SECRET),
      mcpAuthToken: Boolean(process.env.MCP_AUTH_TOKEN),
      ...Object.fromEntries(Object.entries(API_MODEL_ENV_NAMES).map(([field, names]) =>
        [field, names.some((name) => Boolean(process.env[name]?.trim()))])),
      tavilyProvider: Boolean(process.env.TAVILY_PROVIDER || process.env.TAVILY_MODE),
      tavilyApiKey: Boolean(process.env.TAVILY_API_KEY),
      tavilyMcpUrl: Boolean(process.env.TAVILY_MCP_URL),
      tavilyMcpToken: Boolean(process.env.TAVILY_MCP_TOKEN || process.env.TAVILY_HIKARI_TOKEN),
      firecrawlApiKey: Boolean(process.env.FIRECRAWL_API_KEY),
      serperApiUrl: Boolean(process.env.SERPER_API_URL),
      serperApiKey: Boolean(process.env.SERPER_API_KEY),
      exaApiUrl: Boolean(process.env.EXA_API_URL),
      exaApiKey: Boolean(process.env.EXA_API_KEY),
      perplexityApiUrl: Boolean(process.env.PERPLEXITY_API_URL),
      perplexityModel: Boolean(process.env.PERPLEXITY_MODEL),
      hfWriteToken: Boolean(process.env.HF_WRITE_TOKEN),
      hfSpaceId: Boolean(resolveHfSpaceId(config))
    },
    auth: {
      adminAuthEnabled: auth.adminAuthEnabled,
      mcpAuthEnabled: auth.mcpAuthEnabled
    },
    mcpEndpoints: {
      full: '/mcp',
      libresearch: '/libresearch/mcp',
      fusion: '/fusion/mcp'
    },
    hfSecrets: {
      endpoint: resolveHfEndpoint(config),
      spaceId: resolveHfSpaceId(config),
      canWrite: Boolean(process.env.HF_WRITE_TOKEN && resolveHfSpaceId(config)),
      options: HF_SECRET_OPTIONS
    }
  });

  const persistConfig = async () => {
    if (typeof saveRuntimeConfig !== 'function') return;
    await saveRuntimeConfig({
      searchEndpoint: config.searchEndpoint,
      searchShChatEndpoint: config.searchShChatEndpoint,
      searchShApiKey: config.searchShApiKey,
      adminAuthEnabled: config.adminAuthEnabled,
      adminToken: config.adminToken,
      sessionSecret: config.sessionSecret,
      mcpAuthToken: config.mcpAuthToken,
      apiModelUrl: config.apiModelUrl,
      apiModelKey: config.apiModelKey,
      apiModel: config.apiModel,
      apiModelWebSearch: config.apiModelWebSearch,
      apiModelReasoningEffort: config.apiModelReasoningEffort,
      apiModelTotalTimeoutMs: config.apiModelTotalTimeoutMs,
      apiModelIdleTimeoutMs: config.apiModelIdleTimeoutMs,
      apiModelTtfbTimeoutMs: config.apiModelTtfbTimeoutMs,
      apiModelFallbackUrl: config.apiModelFallbackUrl,
      apiModelFallbackKey: config.apiModelFallbackKey,
      apiModelFallbackModel: config.apiModelFallbackModel,
      apiModelSystemPrompt: config.apiModelSystemPrompt,
      tavilyEnabled: config.tavilyEnabled,
      tavilyProvider: config.tavilyProvider,
      tavilyApiUrl: config.tavilyApiUrl,
      tavilyApiKey: config.tavilyApiKey,
      tavilyMcpUrl: config.tavilyMcpUrl,
      tavilyMcpToken: config.tavilyMcpToken,
      tavilyMcpSearchTool: config.tavilyMcpSearchTool,
      tavilyMcpExtractTool: config.tavilyMcpExtractTool,
      tavilyMcpMapTool: config.tavilyMcpMapTool,
      firecrawlApiUrl: config.firecrawlApiUrl,
      firecrawlApiKey: config.firecrawlApiKey,
      serperApiUrl: config.serperApiUrl,
      serperApiKey: config.serperApiKey,
      exaApiUrl: config.exaApiUrl,
      exaApiKey: config.exaApiKey,
      perplexityModel: config.perplexityModel,
      defaultParams: config.defaultParams
    });
  };

  const app = express();

  // Optional co-located mail service (clawemail) mount. When MOUNT_MAIL is on,
  // reverse-proxy /clawemail/* to the mail app on 127.0.0.1:MAIL_PORT, stripping the
  // /clawemail prefix. Mounted BEFORE express.json (mail app gets the raw request body
  // untouched — including SSE at /clawemail/api/events) and BEFORE the parent siteGate
  // (the mail app manages its own auth). Every path under the prefix is forwarded:
  // /clawemail/ext/* (the Claw outbound gate lives in the mail app, not here),
  // /clawemail/assets/* (static chunks must never be replaced by the cover HTML),
  // and /clawemail/api/*. The FusionSearch ADMIN_TOKEN / admin cookie is deliberately
  // NOT applied here; adding the parent cover would break the separate Claw outbound
  // gate contract. Default OFF — fusion still deploys standalone unchanged.
  if (mountEnabled('MOUNT_MAIL')) {
    const mailTarget = process.env.MAIL_UPSTREAM ?? `http://127.0.0.1:${process.env.MAIL_PORT ?? '3100'}`;
    app.use(
      createProxyMiddleware({
        pathFilter: (pathname) => pathname === '/clawemail' || pathname.startsWith('/clawemail/'),
        target: mailTarget,
        changeOrigin: true,
        ws: true,
        pathRewrite: (p) => p.replace(/^\/clawemail/, '') || '/'
      })
    );
  }

  // Optional co-located CloudSpace subscription stack mount. When
  // MOUNT_SUBSTORE is on, reverse-proxy /cloudspace/* to the CloudSpace access gateway on
  // 127.0.0.1:SUBSTORE_GATEWAY_PORT. Unlike /clawemail, the /cloudspace prefix is NOT stripped:
  // the gateway runs with CLOUDSPACE_MOUNT_PREFIX=/cloudspace and rewrites the frontend
  // asset/API/redirect/lock paths under /cloudspace itself. Mounted BEFORE express.json (the
  // stack streams large request bodies + SSE and manages its own body parsing) and BEFORE
  // siteGate (it has its own access lock). Default OFF — fusion still deploys unchanged.
  if (mountEnabled('MOUNT_SUBSTORE')) {
    const cloudTarget = process.env.SUBSTORE_UPSTREAM ?? `http://127.0.0.1:${process.env.SUBSTORE_GATEWAY_PORT ?? '7861'}`;
    app.use(
      createProxyMiddleware({
        pathFilter: (pathname) => pathname === '/cloudspace' || pathname.startsWith('/cloudspace/'),
        target: cloudTarget,
        changeOrigin: true,
        ws: true
        // No pathRewrite: forward the /cloudspace prefix intact (the gateway is mount-aware).
      })
    );
  }

  app.use(express.json());
  app.use(
    cors({
      origin: '*',
      exposedHeaders: ['Mcp-Session-Id'],
      allowedHeaders: ['Content-Type', 'mcp-session-id', 'Authorization', 'X-MCP-Token']
    })
  );
  const auth = createAuth({
    adminAuthEnabled: config.adminAuthEnabled,
    adminToken: config.adminToken,
    sessionSecret: config.sessionSecret,
    mcpAuthToken: config.mcpAuthToken
  });

  // Site-wide access gate (decoy cover page). When SITE_GATE_PASSWORD is set,
  // every browser-facing route is hidden behind a single access code; MCP
  // (Bearer) traffic, /health and /readyz stay open, and /clawemail is exempt
  // because its reverse proxy is mounted earlier. Mounted before any other route
  // so unauthenticated visitors only ever see the cover. The gate reports state
  // 'disabled' when no password is configured instead of pretending to protect.
  const siteGate = createSiteGate({
    password: siteGatePassword,
    secret: config.sessionSecret || process.env.SESSION_SECRET || '',
    enabled: siteGateExplicitlyEnabled
  });
  // ---- claw 海洋入口: 根 / 出三入口导航页(仅当 public/entry/ 存在时挂; fusion 独立部署无此目录、自动跳过) ----
  // 只对浏览器 GET(text/html)出入口页; 其余(带 token / API / 非 html)照常落到 siteGate。
  const __entryDir = path.resolve(__dirname, '../public/entry');
  if (fs.existsSync(path.join(__entryDir, 'login.html'))) {
    app.use('/entry', express.static(__entryDir));
    app.get('/', (req, res, next) => {
      const accept = String(req.headers.accept || '');
      if (req.method === 'GET' && accept.includes('text/html')) {
        res.set('Cache-Control', 'no-store').type('html').sendFile(path.join(__entryDir, 'login.html'));
        return;
      }
      next();
    });
  }

  const logStreams = new Set();
  const cookieValue = (req, name) => String(req.headers.cookie || '').split(';').map((item) => item.trim()).findLast((item) => item.startsWith(`${name}=`));
  const stopLogStreams = (req, name) => {
    const value = req && cookieValue(req, name);
    for (const stream of logStreams) if (!req || value && cookieValue(stream.req, name) === value) stream.stop('auth');
  };
  app.use(siteGate.middleware);
  app.use('/gate', express.static(siteGate.gateDir));
  app.post('/api/gate/login', asyncHandler(async (req, res) => {
    siteGate.login(req, res);
  }));
  app.post('/api/gate/logout', (req, res) => {
    stopLogStreams(req, 'cloudspace_session');
    siteGate.logout(req, res);
  });

  app.use('/admin/assets', express.static(ADMIN_DIR));

  app.get(['/admin', '/admin/'], (_req, res) => {
    res.sendFile(path.join(ADMIN_DIR, 'index.html'));
  });

  // Symmetric public entry for the three-in-one nav (/clawemail, /cloudspace,
  // /fusionsearch-mcp): serve the same admin/search UI as /admin (kept intact for
  // compatibility). No redirect — the URL stays /fusionsearch-mcp. index.html
  // references its assets absolutely (/admin/assets/*) and the frontend routes off
  // location.hash, so the identical page needs no <base> tag or asset alias here.
  // Mounted after siteGate.middleware so it's guarded by the cover page like /admin.
  app.get(['/fusionsearch-mcp', '/fusionsearch-mcp/'], (_req, res) => {
    res.sendFile(path.join(ADMIN_DIR, 'index.html'));
  });

  app.get('/api/admin/session', (req, res) => {
    res.json(auth.sessionInfo(req));
  });

  app.post('/api/admin/login', asyncHandler(async (req, res) => {
    await adminLoginSchema.parseAsync(req.body ?? {});
    auth.login(req, res);
  }));

  app.post('/api/admin/logout', (req, res) => {
    stopLogStreams(req, 'fusionsearch_admin');
    auth.logout(req, res);
  });

  app.put('/api/admin/security', auth.requireAdmin, asyncHandler(async (req, res) => {
    const next = await adminSecurityUpdateSchema.parseAsync(req.body ?? {});
    const currentTokenProvided = Boolean(next.currentAdminToken);
    const currentTokenMatches = currentTokenProvided ? auth.verifyAdminToken(next.currentAdminToken) : null;
    if (currentTokenProvided && !currentTokenMatches) {
      logEvent('warn', 'security', 'Admin security update continued with mismatched confirmation token', {
        reason: 'already_authenticated_session',
        requestedChanges: {
          adminToken: Boolean(next.newAdminToken),
          mcpAuthToken: Boolean(next.newMcpAuthToken || next.clearMcpAuthToken),
          rotateSessionSecret: Boolean(next.rotateSessionSecret)
        }
      });
    }

    const adminTokenChanged = Boolean(next.newAdminToken);
    if (adminTokenChanged) {
      config.adminToken = next.newAdminToken;
      config.adminAuthEnabled = true;
    }
    if (next.rotateSessionSecret || adminTokenChanged) {
      config.sessionSecret = createSecret();
    }
    if (next.clearMcpAuthToken) {
      config.mcpAuthToken = '';
    } else if (next.newMcpAuthToken) {
      config.mcpAuthToken = next.newMcpAuthToken;
    }
    const adminRequiresLogin = Boolean(adminTokenChanged || next.rotateSessionSecret);
    if (adminRequiresLogin) stopLogStreams();

    auth.update({
      adminAuthEnabled: config.adminAuthEnabled,
      adminToken: config.adminToken,
      sessionSecret: config.sessionSecret,
      mcpAuthToken: config.mcpAuthToken
    });
    await persistConfig();

    const hfSyncRequested = Boolean(next.syncHfSecrets || next.hfToken || process.env.HF_WRITE_TOKEN);
    const hfSync = {
      requested: hfSyncRequested,
      ok: false,
      updatedKeys: [],
      skippedKeys: [],
      results: [],
      error: null
    };
    if (hfSyncRequested) {
      const token = resolveHfWriteToken(next.hfToken);
      const spaceId = resolveHfSpaceId(config);
      const secrets = [];
      if (adminTokenChanged) {
        secrets.push({
          key: 'ADMIN_TOKEN',
          value: config.adminToken,
          description: 'Admin login token'
        });
      }
      if (next.rotateSessionSecret || adminTokenChanged) {
        secrets.push({
          key: 'SESSION_SECRET',
          value: config.sessionSecret,
          description: 'Session signing secret'
        });
      }
      if (next.newMcpAuthToken) {
        secrets.push({
          key: 'MCP_AUTH_TOKEN',
          value: config.mcpAuthToken,
          description: 'MCP bearer token'
        });
      }
      if (next.clearMcpAuthToken) {
        hfSync.skippedKeys.push('MCP_AUTH_TOKEN');
      }

      if (!spaceId) {
        hfSync.error = { code: 'HF_SPACE_ID_MISSING', message: 'HF_SPACE_ID/SPACE_ID is not configured' };
      } else if (!token) {
        hfSync.error = { code: 'HF_WRITE_TOKEN_MISSING', message: 'HF_WRITE_TOKEN is not configured' };
      } else if (secrets.length) {
        hfSync.results = await writeHfEntries(config, { token, entries: secrets });
        hfSync.updatedKeys = hfSync.results.filter((item) => item.ok).map((item) => item.key);
        hfSync.ok = hfSync.results.every((item) => item.ok);
      } else {
        hfSync.ok = true;
      }
    }

    if (adminRequiresLogin) {
      auth.clearSession(req, res);
    }

    logEvent('info', 'security', 'Admin security updated', {
      changed: {
        adminToken: adminTokenChanged,
        sessionSecret: Boolean(next.rotateSessionSecret || adminTokenChanged),
        mcpAuthToken: Boolean(next.newMcpAuthToken || next.clearMcpAuthToken)
      },
      adminRequiresLogin,
      envOverrides: {
        adminToken: Boolean(process.env.ADMIN_TOKEN),
        sessionSecret: Boolean(process.env.SESSION_SECRET),
        mcpAuthToken: Boolean(process.env.MCP_AUTH_TOKEN)
      },
      confirmation: {
        required: false,
        provided: currentTokenProvided,
        matched: currentTokenMatches
      },
      hfSync: {
        requested: hfSync.requested,
        ok: hfSync.ok,
        updatedKeys: hfSync.updatedKeys,
        skippedKeys: hfSync.skippedKeys,
        error: hfSync.error,
        failedKeys: hfSync.results.filter((item) => !item.ok).map((item) => item.key)
      }
    });

    res.json({
      ok: true,
      adminRequiresLogin,
      auth: {
        adminAuthEnabled: auth.adminAuthEnabled,
        mcpAuthEnabled: auth.mcpAuthEnabled
      },
      envOverrides: {
        adminToken: Boolean(process.env.ADMIN_TOKEN),
        sessionSecret: Boolean(process.env.SESSION_SECRET),
        mcpAuthToken: Boolean(process.env.MCP_AUTH_TOKEN)
      },
      confirmation: {
        required: false,
        provided: currentTokenProvided,
        matched: currentTokenMatches
      },
      hfSync
    });
  }));

  app.get('/api/admin/config', auth.requireAdmin, (_req, res) => {
    res.json({
      ...publicConfig(),
      persistence: {
        supabaseBackupEnabled: supabaseEnabled(),
        hfSecretSyncReady: Boolean(process.env.HF_WRITE_TOKEN && resolveHfSpaceId(config))
      }
    });
  });

  app.get('/api/admin/logs/stream', auth.requireAdmin, (req, res, next) => {
    const parsed = adminLogsQuerySchema.safeParse(req.query);
    if (!parsed.success) return next(parsed.error);
    if (logStreams.size >= 20) return res.status(503).json({ error: { code: 'LOG_STREAM_LIMIT', message: '实时日志连接已满' } });
    const filters = parsed.data;
    let closed = false;
    let waiting = false;
    let unsubscribe;
    let heartbeat;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
      logStreams.delete(stream);
      res.off('drain', drained);
    };
    const drained = () => { waiting = false; };
    const stream = { req, stop(reason) {
      if (closed) return;
      cleanup();
      if (reason === 'auth' && !waiting && !res.destroyed) res.end('event: auth\ndata: {}\n\n');
      else res.destroy();
    } };
    const authorized = () => {
      try {
        let gateAllowed = false;
        siteGate.middleware(req, { setHeader() {}, status() { return this; }, json() {}, type() { return this; }, send() {} }, () => { gateAllowed = true; });
        return gateAllowed && auth.sessionInfo(req).adminAuthenticated;
      } catch { return false; }
    };
    const send = (frame) => {
      if (closed) return;
      if (!authorized()) return stream.stop('auth');
      if (waiting || res.destroyed || res.writableLength + Buffer.byteLength(frame) > 65_536) return stream.stop('slow');
      try { waiting = !res.write(frame); } catch { stream.stop('write'); }
    };
    const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    logStreams.add(stream);
    res.once('close', cleanup);
    res.once('finish', cleanup);
    res.once('error', cleanup);
    res.on('drain', drained);
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    unsubscribe = subscribeLogs((entry) => {
      if (matchesLogFilter(entry, filters)) send(frame('log', entry));
    });
    heartbeat = setInterval(() => send(': heartbeat\n\n'), 25_000);
    heartbeat.unref?.();
    send(frame('init', getRecentMemoryLogs(80, filters)));
  });

  app.get('/api/admin/logs', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminLogsQuerySchema.parseAsync(req.query ?? {});
    const entries = await readLogEntries(input);
    res.json({
      ok: true,
      logFilePath: getLogFilePath(),
      count: entries.length,
      entries
    });
  }));

  app.get('/api/admin/keys/status', auth.requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      keyStatus: buildKeyStatus(config)
    });
  });

  // Owner-only: live plaintext behind each key-status row (env var or runtime config).
  // Admin-locked, same gate as the rest of /api/admin/*. Powers the 👁 reveal in the
  // key center; values are never written to logs.
  app.get('/api/admin/keys/reveal', auth.requireAdmin, (_req, res) => {
    // 明文密钥响应：禁止任何中间缓存/浏览器缓存落盘。
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, values: buildKeyReveal(config) });
  });

  // Unified key-center save. One endpoint edits every secret: applies to the running
  // config immediately (so it takes effect now) and, by default, writes it back to HF
  // Secrets (so a restart/rebuild keeps it). Endpoint-type rows are runtime-only.
  app.put('/api/admin/keys', auth.requireAdmin, asyncHandler(async (req, res) => {
    const next = await keyCenterUpdateSchema.parseAsync(req.body ?? {});
    const changed = [];
    const applied = []; // secrets to push to HF: { id, hfKey, value }
    const envOnlyChanged = [];
    let adminChanged = false;
    let mcpChanged = false;

    const provided = new Set(next.edits.filter((edit) => edit.clear || edit.value?.trim()).map((edit) => edit.id));
    for (const edit of next.edits) {
      const aliasTarget = API_MODEL_FIELD_ALIASES[edit.id];
      if (aliasTarget && provided.has(aliasTarget)) continue;
      if (aliasTarget) edit.id = aliasTarget;
      const spec = KEY_CENTER_FIELDS[edit.id];
      if (!spec) continue;
      const clear = Boolean(edit.clear);
      const value = typeof edit.value === 'string' ? edit.value.trim() : '';
      if (!clear && !value) continue; // nothing supplied for this row

      // Admin token can only be set, never cleared here — clearing it would drop the
      // lock on a public Space. Require an explicit new value.
      if (spec.kind === 'admin') {
        if (!value) continue;
        config.adminToken = value;
        config.adminAuthEnabled = true;
        adminChanged = true;
        changed.push(edit.id);
        applied.push({ id: edit.id, hfKey: spec.hfKey, value });
        continue;
      }

      if (spec.kind === 'mcp') {
        config.mcpAuthToken = clear ? '' : value;
        mcpChanged = true;
        changed.push(edit.id);
        if (!clear && value) applied.push({ id: edit.id, hfKey: spec.hfKey, value });
        continue;
      }

      if (spec.kind === 'env-only') {
        // No runtime field to update; only persist to HF (takes effect after restart).
        if (!clear && value) applied.push({ id: edit.id, hfKey: spec.hfKey, value });
        changed.push(edit.id);
        envOnlyChanged.push(edit.id);
        continue;
      }

      // 'plain' + 'secret' + 'variable': update runtime config field.
      if (spec.configField) {
        config[spec.configField] = clear ? '' : value;
      }
      changed.push(edit.id);
      if ((spec.kind === 'secret' || spec.kind === 'variable') && !clear && value) {
        applied.push({ id: edit.id, hfKey: spec.hfKey, value });
      }
    }

    const sessionRotated = Boolean(next.rotateSessionSecret || adminChanged);
    if (sessionRotated) {
      config.sessionSecret = createSecret();
    }
    const adminRequiresLogin = Boolean(adminChanged || next.rotateSessionSecret);
    if (adminRequiresLogin) stopLogStreams();

    auth.update({
      adminAuthEnabled: config.adminAuthEnabled,
      adminToken: config.adminToken,
      sessionSecret: config.sessionSecret,
      mcpAuthToken: config.mcpAuthToken
    });
    await persistConfig();
    // 密钥中心保存成功后清掉全部渠道冷却：钥匙/地址已变，粘性负缓存不该再把新配置挡在门外。
    defaultProviderHealth.clearCooldown();

    const hfSync = {
      requested: false,
      ok: false,
      updatedKeys: [],
      failedKeys: [],
      results: [],
      error: null
    };
    const secretsToWrite = applied.map((item) => ({
      key: item.hfKey,
      value: item.value,
      description: `Key center · ${item.id}`
    }));
    if (sessionRotated) {
      secretsToWrite.push({
        key: 'SESSION_SECRET',
        value: config.sessionSecret,
        description: 'Session signing secret'
      });
    }
    if (next.writeHf !== false && secretsToWrite.length) {
      hfSync.requested = true;
      const token = resolveHfWriteToken(next.hfToken);
      const spaceId = resolveHfSpaceId(config);
      if (!spaceId) {
        hfSync.error = { code: 'HF_SPACE_ID_MISSING', message: 'HF_SPACE_ID/SPACE_ID is not configured' };
      } else if (!token) {
        hfSync.error = { code: 'HF_WRITE_TOKEN_MISSING', message: 'HF_WRITE_TOKEN is not configured' };
      } else {
        hfSync.results = await writeHfEntries(config, { token, entries: secretsToWrite });
        hfSync.updatedKeys = hfSync.results.filter((item) => item.ok).map((item) => item.key);
        hfSync.failedKeys = hfSync.results.filter((item) => !item.ok).map((item) => item.key);
        hfSync.ok = hfSync.results.every((item) => item.ok);
      }
    }

    if (adminRequiresLogin) {
      auth.clearSession(req, res);
    }

    logEvent('info', 'keys', 'Key center update', {
      changed,
      adminChanged,
      mcpChanged,
      sessionRotated,
      adminRequiresLogin,
      envOnlyChanged,
      hfSync: {
        requested: hfSync.requested,
        ok: hfSync.ok,
        updatedKeys: hfSync.updatedKeys,
        failedKeys: hfSync.failedKeys,
        error: hfSync.error
      }
    });

    res.json({
      ok: true,
      changed,
      envOnlyChanged,
      adminRequiresLogin,
      auth: {
        adminAuthEnabled: auth.adminAuthEnabled,
        mcpAuthEnabled: auth.mcpAuthEnabled
      },
      keyStatus: buildKeyStatus(config),
      hfSync
    });
  }));

  // The fallback credential is write-only for both generations of env names.
  const ownerEnvEntries = () => Object.entries(process.env).filter(([name, value]) =>
    !/^(?:API_MODEL_FALLBACK_KEY|GROK_FALLBACK_API_KEY|apiModelFallbackKey|grokFallbackApiKey)$/iu.test(name) &&
    (!/^(?:API_MODEL_URL|GROK_API_URL|API_MODEL_FALLBACK_URL|GROK_FALLBACK_API_URL|apiModelFallbackUrl|grokFallbackApiUrl)$/iu.test(name) || validApiModelUrl(value)));

  // Owner-only raw env reveal (admin-locked). HF Secrets are injected as container
  // env vars and HF never echoes them back; this lets the owner read the live values.
  // Protected by auth.requireAdmin (same gate as the rest of /api/admin/*).
  app.get('/api/admin/env-reveal', auth.requireAdmin, (_req, res) => {
    // 明文 env 响应：禁止任何中间缓存/浏览器缓存落盘。
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, env: Object.fromEntries(ownerEnvEntries()) });
  });

  // Owner-only key viewer page (admin-locked): human-friendly copy page for live secrets.
  // Visit /api/admin/env-page after logging into /admin. Values come from container process.env (HF Secrets live state).
  app.get('/api/admin/env-page', auth.requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const pat = /KEY|TOKEN|SECRET|COOKIE|PASSWORD|PROMPT|ADMIN|SESSION|MCP|API_?MODEL|GROK|TAVILY|FIRECRAWL|SEARCH|SPACE_ID|_URL|ENDPOINT|PROVIDER|ENABLED|HF_|LIBRE/i;
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const rows = ownerEnvEntries().filter(([k]) => pat.test(k)).sort((a, b) => a[0].localeCompare(b[0]));
    const items = rows.map(([k, v]) => `<div class="row"><div class="k">${esc(k)}</div><div class="vwrap"><code class="v">${esc(v)}</code><button class="cp" type="button">复制</button></div></div>`).join('');
    res.type('html').send(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>密钥中心 · FusionSearch</title><style>
:root{--bg:#f4efe6;--card:#fbf8f1;--ink:#3b3a36;--mut:#8a8478;--line:#e7e0d2;--accent:#a98b5d}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:880px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:22px;margin:0 0 4px}.hint{color:var(--mut);margin:0 0 18px;font-size:13px}
.bar{margin-bottom:16px}
button{cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:10px;padding:7px 14px;font-size:13px;transition:.15s}
button:hover{border-color:var(--accent);color:var(--accent)}
.row{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:10px}
.k{font-weight:600;font-size:12px;letter-spacing:.03em;color:var(--mut);margin-bottom:6px}
.vwrap{display:flex;gap:10px;align-items:flex-start}
.v{flex:1;font-family:ui-monospace,Consolas,monospace;font-size:13px;background:#fff;border:1px solid var(--line);border-radius:8px;padding:8px 10px;word-break:break-all;white-space:pre-wrap;max-height:130px;overflow:auto}
.cp{flex:none}.cp.ok{border-color:#5a8a5a;color:#5a8a5a}
</style></head><body><div class="wrap">
<h1>🔑 密钥中心</h1><p class="hint">仅管理员可见 · 共 ${rows.length} 项 · 取自容器 process.env（HF Secrets 实况）</p>
<div class="bar"><button id="all" type="button">复制全部（.env 格式）</button></div>
${items}
</div><script>
function copy(t,btn){navigator.clipboard.writeText(t).then(function(){if(btn){var o=btn.textContent;btn.textContent='已复制';btn.classList.add('ok');setTimeout(function(){btn.textContent=o;btn.classList.remove('ok')},1200)}})}
document.querySelectorAll('.row').forEach(function(r){var b=r.querySelector('.cp'),v=r.querySelector('.v');b.addEventListener('click',function(){copy(v.textContent,b)})});
document.getElementById('all').addEventListener('click',function(){var lines=[].map.call(document.querySelectorAll('.row'),function(r){return r.querySelector('.k').textContent+'='+r.querySelector('.v').textContent});copy(lines.join('\\n'),document.getElementById('all'))});
</script></body></html>`);
  });

  app.get('/api/admin/monitoring', auth.requireAdmin, (_req, res) => {
    res.json(buildMonitoringSnapshot(config, monitoring));
  });

  app.post(['/api/admin/monitoring/probe', '/api/admin/monitoring/probe/:id'], auth.requireAdmin, asyncHandler(async (req, res) => {
    const providerId = normalizeServiceId(req.params.id ?? null);
    if (providerId !== null && !MONITOR_PROVIDER_IDS.includes(providerId)) {
      return res.status(400).json({ error: { code: 'UNKNOWN_PROVIDER', message: '不支持的检测渠道' } });
    }
    const input = await monitoringProbeSchema.parseAsync(req.body ?? {});
    res.json(await runMonitoringProbe({ config, monitor: monitoring, providerId, ...input }));
  }));

  // 统一渠道管理视图（admin-only）：8 渠道的画像 + 状态 + 冷却 + 配置地址/模型 + 脱敏密钥，
  // 一张卡片直管一个渠道。含脱敏密钥行，禁止缓存。
  app.get('/api/admin/providers', auth.requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildProvidersAdminPayload(config, monitoring));
  });

  // 手动立即解除某个渠道冷却（admin-only）：清完返回该渠道最新统一状态。
  app.post('/api/admin/providers/:id/reset-cooldown', auth.requireAdmin, (req, res) => {
    const id = normalizeServiceId(String(req.params.id || ''));
    if (!getProviderProfile(id)) {
      res.status(404).json({
        error: {
          code: 'UNKNOWN_PROVIDER',
          message: `未知渠道：${id}（可选：${getAllProviderProfiles().map((profile) => profile.id).join(', ')}）`
        }
      });
      return;
    }
    defaultProviderHealth.clearCooldown(id);
    logEvent('info', 'providers', 'Provider cooldown manually reset', { provider: id });
    const payload = buildProvidersAdminPayload(config, monitoring);
    const provider = payload.providers.find((item) => item.id === id) || null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      id,
      cooldown: provider?.cooldown ?? null,
      provider
    });
  });

  app.put('/api/admin/config', auth.requireAdmin, asyncHandler(async (req, res) => {
    const next = await adminConfigUpdateSchema.parseAsync(req.body ?? {});
    const updateSecret = (clear, value, key) => {
      if (clear) {
        config[key] = '';
      } else if (value !== undefined && value.trim()) {
        config[key] = value.trim();
      }
    };

    if (next.searchEndpoint) {
      config.searchEndpoint = next.searchEndpoint;
    }
    if (next.searchShChatEndpoint !== undefined) {
      config.searchShChatEndpoint = next.searchShChatEndpoint || '';
    }
    if (next.clearSearchShApiKey) {
      config.searchShApiKey = '';
    } else if (next.searchShApiKey !== undefined && next.searchShApiKey.trim()) {
      config.searchShApiKey = next.searchShApiKey.trim();
    }
    if (next.apiModelUrl !== undefined) {
      config.apiModelUrl = next.apiModelUrl || '';
    }
    updateSecret(next.clearApiModelKey, next.apiModelKey, 'apiModelKey');
    updateSecret(next.clearApiModelFallbackKey, next.apiModelFallbackKey, 'apiModelFallbackKey');
    if (next.apiModelFallbackUrl !== undefined) config.apiModelFallbackUrl = next.apiModelFallbackUrl;
    if (next.apiModelFallbackModel !== undefined) config.apiModelFallbackModel = next.apiModelFallbackModel;
    if (next.apiModelTtfbTimeoutMs !== undefined) config.apiModelTtfbTimeoutMs = next.apiModelTtfbTimeoutMs;
    if (next.apiModel !== undefined && next.apiModel) {
      config.apiModel = next.apiModel;
    }
    if (next.apiModelWebSearch !== undefined) config.apiModelWebSearch = next.apiModelWebSearch;
    if (next.apiModelReasoningEffort !== undefined) {
      config.apiModelReasoningEffort = next.apiModelReasoningEffort;
    }
    if (next.apiModelTotalTimeoutMs !== undefined) {
      config.apiModelTotalTimeoutMs = next.apiModelTotalTimeoutMs;
    }
    if (next.apiModelIdleTimeoutMs !== undefined) {
      config.apiModelIdleTimeoutMs = next.apiModelIdleTimeoutMs;
    }
    if (next.apiModelSystemPrompt !== undefined) {
      config.apiModelSystemPrompt = next.apiModelSystemPrompt || DEFAULT_API_MODEL_SYSTEM_PROMPT;
    }
    if (next.tavilyEnabled !== undefined) {
      config.tavilyEnabled = next.tavilyEnabled;
    }
    if (next.tavilyProvider !== undefined) {
      config.tavilyProvider = next.tavilyProvider;
    }
    if (next.tavilyApiUrl !== undefined) {
      config.tavilyApiUrl = next.tavilyApiUrl || DEFAULT_CONFIG.tavilyApiUrl;
    }
    updateSecret(next.clearTavilyApiKey, next.tavilyApiKey, 'tavilyApiKey');
    if (next.tavilyMcpUrl !== undefined) {
      config.tavilyMcpUrl = next.tavilyMcpUrl || '';
    }
    updateSecret(next.clearTavilyMcpToken, next.tavilyMcpToken, 'tavilyMcpToken');
    if (next.tavilyMcpSearchTool !== undefined) {
      config.tavilyMcpSearchTool = next.tavilyMcpSearchTool || '';
    }
    if (next.tavilyMcpExtractTool !== undefined) {
      config.tavilyMcpExtractTool = next.tavilyMcpExtractTool || '';
    }
    if (next.tavilyMcpMapTool !== undefined) {
      config.tavilyMcpMapTool = next.tavilyMcpMapTool || '';
    }
    if (next.firecrawlApiUrl !== undefined) {
      config.firecrawlApiUrl = next.firecrawlApiUrl || DEFAULT_CONFIG.firecrawlApiUrl;
    }
    updateSecret(next.clearFirecrawlApiKey, next.firecrawlApiKey, 'firecrawlApiKey');
    if (next.serperApiUrl !== undefined) {
      config.serperApiUrl = next.serperApiUrl || DEFAULT_CONFIG.serperApiUrl;
    }
    updateSecret(next.clearSerperApiKey, next.serperApiKey, 'serperApiKey');
    if (next.exaApiUrl !== undefined) {
      config.exaApiUrl = next.exaApiUrl || DEFAULT_CONFIG.exaApiUrl;
    }
    updateSecret(next.clearExaApiKey, next.exaApiKey, 'exaApiKey');
    if (next.perplexityModel !== undefined && next.perplexityModel) {
      config.perplexityModel = next.perplexityModel;
    }
    if (next.defaultParams) {
      config.defaultParams = {
        ...config.defaultParams,
        ...Object.fromEntries(
          Object.entries(next.defaultParams).filter(([, value]) => value !== undefined)
        )
      };
    }

    await persistConfig();
    // 配置保存成功后清掉全部渠道冷却：新配置应立刻能被真实调用验证，不被旧失败记录粘住。
    defaultProviderHealth.clearCooldown();
    const hfSyncRequested = Boolean(next.syncApiModelHfSecrets || next.apiModelHfToken);
    const hfSync = {
      requested: hfSyncRequested,
      ok: false,
      updatedKeys: [],
      results: [],
      error: null
    };

    if (hfSyncRequested) {
      const token = resolveHfWriteToken(next.apiModelHfToken);
      const spaceId = resolveHfSpaceId(config);
      if (!spaceId) {
        hfSync.error = { code: 'HF_SPACE_ID_MISSING', message: 'HF_SPACE_ID/SPACE_ID is not configured' };
      } else if (!token) {
        hfSync.error = { code: 'HF_WRITE_TOKEN_MISSING', message: 'HF_WRITE_TOKEN is not configured' };
      } else {
        // Only non-secret fields here. Credentials have a separate write-only submission.
        const fusion = getFusionPublicConfig(config);
        const apiModelEntries = [
          { key: 'API_MODEL_URL', value: validApiModelUrl(fusion.apiModelUrl) ? fusion.apiModelUrl : '' },
          { key: 'API_MODEL', value: fusion.apiModel },
          { key: 'API_MODEL_WEB_SEARCH', value: fusion.apiModelWebSearch },
          { key: 'API_MODEL_FALLBACK_URL', value: fusion.apiModelFallbackUrl },
          { key: 'API_MODEL_FALLBACK_MODEL', value: fusion.apiModelFallbackModel }
        ].filter((item) => item.value);
        hfSync.results = await writeHfEntries(config, { token, entries: apiModelEntries });
        hfSync.updatedKeys = hfSync.results.filter((item) => item.ok).map((item) => item.key);
        hfSync.ok = hfSync.results.every((item) => item.ok);
      }
    }

    logEvent('info', 'config', 'Runtime config saved', {
      searchEndpoint: Boolean(config.searchEndpoint),
      search2api: Boolean(config.searchShChatEndpoint),
      fusion: {
        apimodel: Boolean(config.apiModelUrl || config.apiModelKey),
        tavily: Boolean(config.tavilyApiUrl || config.tavilyApiKey || config.tavilyMcpUrl || config.tavilyMcpToken),
        firecrawl: Boolean(config.firecrawlApiUrl || config.firecrawlApiKey),
        serper: Boolean(config.serperApiKey),
        exa: Boolean(config.exaApiKey)
      },
      hfSync: {
        requested: hfSync.requested,
        ok: hfSync.ok,
        updatedKeys: hfSync.updatedKeys,
        error: hfSync.error,
        failedKeys: hfSync.results.filter((item) => !item.ok).map((item) => item.key)
      }
    });
    res.json({
      ...publicConfig(),
      hfSync
    });
  }));

  app.get('/api/admin/hf-secrets', auth.requireAdmin, asyncHandler(async (_req, res) => {
    const token = resolveHfWriteToken();
    const spaceId = resolveHfSpaceId(config);
    const base = {
      ok: Boolean(token && spaceId),
      canWrite: Boolean(token && spaceId),
      endpoint: resolveHfEndpoint(config),
      spaceId,
      hasEnvToken: Boolean(process.env.HF_WRITE_TOKEN),
      options: HF_SECRET_OPTIONS,
      secrets: []
    };

    if (!token || !spaceId) {
      res.json({
        ...base,
        message: !spaceId
          ? 'HF_SPACE_ID/SPACE_ID is not configured'
          : 'HF_WRITE_TOKEN is not configured; paste a one-time token when saving'
      });
      return;
    }

    try {
      const payload = await requestHfJson(config, { token });
      res.json({
        ...base,
        secrets: normalizeHfSecretRows(payload),
        message: 'ok'
      });
    } catch (error) {
      res.json({
        ...base,
        ok: false,
        error: formatHfApiError(error)
      });
    }
  }));

  app.put('/api/admin/hf-secrets', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await hfSecretUpdateSchema.parseAsync(req.body ?? {});
    const token = resolveHfWriteToken(input.hfToken);
    const spaceId = resolveHfSpaceId(config);

    if (!spaceId) {
      res.status(400).json({
        error: {
          code: 'HF_SPACE_ID_MISSING',
          message: 'HF_SPACE_ID/SPACE_ID is not configured'
        }
      });
      return;
    }
    if (!token) {
      res.status(400).json({
        error: {
          code: 'HF_WRITE_TOKEN_MISSING',
          message: 'HF_WRITE_TOKEN is not configured'
        }
      });
      return;
    }

    const results = await writeHfEntries(config, { token, entries: input.secrets });

    const ok = results.every((item) => item.ok);
    const successfulKeys = new Set(results.filter((item) => item.ok).map((item) => item.key));
    const successfulSecrets = input.secrets.filter((item) => successfulKeys.has(item.key));
    let runtimeAuthUpdated = false;
    let adminRequiresLogin = false;
    const runtimeChangedKeys = [];

    const findSecretValue = (key) => successfulSecrets.find((item) => item.key === key)?.value;
    const findTrimmedSecretValue = (key) => {
      const value = findSecretValue(key);
      return typeof value === 'string' ? value.trim() : value;
    };
    const nextAdminToken = findTrimmedSecretValue('ADMIN_TOKEN');
    const nextSessionSecret = findSecretValue('SESSION_SECRET');
    const nextMcpAuthToken = findTrimmedSecretValue('MCP_AUTH_TOKEN');

    if (nextAdminToken) {
      config.adminToken = nextAdminToken;
      config.adminAuthEnabled = true;
      config.sessionSecret = nextSessionSecret || createSecret();
      runtimeAuthUpdated = true;
      adminRequiresLogin = true;
      runtimeChangedKeys.push('ADMIN_TOKEN', 'SESSION_SECRET');
    } else if (nextSessionSecret) {
      config.sessionSecret = nextSessionSecret;
      runtimeAuthUpdated = true;
      adminRequiresLogin = true;
      runtimeChangedKeys.push('SESSION_SECRET');
    }

    if (nextMcpAuthToken) {
      config.mcpAuthToken = nextMcpAuthToken;
      runtimeAuthUpdated = true;
      runtimeChangedKeys.push('MCP_AUTH_TOKEN');
    }

    if (runtimeAuthUpdated) {
      if (adminRequiresLogin) stopLogStreams();
      auth.update({
        adminAuthEnabled: config.adminAuthEnabled,
        adminToken: config.adminToken,
        sessionSecret: config.sessionSecret,
        mcpAuthToken: config.mcpAuthToken
      });
      await persistConfig();
      if (adminRequiresLogin) {
        auth.clearSession(req, res);
      }
    }

    logEvent(ok ? 'info' : 'warn', 'hf-secrets', 'Hugging Face Secrets update finished', {
      ok,
      updatedKeys: results.filter((item) => item.ok).map((item) => item.key),
      failedKeys: results.filter((item) => !item.ok).map((item) => item.key),
      runtimeChangedKeys,
      adminRequiresLogin
    });

    res.status(ok ? 200 : 207).json({
      ok,
      spaceId,
      endpoint: resolveHfEndpoint(config),
      updatedKeys: results.filter((item) => item.ok).map((item) => item.key),
      results,
      runtimeAuthUpdated,
      runtimeChangedKeys,
      adminRequiresLogin,
      note: 'Hugging Face restarts or rebuilds may be needed before changed secrets are visible to the running container.'
    });
  }));

  app.use('/api/admin/test', (req, res, next) => {
    const action = req.path.replace(/^\/|\/$/gu, '').toLowerCase();
    if (req.method !== 'POST' || !Object.hasOwn(adminTestProviders, action)) return next();
    trackAdminTest(normalizeServiceId(action), res);
    next();
  });

  app.post('/api/admin/test/search', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminSearchTestSchema.parseAsync(req.body ?? {});
    const query = resolveQuery(input.query);
    const overrides = {
      pageno: input.page?.toString(),
      categories: input.categories,
      language: input.language,
      time_range: input.time_range,
      safesearch: input.safesearch
    };

    const timeout = createTimeoutSignal();
    const startedAt = Date.now();
    try {
      const { payload, params } = await executeSearch({
        endpoint: config.searchEndpoint,
        defaultParams: config.defaultParams,
        query,
        overrides,
        signal: timeout.signal
      });
      monitoring.record('libresearch', {
        ok: true,
        message: 'Admin LibreSearch 测试通过',
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      // 手动测试成功 = 渠道已恢复健康，立即解除冷却。
      defaultProviderHealth.clearCooldown('libresearch');
      res.json({
        ok: true,
        params,
        resultCount: Array.isArray(payload?.results) ? payload.results.length : 0,
        summary: buildSummaryLines({ query, params, payload }).join('\n'),
        payload
      });
    } catch (error) {
      monitoring.record('libresearch', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    } finally {
      timeout.clear();
    }
  }));

  app.post('/api/admin/test/search-sh', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminSearchShTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();

    if (!config.searchShChatEndpoint) {
      monitoring.record('search2api', {
        status: 'paused',
        message: '未配置 Search-2api 接口',
        source: 'admin-test'
      });
      res.json({ ok: false, error: { message: '未配置 Search-2api 接口' } });
      return;
    }

    const body = {
      model: input.model || 'search-sh-ai',
      messages: [{ role: 'user', content: input.prompt }]
    };
    const headers = { 'Content-Type': 'application/json' };
    if (config.searchShApiKey) {
      headers.Authorization = `Bearer ${config.searchShApiKey}`;
    }

    const requestSearch2Api = async (stream) => {
      const timeout = createTimeoutSignal(45_000);
      try {
        const response = await fetch(config.searchShChatEndpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...body, stream }),
          signal: timeout.signal
        });
        const text = await response.text();
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { text };
        }
        if (!response.ok) {
          return {
            ok: false,
            error: {
              message: `Search-2api 响应 ${response.status} ${response.statusText}`,
              body: text.slice(0, 1200)
            }
          };
        }

        const answer = stream ? extractSearch2ApiSseText(text) : extractSearch2ApiJsonText(payload);
        if (!answer) {
          return {
            ok: false,
            error: {
              message: stream ? 'Search-2api 流式响应未返回有效内容' : 'Search-2api 非流式响应未返回有效内容',
              body: text.slice(0, 1200)
            }
          };
        }

        return { ok: true, answer, payload };
      } catch (error) {
        return {
          ok: false,
          error: formatAdminTestError(
            error,
            error instanceof Error ? error.message : String(error)
          )
        };
      } finally {
        timeout.clear();
      }
    };

    const streamResult = await requestSearch2Api(true);
    const result = streamResult.ok ? streamResult : await requestSearch2Api(false);

    if (result.ok) {
      monitoring.record('search2api', {
        ok: true,
        message: `Admin Search-2api ${streamResult.ok ? 'stream' : 'non-stream'} 测试通过`,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('search2api');
      res.json({
        ok: true,
        model: body.model,
        mode: streamResult.ok ? 'stream' : 'non-stream',
        answer: result.answer,
        payload: result.payload,
        fallback: streamResult.ok ? null : streamResult.error
      });
      return;
    }

    monitoring.record('search2api', {
      ok: false,
      message: 'Search-2api 测试失败',
      responseTimeMs: Date.now() - startedAt,
      source: 'admin-test'
    });
    res.json({
      ok: false,
      error: result.error,
      fallback: streamResult.ok ? null : streamResult.error
    });
  }));

  app.post('/api/admin/test/search2api-status', auth.requireAdmin, asyncHandler(async (_req, res) => {
    const baseUrl = getSearch2ApiBaseUrl(config.searchShChatEndpoint);
    const authHeaders = config.searchShApiKey ? { Authorization: `Bearer ${config.searchShApiKey}` } : undefined;
    const result = {
      ok: true,
      source: {
        project: 'lza6/Search-2api',
        url: config.searchShProjectUrl,
        expectedChatEndpoint: '/v1/chat/completions',
        cookieRisk: 'Search-2api 依赖 search.sh 浏览器 Cookie，Cookie 或上游接口变更会导致失效'
      },
      configured: {
        chatEndpoint: config.searchShChatEndpoint,
        baseUrl,
        hasApiKey: Boolean(config.searchShApiKey)
      }
    };

    try {
      const repoTimeout = createTimeoutSignal(8000);
      let repoResponse;
      let repoPayload;
      try {
        repoResponse = await fetch(SEARCH_2API_REPO_API, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: repoTimeout.signal
        });
        repoPayload = await repoResponse.json().catch(() => ({}));
      } finally {
        repoTimeout.clear();
      }
      const pushedAt = repoPayload?.commit?.committer?.date || repoPayload?.commit?.author?.date;
      const ageDays = pushedAt ? Math.floor((Date.now() - new Date(pushedAt).getTime()) / 86_400_000) : null;
      result.upstream = {
        ok: repoResponse.ok,
        status: repoResponse.status,
        latestCommit: repoPayload?.sha,
        latestCommitAt: pushedAt,
        ageDays,
        stale: typeof ageDays === 'number' ? ageDays > SEARCH_2API_STALE_DAYS : null,
        message: typeof ageDays === 'number' && ageDays > SEARCH_2API_STALE_DAYS
          ? `上游最近提交已超过 ${SEARCH_2API_STALE_DAYS} 天，需要以实际接口测试为准`
          : '上游仓库可访问'
      };
    } catch (error) {
      result.ok = false;
      result.upstream = {
        ok: false,
        message: describeProviderFailure(error)
      };
    }

    if (!baseUrl) {
      result.ok = false;
      result.runtime = {
        ok: false,
        message: '未配置 Search-2api Chat Completions 地址'
      };
      res.json(result);
      return;
    }

    const rootUrl = `${baseUrl}/`;
    const modelsUrl = `${baseUrl}/v1/models`;
    try {
      const [rootCheck, modelsCheck] = await Promise.all([
        fetchStatusWithTimeout(rootUrl, { timeoutMs: 8000 }),
        fetchStatusWithTimeout(modelsUrl, { timeoutMs: 8000, headers: authHeaders })
      ]);
      result.runtime = {
        ok: rootCheck.ok || modelsCheck.ok,
        root: rootCheck,
        models: modelsCheck,
        message: modelsCheck.ok
          ? 'Search-2api /v1/models 可访问'
          : 'Search-2api 未通过模型接口探针，请检查服务、Cookie 或 API_MASTER_KEY'
      };
      if (!result.runtime.ok) result.ok = false;
    } catch (error) {
      result.ok = false;
      result.runtime = {
        ok: false,
        message: describeProviderFailure(error)
      };
    }

    // /v1/models 探针通过视为 Search-2api 连通性确认，解除其冷却。
    if (result.runtime?.models?.ok === true) {
      defaultProviderHealth.clearCooldown('search2api');
    }
    res.json(result);
  }));

  app.post(['/api/admin/test/apimodel', '/api/admin/test/grok'], auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminApiModelTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeApiModelWebSearch({
        config,
        query: input.query,
        platform: input.platform,
        model: input.model,
        extraSources: input.extraSources ?? 0,
        webSearch: input.webSearch,
        systemPrompt: input.webSearch ? DEFAULT_API_MODEL_WEB_SEARCH_PROMPT : undefined,
        // Keep the admin test bounded even with native search enabled.
        timeoutMs: 45_000,
        idleTimeoutMs: 25_000,
        reasoningEffort: 'low'
      });
      monitoring.record('apimodel', {
        ok: true,
        action: input.webSearch ? 'search' : 'call',
        message: 'Admin API Model 测试通过',
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('apimodel');
      res.json({ ok: true, ...result });
    } catch (error) {
      monitoring.record('apimodel', {
        ok: false,
        action: input.webSearch ? 'search' : 'call',
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: { message: describeProviderFailure(error), status: error?.status }
      });
    }
  }));

  app.post('/api/admin/test/tavily-search', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminTavilySearchTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeTavilySearchOnly({
        config,
        query: input.query,
        maxResults: input.maxResults ?? 5
      });
      monitoring.record('tavily', {
        ok: true,
        message: 'Admin Tavily Search 测试通过',
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('tavily');
      res.json({
        ok: true,
        provider: result.provider,
        resultCount: result.results.length,
        results: result.results
      });
    } catch (error) {
      monitoring.record('tavily', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.post('/api/admin/test/tavily-fetch', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminFetchTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeTavilyExtractOnly({
        config,
        url: input.url,
        timeoutMs: ADMIN_TEST_TIMEOUT_MS
      });
      monitoring.record('tavily', {
        ok: true,
        message: 'Admin Tavily Fetch 测试通过',
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('tavily');
      res.json({
        ok: true,
        provider: result.provider,
        preview: result.content.slice(0, 2000),
        length: result.content.length
      });
    } catch (error) {
      monitoring.record('tavily', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.post('/api/admin/test/fusion-fetch', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminFetchTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeTavilyFetch({
        config,
        url: input.url,
        timeoutMs: ADMIN_TEST_TIMEOUT_MS
      });
      monitoring.record(result.provider === 'firecrawl' ? 'firecrawl' : 'tavily', {
        ok: true,
        message: `Admin Fusion Fetch 通过：${result.provider}`,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      // 与实际承载抓取的渠道一致：谁出的力就解谁的冷却。
      defaultProviderHealth.clearCooldown(result.provider === 'firecrawl' ? 'firecrawl' : 'tavily');
      res.json({
        ok: true,
        provider: result.provider,
        preview: result.content.slice(0, 2000),
        length: result.content.length
      });
    } catch (error) {
      monitoring.record('tavily', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.post('/api/admin/test/firecrawl-fetch', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminFetchTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeFirecrawlFetch({
        config,
        url: input.url,
        timeoutMs: ADMIN_TEST_TIMEOUT_MS
      });
      monitoring.record('firecrawl', {
        ok: true,
        message: 'Admin Firecrawl 测试通过',
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('firecrawl');
      res.json({
        ok: true,
        provider: result.provider,
        preview: result.content.slice(0, 2000),
        length: result.content.length
      });
    } catch (error) {
      monitoring.record('firecrawl', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.post('/api/admin/test/fusion-map', auth.requireAdmin, asyncHandler(async (req, res) => {
    const input = await adminMapTestSchema.parseAsync(req.body ?? {});
    const startedAt = Date.now();
    try {
      const result = await executeSmartMap({ config, ...input, timeout: input.timeout ?? 30 });
      const mapped = result.source === 'tavily';
      monitoring.record('tavily', {
        ok: mapped,
        message: mapped ? 'Admin Tavily Map 测试通过' : undefined,
        error: mapped ? undefined : new Error(result.fallbackReason || 'Tavily map fallback'),
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      if (mapped) defaultProviderHealth.clearCooldown('tavily');
      res.json({ ok: true, ...result });
    } catch (error) {
      monitoring.record('tavily', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.get('/api/admin/fusion/config-info', auth.requireAdmin, asyncHandler(async (req, res) => {
    const testConnection = req.query.test === '1' || req.query.test === 'true';
    const info = await buildFusionConfigInfo({ config, testConnection });
    res.json(info);
  }));

  app.get(['/api/admin/fusion/models', '/api/admin/apimodel/models', '/api/admin/grok/models'], auth.requireAdmin, asyncHandler(async (_req, res) => {
    trackAdminTest('fusion-models', res);
    try {
      const models = await fetchAvailableModels({ config, timeoutMs: ADMIN_TEST_TIMEOUT_MS });
      res.json({ ok: true, models });
    } catch (error) {
      res.json({
        ok: false,
        error: { message: describeProviderFailure(error), status: error?.status }
      });
    }
  }));

  // Perplexity token 自动同步端点：油猴脚本从 perplexity.ai 抓 cookie POST 到这里。
  // 走 EXEMPT_PATH_RE 绕过站点 gate(脚本无 gate cookie)，改用 X-Sync-Token 密钥自守门。
  // 收到 → 写 HF Secret 持久化 + 热更 Python 池即时生效。session/csrf 明文绝不 log/回显。
  app.post('/api/perplexity/sync-token', asyncHandler(async (req, res) => {
    const syncSecret = process.env.PERPLEXITY_SYNC_TOKEN || '';
    if (!syncSecret) {
      res.status(503).json({ error: { code: 'SYNC_DISABLED', message: 'PERPLEXITY_SYNC_TOKEN 未配置，同步端点未启用' } });
      return;
    }
    if ((req.get('X-Sync-Token') || '') !== syncSecret) {
      res.status(401).json({ error: { code: 'BAD_SYNC_TOKEN', message: 'Invalid sync token' } });
      return;
    }
    const sessionToken = typeof req.body?.session_token === 'string' ? req.body.session_token.trim() : '';
    const csrfToken = typeof req.body?.csrf_token === 'string' ? req.body.csrf_token.trim() : '';
    const rawCookies = req.body?.cookies && typeof req.body.cookies === 'object' && !Array.isArray(req.body.cookies)
      ? Object.fromEntries(
        Object.entries(req.body.cookies)
          .map(([k, v]) => [String(k).trim(), typeof v === 'string' ? v.trim() : String(v ?? '').trim()])
          .filter(([k, v]) => k && v)
      )
      : null;
    const hasExtraCookies = Boolean(rawCookies && Object.keys(rawCookies).length > 0);
    const id = (typeof req.body?.id === 'string' && req.body.id.trim()) || 'primary';
    if (!((sessionToken && csrfToken) || hasExtraCookies)) {
      res.status(400).json({ error: { code: 'MISSING_TOKEN', message: '请提供 session_token + csrf_token 或新版 cookies 对象' } });
      return;
    }
    // 合并进现有池 config(保留 heart_beat 等)；单号场景以最新覆盖 tokens。
    let poolConfig = {};
    try { poolConfig = JSON.parse(process.env.PERPLEXITY_TOKEN_CONFIG || '{}'); } catch (e) { poolConfig = {}; }
    if (!poolConfig || typeof poolConfig !== 'object' || Array.isArray(poolConfig)) poolConfig = {};
    const entry = { id, csrf_token: csrfToken, session_token: sessionToken };
    if (hasExtraCookies) entry.cookies = rawCookies;
    poolConfig.tokens = [entry];
    const newConfigJson = JSON.stringify(poolConfig);
    process.env.PERPLEXITY_TOKEN_CONFIG = newConfigJson;

    // 写 HF Secret 持久化(扛容器重启)——统一走 writeHfEntries（避免旧 writeHfSecrets ReferenceError）。
    let hfWritten = false;
    const spaceId = resolveHfSpaceId(config);
    const hfToken = resolveHfWriteToken();
    if (spaceId && hfToken) {
      try {
        const results = await writeHfEntries(config, {
          token: hfToken,
          entries: [{ key: 'PERPLEXITY_TOKEN_CONFIG', value: newConfigJson, description: 'Perplexity token (auto-sync)' }]
        });
        hfWritten = Array.isArray(results) && results.every((item) => item.ok);
      } catch (e) { hfWritten = false; }
    }

    // 热更 Python token 池 → 当前进程即时生效，不必重启（replace: true 覆盖同 id 凭据）。
    let hotReloaded = false;
    const pplxBase = (config.perplexityApiUrl || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
    const pplxAdminToken = process.env.PPLX_ADMIN_TOKEN || '';
    if (pplxBase && pplxAdminToken) {
      const hotTimeout = createTimeoutSignal(10000);
      try {
        const r = await fetch(pplxBase + '/pool/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Admin-Token': pplxAdminToken },
          body: JSON.stringify({ ...poolConfig, replace: true }),
          signal: hotTimeout.signal
        });
        hotReloaded = r.ok;
      } catch (e) { hotReloaded = false; } finally {
        hotTimeout.clear();
      }
    }
    // cookie 已更新（无论 HF 写回是否成功，本进程 pool 已热更），解除 perplexity 冷却。
    defaultProviderHealth.clearCooldown('perplexity');
    logEvent('info', 'perplexity', 'token auto-synced via userscript', { id, hfWritten, hotReloaded });
    res.json({
      ok: true, id, hfWritten, hotReloaded,
      note: hotReloaded ? 'cookie 已即时生效' : (hfWritten ? 'cookie 已存 HF Secret，下次重启生效' : 'cookie 已接收但未持久化(检查 HF_WRITE_TOKEN)')
    });
  }));

  // Perplexity model catalogue (hardcoded — models are defined service-side).
  app.get('/api/admin/perplexity/models', auth.requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      groups: [
        {
          mode: 'pro',
          label: 'Pro 模式',
          models: [
            { id: 'perplexity-search', default: true },
            { id: 'sonar' },
            { id: 'gpt-5-4' },
            { id: 'claude-4-6-sonnet' },
            { id: 'gemini-3-1-pro' }
          ]
        },
        {
          mode: 'reasoning',
          label: 'Reasoning 模式',
          models: [
            { id: 'perplexity-thinking' },
            { id: 'gpt-5-4-thinking' },
            { id: 'claude-4-6-sonnet-thinking' },
            { id: 'gemini-3-1-pro-thinking' },
            { id: 'kimi-k2-thinking' }
          ]
        },
        {
          mode: 'deep',
          label: 'Deep Research 模式',
          models: [
            { id: 'perplexity-deepsearch', slowWarning: '深度·慢·会撞超时，慎用' }
          ]
        }
      ]
    });
  });

  // Perplexity cookie: validate JSON structure and write to HF Secret PERPLEXITY_TOKEN_CONFIG.
  app.post('/api/admin/perplexity/cookie', auth.requireAdmin, asyncHandler(async (req, res) => {
    const raw = req.body?.cookieJson;
    if (!raw || typeof raw !== 'string' || !raw.trim()) {
      res.status(400).json({ error: { code: 'INVALID_INPUT', message: '请提供 cookieJson 字符串' } });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw.trim());
    } catch {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'cookieJson 不是合法的 JSON' } });
      return;
    }

    if (!Array.isArray(parsed?.tokens) || parsed.tokens.length === 0) {
      res.status(400).json({
        error: { code: 'INVALID_STRUCTURE', message: '格式需包含 {"tokens":[{id, csrf_token, session_token 或 cookies}]}' }
      });
      return;
    }
    const missingField = parsed.tokens.some((token) => {
      const hasLegacy = Boolean(token?.csrf_token && token?.session_token);
      const hasExtra = Boolean(
        token?.cookies &&
        typeof token.cookies === 'object' &&
        !Array.isArray(token.cookies) &&
        Object.values(token.cookies).some((v) => String(v || '').trim())
      );
      return !token?.id || !(hasLegacy || hasExtra);
    });
    if (missingField) {
      res.status(400).json({
        error: { code: 'INVALID_TOKEN_FIELDS', message: '每个账号至少要有 id，以及 csrf_token+session_token 或新版 cookies 对象' }
      });
      return;
    }

    const spaceId = resolveHfSpaceId(config);
    if (!spaceId) {
      res.status(400).json({ error: { code: 'HF_SPACE_ID_MISSING', message: '未配置 Space 名称，无法写回云端密钥' } });
      return;
    }
    const token = resolveHfWriteToken();
    if (!token) {
      res.status(400).json({ error: { code: 'HF_WRITE_TOKEN_MISSING', message: '未配置云端写回令牌，无法保存' } });
      return;
    }

    const results = await writeHfEntries(config, {
      token,
      entries: [{ key: 'PERPLEXITY_TOKEN_CONFIG', value: raw.trim(), description: 'Perplexity token config' }]
    });
    const ok = results.every((item) => item.ok);
    let hotReloaded = false;
    if (ok) {
      process.env.PERPLEXITY_TOKEN_CONFIG = raw.trim();
      // 新 cookie 已生效，旧的 perplexity 冷却（登录失效负缓存）应立即解除。
      defaultProviderHealth.clearCooldown('perplexity');
      const pplxBase = (config.perplexityApiUrl || '').replace(/\/v1\/?$/, '').replace(/\/+$/, '');
      const pplxAdminToken = process.env.PPLX_ADMIN_TOKEN || '';
      if (pplxBase && pplxAdminToken) {
        const hotTimeout = createTimeoutSignal(10000);
        try {
          const r = await fetch(pplxBase + '/pool/import', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Admin-Token': pplxAdminToken },
            body: JSON.stringify({ ...parsed, replace: true }),
            signal: hotTimeout.signal
          });
          hotReloaded = r.ok;
        } catch { hotReloaded = false; } finally {
          hotTimeout.clear();
        }
      }
    }
    logEvent(ok ? 'info' : 'warn', 'perplexity', 'Perplexity cookie config update finished', {
      ok,
      hotReloaded,
      tokenCount: parsed.tokens.length
    });
    res.status(ok ? 200 : 502).json({
      ok,
      hotReloaded,
      tokenCount: parsed.tokens.length,
      note: ok
        ? (hotReloaded ? '已保存并即时热更新，可直接点测试。' : '已写入云端密钥，重启服务后生效。')
        : '写入云端密钥失败，请检查写回令牌权限。',
      results
    });
  }));

  // Perplexity connectivity test: fire a small chat request and return ok/model/snippet/elapsed.
  app.post('/api/admin/test/perplexity', auth.requireAdmin, asyncHandler(async (req, res) => {
    if (!config.perplexityApiUrl) {
      res.json({ ok: false, error: { message: '未配置 PERPLEXITY_API_URL' } });
      return;
    }

    const startedAt = Date.now();
    const timeout = createTimeoutSignal(ADMIN_TEST_TIMEOUT_MS);
    const model = req.body?.model || config.perplexityModel || 'perplexity-search';
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (config.perplexityApiKey) headers.Authorization = `Bearer ${config.perplexityApiKey}`;
      const response = await fetch(`${config.perplexityApiUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: (typeof req.body?.query === 'string' && req.body.query.trim()) || 'who founded Tesla' }],
          max_tokens: 200
        }),
        signal: timeout.signal
      });
      const text = await response.text();
      const elapsed = Date.now() - startedAt;
      let payload;
      try { payload = JSON.parse(text); } catch { payload = { text }; }
      if (!response.ok) {
        monitoring.record('perplexity', {
          ok: false,
          message: `Perplexity 测试响应 ${response.status}`,
          responseTimeMs: elapsed,
          source: 'admin-test'
        });
        res.json({ ok: false, error: { message: `Perplexity 响应 ${response.status} ${response.statusText}`, body: text.slice(0, 800) } });
        return;
      }
      const snippet = (
        payload?.choices?.[0]?.message?.content ||
        payload?.choices?.[0]?.text ||
        text
      ).slice(0, 500);
      const authWall = /sign up and repeat your request|please sign in|log in to continue/i.test(snippet);
      if (authWall) {
        monitoring.record('perplexity', {
          ok: false,
          message: 'Perplexity 登录已失效（返回注册提示），请刷新账号 Cookie',
          responseTimeMs: elapsed,
          source: 'admin-test'
        });
        res.json({
          ok: false,
          model,
          elapsed,
          snippet,
          error: { message: 'Perplexity 账号登录已失效（返回「Sign up and repeat your request」），需要重新导入登录 Cookie' }
        });
        return;
      }
      monitoring.record('perplexity', {
        ok: true,
        message: 'Admin Perplexity 测试通过',
        responseTimeMs: elapsed,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('perplexity');
      res.json({ ok: true, model, snippet, elapsed });
    } catch (error) {
      monitoring.record('perplexity', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    } finally {
      timeout.clear();
    }
  }));

  app.post('/api/admin/test/serper', auth.requireAdmin, asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    const query = typeof req.body?.query === 'string' && req.body.query.trim()
      ? req.body.query.trim()
      : 'latest AI search news';
    try {
      const result = await executeSerperSearch({
        config,
        query,
        maxResults: 5,
        timeoutMs: ADMIN_TEST_TIMEOUT_MS
      });
      const elapsed = Date.now() - startedAt;
      monitoring.record('serper', {
        ok: true,
        message: 'Admin Serper 测试通过',
        responseTimeMs: elapsed,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('serper');
      res.json({
        ok: true,
        answer: result.answer,
        credits: result.credits,
        snippet: String(result.content || '').slice(0, 600),
        sourceCount: Array.isArray(result.sources) ? result.sources.length : 0,
        elapsed
      });
    } catch (error) {
      monitoring.record('serper', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.post('/api/admin/test/exa', auth.requireAdmin, asyncHandler(async (req, res) => {
    const startedAt = Date.now();
    const query = typeof req.body?.query === 'string' && req.body.query.trim()
      ? req.body.query.trim()
      : 'latest AI search news';
    try {
      const result = await executeExaSearch({
        config,
        query,
        maxResults: 5,
        timeoutMs: ADMIN_TEST_TIMEOUT_MS
      });
      const elapsed = Date.now() - startedAt;
      monitoring.record('exa', {
        ok: true,
        message: 'Admin Exa 测试通过',
        responseTimeMs: elapsed,
        source: 'admin-test'
      });
      defaultProviderHealth.clearCooldown('exa');
      res.json({
        ok: true,
        costDollars: result.costDollars,
        snippet: String(result.content || '').slice(0, 600),
        sourceCount: Array.isArray(result.sources) ? result.sources.length : 0,
        elapsed
      });
    } catch (error) {
      monitoring.record('exa', {
        ok: false,
        error,
        responseTimeMs: Date.now() - startedAt,
        source: 'admin-test'
      });
      res.json({
        ok: false,
        error: formatAdminTestError(
          error,
          error instanceof Error ? error.message : String(error)
        )
      });
    }
  }));

  app.use('/api/admin', (error, _req, res, _next) => {
    sendAdminError(error, res);
  });
  const streamableSessions = new Map();
  const sseSessions = new Map();
  // Both MCP transports pass the original POST headers as requestInfo.headers.
  // Only the auth middleware can mark that specific request as authenticated.
  const mcpOperatorRequests = new WeakMap();
  const requireMcpPost = (req, res, next) => auth.requireMcp(req, res, () => {
    if (auth.mcpAuthEnabled) mcpOperatorRequests.set(req.headers, config.mcpAuthToken);
    next();
  });
  const canSyncHf = (headers) => auth.mcpAuthEnabled && mcpOperatorRequests.get(headers) === config.mcpAuthToken;

  const registerMcpProfile = (server, _profile) => {
    createPrecisionTools(server, config, sourceCache, {
      includeSearch: false,
      includeFusion: true,
      monitoring
    });
    createFusionSearchTools(server, config, sourceCache, persistConfig, canSyncHf);
    registerResources(server, config);
  };

  const createServerInstance = (profile = 'full') => {
    const server = new McpServer(
      {
        name: config.serverName,
        version: config.serverVersion,
        icons: [
          {
            src: 'https://huggingface.co/favicon.ico',
            sizes: ['32x32'],
            mimeType: 'image/png'
          }
        ]
      },
      {
        capabilities: {
          logging: {},
          tools: {
            listChanged: true
          },
          resources: {
            listChanged: true
          }
        },
        instructions:
          `This endpoint exposes the "${profile}" FusionSearch MCP profile. ` +
          'Use /mcp as the primary unified FusionSearch MCP entry. It combines eight provider layers: LibreSearch, Search-2api, API Model, Tavily, Firecrawl, Perplexity, Serper, and Exa. ' +
          'Preferred smart tools are "smart_research", "smart_fetch", and "fusion_status"; smart tools run the Fusion Orchestrator evidence pipeline with intent routing, evidence normalization, dedup/ranking, cross-checking, and synthesis. Provider tools are "web_search", "web_fetch", "web_map", "libre_search", "search2api_chat", and "fusion_research". Legacy fusionsearch_* and libresearch_* tools remain available for compatibility. ' +
          'POST initialize/call requests to / or /mcp (Streamable HTTP). If headers are inconvenient, /mcp/ApiKey=<token> is supported as a convenience shortcut. Legacy SSE clients connect to /sse (or /mcp/sse) and POST to /messages (or /mcp/messages) with the provided sessionId.'
      }
    );

    registerMcpProfile(server, profile);

    return server;
  };

  const streamableRoutes = [
    { path: '/mcp', profile: 'full' },
    { path: '/', profile: 'full' },
    { path: '/libresearch/mcp', profile: 'libresearch' },
    { path: '/fusion/mcp', profile: 'fusion' }
  ];
  const tokenizedStreamableRoutes = streamableRoutes
    .filter(({ path }) => path !== '/')
    .map(({ path, profile }) => ({
      path: `${path}/ApiKey=:mcpPathToken`,
      profile
    }));

  const streamablePostHandler = (profile) => async (req, res) => {
    const sessionId = req.headers['mcp-session-id'];
    const session = sessionId ? streamableSessions.get(sessionId) : undefined;

    try {
      if (!session) {
        if (!isInitializeRequest(req.body)) {
          res.status(400).json({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Bad Request: 无有效的 session 初始化请求'
            },
            id: null
          });
          return;
        }

        const server = createServerInstance(profile);
        const newTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            streamableSessions.set(id, {
              transport: newTransport,
              server
            });
          }
        });

        newTransport.onclose = () => {
          if (newTransport.sessionId) {
            streamableSessions.delete(newTransport.sessionId);
          }
          if (typeof server.close === 'function') {
            server.close().catch((error) => {
              console.error('[MCP] 关闭 server 失败', error);
            });
          }
        };

        await server.connect(newTransport);
        await newTransport.handleRequest(req, res, req.body);
        return;
      }

      await session.transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[MCP] 请求处理失败', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: error?.message ?? 'Internal Server Error'
          },
          id: null
        });
      }
    }
  };

  [...streamableRoutes, ...tokenizedStreamableRoutes].forEach(({ path, profile }) => {
    app.post(path, requireMcpPost, streamablePostHandler(profile));
  });

  const handleSessionRequest = async (req, res) => {
    const sessionId = req.headers['mcp-session-id'];
    const session = sessionId ? streamableSessions.get(sessionId) : undefined;

    if (!sessionId || !session) {
      res.status(400).send('Invalid or missing session ID');
      return;
    }

    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      console.error('[MCP] session 请求失败', error);
      if (!res.headersSent) {
        res.status(500).send('Internal Server Error');
      }
    }
  };

  [...streamableRoutes, ...tokenizedStreamableRoutes].forEach(({ path }) => {
    if (path === '/') {
      app.get(path, (req, res, next) => {
        if (mountEnabled('ENABLE_GATEWAY_PROXY')) {
          next('route');
          return;
        }
        const accept = String(req.headers.accept ?? '');
        if (!req.headers['mcp-session-id'] && (accept.includes('text/html') || accept === '*/*')) {
          res.redirect(302, '/admin');
          return;
        }
        auth.requireMcp(req, res, next);
      }, handleSessionRequest);
    } else {
      app.get(path, auth.requireMcp, handleSessionRequest);
    }
    app.delete(path, auth.requireMcp, handleSessionRequest);
  });

  const sseRoutes = [
    { path: '/mcp/sse', eventPath: '/mcp/messages', profile: 'full' },
    { path: '/sse', eventPath: '/messages', profile: 'full' },
    { path: '/libresearch/mcp/sse', eventPath: '/libresearch/mcp/messages', profile: 'libresearch' },
    { path: '/fusion/mcp/sse', eventPath: '/fusion/mcp/messages', profile: 'fusion' }
  ];
  const tokenizedSseRoutes = [
    {
      path: '/mcp/ApiKey=:mcpPathToken/sse',
      eventPath: (req) => `/mcp/ApiKey=${encodeURIComponent(req.params.mcpPathToken)}/messages`,
      profile: 'full'
    },
    {
      path: '/libresearch/mcp/ApiKey=:mcpPathToken/sse',
      eventPath: (req) => `/libresearch/mcp/ApiKey=${encodeURIComponent(req.params.mcpPathToken)}/messages`,
      profile: 'libresearch'
    },
    {
      path: '/fusion/mcp/ApiKey=:mcpPathToken/sse',
      eventPath: (req) => `/fusion/mcp/ApiKey=${encodeURIComponent(req.params.mcpPathToken)}/messages`,
      profile: 'fusion'
    }
  ];

  const createSseHandler = (eventPath, profile) => async (req, res) => {
    try {
      const server = createServerInstance(profile);
      const resolvedEventPath = typeof eventPath === 'function' ? eventPath(req) : eventPath;
      const transport = new SSEServerTransport(resolvedEventPath, res);

      sseSessions.set(transport.sessionId, { transport, server });

      res.on('close', async () => {
        if (transport.sessionId) {
          sseSessions.delete(transport.sessionId);
        }
        try {
          await transport.close();
        } catch (error) {
          console.error('[MCP] 关闭 SSE transport 失败', error);
        }
        try {
          if (typeof server.close === 'function') {
            await server.close();
          }
        } catch (error) {
          console.error('[MCP] 关闭 SSE server 失败', error);
        }
      });

      await server.connect(transport);
    } catch (error) {
      console.error('[MCP] SSE 初始化失败', error);
      if (!res.headersSent) {
        res.status(500).send('Failed to initialize SSE transport');
      }
    }
  };

  [...sseRoutes, ...tokenizedSseRoutes].forEach(({ path, eventPath, profile }) => {
    app.get(path, auth.requireMcp, createSseHandler(eventPath, profile));
  });

  const sseMessagePaths = ['/mcp/messages', '/messages', '/libresearch/mcp/messages', '/fusion/mcp/messages'];
  const tokenizedSseMessagePaths = [
    '/mcp/ApiKey=:mcpPathToken/messages',
    '/libresearch/mcp/ApiKey=:mcpPathToken/messages',
    '/fusion/mcp/ApiKey=:mcpPathToken/messages'
  ];

  const handleSseMessage = async (req, res) => {
    const sessionId = (req.query.sessionId ?? req.headers['mcp-session-id'])?.toString();
    if (!sessionId) {
      res.status(400).send('Missing sessionId');
      return;
    }

    const session = sseSessions.get(sessionId);
    if (!session) {
      res.status(400).send('No transport found for sessionId');
      return;
    }

    try {
      await session.transport.handlePostMessage(req, res, req.body);
    } catch (error) {
      console.error('[MCP] 处理 SSE 消息失败', error);
      if (!res.headersSent) {
        res.status(500).send('Failed to handle SSE message');
      }
    }
  };

  [...sseMessagePaths, ...tokenizedSseMessagePaths].forEach((path) => {
    app.post(path, requireMcpPost, handleSseMessage);
  });

  app.get('/api/search/stream', async (req, res) => {
    const query = resolveQuery(req.query.q);

    const overrides = { ...req.query };
    delete overrides.q;

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });

    const abortController = new AbortController();
    req.on('close', () => abortController.abort());

    const sendEvent = (event, data) => {
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('init', {
      message: 'SSE stream established',
      query,
      endpoint: config.searchEndpoint
    });

    try {
      const { payload, params } = await executeSearch({
        endpoint: config.searchEndpoint,
        defaultParams: config.defaultParams,
        query,
        overrides,
        signal: abortController.signal
      });

      sendEvent('results', {
        receivedAt: new Date().toISOString(),
        params,
        payload
      });
    } catch (error) {
      if (abortController.signal.aborted) {
        sendEvent('aborted', { message: 'Request aborted by client.' });
      } else {
        sendEvent('error', {
          message: 'Failed to fetch search results.',
          details: error instanceof Error ? error.message : error,
          status: error?.status,
          body: error?.body
        });
      }
    } finally {
      sendEvent('end', { message: 'Stream closed.' });
      res.end();
    }
  });

  // Liveness/version stamp, kept byte-compatible with the previous /health shape.
  app.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ status: 'ok', build: buildHealthStamps() });
  });

  // Public machine readiness. Always JSON (never the cover HTML), bounded probes
  // for services that are actually enabled, 503 when any enabled service is not
  // ready. It only reports; it never signals, restarts or exits anything.
  app.get('/readyz', asyncHandler(async (_req, res) => {
    let snapshot;
    try {
      snapshot = await collectReadiness({ env: process.env });
    } catch {
      // Defense in depth: an unexpected readiness bug must not take down the
      // process (PID1 stays alive) — report not-ready instead.
      snapshot = {
        ok: false,
        services: { fusion: { enabled: true, ok: false, reason: 'internal_error' } },
        stamps: { ...buildHealthStamps(), generatedAt: new Date().toISOString() }
      };
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(snapshot.ok ? 200 : 503).type('application/json').json(snapshot);
  }));

  app.get('/status', (_req, res) => {
    res.json({
      name: config.serverName,
      version: config.serverVersion,
      mcpEndpoint: '/mcp',
      mcpEndpoints: {
        full: '/mcp',
        fullApiKeyShortcut: '/mcp/ApiKey=<MCP_AUTH_TOKEN>',
        libresearch: '/libresearch/mcp',
        fusion: '/fusion/mcp',
        sseApiKeyShortcut: '/mcp/ApiKey=<MCP_AUTH_TOKEN>/sse'
      },
      mcpAuthEnabled: auth.mcpAuthEnabled,
      adminAuthEnabled: auth.adminAuthEnabled,
      // Truthful gate state: 'disabled' must never be read as "protected".
      siteGateEnabled: siteGate.enabled,
      siteGateState: siteGate.state,
      readyzEndpoint: '/readyz',
      sseEndpoint: '/api/search/stream'
    });
  });

  registerGatewayProxy(app);

  return { app, monitoring };
}
