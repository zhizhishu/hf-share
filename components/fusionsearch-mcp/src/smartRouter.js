import { buildSummaryLines, executeSearch, resolveQuery } from './searchClient.js';
import {
  executeFirecrawlFetch,
  executeApiModelWebSearch,
  executeApiModelChat,
  DEFAULT_API_MODEL_WEB_SEARCH_PROMPT,
  executeTavilyExtractOnly,
  executeTavilySearchOnly,
  getFusionPublicConfig
} from './fusionClients.js';
import { executeSerperSearch, getSerperPublicConfig } from './serperClient.js';
import { executeExaSearch, getExaPublicConfig } from './exaClient.js';
import {
  buildEvidencePipeline,
  buildFetchSynthesisPrompt,
  buildResearchSynthesisPrompt,
  formatEvidencePipeline
} from './fusionOrchestrator.js';
import { mergeSources } from './sourceCache.js';
import { resolveSmartStrategy } from './smartStrategies.js';
import { noopProgressReporter } from './progressReporter.js';
import {
  classifyProviderError,
  computeProviderFingerprint,
  defaultProviderHealth,
  describeProviderFailure,
  normalizeProviderId
} from './providerHealth.js';

const DEFAULT_TIMEOUT_MS = 45_000;
// API Model 合成预算：idle 只看“多久没新字节”，summary/deep 是整次汇总的总时长上限。
// 给 settleProviderCall 的外层计时器额外 +2s（见 executeSmartResearch），保证
// executeApiModelWebSearch 抛出的精确诊断码（TTFB / stream_idle / total）不会被
// “API Model 请求超时”覆盖。
const DEFAULT_RESEARCH_TIMEOUT_MS = 60_000;
export const API_MODEL_IDLE_TIMEOUT_MS = 30_000;
export const API_MODEL_SUMMARY_TIMEOUT_MS = 180_000;
export const API_MODEL_DEEP_SUMMARY_TIMEOUT_MS = 180_000;
export {
  API_MODEL_IDLE_TIMEOUT_MS as GROK_IDLE_TIMEOUT_MS,
  API_MODEL_SUMMARY_TIMEOUT_MS as GROK_SUMMARY_TIMEOUT_MS,
  API_MODEL_DEEP_SUMMARY_TIMEOUT_MS as GROK_DEEP_SUMMARY_TIMEOUT_MS
};
const API_MODEL_SETTLE_GRACE_MS = 2_000;
const MAX_CONTENT_FOR_API_MODEL = 12_000;
export const FAST_CUTOFF_MS = 12_000;
export const AI_CUTOFF_MS = 28_000;
const FAST_INDEX_PROVIDER_IDS = Object.freeze(['libresearch', 'serper', 'exa', 'tavily']);

