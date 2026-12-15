import { createHash } from 'node:crypto';

const ERROR_TYPE_VALUES = [
  'auth_error',
  'config_error',
  'rate_limited',
  'timeout',
  'network_error',
  'parse_error',
  'quality_error',
  'parameter_error',
  'provider_error',
  'cancelled',
  'runtime_error'
];

export const PROVIDER_ERROR_TYPES = Object.freeze(new Set(ERROR_TYPE_VALUES));
export const HARD_FAILURE_TYPES = Object.freeze(new Set(['auth_error', 'config_error']));
export const NON_COOLDOWN_TYPES = Object.freeze(new Set(['cancelled', 'quality_error', 'parameter_error']));

const DEFAULT_SOFT_FAILURE_THRESHOLD = 3;
const DEFAULT_SOFT_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_SOFT_COOLDOWN_MS = 180 * 1000;
const DEFAULT_MAX_SOFT_COOLDOWN_MS = 900 * 1000;
const DEFAULT_HARD_COOLDOWN_MS = 720 * 1000;
const MIN_RETRY_AFTER_MS = 30 * 1000;
const MAX_RETRY_AFTER_MS = 900 * 1000;
const MAX_ERROR_MESSAGE_LENGTH = 300;

const DEFAULT_TAVILY_API_URL = 'https://api.tavily.com';
const DEFAULT_FIRECRAWL_API_URL = 'https://api.firecrawl.dev/v2';
const DEFAULT_SERPER_API_URL = 'https://google.serper.dev';
const DEFAULT_EXA_API_URL = 'https://api.exa.ai';
const DEFAULT_API_MODEL = 'muse-ember-1.1,gpt-6-luna,gpt-5.6-luna';
const DEFAULT_SEARCH2API_MODEL = 'search-sh-ai';
const DEFAULT_PERPLEXITY_MODEL = 'perplexity-search';

