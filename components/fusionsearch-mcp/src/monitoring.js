import { randomUUID } from 'node:crypto';
import { executeSearch } from './searchClient.js';
import { getFusionPublicConfig, resolveFusionConfig, executeTavilySearchOnly, executeFirecrawlFetch } from './fusionClients.js';
import { executeSerperSearch, getSerperPublicConfig } from './serperClient.js';
import { executeExaSearch, getExaPublicConfig } from './exaClient.js';
import { logEvent } from './logger.js';
import {
  defaultProviderHealth, computeProviderFingerprint, describeProviderFailure, sanitizeErrorMessage,
  classifyProviderError, extractHttpStatus, PROVIDER_ERROR_TYPES
} from './providerHealth.js';
import { getProviderProfile } from './providerProfiles.js';

const MONITORED_SERVICES = [
  { id: 'libresearch', name: 'LibreSearch', type: '自建元搜索' },
  { id: 'search2api', name: 'Search-2api', type: 'AI 对话检索' },
  { id: 'apimodel', name: 'API Model', type: 'AI 联网与汇总大脑' },
  { id: 'tavily', name: 'Tavily', type: '搜索与网页抽取' },
  { id: 'firecrawl', name: 'Firecrawl', type: '网页抓取兜底' },
  { id: 'perplexity', name: 'Perplexity', type: 'AI 问答检索' },
  { id: 'serper', name: 'Serper', type: 'Google 搜索' },
  { id: 'exa', name: 'Exa', type: '语义检索' }
];
export const MONITOR_PROVIDER_IDS = Object.freeze(MONITORED_SERVICES.map(({ id }) => id));
const PROBE_COOLDOWN_MS = 10 * 60 * 1000;
const PROBE_DEBOUNCE_MS = 3_000;
const NETWORK_TIMEOUT_MS = 8_000;
const HISTORY_LIMIT = 48;
const sources = new Set(['config-check', 'probe', 'runtime']);
const runtimeSources = new Set(['smart_fetch', 'smart_research', 'mcp-tool', 'admin-test']);
const actions = new Set(['configuration', 'search', 'models', 'initialize', 'scrape', 'pool', 'health', 'call']);
const connectivityActions = new Set(['models', 'initialize', 'pool', 'health']);
const activeProbes = new WeakSet();
const lastCompletion = new WeakMap();
const probeMessages = Object.freeze({
  passed: '检测通过', not_configured: '未启用或缺少必要配置', configuration_only: '配置已核对，未发起网络请求',
  auth_error: '凭据未通过认证', forbidden: '上游拒绝访问', billing_required: '额度或计费状态不允许调用',
  rate_limited: '上游限制调用频率', upstream_error: '上游服务异常', timeout: '上游响应超时',
  network_error: '未能连接上游', invalid_response: '上游返回格式不符合预期', empty_response: '上游返回空结果',
  empty_pool: '账号池报告无可用账号', pool_unverified: '服务可达，未能确认账号池状态', provider_error: '上游未确认此次调用',
  models_only: '模型目录可读，未实测对话', handshake_only: '握手通过，未实测搜索', pool_only: '账号池报告有可用账号，未实测问答'
});
// 状态过期阈值:记录超过 24h 视为过期。过期的 up/down 一律降级 warning(待真实调用确认)——
// 状态只由真实调用/探针刷新(调用反馈制),一次失败后无人调用不该永远装死,一次成功后
// 长期无调用也不该永远装活。paused(未配置)不参与降级。
const STALE_STATUS_MS = 24 * 60 * 60 * 1000;

