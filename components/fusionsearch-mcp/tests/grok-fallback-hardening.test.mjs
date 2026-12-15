// Offline API Model fallback, timeout and provider-health contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';

import {
  DEFAULT_API_MODEL_TTFB_TIMEOUT_MS,
  executeApiModelWebSearch,
  executeTavilyFetch,
  getFusionPublicConfig,
  apiModelCandidateBudgetMs
} from '../src/fusionClients.js';
import {
  classifyProviderError,
  computeProviderFingerprint,
  defaultProviderHealth,
  extractHttpStatus
} from '../src/providerHealth.js';
import { getRecentMemoryLogs } from '../src/logger.js';

const primary = {
  apiModelUrl: 'https://main.test/v1',
  apiModelKey: 'fixture-main-key',
  apiModel: 'first'
};
const backup = {
  apiModelFallbackUrl: 'https://backup.test/v1',
  apiModelFallbackKey: 'fixture-backup-key',
  apiModelFallbackModel: 'rescue'
};
const answer = (content) => Response.json({ choices: [{ message: { content } }] });
const sse = (start) => new Response(new ReadableStream({ start }), {
  headers: { 'content-type': 'text/event-stream' }
});
const chunk = new TextEncoder().encode('data: {"choices":[{"delta":{"content":"valid"}}]}\n\n');

function mockFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const call = { url, ...init, body: JSON.parse(init.body) };
    calls.push(call);
    return respond(call, calls.length);
  });
  return calls;
}

function search(config = {}, options = {}) {
  return executeApiModelWebSearch({ config: { ...primary, ...config }, query: 'test', ...options });
}

test('empty non-stream JSON, including after a 422 retry, fails the candidate rather than the chain', async (t) => {
  const calls = mockFetch(t, ({ body }) => {
    if (body.model === 'second') return answer('recovered');
    if (body.model === 'compat' && body.reasoning_effort) return new Response(null, { status: 422 });
    return answer('');
  });
  for (const first of ['first', 'compat']) {
    const result = await search({ apiModel: first + ',second' });
    assert.equal(result.content, 'recovered');
    assert.equal(result.model, 'second');
    const { attempts, ...summary } = result.fallback;
    assert.deepEqual(summary, { used: true, primaryModel: first, usedModel: 'second', usedFallbackEndpoint: false });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].errorCode, 'API_MODEL_EMPTY_RESPONSE');
    assert.equal(attempts[0].errorType, 'provider_error');
    assert.equal(attempts[0].status, 'down');
    assert.equal(attempts[1].status, 'up');
    assert.equal(Object.hasOwn(calls.at(-1).body, 'reasoning_effort'), false);
  }
  assert.deepEqual(calls.map(({ body }) => body.model), ['first', 'second', 'compat', 'compat', 'second']);
});

test('503 and 429 retain model order and omit long reasoning on every secondary', async (t) => {
  const calls = mockFetch(t, (_, index) => index < 3
    ? new Response('not for telemetry', { status: index === 1 ? 503 : 429 })
    : answer('ok'));
  const { fallback } = await search({ apiModel: 'first,second,third', ...backup });
  assert.deepEqual(calls.map(({ body }) => body.model), ['first', 'second', 'third']);
  assert.equal(calls[0].body.reasoning_effort, 'high');
  assert.ok(calls.slice(1).every(({ body }) => !Object.hasOwn(body, 'reasoning_effort')));
  assert.deepEqual(fallback.attempts.map((a) => a.httpStatus), [503, 429, null]);
  assert.equal(fallback.usedFallbackEndpoint, false);
});

test('slow first SSE bytes outlive the idle window, but a mid-stream stall still hits idle', async (t) => {
  const calls = mockFetch(t, (_, index) => sse(async (controller) => {
    await sleep(95);
    controller.enqueue(chunk);
    if (index !== 3) controller.close();
  }));
  const config = { apiModelTtfbTimeoutMs: 2000, apiModelIdleTimeoutMs: 35 };
  const result = await search(config);
  assert.equal(result.content, 'valid');
  assert.equal(result.fallback.used, false);
  assert.ok(result.telemetry.ttfbMs >= 60, 'TTFB must measure content, not response headers');
  const overrides = { idleTimeoutMs: 35, ttfbTimeoutMs: 1500 };
  assert.equal((await search({}, overrides)).content, 'valid');
  await assert.rejects(search(config), { code: 'API_MODEL_STREAM_IDLE_TIMEOUT' });
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).signal.aborted, true);
});