export function sanitizeErrorMessage(input, extraSecrets = []) {
  let text = input instanceof Error ? input.message : String(input ?? '');
  if (!text) return '';

  const secrets = Array.from(new Set(
    (Array.isArray(extraSecrets) ? extraSecrets : [extraSecrets])
      .map((secret) => String(secret ?? ''))
      .filter(Boolean)
  )).sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    text = text.split(secret).join('[REDACTED]');
  }

  text = text
    // URL userinfo: https://user:pass@example.test/path
    .replace(/\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[REDACTED]@')
    // Authorization bearer tokens.
    .replace(/\bBearer\s+[^\s,;}"']+/giu, 'Bearer [REDACTED]')
    // Common token shapes used by FusionSearch upstreams.
    .replace(/\b(?:sk|fc|th)-[A-Za-z0-9_./=+-]+/gu, '[REDACTED]')
    .replace(/\bhf_[A-Za-z0-9_./=+-]+/gu, '[REDACTED]')
    // Cookie assignments that often appear in upstream/auth errors.
    .replace(/\b((?:__Secure-[\w-]+|__Host-[\w-]+|cf_clearance)=)[^\s;,&]+/giu, '$1[REDACTED]')
    // Query-string credentials.
    .replace(/([?&](?:key|api_key|token)=)[^&#\s]+/giu, '$1[REDACTED]')
    // Generic assignment-shaped secrets (kept deliberately narrow to avoid destroying useful messages).
    .replace(/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|authorization)\s*[=:]\s*(?:bearer\s+)?)[^\s,;}&]+/giu, '$1[REDACTED]');

  return text.replace(/\s+/gu, ' ').trim().slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

export function classifyProviderError(error, extraSecrets = []) {
  const rawMessage = error instanceof Error ? error.message : String(error ?? '');
  const message = sanitizeErrorMessage(rawMessage || error?.name || 'provider error', extraSecrets);
  const code = String(error?.code || '').trim();
  const upperCode = code.toUpperCase().replace(/^GROK_/u, 'API_MODEL_');
  const name = String(error?.name || '').trim();
  const status = extractHttpStatus(error, rawMessage);
  const text = String(rawMessage || '');

  if (upperCode === 'CUTOFF_CANCELLED' || upperCode === 'CALLER_ABORTED' || (name === 'AbortError' && error?.isCutoffCancel === true)) {
    return { errorType: 'cancelled', message, retryAfterMs: null };
  }

  // Structured API Model degradation codes. They carry their own errorType so a stalled or
  // truncated synthesis never looks like a generic runtime failure (and never over-cools API Model).
  if (upperCode === 'API_MODEL_TTFB_TIMEOUT' || upperCode === 'API_MODEL_STREAM_IDLE_TIMEOUT' || upperCode === 'API_MODEL_TOTAL_TIMEOUT') {
    return { errorType: 'timeout', message, retryAfterMs: null };
  }
  if (upperCode === 'API_MODEL_REASONING_ONLY' || upperCode === 'API_MODEL_TRUNCATED') {
    return { errorType: 'quality_error', message, retryAfterMs: null };
  }
  if (upperCode === 'API_MODEL_EMPTY_RESPONSE' || upperCode === 'API_MODEL_FAILED') {
    return { errorType: 'provider_error', message, retryAfterMs: null };
  }

  if (upperCode === 'QUALITY_REJECTED') {
    return { errorType: 'quality_error', message, retryAfterMs: null };
  }

  if (isTimeoutError(error, name, text)) {
    return { errorType: 'timeout', message, retryAfterMs: null };
  }

  if (status === 429 || /rate.?limit|too many requests|\b429\b/iu.test(text)) {
    return {
      errorType: 'rate_limited',
      message,
      retryAfterMs: parseRetryAfterMs(error, text)
    };
  }

  if (/not configured|未配置|missing key|missing token/iu.test(text)) {
    return { errorType: 'config_error', message, retryAfterMs: null };
  }

  if (
    status === 401 ||
    /invalid.?api.?key|unauthorized|sign up and repeat|登录已失效|无效或已撤销|拒绝鉴权/iu.test(text)
  ) {
    return { errorType: 'auth_error', message, retryAfterMs: null };
  }

  // A bare 403 is usually Cloudflare/geo/bot protection rather than proof that the key is bad.
  // Keep it soft so one protected response does not hard-cooldown an otherwise valid provider.
  if (status === 403) {
    return { errorType: 'network_error', message, retryAfterMs: null };
  }

  if (status === 400 || status === 422) {
    return { errorType: 'parameter_error', message, retryAfterMs: null };
  }

  if (
    (status != null && status >= 500 && status <= 599) ||
    ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'].includes(upperCode) ||
    /fetch failed|network request failed|socket hang up|econnreset|etimedout/iu.test(text)
  ) {
    return { errorType: 'network_error', message, retryAfterMs: null };
  }

  if (
    error instanceof SyntaxError ||
    /json parse|parse error|unexpected token|invalid json|not valid json|非\s*json|不是合法\s*json/iu.test(text)
  ) {
    return { errorType: 'parse_error', message, retryAfterMs: null };
  }

  if (status != null) {
    return { errorType: 'provider_error', message, retryAfterMs: null };
  }

  return { errorType: 'runtime_error', message, retryAfterMs: null };
}

// Upstream exception messages can contain arbitrary response bodies. Only publish classification and status.
// API Model degradation codes get a fixed, audited description; everything else keeps the generic
// `${errorType}` form so raw upstream bodies can never leak through this path.
const SAFE_FAILURE_MESSAGES = Object.freeze({
  API_MODEL_TTFB_TIMEOUT: '渠道调用失败（timeout: ttfb，首字无响应）',
  API_MODEL_STREAM_IDLE_TIMEOUT: '渠道调用失败（timeout: stream_idle，流式停顿）',
  API_MODEL_TOTAL_TIMEOUT: '渠道调用失败（timeout: total_cap，超过总时长上限）',
  API_MODEL_REASONING_ONLY: '渠道调用失败（quality_error: reasoning_only，仅思考无正文）',
  API_MODEL_TRUNCATED: '渠道调用失败（quality_error: truncated，长度截断）',
  API_MODEL_EMPTY_RESPONSE: '渠道调用失败（provider_error: empty_response，返回空内容）'
});

export function describeProviderFailure(error, errorType = classifyProviderError(error).errorType) {
  const code = String(error?.code || '').toUpperCase().replace(/^GROK_/u, 'API_MODEL_');
  if (Object.hasOwn(SAFE_FAILURE_MESSAGES, code)) return SAFE_FAILURE_MESSAGES[code];
  const status = extractHttpStatus(error, error instanceof Error ? error.message : String(error ?? ''));
  const detail = status >= 100 && status <= 599 ? `${errorType}, HTTP ${status}` : errorType;
  return `渠道调用失败（${detail}）`;
}

export function normalizeProviderId(providerId) {
  const id = String(providerId || '').trim();
  return id === 'grok' || id === 'apimodel_search' ? 'apimodel' : id;
}

export function computeProviderFingerprint(providerId, config = {}) {
  const id = normalizeProviderId(providerId) || 'unknown';
  const cfg = config && typeof config === 'object' ? config : {};
  const parts = fingerprintPartsForProvider(id, cfg);
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(normalizeFingerprintPart(part));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 12);
}