function formatStaleAge(ts) {
  const hours = Math.max(1, Math.floor((Date.now() - ts) / 3600000));
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

function isCallResult(point) {
  return (point.status === 'up' || point.status === 'down') &&
    ((point.source === 'runtime' && !connectivityActions.has(point.action)) ||
     (point.source === 'probe' && ['search', 'scrape'].includes(point.action)));
}

function isRecentCallFailure(point) {
  return point?.status === 'down' && isCallResult(point) &&
    Date.now() - Date.parse(point.checkedAt ?? point.ts) <= STALE_STATUS_MS;
}

function supersedesObservation(previous, next) {
  if (previous?.status !== 'down') return true;
  // A failed handshake is also weak: letting it replace a failed call would allow
  // the next handshake to "recover" the call. Replay uses this same rule.
  if (isRecentCallFailure(previous)) return isCallResult(next);
  return next.source !== 'config-check' && !(previous.action === 'pool' && next.action === 'health');
}

export function normalizeServiceId(id) {
  return id === 'grok' || id === 'apimodel_search' ? 'apimodel' : id;
}

export function createMonitoringState() {
  const events = new Map();
  const lastChecks = new Map();
  const histories = new Map(MONITORED_SERVICES.map((s) => [s.id, []]));
  let lastProbeAt = 0;
  return {
    record(serviceId, event = {}) {
      serviceId = normalizeServiceId(serviceId);
      const service = MONITORED_SERVICES.find((item) => item.id === serviceId);
      if (!service || event.status === 'cancelled' || event.errorType === 'cancelled') return null;
      const normalized = normalizeMonitorEvent(serviceId, event);
      lastChecks.set(serviceId, normalized);
      if (supersedesObservation(events.get(serviceId), normalized)) events.set(serviceId, normalized);
      const hist = histories.get(serviceId);
      // Configuration checks describe the latest check but never evict real sample ticks.
      if (normalized.source !== 'config-check') {
        hist.push(historyPoint(normalized));
        if (hist.length > HISTORY_LIMIT) {
          // Keep an unresolved failure across export/restart even after a full ring of probes.
          const pending = isRecentCallFailure(hist[0]) && !hist.slice(1).some(isCallResult);
          hist.splice(pending ? 1 : 0, 1);
        }
      }
      const failed = normalized.status === 'down';
      const message = failed ? `渠道调用未通过（${normalized.message}）` : normalized.status === 'up' ? '渠道调用通过' : '渠道状态已更新';
      if (!normalized.batchId) logEvent(failed ? 'warn' : 'info', 'monitoring', message, {
        provider: serviceId, status: normalized.status, responseTimeMs: normalized.responseTimeMs, source: normalized.source, action: normalized.action,
        checkedAt: normalized.checkedAt, reason: normalized.logReason, httpStatus: normalized.httpStatus, ...computeUptime24h(hist)
      });
      return normalized;
    },
    get(serviceId) {
      return events.get(normalizeServiceId(serviceId)) || null;
    },
    getLatestCheck(serviceId) { return lastChecks.get(normalizeServiceId(serviceId)) || null; },
    getHistory(serviceId) { return histories.get(normalizeServiceId(serviceId)) ?? []; },
    exportHistory() {
      return Object.fromEntries([...histories].map(([id, points]) => {
        const latest = lastChecks.get(id);
        const exported = points.map((point) => ({ ...point }));
        if (latest?.source === 'config-check') exported.push({ ...historyPoint(latest), checkOnly: true });
        return [id, exported];
      }));
    },
    importHistory(obj) {
      if (!obj || typeof obj !== 'object') return;
      // Prefer the canonical ring when a snapshot carries both representations.
      const rings = new Map();
      for (const [name, points] of Object.entries(obj)) {
        const id = normalizeServiceId(name);
        if (histories.has(id) && Array.isArray(points) && (name === id || !rings.has(id))) rings.set(id, points);
      }
      for (const [id, points] of rings) {
        const metadata = points.at(-1)?.checkOnly === true && points.at(-1)?.source === 'config-check' ? points.at(-1) : null;
        const restored = points.slice(-HISTORY_LIMIT - 1).filter((p) => p && p !== metadata && Number.isFinite(Date.parse(p.ts))).slice(-HISTORY_LIMIT).map((p) => historyPoint({
          ...p, checkedAt: new Date(p.ts).toISOString(),
          // Earlier billed-channel probes all used 'probe'; without an action their kind is unverified.
          source: p.source === 'probe' && (!actions.has(p.action) || p.action === 'configuration' || p.action === 'call') ? null : p.source
        }));
        histories.set(id, restored);
        if (!lastChecks.has(id) && (metadata || restored.length)) {
          const restoreEvent = (point) => ({ ...historyPoint({ ...point, checkedAt: point.ts }), checkedAt: point.ts,
            message: Object.hasOwn(probeMessages, point.reason) ? probeMessages[point.reason] : '已恢复历史记录（仅保留安全状态）' });
          const latest = metadata && Number.isFinite(Date.parse(metadata.ts)) ? restoreEvent(metadata) : restored.length ? restoreEvent(restored.at(-1)) : null;
          if (latest) lastChecks.set(id, latest);
          const measured = restored.reduce((previous, point) =>
            (point.source === 'runtime' || point.source === 'probe') && supersedesObservation(previous, point) ? point : previous, null);
          if (measured) events.set(id, restoreEvent(measured));
          else if (latest?.source === 'config-check') events.set(id, latest);
        }
      }
    },
    getLastProbeAt() {
      return lastProbeAt;
    },
    setLastProbeAt(value = Date.now()) {
      lastProbeAt = value;
    }
  };
}

export const API_MODEL_ENV_NAMES = Object.freeze({
  apiModelUrl: ['API_MODEL_URL', 'GROK_API_URL'],
  apiModelKey: ['API_MODEL_KEY', 'GROK_API_KEY'],
  apiModel: ['API_MODEL', 'APIMODEL', 'GROK_MODEL'],
  apiModelWebSearch: ['API_MODEL_WEB_SEARCH'],
  apiModelReasoningEffort: ['API_MODEL_REASONING_EFFORT', 'GROK_REASONING_EFFORT'],
  apiModelTotalTimeoutMs: ['API_MODEL_SUMMARY_TIMEOUT_MS', 'GROK_SUMMARY_TIMEOUT_MS'],
  apiModelIdleTimeoutMs: ['API_MODEL_IDLE_TIMEOUT_MS', 'GROK_IDLE_TIMEOUT_MS'],
  apiModelTtfbTimeoutMs: ['API_MODEL_TTFB_TIMEOUT_MS', 'GROK_TTFB_TIMEOUT_MS'],
  apiModelFallbackUrl: ['API_MODEL_FALLBACK_URL', 'GROK_FALLBACK_API_URL'],
  apiModelFallbackKey: ['API_MODEL_FALLBACK_KEY', 'GROK_FALLBACK_API_KEY'],
  apiModelFallbackModel: ['API_MODEL_FALLBACK_MODEL', 'GROK_FALLBACK_MODEL'],
  apiModelSystemPrompt: ['API_MODEL_SYSTEM_PROMPT', 'GROK_SYSTEM_PROMPT']
});

function keyCenterFusion(config) {
  const values = { ...config };
  for (const [field, names] of Object.entries(API_MODEL_ENV_NAMES)) {
    const name = names.find((key) => process.env[key]?.trim());
    if (name) values[field] = process.env[name].trim();
  }
  // Keep secret fields for owner status, but apply public URL/model redaction to env values too.
  const { apiModelUrl, apiModel } = getFusionPublicConfig(values);
  return { ...resolveFusionConfig(values), apiModelUrl, apiModel };
}

export function buildKeyStatus(config = {}) {
  const fusion = keyCenterFusion(config);
  return [
    endpointStatus('libresearchEndpoint', 'LibreSearch Endpoint', config.searchEndpoint, ['SEARCH_ENDPOINT']),
    secretStatus('search2apiBearer', 'Search-2api Bearer', config.searchShApiKey, ['SEARCH_SH_API_KEY', 'API_MASTER_KEY']),
    cookieStatus('search2apiCookie', 'Search-2api Cookie', process.env.SEARCH_SH_COOKIE || ''),
    // API Model 端点/模型在 HF 上是 Variables，而 env 优先于 runtime.json —— 这两行必须能在
    // 密钥中心直接改并写回，否则 UI 改了重启就回滚（看起来"改不动"）。
    endpointStatus('apiModelUrl', 'API Model API URL', fusion.apiModelUrl, API_MODEL_ENV_NAMES.apiModelUrl),
    endpointStatus('apiModel', 'API Model 模型链', fusion.apiModel, API_MODEL_ENV_NAMES.apiModel),
    secretStatus('apiModelKey', 'API Model API Key', fusion.apiModelKey, API_MODEL_ENV_NAMES.apiModelKey),
    secretStatus('tavilyApiKey', 'Tavily REST Key', fusion.tavilyApiKey, ['TAVILY_API_KEY']),
    secretStatus('tavilyMcpToken', 'Tavily MCP Token', fusion.tavilyMcpToken, ['TAVILY_MCP_TOKEN', 'TAVILY_HIKARI_TOKEN']),
    secretStatus('firecrawlApiKey', 'Firecrawl Key', fusion.firecrawlApiKey, ['FIRECRAWL_API_KEY']),
    endpointStatus('serperApiUrl', 'Serper API URL', config.serperApiUrl, ['SERPER_API_URL']),
    secretStatus('serperApiKey', 'Serper API Key', config.serperApiKey, ['SERPER_API_KEY']),
    endpointStatus('exaApiUrl', 'Exa API URL', config.exaApiUrl, ['EXA_API_URL']),
    secretStatus('exaApiKey', 'Exa API Key', config.exaApiKey, ['EXA_API_KEY']),
    secretStatus('adminToken', 'Admin Token', config.adminToken, ['ADMIN_TOKEN']),
    secretStatus('mcpAuthToken', 'MCP Token', config.mcpAuthToken, ['MCP_AUTH_TOKEN']),
    // resin 代理出口(env-only,改后需重启生效)——masked 只显示平台名+出口数,不露 token
    proxyStatus('search2apiBaseUrl', 'Search-2api 反代 (resin)', process.env.SEARCH_SH_BASE_URL || ''),
    proxyStatus('searxngEngineProxy', 'SearXNG 挑IP引擎代理 (resin)', process.env.SEARXNG_ENGINE_PROXY_URL || ''),
    proxyStatus('searxngProxy', 'SearXNG 全局代理 fallback (resin)', process.env.SEARXNG_PROXY_URL || ''),
    endpointStatus('apiModelFallbackUrl', 'API Model 备用 API URL', fusion.apiModelFallbackUrl, API_MODEL_ENV_NAMES.apiModelFallbackUrl),
    endpointStatus('apiModelFallbackModel', 'API Model 备用模型链', fusion.apiModelFallbackModel, API_MODEL_ENV_NAMES.apiModelFallbackModel),
    secretStatus('apiModelFallbackKey', 'API Model 备用 API Key', fusion.apiModelFallbackKey, API_MODEL_ENV_NAMES.apiModelFallbackKey)
  ];
}

// Owner-only: the live plaintext value behind each key-status row, resolved the same
// way buildKeyStatus resolves configured/masked (env var wins, then runtime config).
// Used by the 👁 reveal in the admin key center so runtime-only values also show,
// not just the ones injected from HF Secrets. Never logged; admin-locked endpoint only.
export function buildKeyReveal(config = {}) {
  const fusion = keyCenterFusion(config);
  const pick = (envNames, fallback) => {
    for (const name of envNames) {
      if (process.env[name]) return process.env[name];
    }
    return fallback || '';
  };
  return {
    libresearchEndpoint: pick(['SEARCH_ENDPOINT'], config.searchEndpoint),
    search2apiBearer: pick(['SEARCH_SH_API_KEY', 'API_MASTER_KEY'], config.searchShApiKey),
    search2apiCookie: pick(['SEARCH_SH_COOKIE'], ''),
    apiModelUrl: fusion.apiModelUrl,
    apiModel: fusion.apiModel,
    apiModelKey: fusion.apiModelKey,
    tavilyApiKey: pick(['TAVILY_API_KEY'], fusion.tavilyApiKey),
    tavilyMcpToken: pick(['TAVILY_MCP_TOKEN', 'TAVILY_HIKARI_TOKEN'], fusion.tavilyMcpToken),
    firecrawlApiKey: pick(['FIRECRAWL_API_KEY'], fusion.firecrawlApiKey),
    serperApiUrl: pick(['SERPER_API_URL'], config.serperApiUrl),
    serperApiKey: pick(['SERPER_API_KEY'], config.serperApiKey),
    exaApiUrl: pick(['EXA_API_URL'], config.exaApiUrl),
    exaApiKey: pick(['EXA_API_KEY'], config.exaApiKey),
    adminToken: pick(['ADMIN_TOKEN'], config.adminToken),
    mcpAuthToken: pick(['MCP_AUTH_TOKEN'], config.mcpAuthToken),
    search2apiBaseUrl: pick(['SEARCH_SH_BASE_URL'], ''),
    searxngEngineProxy: pick(['SEARXNG_ENGINE_PROXY_URL'], ''),
    searxngProxy: pick(['SEARXNG_PROXY_URL'], ''),
    // The fallback credential is write-only; expose only the normalized non-secret fields.
    apiModelFallbackUrl: fusion.apiModelFallbackUrl,
    apiModelFallbackModel: fusion.apiModelFallbackModel
  };
}

// SmartSearch v2 契约 §4：第三个参数 healthStore 默认全局单例，调用方（含测试）可注入
// 独立 store。每个 service 额外附带：
//   profile   —— 渠道画像子集 { role, goodForZh, notGoodForZh, billed, fields }
//   cooldown  —— healthStore.getCooldown(id, fingerprint) 的完整冷却状态
//   inCooldown—— Boolean 快捷标志（兼容旧 status 字段，不改原语义）
//   errorType —— 最近一次事件若带 errorType 则透出，否则 null
// 处于冷却中且非 paused 时，在 message 末尾追加人类可读的冷却说明（status 保持原值兼容）。
export function buildMonitoringSnapshot(config = {}, monitor = createMonitoringState(), healthStore = defaultProviderHealth) {
  const keyStatus = buildKeyStatus(config);
  const fusion = getFusionPublicConfig(config);
  const services = MONITORED_SERVICES.map((service) => {
    const configured = isServiceConfigured(service.id, config, fusion);
    const last = monitor.get(service.id);
    const latest = monitor.getLatestCheck?.(service.id) || last;
    let status = !configured ? 'paused' : last?.status || 'warning';
    let message = !configured ? '未配置或已关闭' : last?.message || '已配置，等待调用或手动探针确认';
    const lastTs = last?.checkedAt ? Date.parse(last.checkedAt) : null;
    if (configured && lastTs && Number.isFinite(lastTs) && Date.now() - lastTs > STALE_STATUS_MS && last.status !== 'paused') {
      status = 'warning';
      message = `状态已过期(${formatStaleAge(lastTs)}前的${last.status === 'up' ? '成功' : '失败'}记录),等待下次真实调用刷新`;
    }
    const hist = monitor.getHistory(service.id);
    const profile = getProviderProfile(service.id);
    // 冷却查询做防御性兜底：指纹计算/存储异常绝不应拖垮整个监控快照。
    let cooldown = null;
    try {
      cooldown = healthStore && typeof healthStore.getCooldown === 'function'
        ? healthStore.getCooldown(service.id, computeProviderFingerprint(service.id, config))
        : null;
    } catch {
      cooldown = null;
    }
    const inCooldown = Boolean(cooldown?.inCooldown);
    if (inCooldown && status !== 'paused') {
      const remainingSec = Math.max(1, Math.ceil((cooldown?.remainingMs || 0) / 1000));
      const typePart = cooldown?.errorType ? `，类型 ${cooldown.errorType}` : '';
      message = `${message}；冷却中（剩余约 ${remainingSec} 秒${typePart}，期间自动跳过该源）`;
    }
    return {
      ...service,
      configured,
      status,
      statusLabel: statusLabel(status),
      message,
      responseTimeMs: last?.responseTimeMs ?? null,
      checkedAt: last?.checkedAt ?? null,
      source: last?.source ?? null,
      action: last?.action ?? null,
      latestCheck: latest ? { ...historyPoint(latest), message: latest.message } : null,
      history: hist,
      ...computeUptime24h(hist),
      profile: profile
        ? {
            role: profile.role,
            goodForZh: profile.goodForZh,
            notGoodForZh: profile.notGoodForZh,
            billed: profile.billed,
            fields: profile.fields
          }
        : null,
      cooldown,
      inCooldown,
      errorType: typeof last?.errorType === 'string' && last.errorType ? last.errorType : null
    };
  });
  const counts = services.reduce((acc, service) => {
    acc[service.status] = (acc[service.status] || 0) + 1;
    return acc;
  }, {});
  return {
    ok: true,
    count: services.length,
    counts: {
      up: counts.up || 0,
      warning: counts.warning || 0,
      down: counts.down || 0,
      paused: counts.paused || 0
    },
    services,
    keyStatus,
    lastProbeAt: monitor.getLastProbeAt() || null
  };
}

export async function runMonitoringProbe({ config, monitor, force = false, deep = false, providerId = null, batchId = randomUUID() }) {
  providerId = normalizeServiceId(providerId);
  if (providerId !== null && !MONITOR_PROVIDER_IDS.includes(providerId)) throw new RangeError('Unknown monitoring provider');
  const state = monitor || createMonitoringState();
  const now = Date.now();
  const lastProbeAt = state.getLastProbeAt();
  const remaining = PROBE_DEBOUNCE_MS - (now - (lastCompletion.get(state) ?? 0));
  const skipped = (reason, delay) => ({ ...buildMonitoringSnapshot(config, state), probe: {
    skipped: true, reason, retryAfterSec: Math.max(1, Math.ceil(delay / 1000))
  } });
  if (activeProbes.has(state)) return skipped('已有体检正在运行', PROBE_DEBOUNCE_MS);
  if (remaining > 0) return skipped('两次体检间隔过短', remaining);
  if (!force && lastProbeAt && now - lastProbeAt < PROBE_COOLDOWN_MS) return skipped('普通体检冷却中', PROBE_COOLDOWN_MS - (now - lastProbeAt));

  const targets = providerId ? [providerId] : MONITOR_PROVIDER_IDS;
  const provider = providerId || 'all';
  activeProbes.add(state);
  if (!providerId) state.setLastProbeAt(now);
  logEvent('info', 'probe', '开始检测', { batchId, provider, action: 'batch', phase: 'start', count: targets.length });
  try {
    const results = await Promise.all(targets.map(async (id) => {
      const start = Date.now();
      const result = await measureProvider(config, id, deep);
      const event = state.record(id, { ...result, batchId, responseTimeMs: result.source === 'probe' ? Date.now() - start : null });
      logEvent(event.status === 'down' ? 'warn' : 'info', 'probe', event.message, {
        batchId, provider: id, phase: 'result', action: event.action, source: event.source, status: event.status,
        checkedAt: event.checkedAt, reason: event.reason, httpStatus: result.httpStatus, responseTimeMs: event.responseTimeMs,
        ...computeUptime24h(state.getHistory(id))
      });
      return { provider: id, ...historyPoint(event), message: event.message };
    }));
    logEvent(results.some(({ status }) => status === 'down') ? 'warn' : 'info', 'probe', '检测批次结束', {
      batchId, provider, action: 'batch', phase: 'finish', count: results.length, responseTimeMs: Date.now() - now
    });
    return { ...buildMonitoringSnapshot(config, state), probe: { skipped: false, batchId, checkedAt: new Date(now).toISOString(), results } };
  } finally {
    activeProbes.delete(state);
    lastCompletion.set(state, Date.now());
  }
}

function normalizeMonitorEvent(serviceId, event) {
  const status = normalizeStatus(event.status || (event.ok === true ? 'up' : event.ok === false ? 'down' : 'warning'));
  const source = sources.has(event.source) ? event.source : event.source === undefined || runtimeSources.has(event.source) ? 'runtime' : null;
  const action = actions.has(event.action) ? event.action : source === 'runtime' ? 'call' : null;
  const reason = typeof event.reason === 'string' && Object.hasOwn(probeMessages, event.reason) ? event.reason : null;
  const httpStatus = Number.isInteger(event.httpStatus) && event.httpStatus >= 100 && event.httpStatus <= 599
    ? event.httpStatus : extractHttpStatus(event.error) ?? extractHttpStatus(null, event.message);
  let errorType = PROVIDER_ERROR_TYPES.has(event.errorType) || (typeof event.errorType === 'string' && Object.hasOwn(probeMessages, event.errorType))
    ? event.errorType : null;
  let message;
  if (status === 'down') {
    // Message-only callers may also supply upstream bodies. Render only a known
    // probe label or a classification/status, never the original failure text.
    const error = event.error ?? Object.assign(new Error(event.message), { status: httpStatus });
    errorType ??= PROVIDER_ERROR_TYPES.has(event.reason) ? event.reason : classifyProviderError(error).errorType;
    message = source === 'probe' && reason
      ? `${probeMessages[reason]}${httpStatus ? `（HTTP ${httpStatus}）` : ''}`
      : describeProviderFailure({ status: httpStatus, code: error?.code }, errorType);
  } else {
    message = event.error != null ? describeProviderFailure(event.error) : sanitizeErrorMessage(event.message) || (event.ok ? '最近调用成功' : '最近调用失败');
  }
  return {
    serviceId, status, source, action, message, httpStatus, reason, errorType,
    logReason: reason ?? (event.fallbackUsed === true || event.reason === 'fallback_used' ? 'fallback_used' : errorType),
    responseTimeMs: Number.isFinite(event.responseTimeMs) ? Math.max(0, Math.round(event.responseTimeMs)) : null,
    checkedAt: Number.isFinite(Date.parse(event.checkedAt)) ? new Date(event.checkedAt).toISOString() : new Date().toISOString(),
    batchId: event.batchId
  };
}

function historyPoint(event) {
  return { ts: event.checkedAt, status: normalizeStatus(event.status), source: sources.has(event.source) ? event.source : null,
    action: actions.has(event.action) ? event.action : null,
    reason: Object.hasOwn(probeMessages, event.reason) ? event.reason : null,
    responseTimeMs: Number.isFinite(event.responseTimeMs) ? Math.max(0, Math.round(event.responseTimeMs)) : null };
}

function normalizeStatus(status) {
  return ['up', 'warning', 'down', 'paused'].includes(status) ? status : 'warning';
}

function statusLabel(status) {
  return {
    up: '正常',
    warning: '待确认',
    down: '异常',
    paused: '未启用'
  }[status] || '待确认';
}

function computeUptime24h(history) {
  const now = Date.now();
  const recent = history.filter((p) => {
    const ts = Date.parse(p.ts);
    return ts >= now - STALE_STATUS_MS && ts <= now && ['up', 'down'].includes(p.status);
  });
  const runtime = recent.filter((p) => p.source === 'runtime' && !connectivityActions.has(p.action));
  const network = recent.filter((p) => p.source === 'probe' && actions.has(p.action) && !['configuration', 'call'].includes(p.action));
  const calls = [...runtime, ...network.filter((p) => ['search', 'scrape'].includes(p.action))];
  const connectivity = network.filter((p) => connectivityActions.has(p.action));
  const percentage = (points) => points.length ? Math.round((points.filter((p) => p.status === 'up').length / points.length) * 1000) / 10 : null;
  return { uptime24h: percentage(calls), uptime24hSamples: calls.length,
    runtime24h: percentage(runtime), runtime24hSamples: runtime.length,
    probe24h: percentage(connectivity), probe24hSamples: connectivity.length };
}

function isServiceConfigured(id, config, fusion) {
  if (id === 'libresearch') return Boolean(config.searchEndpoint);
  if (id === 'search2api') return Boolean(getSearch2ApiBaseUrl(config.searchShChatEndpoint));
  if (id === 'apimodel') return Boolean(fusion.apiModelUrl && fusion.hasApiModelKey);
  if (id === 'tavily') return Boolean(fusion.tavilyEnabled && fusion.hasTavilyCredentials);
  if (id === 'firecrawl') return Boolean(fusion.hasFirecrawlApiKey);
  if (id === 'perplexity') return Boolean(config.perplexityApiUrl);
  if (id === 'serper') return Boolean(getSerperPublicConfig(config).hasSerperAccess);
  if (id === 'exa') return Boolean(getExaPublicConfig(config).hasExaAccess);
  return false;
}

const probeQuery = 'FusionSearch health';
const probeResult = (status, source, action, reason, httpStatus) => ({
  status, source, action, reason, message: `${probeMessages[reason]}${httpStatus ? `（HTTP ${httpStatus}）` : ''}`,
  ...(httpStatus ? { httpStatus } : {}), ...(status === 'down' ? { errorType: reason } : {})
});
const badResponse = (reason = 'invalid_response') => Object.assign(new Error(reason), { probeReason: reason });
const authHeaders = (key) => key ? { Authorization: `Bearer ${key}` } : {};

async function measureProvider(config, id, deep) {
  const fusion = getFusionPublicConfig(config);
  if (!isServiceConfigured(id, config, fusion)) return probeResult('paused', 'config-check', 'configuration', 'not_configured');
  const mcp = fusion.tavilyProvider === 'mcp';
  if (!deep && (['firecrawl', 'serper', 'exa'].includes(id) || (id === 'tavily' && !mcp))) {
    return probeResult('warning', 'config-check', 'configuration', 'configuration_only');
  }
  let action = ({ search2api: 'models', apimodel: 'models', perplexity: 'pool', firecrawl: 'scrape' })[id] || (id === 'tavily' && mcp ? 'initialize' : 'search');
  try {
    let reason = 'passed';
    if (id === 'libresearch') {
      const { payload } = await executeSearch({ endpoint: config.searchEndpoint, defaultParams: config.defaultParams, query: probeQuery,
        overrides: { pageno: '1', categories: 'general', format: 'json' }, signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
      if (!Array.isArray(payload?.results)) throw badResponse();
      if (!payload.results.some((item) => typeof item?.url === 'string' && item.url)) throw badResponse('empty_response');
    } else if (id === 'search2api') {
      const data = await readProbeJson(`${getSearch2ApiBaseUrl(config.searchShChatEndpoint)}/v1/models`, { headers: authHeaders(config.searchShApiKey) });
      if (!Array.isArray(data?.data)) throw badResponse();
      if (!data.data.some((item) => typeof item?.id === 'string' && item.id)) throw badResponse('empty_response');
      reason = 'models_only';
    } else if (id === 'apimodel') {
      const resolved = resolveFusionConfig(config);
      const data = await readProbeJson(`${resolved.apiModelUrl.replace(/\/+$/u, '')}/models`, { headers: authHeaders(resolved.apiModelKey) });
      if (!Array.isArray(data?.data)) throw badResponse();
      if (!data.data.some((item) => typeof item?.id === 'string' && item.id)) throw badResponse('empty_response');
      reason = 'models_only';
    } else if (id === 'perplexity') {
      const base = config.perplexityApiUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '');
      try {
        const pool = await readProbeJson(`${base}/pool/status`);
        if (!validPool(pool)) throw badResponse();
        if (pool.available === 0) return probeResult('down', 'probe', action, 'empty_pool');
        reason = 'pool_only';
      } catch (poolError) {
        if ([401, 402, 403, 429].includes(poolError?.status)) throw poolError;
        // Unreachable/malformed pool endpoint: health may prove reachability, not account usability.
        action = 'health';
        const health = await readProbeJson(`${base}/health`).catch(() => { action = 'pool'; throw poolError; });
        if (health?.status !== 'healthy') throw badResponse();
        if (validPool(health.pool) && health.pool.available === 0) return probeResult('down', 'probe', action, 'empty_pool');
        return probeResult('warning', 'probe', action, 'pool_unverified');
      }
    } else if (id === 'tavily' && mcp) {
      // Deep Tavily billing applies to REST. For a third-party MCP gateway only initialize;
      // no tool names, tools/call, redirects, or caller-provided targets enter this probe.
      const resolved = resolveFusionConfig(config);
      await probeTavilyHandshake(resolved.tavilyMcpUrl, resolved.tavilyMcpToken);
      reason = 'handshake_only';
    } else if (id === 'tavily') {
      // Existing REST client has an actual 90s abort deadline; keep the lock until its request settles.
      const { results } = await executeTavilySearchOnly({ config, query: probeQuery, maxResults: 1 });
      if (!results?.some((item) => item?.url)) throw badResponse('empty_response');
    } else if (id === 'firecrawl') {
      const { content } = await executeFirecrawlFetch({ config, url: 'https://example.com/', timeoutMs: NETWORK_TIMEOUT_MS });
      if (typeof content !== 'string' || !content.trim()) throw badResponse('empty_response');
    } else {
      const run = id === 'serper' ? executeSerperSearch : executeExaSearch;
      const result = await run({ config, query: probeQuery, maxResults: 1, timeoutMs: NETWORK_TIMEOUT_MS });
      if (!result.sources?.some((item) => item?.url)) throw badResponse('empty_response');
    }
    return probeResult('up', 'probe', action, reason);
  } catch (error) {
    const errorMessage = error?.message || '';
    const rawStatus = Number(error?.status ?? error?.statusCode ?? /^(?:HTTP|Serper HTTP|Exa HTTP)\s+(\d{3})\b/iu.exec(errorMessage)?.[1]);
    const status = rawStatus >= 400 && rawStatus <= 599 ? rawStatus : undefined;
    const mappedClientError = /^(?:Serper|Exa) 拒绝鉴权/u.test(errorMessage) ? 'auth_error'
      : /^Exa 额度不足（402）/u.test(errorMessage) ? 'billing_required'
      : /^(?:Serper 额度\/速率受限|Exa 速率受限)（429）/u.test(errorMessage) ? 'rate_limited' : null;
    const reason = ({ 401: 'auth_error', 402: 'billing_required', 403: 'forbidden', 429: 'rate_limited', 408: 'timeout', 504: 'timeout' })[status]
      || (status >= 500 ? 'upstream_error' : mappedClientError || error?.probeReason ||
        (['AbortError', 'TimeoutError'].some((name) => error?.name === name || error?.cause?.name === name) || /timeout|timed out|超时/iu.test(errorMessage) ? 'timeout' :
          (error instanceof SyntaxError || /json/iu.test(errorMessage) ? 'invalid_response' : error instanceof TypeError || error?.cause instanceof TypeError ? 'network_error' : 'provider_error')));
    return probeResult('down', 'probe', action, Object.hasOwn(probeMessages, reason) ? reason : 'provider_error', status);
  }
}

function validPool(pool) {
  return Number.isInteger(pool?.total) && Number.isInteger(pool?.available) && pool.available >= 0 && pool.available <= pool.total;
}

async function readProbeJson(address, options = {}, acceptEventStream = false) {
  const url = new URL(address);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw badResponse();
  const response = await fetch(url.toString(), { ...options, redirect: 'error', signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS) });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw Object.assign(new Error('Probe request rejected'), { status: response.status });
  }
  const isStream = acceptEventStream && response.headers.get('content-type')?.includes('text/event-stream');
  if (!response.body) throw badResponse('empty_response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 262_144) throw badResponse();
      text += decoder.decode(value, { stream: true });
      if (isStream) {
        const frames = text.split(/\r?\n\r?\n/u);
        text = frames.pop();
        for (const frame of frames) {
          const data = frame.split(/\r?\n/u).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const message = JSON.parse(data);
          if (message?.id === 1) return message;
        }
      }
    }
    if (isStream || !text.trim()) throw badResponse('empty_response');
    return JSON.parse(text + decoder.decode());
  } finally { void reader.cancel().catch(() => {}); }
}