export function assessModelAnswerQuality(text) {
  const value = String(text || '').trim();
  const hasEvidenceSignal = /https?:\/\/|\d|`{1,3}|```/u.test(value);

  if (!value) {
    return { ok: false, quality: 'suspect', reason: 'empty_answer' };
  }

  if (
    value.length < 400 &&
    /sign up and repeat your request|please sign in|log in to continue|create an account to continue/iu.test(value)
  ) {
    return { ok: false, quality: 'auth_wall', reason: 'auth_wall_or_login_required' };
  }

  if (
    /^(i'?m sorry|i cannot|as an ai|很抱歉，我无法|作为人工智能)/iu.test(value) &&
    !hasEvidenceSignal
  ) {
    return { ok: false, quality: 'suspect', reason: 'refusal_or_empty_boilerplate' };
  }

  const hasEntity = /\b[A-Z][a-z]{2,}\b/u.test(value);
  if (weightedTextLength(value) < 40 && !hasEvidenceSignal && !hasEntity) {
    return { ok: false, quality: 'suspect', reason: 'ultra_short_without_fact_density' };
  }

  return { ok: true, quality: 'ok', reason: '' };
}

export function shouldAutoSummarize({ query = '', pipeline = null, attempts = [] } = {}) {
  const successfulProviders = new Set(
    (Array.isArray(attempts) ? attempts : [])
      .filter((attempt) => attempt?.status === 'up' && attempt?.provider && !['apimodel', 'grok'].includes(attempt.provider) &&
        !(attempt.provider === 'apimodel_search' && attempt.webSearchUsed === false))
      .map((attempt) => attempt.provider)
  );
  const itemCount = Array.isArray(pipeline?.items) ? pipeline.items.length : 0;
  if (successfulProviders.size < 2 || itemCount < 5) return false;
  return looksLikeQuestionOrComparison(query) || weightedTextLength(query) > 12;
}

export function isLikelyUrl(value = '') {
  return Boolean(normalizeUrl(value));
}

function readHealth(healthStore, id, config) {
  id = normalizeProviderId(id);
  try {
    const fingerprint = computeProviderFingerprint(id, config);
    const state = healthStore?.getCooldown?.(id, fingerprint);
    return { fingerprint, state, generation: healthStore?.getGeneration?.(id) };
  } catch {
    return {};
  }
}

function updateHealth(healthStore, id, config, { fingerprint, generation }, error) {
  id = normalizeProviderId(id);
  try {
    if (!fingerprint || fingerprint !== computeProviderFingerprint(id, config)) return;
    if (error) healthStore?.recordFailure?.(id, fingerprint, error, [], { generation });
    else if (generation === healthStore?.getGeneration?.(id)) healthStore?.recordSuccess?.(id, fingerprint);
  } catch {
    // Provider health is advisory; it must never break a search.
  }
}

function cooldownAttempt(provider, state) {
  const seconds = Math.max(1, Math.ceil((state.remainingMs || 0) / 1000));
  return {
    provider, status: 'paused', skippedReason: 'cooldown',
    message: `冷却中（剩余 ${seconds}s）`, responseTimeMs: 0, errorType: state.errorType || null
  };
}

function recordSuccess(attempts, monitor, source, provider, message, responseTimeMs, result) {
  const fallback = normalizeProviderId(provider) === 'apimodel' && result?.fallback;
  if (provider === 'apimodel_search' && !result.webSearchUsed) message = 'API Model 仅返回离线建议，未执行联网检索';
  if (fallback?.used) message += `（已降级至 ${result.model}）`;
  attempts.push({
    provider, status: 'up', message, responseTimeMs,
    ...(fallback ? { model: result.model, fallback, protocol: result.protocol, webSearchUsed: result.webSearchUsed } : {})
  });
  recordMonitor(monitor, provider, {
    ok: true, message, responseTimeMs, source,
    ...(fallback ? { fallbackUsed: fallback.used } : {})
  });
}

export async function executeSmartFetch({
  config,
  url,
  question = '',
  summarize = false,
  timeoutMs,
  healthStore = defaultProviderHealth,
  signal,
  progress = noopProgressReporter,
  monitor
}) {
  const targetUrl = normalizeUrl(url);
  if (!targetUrl) {
    throw new Error('smart_fetch 需要合法 URL');
  }
  const hasExplicitTimeout = timeoutMs !== undefined && timeoutMs !== null && Number(timeoutMs) > 0;
  const fetchTimeoutMs = hasExplicitTimeout ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  // API Model 预算独立于抓取超时：默认 180s 总时长 / 60s 首字节 / 30s idle，可被 config 覆盖。
  const fusion = getFusionPublicConfig(config);
  const webSearch = ['synthesis', 'both'].includes(fusion.apiModelWebSearch);
  const apiModelTotalBudget = hasExplicitTimeout ? Number(timeoutMs) : fusion.apiModelTotalTimeoutMs;

  const attempts = [];
  let content = '';
  let provider = '';

  const tryProvider = async (providerId, label, fn) => {
    const health = providerId === 'html_fetch' ? null : readHealth(healthStore, providerId, config);
    if (providerId === 'tavily' && health?.state?.inCooldown) {
      attempts.push(cooldownAttempt(providerId, health.state));
      return;
    }
    const startedAt = Date.now();
    try {
      signal?.throwIfAborted();
      const result = await fn();
      signal?.throwIfAborted();
      const text = typeof result === 'string' ? result : result.content;
      if (!text?.trim()) throw new Error(`${label} 返回空内容`);
      content = text.trim();
      provider = result.provider || providerId;
      recordSuccess(attempts, monitor, 'smart_fetch', providerId, `${label} 抓取成功`, Date.now() - startedAt);
      if (health) updateHealth(healthStore, providerId, config, health);
    } catch (error) {
      const errorType = signal?.aborted ? 'cancelled' : classifyProviderError(error).errorType;
      const cancelled = errorType === 'cancelled';
      const status = cancelled ? 'cancelled' : errorType === 'config_error' || isNotConfiguredError(error) ? 'paused' : 'down';
      const message = cancelled ? '调用方已取消（caller aborted）' : describeProviderFailure(error, errorType);
      const responseTimeMs = Date.now() - startedAt;
      attempts.push({ provider: providerId, status, message, responseTimeMs, errorType });
      if (cancelled) return;
      if (health && status === 'down') updateHealth(healthStore, providerId, config, health, error);
      recordMonitor(monitor, providerId, {
        status, message, responseTimeMs, error, errorType, source: 'smart_fetch'
      });
    }
  };

  const fetchArgs = { config, url: targetUrl, timeoutMs: fetchTimeoutMs, signal };
  await tryProvider('tavily', 'Tavily Extract', () => executeTavilyExtractOnly(fetchArgs));
  if (!content && attempts.at(-1)?.status !== 'cancelled') {
    await tryProvider('firecrawl', 'Firecrawl Scrape', () => executeFirecrawlFetch(fetchArgs));
  }
  if (!content && attempts.at(-1)?.status !== 'cancelled') {
    await tryProvider('html_fetch', 'HTML Fetch', () => fetchHtmlText(targetUrl, fetchTimeoutMs, signal));
  }

  if (!content) {
    return {
      ok: false,
      mode: 'url',
      url: targetUrl,
      attempts,
      providers: providerMap(attempts),
      error: '所有抓取链路均失败'
    };
  }

  let answer = '';
  const pipeline = buildEvidencePipeline({
    query: question || targetUrl,
    sources: [{ provider, title: targetUrl, url: targetUrl, content, fetched: true }],
    fetched: [{ provider, title: targetUrl, url: targetUrl, content, fetched: true }],
    attempts,
    limit: 5
  });
  const mode = normalizeSummarizeMode(summarize);
  const doSummary = Boolean(question.trim()) || (mode.mode === 'auto' ? content.length > 1500 : mode.enabled);
  const health = doSummary && readHealth(healthStore, 'apimodel', config);
  if (health?.state?.inCooldown) {
    attempts.push(cooldownAttempt('apimodel', health.state));
  } else if (doSummary) {
    const startedAt = Date.now();
    try {
      const result = await executeApiModelChat({
        config, webSearch,
        query: buildFetchSynthesisPrompt({ url: targetUrl, question, content, attempts, webSearch, maxContentChars: MAX_CONTENT_FOR_API_MODEL }),
        extraSources: 0,
        timeoutMs: apiModelTotalBudget,
        signal,
        progress
      });
      answer = result.content;
      updateHealth(healthStore, 'apimodel', config, health);
      recordSuccess(attempts, monitor, 'smart_fetch', 'apimodel', 'API Model 已基于抓取内容完成总结', Date.now() - startedAt, result);
    } catch (error) {
      const { errorType } = classifyProviderError(error);
      const status = errorType === 'cancelled' ? 'cancelled' : isNotConfiguredError(error) ? 'paused' : 'down';
      const message = describeProviderFailure(error, errorType);
      const responseTimeMs = Date.now() - startedAt;
      attempts.push({ provider: 'apimodel', status, message, responseTimeMs, errorType });
      if (status === 'down') updateHealth(healthStore, 'apimodel', config, health, error);
      if (status !== 'cancelled') recordMonitor(monitor, 'apimodel', {
        status, message, responseTimeMs, error, errorType, source: 'smart_fetch'
      });
    }
  }

  return {
    ok: true,
    mode: 'url',
    url: targetUrl,
    provider, summarize: doSummary, summarizeMode: mode.mode,
    ...(mode.mode === 'auto' && !doSummary ? { summarySkippedReason: '正文较短且无提问' } : {}),
    attempts,
    providers: providerMap(attempts),
    pipeline,
    answer,
    content,
    preview: content.slice(0, 2000)
  };
}

export async function executeSmartResearch({
  config,
  input,
  question = '',
  limit,
  deep,
  summarize,
  strategy,
  timeoutMs,
  cutoffMs, aiCutoffMs = cutoffMs ?? AI_CUTOFF_MS,
  healthStore = defaultProviderHealth,
  signal,
  progress = noopProgressReporter,
  monitor
}) {
  const normalizedInput = String(input || question || '').trim();
  if (!normalizedInput) {
    throw new Error('smart_research 需要关键词、问题或 URL');
  }
  // 显式 timeoutMs 才能收窄搜索/API Model 预算；未传时用独立默认值，不再让 API Model 继承
  // 一个短到不足以完成长思考的总预算。
  const hasExplicitTimeout = timeoutMs !== undefined && timeoutMs !== null && Number(timeoutMs) > 0;
  const searchTimeoutMs = hasExplicitTimeout ? Number(timeoutMs) : DEFAULT_RESEARCH_TIMEOUT_MS;

  // 档位预设：未指定 strategy 时保持现状默认（limit=5, deep=false, summarize=true）。
  // 指定 strategy 时，显式入参优先，其次档位预设，最后内置默认。
  const resolvedStrategy = strategy ? resolveSmartStrategy(strategy) : null;
  const effectiveLimit = limit ?? resolvedStrategy?.limit ?? 5;
  const effectiveDeep = deep ?? resolvedStrategy?.deep ?? false;
  const requestedSummarize = summarize ?? resolvedStrategy?.summarize ?? true;
  const summarizeMode = normalizeSummarizeMode(requestedSummarize);
  let effectiveSummarize = summarizeMode.enabled;
  let summarySkippedReason = '';
  const strategyOverrides = resolvedStrategy?.searchOverrides || {};

  const url = normalizeUrl(normalizedInput);
  if (url) {
    return executeSmartFetch({
      config,
      url,
      question,
      summarize: requestedSummarize,
      healthStore,
      timeoutMs: hasExplicitTimeout ? Number(timeoutMs) : undefined,
      signal,
      progress,
      monitor
    });
  }

  const query = resolveQuery(normalizedInput);
  const attempts = [];
  const evidence = [];
  const evidenceBlocks = [];
  const sourceGroups = [];

  const effectiveCutoffMs = Number.isFinite(Number(cutoffMs)) && Number(cutoffMs) >= 0
    ? Number(cutoffMs)
    : FAST_CUTOFF_MS;

  const finalizeOutcome = (providerId, label, outcome, health, grace) => {
    const responseTimeMs = outcome.durationMs;
    if (outcome.ok) {
      recordSuccess(attempts, monitor, 'smart_research', providerId, `${label} 成功`, responseTimeMs, outcome.value);
      updateHealth(healthStore, providerId, config, health);
      return { ok: true, value: outcome.value };
    }

    const classification = classifyProviderError(outcome.error);
    const errorType = classification.errorType;
    const cancelled = errorType === 'cancelled';
    const notConfigured = errorType === 'config_error' || isNotConfiguredError(outcome.error);
    const status = cancelled ? 'cancelled' : notConfigured ? 'paused' : 'down';
    const message = cancelled
      ? (outcome.error?.code === 'CALLER_ABORTED'
        ? '调用方已取消（caller aborted）'
        : `达到同轮快源截断时间（${Math.round(grace)}ms），已取消`)
      : describeProviderFailure(outcome.error, errorType);
    attempts.push({
      provider: providerId,
      status,
      message,
      responseTimeMs,
      errorType,
      ...(cancelled ? { cancelled: true } : {})
    });
    if (!cancelled) {
      recordMonitor(monitor, providerId, {
        status,
        message,
        responseTimeMs,
        errorType,
        error: outcome.error,
        source: 'smart_research'
      });
      updateHealth(healthStore, providerId, config, health, outcome.error);
    }
    return {
      ok: false, error: message, errorType, cancelled,
      hideUnconfiguredEvidence: isNotConfiguredError(classification.message)
    };
  };

  const startProvider = ({ id, label, fast = false, timeoutMs: providerTimeoutMs, factory }) => {
    const health = readHealth(healthStore, id, config);
    const { state } = health;
    if (state?.inCooldown && id !== halfOpenProvider) {
      const attempt = cooldownAttempt(id, state);
      attempts.push(attempt);
      return {
        id,
        fast,
        task: null,
        promise: Promise.resolve({
          ok: false,
          error: attempt.message,
          errorType: state.errorType || null,
          skipped: true,
          skippedReason: 'cooldown'
        })
      };
    }

    const task = settleProviderCall(({ signal: providerSignal }) => factory({ signal: providerSignal }), {
      timeoutMs: providerTimeoutMs,
      providerId: id,
      signal
    });
    return {
      id,
      fast,
      task,
      promise: task.promise.then((outcome) => finalizeOutcome(id, label, outcome, health, fast ? effectiveCutoffMs : aiCutoffMs))
    };
  };

  const providerDefinitions = [
    {
      id: 'libresearch',
      label: 'LibreSearch 搜索',
      fast: true,
      timeoutMs: searchTimeoutMs,
      factory: async ({ signal }) => {
        const { payload, params } = await executeSearch({
          endpoint: config.searchEndpoint,
          defaultParams: config.defaultParams,
          query,
          signal,
          // strategyOverrides 的 categories/time_range 会覆盖默认值并真正进入 LibreSearch/SearXNG 查询串。
          overrides: {
            pageno: '1',
            categories: config.defaultParams?.categories || 'general',
            ...strategyOverrides
          }
        });
        return { payload, params };
      }
    },
    {
      id: 'search2api',
      label: 'Search-2api 答案',
      timeoutMs: Math.min(searchTimeoutMs, 90_000),
      factory: ({ signal }) => callSearch2Api(config, {
        prompt: query,
        timeoutMs: Math.min(searchTimeoutMs, 90_000),
        signal
      })
    },
    {
      id: 'tavily',
      label: 'Tavily Search',
      fast: true,
      timeoutMs: searchTimeoutMs,
      factory: ({signal}) => executeTavilySearchOnly({ signal, config, query, maxResults: effectiveLimit })
    },
    {
      id: 'perplexity',
      label: 'Perplexity 答案',
      timeoutMs: Math.min(searchTimeoutMs, 60_000),
      factory: ({ signal }) => callPerplexity(config, {
        prompt: query,
        timeoutMs: Math.min(searchTimeoutMs, 60_000),
        signal
      })
    },
    {
      id: 'serper',
      label: 'Serper Google SERP',
      fast: true,
      timeoutMs: Math.min(searchTimeoutMs, 20_000),
      factory: ({signal}) => executeSerperSearch({
        signal, config,
        query,
        maxResults: effectiveLimit,
        timeoutMs: Math.min(searchTimeoutMs, 20_000)
      })
    },
    {
      id: 'exa',
      label: 'Exa 语义检索',
      fast: true,
      timeoutMs: Math.min(searchTimeoutMs, 20_000),
      factory: ({signal}) => executeExaSearch({
        signal, config,
        query,
        maxResults: effectiveLimit,
        timeoutMs: Math.min(searchTimeoutMs, 20_000)
      })
    }
  ];

  const fusion = getFusionPublicConfig(config);
  const apiModelConfigured = Boolean(fusion.apiModelUrl && fusion.hasApiModelKey);
  const synthesisWebSearch = apiModelConfigured && ['synthesis', 'both'].includes(fusion.apiModelWebSearch);
  if (apiModelConfigured && ['search', 'both'].includes(fusion.apiModelWebSearch)) {
    const budget = Math.min(searchTimeoutMs, 60_000);
    providerDefinitions.push({
      id: 'apimodel_search',
      label: 'API Model 联网搜索',
      fast: false,
      timeoutMs: budget + API_MODEL_SETTLE_GRACE_MS,
      factory: async ({ signal }) => applyModelAnswerQuality('API Model 联网搜索', await executeApiModelWebSearch({
        config, query, signal, progress, timeoutMs: budget,
        webSearch: true, reasoningEffort: 'low', systemPrompt: DEFAULT_API_MODEL_WEB_SEARCH_PROMPT
      }))
    });
  }

  const preflight = new Map(providerDefinitions.map((definition) => [definition.id, readHealth(healthStore, definition.id, config)]));
  const fastDefinitions = providerDefinitions.filter((definition) => definition.fast);
  const indexConfigured = {
    libresearch: Boolean(config.searchEndpoint),
    tavily: fusion.tavilyEnabled && fusion.hasTavilyCredentials,
    serper: getSerperPublicConfig(config).hasSerperAccess,
    exa: getExaPublicConfig(config).hasExaAccess
  };
  // Only half-open selection uses the configured set; cutoff timing still tracks all fast attempts.
  const eligibleFastIds = fastDefinitions.map(({ id }) => id).filter((id) => indexConfigured[id]);
  const allFastCooling = eligibleFastIds.length > 0 && eligibleFastIds.every((id) => preflight.get(id)?.state?.inCooldown);
  let halfOpenProvider = null;
  if (allFastCooling) {
    try {
      halfOpenProvider = healthStore?.pickHalfOpenFallback?.(eligibleFastIds, config) || null;
    } catch {
      halfOpenProvider = null;
    }
    if (!halfOpenProvider) {
      halfOpenProvider = eligibleFastIds
        .map((id) => ({ id, state: preflight.get(id)?.state }))
        .filter((item) => item.state?.inCooldown)
        .sort((left, right) => (left.state.cooldownUntil || Infinity) - (right.state.cooldownUntil || Infinity))[0]?.id || null;
    }
  }

  const entries = providerDefinitions.map((definition) => startProvider(definition));
  await progress.tick('搜索开始：并发调用各渠道');
  const results = {};
  const fastFinished = new Set();
  const fastSuccessful = new Set();
  const fastUrls = new Set();
  let cutoffTimer = null, aiTimer = null, pages = null;
  const startPages = candidates => {
    if (pages || !effectiveDeep) return;
    const selected = [...new Map(candidates.filter(s => /^https?:\/\//i.test(s.url)).map(s => [s.url, s])).values()].slice(0, 2);
    if (selected.length) pages = Promise.all(selected.map(async source => {
      try { return {source, fetchedResult: await executeSmartFetch({config, url:source.url, summarize:false, timeoutMs:Math.min(searchTimeoutMs, 25_000), healthStore, signal, monitor})}; }
      catch { return {source, fetchedResult:{ok:false,error:'正文抓取失败'}}; }
    }));
  };

  const cancelRemaining = (fast, grace) => {
    const cutoffError = createCutoffError(grace);
    for (const entry of entries) {
      if (entry.fast === fast && entry.task && !entry.task.isSettled()) {
        entry.task.cancel(cutoffError);
      }
    }
  };
  const armCutoff = () => {
    if (cutoffTimer) return;
    cutoffTimer = setTimeout(cancelRemaining, effectiveCutoffMs, true, effectiveCutoffMs);
    const aiGrace = Math.min(searchTimeoutMs, Math.max(0, Number(aiCutoffMs) || 0));
    aiTimer = setTimeout(cancelRemaining, aiGrace, false, aiGrace);
  };
  const trackFastCompletion = (providerId, result) => {
    if (!FAST_INDEX_PROVIDER_IDS.includes(providerId) || fastFinished.has(providerId)) return;
    fastFinished.add(providerId);
    if (result.ok) {
      fastSuccessful.add(providerId);
      for (const url of extractFastProviderUrls(providerId, result.value)) {
        fastUrls.add(url);
      }
    }
    if (
      (fastSuccessful.size >= 2 && fastUrls.size >= 8) ||
      fastFinished.size >= fastDefinitions.length
    ) {
      armCutoff();
      startPages([...fastUrls].map(url => ({url, title:url})));
    }
  };

  await Promise.all(entries.map((entry) => entry.promise.then((result) => {
    results[entry.id] = result;
    trackFastCompletion(entry.id, result);
  })));
  clearTimeout(cutoffTimer); clearTimeout(aiTimer);

  await progress.tick('搜索渠道已全部返回');

  const libre = results.libresearch || { ok: false, error: 'LibreSearch 未返回' };
  const search2api = results.search2api || { ok: false, error: 'Search-2api 未返回' };
  const tavily = results.tavily || { ok: false, error: 'Tavily 未返回' };
  const perplexity = results.perplexity || { ok: false, error: 'Perplexity 未返回' };
  const serper = results.serper || { ok: false, error: 'Serper 未返回' };
  const exa = results.exa || { ok: false, error: 'Exa 未返回' };

  const run = (providerId, label, fn, providerTimeoutMs = searchTimeoutMs) => startProvider({
    id: providerId,
    label,
    timeoutMs: providerTimeoutMs,
    factory: fn
  }).promise;

  if (libre.ok) {
    const content = buildSummaryLines({ query, params: libre.value.params, payload: libre.value.payload }).join('\n');
    evidence.push(content);
    evidenceBlocks.push({ provider: 'libresearch', title: 'LibreSearch structured results', content });
    sourceGroups.push(getLibreResultItems(libre.value.payload, effectiveLimit).map((item) => ({ ...item, provider: 'libresearch' })));
  } else {
    // 失败信息只进 attempts(provider 状态)和展示层，不进 evidenceBlocks ——
    // 否则错误文案会被 normalize 成"带长 content 的证据"参与打分排序并灌进 API Model 合成提示词。
    const content = `## LibreSearch\n失败: ${libre.error}`;
    evidence.push(content);
  }

  if (search2api.ok) {
    const content = `## Search-2api\n模型: ${search2api.value.model}\n模式: ${search2api.value.mode}\n\n${search2api.value.content}`;
    evidence.push(content);
    evidenceBlocks.push({
      provider: 'search2api',
      title: 'Search-2api answer',
      content,
      quality: search2api.value.quality
    });
    sourceGroups.push(extractAnswerUrls(search2api.value.content));
  } else {
    const content = `## Search-2api\n失败: ${search2api.error}`;
    evidence.push(content);
  }

  if (tavily.ok) {
    const results = tavily.value.results || [];
    const content = formatSourceEvidence('Tavily', results, effectiveLimit);
    evidence.push(content);
    evidenceBlocks.push({ provider: 'tavily', title: 'Tavily search results', content });
    sourceGroups.push(results);
  } else {
    const content = `## Tavily\n失败: ${tavily.error}`;
    evidence.push(content);
  }

  if (perplexity.ok) {
    const content = `## Perplexity\n模型: ${perplexity.value.model}\n\n${perplexity.value.content}`;
    evidence.push(content);
    evidenceBlocks.push({
      provider: 'perplexity',
      title: 'Perplexity answer',
      content,
      quality: perplexity.value.quality
    });
    if (Array.isArray(perplexity.value.sources) && perplexity.value.sources.length) {
      sourceGroups.push(perplexity.value.sources.map((s) => ({
        title: (s && (s.title || s.name)) || (typeof s === 'string' ? s : s?.url) || 'source',
        url: (s && s.url) || (typeof s === 'string' ? s : ''),
        provider: 'perplexity'
      })));
    }
  } else if (!perplexity.hideUnconfiguredEvidence) {
    // 未配置(第6源可选)时静默跳过，不给证据流加噪声；真失败才记录(仅展示层)
    const content = `## Perplexity\n失败: ${perplexity.error}`;
    evidence.push(content);
  }

  if (serper.ok) {
    const content = serper.value.content;
    evidence.push(content);
    evidenceBlocks.push({ provider: 'serper', title: 'Serper Google SERP', content });
    if (Array.isArray(serper.value.sources) && serper.value.sources.length) {
      sourceGroups.push(serper.value.sources);
    }
  } else if (!serper.hideUnconfiguredEvidence) {
    const content = `## Serper\n失败: ${serper.error}`;
    evidence.push(content);
  }

  if (exa.ok) {
    const content = exa.value.content;
    evidence.push(content);
    evidenceBlocks.push({ provider: 'exa', title: 'Exa semantic results', content });
    if (Array.isArray(exa.value.sources) && exa.value.sources.length) {
      sourceGroups.push(exa.value.sources);
    }
  } else if (!exa.hideUnconfiguredEvidence) {
    const content = `## Exa\n失败: ${exa.error}`;
    evidence.push(content);
  }

  const modelSearch = results.apimodel_search;
  if (modelSearch?.ok) {
    const { content, model, quality, sources, webSearchUsed } = modelSearch.value;
    const title = webSearchUsed ? 'API Model 联网搜索' : 'API Model 离线建议（未联网，不作佐证）';
    evidence.push(`## ${title}\n模型: ${model}\n\n${content}`);
    evidenceBlocks.push({ provider: 'apimodel_search', title, content, quality, webSearchUsed });
    // Protocol fallback is advisory only: never promote Chat-generated links to search hits.
    if (webSearchUsed) sourceGroups.push(sources.map((item) => ({ ...item, provider: 'apimodel_search' })));
  } else if (modelSearch && !modelSearch.hideUnconfiguredEvidence) {
    evidence.push(`## API Model 联网搜索\n失败: ${modelSearch.error}`);
  }

  const fetched = [];
  if (effectiveDeep) {
    // Do not automatically request arbitrary links proposed by a model.
    startPages(mergeSources(...sourceGroups).filter((item) => item.provider !== 'apimodel_search'));
    for (const {source, fetchedResult} of await (pages || [])) {
      fetched.push({
        title: source.title,
        url: source.url,
        ok: fetchedResult.ok,
        provider: fetchedResult.provider,
        preview: fetchedResult.preview || fetchedResult.error,
        content: fetchedResult.content || ''
      });
      if (fetchedResult.ok) {
        const content = `## 抓取正文: ${source.title || source.url}\nURL: ${source.url}\nProvider: ${fetchedResult.provider}\n\n${fetchedResult.content.slice(0, 3000)}`;
        evidence.push(content);
        evidenceBlocks.push({ provider: fetchedResult.provider || 'fetch', title: source.title || source.url, url: source.url, content });
      }
    }
  }

  const anyEvidence = attempts.some((item) => item.status === 'up' &&
    !(item.provider === 'apimodel_search' && !item.webSearchUsed));
  // Rank all sources before applying the limit; early providers must not crowd out later URLs.
  let pipeline = buildEvidencePipeline({
    query,
    sources: sourceGroups.flat(),
    evidenceBlocks,
    fetched,
    attempts,
    rankedSourceGroups: sourceGroups,
    limit: Math.max(effectiveLimit, 1) * 2
  });

  // P2: gap-fill 补搜 —— 首轮交叉验证置信度为 low/medium 时, 追加 1 轮 LibreSearch
  // (换 categories + time_range, 触达不同信源), 合并后重算 crossCheck。仅 1 轮, 控成本/延迟。
  // 仅当首轮 LibreSearch 本就可用时才补 (否则同端点必然再失败, 是无谓调用)。
  let gapFill = null;
  if (anyEvidence && libre.ok && (pipeline.crossCheck.confidence === 'low' || pipeline.crossCheck.confidence === 'medium')) {
    const confidenceBefore = pipeline.crossCheck.confidence;
    // 按查询意图选补搜类目, 别再无脑翻去 news 把无关时事拖进来抬高置信度。
    const intent = inferQueryIntent(query);
    const altCategories = intent === 'it'
      ? 'it'
      : intent === 'news'
        ? 'news'
        : (config.defaultParams?.categories || 'general');
    const gapOverrides = { pageno: '1', categories: altCategories };
    // 只有时效性查询才套时间窗; 静态技术/知识问题不加 time_range。
    if (intent === 'news') gapOverrides.time_range = 'week';
    const supplementary = await run('libresearch', `LibreSearch 补搜 (gap-fill ${altCategories})`, async ({ signal } = {}) => {
      const { payload, params } = await executeSearch({
        endpoint: config.searchEndpoint,
        defaultParams: config.defaultParams,
        query,
        signal,
        overrides: gapOverrides
      });
      return { payload, params };
    }, searchTimeoutMs);
    let gapAcceptedCount = 0;
    let gapRejectedCount = 0;
    if (supplementary.ok) {
      const supItems = getLibreResultItems(supplementary.value.payload, effectiveLimit)
        .map((item) => ({ ...item, provider: 'libresearch' }));
      const topPrimaryScore = pipeline.items[0]?.score ?? 0;
      const minimumGapScore = Math.max(0.15, topPrimaryScore * 0.3);
      const normalizedGapItems = buildEvidencePipeline({
        query,
        sources: supItems,
        evidenceBlocks: [],
        fetched: [],
        attempts: [],
        limit: Math.max(supItems.length, 1)
      }).items;
      const acceptedGapItems = normalizedGapItems.filter((item) => (
        (item.relevance ?? 0) > 0 && (item.score ?? 0) >= minimumGapScore
      ));
      gapAcceptedCount = acceptedGapItems.length;
      gapRejectedCount = Math.max(0, normalizedGapItems.length - acceptedGapItems.length);

      // 只过滤补搜新增条目；主搜结果绝对不在这里删除或改写。
      // fail-open 语义：若补搜全是跑题/低分噪声，就整轮不追加，而不是污染证据流。
      if (acceptedGapItems.length) {
        const content = [
          `## LibreSearch 补搜 (gap-fill ${altCategories})`,
          ...acceptedGapItems.slice(0, effectiveLimit).flatMap((item, index) => [
            `- (${index + 1}) ${item.title || item.url || '结果'}`,
            item.url ? `  链接: ${item.url}` : '',
            item.description ? `  摘要: ${item.description}` : ''
          ].filter(Boolean))
        ].join('\n');
        evidence.push(content);
        evidenceBlocks.push({ provider: 'libresearch', title: `LibreSearch gap-fill (${altCategories})`, content });
        sourceGroups.push(acceptedGapItems);
        // 补搜结果与首轮信源合并 —— 与 tavily/search2api 命中的同 URL 会因此获得 ≥2 独立源佐证。
        pipeline = buildEvidencePipeline({
          query,
          sources: sourceGroups.flat(),
          evidenceBlocks,
          fetched,
          attempts,
          rankedSourceGroups: sourceGroups,
          limit: Math.max(effectiveLimit, 1) * 2
        });
      }
    }
    gapFill = {
      ran: true,
      ok: supplementary.ok,
      categories: altCategories,
      confidenceBefore,
      confidenceAfter: pipeline.crossCheck.confidence,
      acceptedCount: gapAcceptedCount,
      filteredOutCount: gapRejectedCount
    };
  }

  await progress.tick(`证据管线已构建（${pipeline.items.length} 条证据）`);

  if (summarizeMode.mode === 'auto') {
    effectiveSummarize = anyEvidence ? shouldAutoSummarize({ query, pipeline, attempts }) : synthesisWebSearch;
    if (!effectiveSummarize) {
      summarySkippedReason = explainAutoSummarizeSkip({ query, pipeline, attempts, anyEvidence });
    }
  }

  // API Model 预算：显式 timeoutMs 为硬预算；否则配置 → 档位 → deep/fast 默认。
  // maxPromptChars 同理取档位预算，避免把全量证据块塔进 prompt。
  const strategyBudget = resolvedStrategy?.apiModelTimeoutMs ?? resolvedStrategy?.grokTimeoutMs ??
    (effectiveDeep ? API_MODEL_DEEP_SUMMARY_TIMEOUT_MS : API_MODEL_SUMMARY_TIMEOUT_MS);
  const apiModelTotalBudget = hasExplicitTimeout ? Number(timeoutMs)
    : Number(config?.apiModelTotalTimeoutMs || config?.grokTotalTimeoutMs) > 0 ? fusion.apiModelTotalTimeoutMs : strategyBudget;
  const maxPromptChars = resolvedStrategy?.synthesisMaxChars ?? (effectiveDeep ? 24_000 : 16_000);

  let answer = '';
  if (effectiveSummarize && (anyEvidence || synthesisWebSearch)) {
    await progress.tick('API Model 汇总开始');
    // +2s 缓冲：先让 executeApiModelWebSearch 自己的两段式计时器抛出精确诊断码，
    // 而不是被 settleProviderCall 的“API Model 请求超时”提前覆盖。
    const apiModelResult = await run('apimodel', 'API Model 汇总', async ({ signal }) => {
      const result = await executeApiModelChat({
        config, signal, progress, timeoutMs: apiModelTotalBudget, webSearch: synthesisWebSearch,
        query: buildResearchSynthesisPrompt(pipeline, { maxPromptChars, webSearch: synthesisWebSearch })
      });
      if (!anyEvidence && !result.webSearchUsed) {
        const error = new Error('API Model 未能联网且本轮没有可供汇总的证据');
        error.code = 'QUALITY_REJECTED';
        throw error;
      }
      return result;
    }, apiModelTotalBudget + API_MODEL_SETTLE_GRACE_MS);
    if (apiModelResult.ok) {
      answer = apiModelResult.value.content;
      if (apiModelResult.value.webSearchUsed) {
        sourceGroups.push(apiModelResult.value.sources.map((item) => ({ ...item, provider: 'apimodel' })));
      }
    }
    await progress.tick(apiModelResult.ok ? 'API Model 汇总完成' : 'API Model 汇总失败，返回已取得证据');
  }

  const rankByUrl = new Map(pipeline.items.map((item, i) => [item.url, i]));
  return {
    ok: anyEvidence || Boolean(answer),
    mode: 'keyword',
    strategy: resolvedStrategy?.id ?? 'fast',
    summarize: effectiveSummarize,
    summarizeMode: summarizeMode.mode,
    ...(summarySkippedReason ? { summarySkippedReason } : {}),
    query,
    attempts,
    providers: providerMap(attempts),
    pipeline,
    gapFill,
    answer,
    evidence,
    sources: mergeSources(...sourceGroups, pipeline.items)
      .sort((a, b) => (rankByUrl.get(a.url) ?? Infinity) - (rankByUrl.get(b.url) ?? Infinity))
      .slice(0, 20),
    fetched
  };
}

export function formatSmartFetchResult(result) {
  const lines = [
    `# Smart Fetch`,
    `URL: ${result.url}`,
    `状态: ${result.ok ? 'ok' : 'failed'}`,
    `Provider: ${result.provider || 'none'}`,
    '',
    '## Provider 状态',
    ...formatAttempts(result.attempts)
  ];
  if (result.answer) {
    lines.push('', '## 总结', result.answer);
  }
  if (result.pipeline) {
    lines.push('', formatEvidencePipeline(result.pipeline));
  }
  if (result.content) {
    lines.push('', '## 内容', result.content);
  }
  if (result.error) {
    lines.push('', `错误: ${result.error}`);
  }
  return lines.join('\n');
}

export function formatSmartResearchResult(result) {
  const title = result.mode === 'url' ? 'Smart Research URL' : 'Smart Research';
  const lines = [
    `# ${title}`,
    result.query ? `查询: ${result.query}` : `URL: ${result.url}`,
    `状态: ${result.ok ? 'ok' : 'failed'}`,
    '',
    '## Provider 状态',
    ...formatAttempts(result.attempts)
  ];
  if (result.gapFill?.ran) {
    lines.push(
      '',
      '## 补搜 (gap-fill)',
      `- 触发: 首轮置信度 ${result.gapFill.confidenceBefore}; 补搜类目: ${result.gapFill.categories}; 结果: ${result.gapFill.ok ? '成功' : '失败'}`,
      `- 置信度变化: ${result.gapFill.confidenceBefore} → ${result.gapFill.confidenceAfter}`
    );
  }
  if (result.answer) {
    lines.push('', '## 汇总答案', result.answer);
  } else if (result.summarySkippedReason) {
    lines.push('', '## 汇总答案', `自动汇总已跳过（${result.summarySkippedReason}），以下为已取得证据。`);
  } else if (result.summarize === false) {
    lines.push('', '## 汇总答案', '汇总已按请求关闭 (summarization: disabled)，以下为已取得证据。');
  } else if (result.mode === 'keyword') {
    const apiModelAttempt = (result.attempts || []).find((attempt) => attempt.provider === 'apimodel');
    const reason = apiModelAttempt
      ? `API Model 汇总失败（${apiModelAttempt.message || '未知错误'}）`
      : 'API Model 未返回汇总';
    lines.push('', '## 汇总答案', `${reason}，以下为已取得证据。`);
  }
  // 汇总关闭/失败时，AI 渠道的独到答案不应随 raw dump 一起消失：单独给一段精简摘要。
  if (!result.answer && result.pipeline?.advisoryAnswers?.length) {
    const advisoryLines = [];
    for (const answer of result.pipeline.advisoryAnswers) {
      const content = String(answer?.content || '').trim();
      if (!content) continue;
      const label = answer.provider === 'apimodel_search' ? answer.title || 'API Model 联网搜索' : answer.provider || 'AI';
      advisoryLines.push(`### ${label}`, content, '');
    }
    if (advisoryLines.length) {
      lines.push('', '## AI 问答摘要（Perplexity / Search-2api / API Model 联网搜索）', ...advisoryLines.slice(0, -1));
    }
  }
  if (result.pipeline) {
    lines.push('', formatEvidencePipeline(result.pipeline));
  }
  // result.evidence 仍保留在 JS 结果对象上（向后兼容）；Markdown 不再追加冗余的
  // “## 证据” 多 provider 原文 dump —— 它与 pipeline 排序证据、信源列表重复。
  if (result.sources?.length) {
    lines.push('', '## 信源');
    result.sources.slice(0, 20).forEach((source, index) => {
      const label = source.title || source.url || 'source';
      const urlPart = source.url && source.url !== label ? ` — ${source.url}` : '';
      const providerPart = source.provider ? `（${source.provider}）` : '';
      lines.push(`- (${index + 1}) ${label}${urlPart}${providerPart}`);
    });
  }
  if (result.content) {
    lines.push('', '## 内容', result.content);
  }
  return lines.join('\n');
}

// Perplexity(第6源，可选)：OpenAI 兼容 chat 到内置 perplexity 服务(vendored escapeWu/perplexity-ai)。
// 未配 PERPLEXITY_API_URL 就抛"未配置"，run() 记 paused、smart_research 静默跳过。
async function callPerplexity(config, { prompt, model, timeoutMs = 45_000, signal }) {
  if (!config.perplexityApiUrl) {
    throw new Error('未配置 PERPLEXITY_API_URL，跳过 Perplexity');
  }
  const controller = new AbortController();
  const abortOuter = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener?.('abort', abortOuter, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.perplexityApiUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.perplexityApiKey || ''}`
      },
      body: JSON.stringify({
        model: model || config.perplexityModel || 'perplexity-search',
        messages: [{ role: 'user', content: prompt }],
        stream: false
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`Perplexity HTTP ${res.status}`);
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    if (!content.trim()) {
      throw new Error('Perplexity 返回空内容');
    }
    const quality = assessModelAnswerQuality(content);
    if (quality.quality === 'auth_wall') {
      const error = new Error('Perplexity 登录已失效或命中认证墙，需刷新 Cookie');
      error.code = 'AUTH_WALL';
      error.status = 401;
      throw error;
    }
    return {
      content: content.trim(),
      model: data?.model || model || 'perplexity',
      sources: Array.isArray(data?.sources) ? data.sources : [],
      quality: quality.quality,
      qualityReason: quality.reason
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', abortOuter);
  }
}

async function callSearch2Api(config, { prompt, model = 'search-sh-ai', timeoutMs = DEFAULT_TIMEOUT_MS, stream = false, signal }) {
  if (!config.searchShChatEndpoint) {
    throw new Error('未配置 SEARCH_SH_CHAT_ENDPOINT，无法调用 Search-2api');
  }

  const fetchOnce = async (useStream) => {
    const controller = new AbortController();
    const abortOuter = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.('abort', abortOuter, { once: true });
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
      if (response.headers.get('content-type')?.includes('text/event-stream') || text.trimStart().startsWith('data:')) {
        const content = extractSearch2ApiSseText(text);
        if (!content) throw new Error('Search-2api 流式响应未返回有效内容');
        return applyModelAnswerQuality('Search-2api', { model, mode: 'stream', content, raw: text.slice(0, 4000) });
      }
      const payload = text ? JSON.parse(text) : {};
      const content = extractSearch2ApiJsonText(payload);
      if (!content) throw new Error('Search-2api 非流式响应未返回有效内容');
      return applyModelAnswerQuality('Search-2api', { model, mode: 'non-stream', content, payload });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abortOuter);
    }
  };

  return fetchOnce(stream);
}

export function extractAnswerUrls(text) {
  const items = new Map();
  for (const match of String(text).matchAll(/(?:\[([^\]\n]+)\]\()?(https?:\/\/[^\s<>"'\])]+)/giu)) {
    try {
      const url = new URL(match[2].replace(/[.,;:!?。，；]+$/u, ''));
      if (url.username || url.password || items.has(url.href)) continue;
      items.set(url.href, {url:url.href, title:match[1] || url.href, provider:'search2api'});
      if (items.size === 10) break;
    } catch { /* Ignore malformed citations. */ }
  }
  return [...items.values()];
}

async function fetchHtmlText(url, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'User-Agent': 'fusionsearch-mcp/1.0'
      }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`HTML Fetch 响应 ${response.status} ${response.statusText}`);
    }
    return {
      provider: 'html-fetch',
      content: stripHtml(text).slice(0, 80_000)
    };
  } finally {
    clearTimeout(timer);
  }
}

function getLibreResultItems(payload, limit = 5) {
  return Array.isArray(payload?.results)
    ? payload.results.slice(0, limit).map((item, index) => ({
        title: item?.title || `结果 ${index + 1}`,
        url: item?.url || item?.href || item?.link || '',
        description: typeof (item?.content ?? item?.snippet) === 'string'
          ? (item.content ?? item.snippet).replace(/\s+/g, ' ').trim()
          : '',
        provider: 'libresearch'
      }))
    : [];
}

function formatSourceEvidence(label, sources, limit) {
  const lines = [`## ${label}`];
  if (!sources.length) {
    lines.push('未返回结果。');
    return lines.join('\n');
  }
  sources.slice(0, limit).forEach((item, index) => {
    lines.push(`- (${index + 1}) ${item.title || item.url || '结果'}`);
    if (item.url) lines.push(`  链接: ${item.url}`);
    if (item.description) lines.push(`  摘要: ${item.description}`);
  });
  return lines.join('\n');
}

function buildResearchPrompt({ query, evidence }) {
  return [
    `User question: ${query}`,
    '',
    'Use the following FusionSearch evidence. Cross-check claims, identify weak evidence, and answer in Chinese unless the user asked otherwise.',
    evidence.join('\n\n---\n\n')
  ].join('\n');
}

function buildUrlSummaryPrompt({ url, question, content }) {
  return [
    `URL: ${url}`,
    question ? `User question: ${question}` : 'Task: Summarize the page and extract key facts.',
    '',
    'Use only this fetched content unless clearly stating that more evidence is needed.',
    content.slice(0, MAX_CONTENT_FOR_API_MODEL)
  ].join('\n');
}

function weightedTextLength(text) {
  let weighted = 0;
  for (const char of String(text || '').replace(/\s+/gu, '')) {
    weighted += /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(char) ? 2 : 1;
  }
  return weighted;
}

function looksLikeQuestionOrComparison(query = '') {
  const text = String(query || '').trim().toLowerCase();
  if (!text) return false;
  return /[?？]/u.test(text) ||
    /^(who|what|when|where|why|how|which)\b/iu.test(text) ||
    /\b(vs|versus|compare|comparison|difference|better|best)\b/iu.test(text) ||
    /什么|为何|为什么|如何|怎么|怎样|哪个|哪些|谁|是否|是不是|对比|比较|区别|多少/u.test(text);
}

function normalizeSummarizeMode(value) {
  if (typeof value === 'boolean') {
    return { mode: value ? 'true' : 'false', enabled: value };
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'auto') return { mode: 'auto', enabled: true };
    if (normalized === 'false') return { mode: 'false', enabled: false };
    if (normalized === 'true') return { mode: 'true', enabled: true };
  }
  // 兼容旧调用方的 truthy/falsy 传参；undefined 已在调用处落到策略默认 true。
  return { mode: value ? 'true' : 'false', enabled: Boolean(value) };
}

function explainAutoSummarizeSkip({ query, pipeline, attempts, anyEvidence }) {
  if (!anyEvidence) return '没有可用证据';
  const successfulProviders = new Set(
    attempts
      .filter((attempt) => attempt?.status === 'up' && attempt?.provider && !['apimodel', 'grok'].includes(attempt.provider) &&
        !(attempt.provider === 'apimodel_search' && attempt.webSearchUsed === false))
      .map((attempt) => attempt.provider)
  );
  if (successfulProviders.size < 2) return '成功证据源少于 2 个';
  const itemCount = Array.isArray(pipeline?.items) ? pipeline.items.length : 0;
  if (itemCount < 5) return '排序证据少于 5 条';
  void query;
  return '查询较短且不像问题或对比，直接证据已足够';
}

function applyModelAnswerQuality(label, result) {
  const quality = assessModelAnswerQuality(result?.content || '');
  if (quality.quality === 'auth_wall') {
    const error = new Error(`${label} 登录已失效或命中认证墙，需刷新登录凭证`);
    error.code = 'AUTH_WALL';
    error.status = 401;
    throw error;
  }
  return {
    ...result,
    quality: quality.quality,
    qualityReason: quality.reason
  };
}

function createCutoffError(cutoffMs) {
  const error = new Error(`cutoff cancelled after ${Math.round(cutoffMs)}ms`);
  error.name = 'AbortError';
  error.code = 'CUTOFF_CANCELLED';
  error.isCutoffCancel = true;
  return error;
}

function createProviderAbortError(providerId) {
  const error = new Error(`${providerId} aborted`);
  error.name = 'AbortError';
  return error;
}

function extractFastProviderUrls(providerId, value) {
  let items = [];
  if (providerId === 'libresearch') {
    items = Array.isArray(value?.payload?.results) ? value.payload.results : [];
  } else if (providerId === 'tavily') {
    items = Array.isArray(value?.results) ? value.results : [];
  } else {
    items = Array.isArray(value?.sources) ? value.sources : [];
  }
  return items
    .map((item) => (typeof item === 'string' ? item : item?.url || item?.href || item?.link || ''))
    .map((url) => String(url || '').trim())
    .filter(Boolean);
}

function settleProviderCall(factory, { timeoutMs = DEFAULT_TIMEOUT_MS, providerId = 'provider', signal } = {}) {
  const controller = new AbortController();
  const startedAt = Date.now();
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_TIMEOUT_MS;
  let settled = false;
  let cancelError = null;
  let timer = null;
  const cleanups = [];

  const promise = new Promise((resolve) => {
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { /* listener cleanup is best-effort */ }
      }
      resolve({
        ...result,
        durationMs: Math.max(0, Date.now() - startedAt)
      });
    };

    timer = setTimeout(() => {
      const error = new Error(`${providerId} 请求超时`);
      error.name = 'TimeoutError';
      cancelError = error;
      controller.abort(error);
    }, effectiveTimeoutMs);

    controller.signal.addEventListener('abort', () => {
      finish({ ok: false, error: cancelError || createProviderAbortError(providerId) });
    }, { once: true });

    // Outer (MCP caller) cancel: abort every in-flight provider immediately. The error is
    // tagged CALLER_ABORTED so providerHealth classifies it as 'cancelled' (no cooldown).
    if (signal) {
      const abortOuter = () => {
        if (settled) return;
        cancelError = createCallerAbortError(providerId);
        controller.abort(cancelError);
      };
      if (signal.aborted) {
        abortOuter();
      } else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', abortOuter, { once: true });
        cleanups.push(() => signal.removeEventListener?.('abort', abortOuter));
      }
    }

    Promise.resolve()
      .then(() => factory({ signal: controller.signal }))
      .then(
        (value) => finish({ ok: true, value }),
        (error) => finish({ ok: false, error })
      );
  });

  return {
    promise,
    controller,
    isSettled: () => settled,
    cancel(error) {
      if (settled) return;
      cancelError = error || createProviderAbortError(providerId);
      controller.abort(cancelError);
    }
  };
}