export function createProviderHealthStore(options = {}) {
  const settings = {
    softFailureThreshold: positiveInteger(options.softFailureThreshold, DEFAULT_SOFT_FAILURE_THRESHOLD),
    softWindowMs: nonNegativeNumber(options.softWindowMs, DEFAULT_SOFT_WINDOW_MS),
    softCooldownMs: nonNegativeNumber(options.softCooldownMs, DEFAULT_SOFT_COOLDOWN_MS),
    maxSoftCooldownMs: nonNegativeNumber(options.maxSoftCooldownMs, DEFAULT_MAX_SOFT_COOLDOWN_MS),
    hardCooldownMs: nonNegativeNumber(options.hardCooldownMs, DEFAULT_HARD_COOLDOWN_MS),
    clock: typeof options.clock === 'function' ? options.clock : () => Date.now()
  };
  if (settings.maxSoftCooldownMs < settings.softCooldownMs) {
    settings.maxSoftCooldownMs = settings.softCooldownMs;
  }
  const records = new Map();
  const versions = new Map();
  let seq = 0, resetVersion = 0;
  const getGeneration = id => versions.get(normalizeProviderId(id)) ?? resetVersion;

  function now() {
    const value = Number(settings.clock());
    return Number.isFinite(value) ? value : Date.now();
  }

  function emptyCooldown(errorType = null, failureCount = 0) {
    return {
      inCooldown: false,
      remainingMs: 0,
      cooldownUntil: null,
      errorType,
      reason: '',
      failureCount,
      isHard: false
    };
  }

  function recordSuccess(providerId, fingerprint) {
    void fingerprint;
    versions.set(normalizeProviderId(providerId), ++seq);
    records.delete(normalizeProviderId(providerId));
  }

  function recordFailure(providerId, fingerprint, error, extraSecrets = [], { generation } = {}) {
    const id = normalizeProviderId(providerId);
    const fp = String(fingerprint ?? '');
    const classification = classifyProviderError(error, extraSecrets);
    const message = describeProviderFailure(error, classification.errorType);
    if (generation !== undefined && generation !== getGeneration(id)) {
      const current = records.get(id);
      return { errorType: classification.errorType, message, stale: true, cooldownUntil: current?.cooldownUntil || null,
        inCooldown: (current?.cooldownUntil || 0) > now(), failureCount: current?.failureCount || 0 };
    }
    const currentTime = now();
    let record = records.get(id);
    if (!record || record.fingerprint !== fp) {
      record = emptyRecord(fp);
    }

    if (NON_COOLDOWN_TYPES.has(classification.errorType)) {
      const active = Boolean(record.cooldownUntil && record.cooldownUntil > currentTime);
      return {
        errorType: classification.errorType,
        message,
        cooldownUntil: active ? record.cooldownUntil : null,
        inCooldown: active,
        failureCount: record.failureCount || 0
      };
    }

    const withinWindow = Boolean(
      record.lastFailureAt &&
      currentTime - record.lastFailureAt <= settings.softWindowMs
    );
    const failureCount = withinWindow ? (record.failureCount || 0) + 1 : 1;
    const isHard = HARD_FAILURE_TYPES.has(classification.errorType);
    let cooldownUntil = 0;
    let cooldownMs = 0;
    let lastSoftCooldownMs = record.lastSoftCooldownMs || 0;

    if (isHard) {
      cooldownMs = settings.hardCooldownMs;
    } else if (classification.errorType === 'rate_limited') {
      cooldownMs = classification.retryAfterMs ?? settings.softCooldownMs;
    } else if (failureCount >= settings.softFailureThreshold) {
      const repeated = record.lastCooldownKind === 'soft' && lastSoftCooldownMs > 0;
      cooldownMs = repeated
        ? Math.min(lastSoftCooldownMs * 2, settings.maxSoftCooldownMs)
        : Math.min(settings.softCooldownMs, settings.maxSoftCooldownMs);
      lastSoftCooldownMs = cooldownMs;
    }

    if (cooldownMs > 0) {
      cooldownUntil = currentTime + cooldownMs;
    }

    record = {
      fingerprint: fp,
      failureCount,
      lastFailureAt: currentTime,
      cooldownUntil,
      errorType: classification.errorType,
      message,
      isHard,
      lastSoftCooldownMs,
      lastCooldownKind: isHard
        ? 'hard'
        : classification.errorType === 'rate_limited'
          ? 'rate_limited'
          : cooldownUntil
            ? 'soft'
            : record.lastCooldownKind || ''
    };
    records.set(id, record);

    return {
      errorType: classification.errorType,
      message,
      cooldownUntil: cooldownUntil || null,
      inCooldown: Boolean(cooldownUntil && cooldownUntil > currentTime),
      failureCount
    };
  }

  function getCooldown(providerId, fingerprint = '') {
    const id = normalizeProviderId(providerId);
    const fp = String(fingerprint ?? '');
    const record = records.get(id);
    if (!record) return emptyCooldown();

    if (record.fingerprint !== fp) {
      // Credentials/config changed: old failures describe a different provider setup.
      records.delete(id);
      return emptyCooldown();
    }

    const currentTime = now();
    const remainingMs = Math.max(0, (record.cooldownUntil || 0) - currentTime);
    const inCooldown = remainingMs > 0;
    if (!inCooldown) {
      return emptyCooldown(record.errorType || null, record.failureCount || 0);
    }

    return {
      inCooldown: true,
      remainingMs,
      cooldownUntil: record.cooldownUntil,
      errorType: record.errorType || null,
      reason: record.message || '',
      failureCount: record.failureCount || 0,
      isHard: Boolean(record.isHard)
    };
  }

  function clearCooldown(providerId) {
    if (providerId === undefined || providerId === null) {
      const count = records.size;
      resetVersion = ++seq; versions.clear();
      records.clear();
      return count;
    }
    versions.set(normalizeProviderId(providerId), ++seq);
    return records.delete(normalizeProviderId(providerId));
  }

  function pickHalfOpenFallback(providerIds, config = {}) {
    const ids = Array.from(new Set((Array.isArray(providerIds) ? providerIds : [])
      .map(normalizeProviderId)
      .filter(Boolean)));
    if (!ids.length) return null;

    const candidates = [];
    for (const id of ids) {
      const state = getCooldown(id, computeProviderFingerprint(id, config));
      if (!state.inCooldown) return null;
      const record = records.get(id);
      candidates.push({
        id,
        cooldownUntil: state.cooldownUntil ?? Number.POSITIVE_INFINITY,
        lastFailureAt: record?.lastFailureAt ?? Number.POSITIVE_INFINITY
      });
    }

    candidates.sort((left, right) => (
      left.cooldownUntil - right.cooldownUntil ||
      left.lastFailureAt - right.lastFailureAt ||
      left.id.localeCompare(right.id)
    ));
    return candidates[0]?.id || null;
  }

  function snapshot(config = {}) {
    const output = {};
    for (const id of Array.from(records.keys())) {
      const state = getCooldown(id, computeProviderFingerprint(id, config));
      const record = records.get(id);
      if (!record) continue;
      output[id] = {
        ...state,
        lastErrorType: record.errorType || null,
        lastError: sanitizeErrorMessage(record.message || ''),
        lastFailureAt: record.lastFailureAt || null
      };
    }
    return output;
  }

  return Object.freeze({
    getGeneration,
    recordSuccess,
    recordFailure,
    getCooldown,
    clearCooldown,
    pickHalfOpenFallback,
    snapshot
  });
}