async function probeTavilyHandshake(address, token) {
  const data = await readProbeJson(address, {
    method: 'POST', headers: { ...authHeaders(token), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fusionsearch-health', version: '1.0.0' }
    } })
  }, true);
  if (data?.jsonrpc !== '2.0' || data.id !== 1 || Object.hasOwn(data, 'error')
    || !/^\d{4}-\d{2}-\d{2}$/u.test(data.result?.protocolVersion || '')
    || typeof data.result?.serverInfo?.name !== 'string' || !data.result.serverInfo.name
    || !data.result?.capabilities || typeof data.result.capabilities !== 'object' || Array.isArray(data.result.capabilities)) throw badResponse();
}

function endpointStatus(id, label, value, envNames) {
  const source = resolveSource(envNames, value);
  return {
    id,
    label,
    configured: Boolean(value),
    masked: value ? maskUrl(value) : '',
    source
  };
}

function secretStatus(id, label, configValue, envNames) {
  const envValue = envNames.map((name) => process.env[name]).find((value) => value?.trim());
  const value = envValue || configValue || '';
  return {
    id,
    label,
    configured: Boolean(value),
    masked: value ? (id === 'apiModelFallbackKey' ? '****' : maskSecret(value)) : '',
    source: envValue ? envNames.find((name) => process.env[name] === envValue) : configValue ? 'runtime' : 'missing'
  };
}