test('200 headers alone and incomplete ordinary JSON both remain subject to TTFB', async (t) => {
  const calls = mockFetch(t, (_, index) => index === 1
    ? sse(() => {})
    : new Response(new ReadableStream({}), { headers: { 'content-type': 'application/json' } }));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(search({}, { ttfbTimeoutMs: 40, idleTimeoutMs: 1000 }), { code: 'API_MODEL_TTFB_TIMEOUT' });
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ signal }) => signal.aborted));
});

test('401 and 402 bypass other primary models and never send primary authorization to the backup', async (t) => {
  const calls = mockFetch(t, ({ body }, index) => body.model === 'first'
    ? new Response('raw-upstream-body', { status: index === 1 ? 401 : 402 })
    : answer('ok'));
  for (const status of [401, 402]) {
    const { fallback } = await search({ ...backup, apiModel: 'first,skip' });
    assert.equal(fallback.used, true);
    assert.equal(fallback.usedFallbackEndpoint, true);
    assert.equal(fallback.usedModel, 'rescue');
    assert.equal(fallback.attempts[0].httpStatus, status);
    assert.deepEqual(fallback.attempts.map((a) => a.endpoint), ['primary', 'fallback']);
    assert.deepEqual(calls.slice(-2).map(({ url, headers }) => [url, headers.Authorization]), [
      ['https://main.test/v1/chat/completions', 'Bearer fixture-main-key'],
      ['https://backup.test/v1/chat/completions', 'Bearer fixture-backup-key']
    ]);
    assert.ok(calls.every((call) => call.redirect === 'error'));
    assert.equal(JSON.stringify(calls.at(-1)).includes(primary.apiModelKey), false);
    assert.equal(Object.hasOwn(calls.at(-1).body, 'reasoning_effort'), false);
  }
  assert.equal(calls.length, 4);
});

test('nested DNS and connection refusal skip both stream replay and remaining primary models', async (t) => {
  const calls = mockFetch(t, ({ body }, index) => {
    if (body.model === 'first') {
      throw new Error('fetch failed', { cause: { code: index === 1 ? 'ENOTFOUND' : 'ECONNREFUSED' } });
    }
    return body.model === 'try' ? new Response(null, { status: 503 }) : answer('ok');
  });
  for (const code of ['ENOTFOUND', 'ECONNREFUSED']) {
    const { fallback } = await search({ ...backup, apiModel: 'first,skip', apiModelFallbackModel: 'try, rescue' });
    assert.equal(fallback.attempts[0].errorCode, code);
    assert.deepEqual(fallback.attempts.map((a) => a.model), ['first', 'try', 'rescue']);
    assert.ok(calls.slice(-2).every(({ headers }) => headers.Authorization === 'Bearer fixture-backup-key'));
  }
  assert.equal(calls.length, 6);
});

test('an incomplete backup is disabled and never borrows the main key', async (t) => {
  const calls = mockFetch(t, () => new Response(null, { status: 401 }));
  for (const key of Object.keys(backup)) {
    const config = { ...backup, [key]: '   ' };
    assert.equal(getFusionPublicConfig(config).hasApiModelFallback, false);
    await assert.rejects(search(config), { status: 401 });
  }
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url.startsWith(primary.apiModelUrl)));
});