export const defaultProviderHealth = createProviderHealthStore();

function emptyRecord(fingerprint) {
  return {
    fingerprint,
    failureCount: 0,
    lastFailureAt: 0,
    cooldownUntil: 0,
    errorType: '',
    message: '',
    isHard: false,
    lastSoftCooldownMs: 0,
    lastCooldownKind: ''
  };
}

export function extractHttpStatus(error, message = error?.message ?? error) {
  const direct = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
  const match = String(message || '').match(/(?:HTTP\s+|响应\s+|responded with\s+)(\d{3})\b/iu);
  const status = Number(match?.[1]);
  return status >= 100 && status <= 599 ? status : null;
}

function isTimeoutError(error, name, message) {
  if (String(error?.code || '').toUpperCase() === 'ETIMEDOUT') return false;
  return (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    (typeof TimeoutError !== 'undefined' && error instanceof TimeoutError) ||
    /\btimeout\b|timed out|请求超时|空闲超时|idle timeout/iu.test(message)
  );
}

function parseRetryAfterMs(error, message) {
  let milliseconds = null;
  const retryAfterMs = Number(error?.retryAfterMs);
  if (Number.isFinite(retryAfterMs)) {
    milliseconds = retryAfterMs;
  } else {
    const retryAfter = readRetryAfterHeader(error) ?? error?.retryAfter;
    if (retryAfter !== undefined && retryAfter !== null && retryAfter !== '') {
      const numeric = Number(retryAfter);
      if (Number.isFinite(numeric)) {
        milliseconds = numeric * 1000;
      } else {
        const dateMs = Date.parse(String(retryAfter));
        if (Number.isFinite(dateMs)) milliseconds = Math.max(0, dateMs - Date.now());
      }
    }
  }

  if (milliseconds == null) {
    const match = String(message || '').match(/retry-after\s*[:=]?\s*(\d+(?:\.\d+)?)/iu);
    if (match) milliseconds = Number.parseFloat(match[1]) * 1000;
  }

  if (!Number.isFinite(milliseconds)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(milliseconds)));
}