function cookieStatus(id, label, value) {
  const hasClearance = /(?:^|;\s*)cf_clearance=/i.test(value);
  return {
    id,
    label,
    configured: Boolean(value),
    masked: value ? `${hasClearance ? 'cf_clearance=****' : 'cookie=****'}; len ${value.length}` : '',
    source: value ? 'SEARCH_SH_COOKIE' : 'missing',
    meta: {
      hasCfClearance: hasClearance,
      hasUserAgent: Boolean(process.env.SEARCH_SH_USER_AGENT)
    }
  };
}

// resin 代理出口 status：masked 只暴露平台名(HighPurity/Default)+出口数，token 绝不出现。
// 兼容两种形态：socks5://Platform.account:token@host 与 resin URL-rewrite https://host/TOKEN/Platform/...
function proxyStatus(id, label, value) {
  let platforms = [];
  let outlets = 0;
  if (value) {
    const socks = [...value.matchAll(/socks5?:\/\/([A-Za-z0-9_-]+)\./g)].map((m) => m[1]);
    const rewrite = [...value.matchAll(/https?:\/\/[^/]+\/[0-9a-f]{16,}\/([A-Za-z0-9_-]+)\//g)].map((m) => m[1]);
    platforms = [...new Set([...socks, ...rewrite])];
    outlets = (value.match(/socks5?:\/\//g) || []).length;
  }
  return {
    id,
    label,
    configured: Boolean(value),
    masked: value ? (platforms.length ? `${platforms.join(',')}${outlets > 1 ? ` ×${outlets}` : ''}` : 'set') : '',
    source: value ? 'env' : 'missing'
  };
}

function resolveSource(envNames, configValue) {
  const envName = envNames.find((name) => process.env[name]?.trim());
  if (envName) return envName;
  return configValue ? 'runtime' : 'missing';
}

// 导出给 app.js 的统一 providers 视图复用同一套脱敏规则（前缀+****+后缀），
// 避免各渠道密钥卡片出现第二种遮罩格式。绝不返回明文。
export function maskSecret(value) {
  const normalized = String(value).trim();
  if (!normalized) return '';
  if (normalized.length <= 8) return '*'.repeat(Math.min(normalized.length, 8));
  const prefix = normalized.slice(0, Math.min(4, Math.floor(normalized.length / 3)));
  const suffix = normalized.slice(-Math.min(4, Math.floor(normalized.length / 3)));
  return `${prefix}****${suffix}`;
}

function maskUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return String(value).slice(0, 120);
  }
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