function createCallerAbortError(providerId) {
  const error = new Error(`${providerId} caller aborted`);
  error.name = 'AbortError';
  error.code = 'CALLER_ABORTED';
  return error;
}

// 按查询意图粗分类目: 技术/文档(it) · 时效/新闻(news) · 通用(general)。
// 供 gap-fill 补搜选类目用——静态技术问题不该被拖去 news 堆里捞无关时事。
function inferQueryIntent(query = '') {
  const q = String(query || '').toLowerCase();
  if (/\b(http|https|api|rfc|sdk|cli|npm|pip|regex|sql|json|yaml|docker|kubernetes|linux|python|javascript|typescript|golang|rust|compiler|error|exception|stack\s?trace|status\s?code)\b/u.test(q)
      || /协议|标准|规范|文档|报错|异常|函数|方法|接口|参数|配置|编译|源码|算法/u.test(query)) {
    return 'it';
  }
  if (/\b(news|today|tonight|latest|breaking|release|price|stock|market)\b/u.test(q)
      || /最新|今天|今日|近期|昨天|本周|新闻|发布|上市|价格|行情|股价|排行|排名/u.test(query)) {
    return 'news';
  }
  return 'general';
}

function normalizeUrl(value = '') {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  const candidate = /^https?:\/\//iu.test(trimmed) ? trimmed : /^[\w.-]+\.[a-z]{2,}(?:\/.*)?$/iu.test(trimmed) ? `https://${trimmed}` : '';
  if (!candidate) return '';
  try {
    const url = new URL(candidate);
    return ['http:', 'https:'].includes(url.protocol) ? url.toString() : '';
  } catch {
    return '';
  }
}