test('even a single primary plus a single backup preserves the 28% rescue window', async (t) => {
  const calls = mockFetch(t, (_, index) => index === 1 ? new Promise(() => {}) : answer('ok'));
  assert.equal(apiModelCandidateBudgetMs(1000, 0, 2), 720);
  const { fallback } = await search(backup, { timeoutMs: 1000 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(fallback.attempts[0].errorCode, 'API_MODEL_TTFB_TIMEOUT');
  assert.equal(fallback.usedFallbackEndpoint, true);
});

test('fallback summaries and warnings contain no raw URL, keys, arbitrary error codes, or bodies', async (t) => {
  const marker = 'raw-upstream-body';
  mockFetch(t, ({ body }) => {
    if (body.model === 'rescue') return answer('answer-private-marker');
    throw Object.assign(new Error(marker + ' ' + primary.apiModelKey), { status: 503, code: marker });
  });
  const { fallback } = await search(backup);
  assert.equal(fallback.attempts[0].errorCode, null);
  for (const attempt of fallback.attempts) {
    assert.deepEqual(Object.keys(attempt).sort(),
      ['durationMs', 'endpoint', 'errorCode', 'errorType', 'httpStatus', 'model', 'status']);
    assert.ok(Number.isInteger(attempt.durationMs) && attempt.durationMs >= 0);
  }
  const log = getRecentMemoryLogs(1, { level: 'warn', scope: 'monitoring' })[0];
  assert.equal(log.details.provider, 'apimodel');
  assert.equal(log.details.reason, 'fallback_used');
  assert.equal(log.message, 'API Model 已降级至备用模型');
  const encoded = JSON.stringify({ fallback, log });
  for (const secret of ['https://', primary.apiModelKey, backup.apiModelFallbackKey, marker, 'answer-private-marker']) {
    assert.equal(encoded.includes(secret), false);
  }
});

test('fallback public config is normalized, rejects credentials in URLs and respects the TTFB range', () => {
  assert.equal(DEFAULT_API_MODEL_TTFB_TIMEOUT_MS, 60_000);
  assert.equal(getFusionPublicConfig({}).apiModelTtfbTimeoutMs, 60_000);
  const config = getFusionPublicConfig({
    ...primary, ...backup, apiModelFallbackUrl: ' https://backup.test/v1/ ',
    apiModelFallbackModel: ' a , , b ', apiModelTtfbTimeoutMs: 600_000
  });
  assert.equal(config.apiModelTtfbTimeoutMs, 600_000);
  assert.equal(config.apiModelFallbackUrl, backup.apiModelFallbackUrl);
  assert.equal(config.apiModelFallbackModel, 'a,b');
  assert.equal(config.hasApiModelFallbackKey, true);
  assert.equal(config.hasApiModelFallback, true);
  assert.equal(JSON.stringify(config).includes(backup.apiModelFallbackKey), false);
  for (const bad of [0, 1.1, 1999, 600_001]) {
    assert.equal(getFusionPublicConfig({ apiModelTtfbTimeoutMs: bad }).apiModelTtfbTimeoutMs, 60_000);
  }
  for (const url of ['https://user:secret@backup.test', 'https://backup.test/?key=secret', 'file:///bad', 'https://backup.test/#secret']) {
    const bad = getFusionPublicConfig({ ...backup, apiModelFallbackUrl: url });
    assert.equal(bad.hasApiModelFallback, false);
    assert.equal(bad.apiModelFallbackUrl, '');
  }
});

test('API Model fingerprints use the canonical ID and include only configured backup settings; HTTP 522 is recognized', () => {
  const digest = createHash('sha256');
  for (const part of ['apimodel', primary.apiModelUrl, primary.apiModel, 'high', primary.apiModelKey, 'search']) {
    digest.update(part).update('\0');
  }
  const expected = digest.digest('hex').slice(0, 12);
  assert.equal(computeProviderFingerprint('apimodel', primary), expected);
  for (const alias of ['grok', 'apimodel_search']) {
    assert.equal(computeProviderFingerprint(alias, primary), expected);
  }
  assert.notEqual(computeProviderFingerprint('apimodel', { ...primary, apiModelWebSearch: 'off' }), expected);
  for (const [key, value] of Object.entries(backup)) {
    assert.equal(computeProviderFingerprint('apimodel', { ...primary, [key]: '' }), expected);
    assert.notEqual(computeProviderFingerprint('apimodel', { ...primary, [key]: value }), expected);
  }
  const error = new Error('Error POSTing to endpoint (HTTP 522)');
  assert.equal(extractHttpStatus(error), 522);
  assert.equal(classifyProviderError(error).errorType, 'network_error');
  assert.equal(extractHttpStatus('HTTP 999'), null);
});

test('direct Tavily fetch skips a cooling provider and goes to Firecrawl', async (t) => {
  const config = {
    tavilyProvider: 'rest', tavilyApiKey: 'fixture-tavily', tavilyApiUrl: 'https://tavily.test',
    firecrawlApiKey: 'fixture-firecrawl', firecrawlApiUrl: 'https://firecrawl.test'
  };
  const fingerprint = computeProviderFingerprint('tavily', config);
  defaultProviderHealth.recordFailure('tavily', fingerprint, new Error('HTTP 401'));
  t.after(() => defaultProviderHealth.clearCooldown('tavily'));
  const calls = mockFetch(t, () => Response.json({ data: { markdown: 'from Firecrawl' } }));
  const result = await executeTavilyFetch({ config, url: 'https://article.test/' });
  assert.deepEqual(result, { provider: 'firecrawl', content: 'from Firecrawl' });
  assert.deepEqual(calls.map((call) => call.url), ['https://firecrawl.test/scrape']);
});