function readRetryAfterHeader(error) {
  try {
    return error?.headers?.get?.('retry-after') ?? error?.response?.headers?.get?.('retry-after') ?? null;
  } catch {
    return null;
  }
}

function fingerprintPartsForProvider(id, config) {
  const value = (key) => config?.[key];
  const first = (...keys) => keys.map((key) => value(key)).find((item) => item !== undefined && item !== null && item !== '') || '';
  const enabled = (key) => config?.[key] === false ? 'disabled' : 'enabled';

  switch (id) {
    case 'libresearch':
      return [
        id,
        first('searchEndpoint', 'libresearchEndpoint'),
        stableConfigValue(config.defaultParams)
      ];
    case 'search2api':
      return [
        id,
        first('searchShChatEndpoint', 'search2apiEndpoint'),
        first('searchShModel') || DEFAULT_SEARCH2API_MODEL,
        first('searchShApiKey', 'search2apiApiKey', 'searchShCookie')
      ];
    case 'apimodel': {
      // Explicit defaults and their implicit equivalents share one cooldown.
      const setting = (name, legacy) => String(value(name) ?? '').trim() || String(value(legacy) ?? '').trim();
      const effort = setting('apiModelReasoningEffort', 'grokReasoningEffort').toLowerCase();
      const mode = String(value('apiModelWebSearch') ?? '').trim().toLowerCase();
      const fallback = [
        setting('apiModelFallbackUrl', 'grokFallbackApiUrl'),
        setting('apiModelFallbackModel', 'grokFallbackModel'),
        setting('apiModelFallbackKey', 'grokFallbackApiKey')
      ];
      return [
        id,
        setting('apiModelUrl', 'grokApiUrl'),
        setting('apiModel', 'grokModel') || DEFAULT_API_MODEL,
        ['low', 'medium', 'high', 'xhigh', 'off'].includes(effort) ? effort : 'high',
        setting('apiModelKey', 'grokApiKey'),
        ['synthesis', 'both', 'off'].includes(mode) ? mode : 'search',
        ...(fallback.some(Boolean) ? fallback : [])
      ];
    }
    case 'tavily': {
      const mcpToken = first('tavilyMcpToken', 'tavilyHikariToken');
      return [
        id,
        enabled('tavilyEnabled'),
        first('tavilyProvider'),
        first('tavilyApiUrl') || DEFAULT_TAVILY_API_URL,
        first('tavilyMcpUrl', 'tavilyHikariUrl'),
        first('tavilyApiKey'),
        mcpToken,
        first('tavilyMcpSearchTool'),
        first('tavilyMcpExtractTool')
      ];
    }
    case 'firecrawl':
      return [
        id,
        first('firecrawlApiUrl') || DEFAULT_FIRECRAWL_API_URL,
        first('firecrawlApiKey')
      ];
    case 'perplexity':
      return [
        id,
        first('perplexityApiUrl'),
        first('perplexityModel') || DEFAULT_PERPLEXITY_MODEL,
        first('perplexityApiKey', 'perplexityCookie', 'perplexityTokenConfig', 'perplexityToken')
      ];
    case 'serper':
      return [
        id,
        enabled('serperEnabled'),
        first('serperApiUrl') || DEFAULT_SERPER_API_URL,
        first('serperApiKey')
      ];
    case 'exa':
      return [
        id,
        enabled('exaEnabled'),
        first('exaApiUrl') || DEFAULT_EXA_API_URL,
        first('exaApiKey')
      ];
    default:
      return [
        id,
        first(`${id}ApiUrl`, `${id}Url`, 'apiUrl', 'url'),
        first(`${id}Model`, 'model'),
        first(`${id}ApiKey`, `${id}Token`, `${id}Cookie`, 'apiKey', 'token', 'cookie')
      ];
  }
}

function normalizeFingerprintPart(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return stableConfigValue(value);
  return String(value);
}

function stableConfigValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableConfigValue(item)).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableConfigValue(value[key])}`);
  return `{${entries.join(',')}}`;
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

function nonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