function extractSearch2ApiSseText(raw) {
  let content = '';
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^data:\s*(.*)$/);
    if (!match) continue;
    const payloadStr = match[1];
    if (!payloadStr || payloadStr === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payloadStr); } catch { throw new Error('Search-2api 流式响应格式无效'); }
    const choice = obj?.choices?.[0];
    if (obj?.error || choice?.finish_reason === 'error') throw new Error('Search-2api 未完成回答');
    const delta = choice?.delta?.content ?? choice?.message?.content;
    if (typeof delta === 'string') content += delta;
    else if (Array.isArray(delta)) content += delta.filter(part => typeof part === 'string').join('');
  }
  return content.trim();
}

function extractSearch2ApiJsonText(payload) {
  const choices = Array.isArray(payload?.choices) ? payload.choices : [];
  if (payload?.error || choices[0]?.finish_reason === 'error') throw new Error('Search-2api 未完成回答');
  return choices[0]?.message?.content ?? payload?.content ?? '';
}

function stripHtml(value) {
  return String(value || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/\s+/gu, ' ')
    .trim();
}

function providerMap(attempts) {
  return Object.fromEntries(
    attempts.map((attempt) => [
      attempt.provider,
      {
        status: attempt.status,
        message: attempt.message,
        responseTimeMs: attempt.responseTimeMs
      }
    ])
  );
}

function formatAttempts(attempts = []) {
  if (!attempts.length) return ['- 无 provider 尝试记录'];
  return attempts.map((attempt) => [
    `- ${attempt.provider}: ${attempt.status}`,
    attempt.responseTimeMs != null ? ` (${attempt.responseTimeMs}ms)` : '',
    attempt.message ? ` - ${attempt.message}` : ''
  ].join(''));
}

function isNotConfiguredError(error) {
  const message = (error instanceof Error ? error.message : String(error || '')).trim();
  // 带上游响应体的真故障（Exa HTTP 500: ...）先判否：不能因为 body 里恰好出现
  // 「未配置」或 "not configured" 就被当成"没配"而静默吞掉。
  if (/\bHTTP\s+\d{3}\b/u.test(message)) return false;
  // 其余含「未配置」的一律视为没配。文案有两种写法，都要认：
  //   前缀式：未配置 EXA_API_KEY，跳过 Exa
  //   尾巴式：API Model URL 未配置 / Tavily REST Key 或 MCP Token 未配置
  if (/未配置/u.test(message)) return true;
  return /not configured|已关闭|disabled|missing key|missing token/iu.test(message);
}

function recordMonitor(monitor, providerId, event) {
  if (!monitor?.record) return;
  const serviceId = providerId === 'html_fetch' || providerId === 'html-fetch' ? null : providerId;
  if (!serviceId) return;
  monitor.record(normalizeProviderId(serviceId), providerId === 'apimodel_search' ? { ...event, action: 'search' } : event);
}
