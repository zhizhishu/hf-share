// Offline only. Use loopback for our own app; intercept every upstream request.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { after, beforeEach, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { createApp, DEFAULT_CONFIG } from '../src/app.js';
import * as clients from '../src/fusionClients.js';
import { configureLogger, logEvent, readLogEntries } from '../src/logger.js';
import { buildKeyReveal, createMonitoringState, MONITOR_PROVIDER_IDS } from '../src/monitoring.js';
import { classifyProviderError, computeProviderFingerprint, createProviderHealthStore, defaultProviderHealth } from '../src/providerHealth.js';
import { getProviderProfile } from '../src/providerProfiles.js';
import { executeSmartResearch, formatSmartResearchResult } from '../src/smartRouter.js';

const localFetch = globalThis.fetch;
const originalEnv = process.env;
const logDir = await mkdtemp(new URL('./.model-logs-', import.meta.url));
configureLogger({ logDir });
beforeEach(() => {
  process.env = { NO_PROXY: '127.0.0.1', FUSIONSEARCH_AUTO_PROBE_ENABLED: 'false' };
  globalThis.fetch = async () => { throw new Error('unmocked outbound request'); };
  defaultProviderHealth.clearCooldown();
});
after(async () => {
  globalThis.fetch = localFetch;
  process.env = originalEnv;
  await readLogEntries();
  await rm(logDir, { recursive: true, force: true });
});

const chain = 'muse-ember-1.1,gpt-6-luna,gpt-5.6-luna';
const main = { apiModelUrl: 'https://model.test/v1/', apiModelKey: 'fixture-main', apiModel: 'primary' };
const backup = { apiModelFallbackUrl: 'https://backup.test/v1', apiModelFallbackKey: 'fixture-secondary', apiModelFallbackModel: 'rescue' };
const query = '核对版本 42 的发布信息';
const note = '已核验的版本 42 说明';
const link = (name) => ({ url: 'https://ref.test/' + name, title: name });
const citation = (name) => ({ type: 'url_citation', ...link(name) });
const message = (text, annotations = []) => ({ type: 'message', content: [{ type: 'output_text', text, annotations }] });
const result = (...output) => ({ status: 'completed', output });
const json = (...output) => Response.json(result(...output));
const chat = () => Response.json({ choices: [{ message: { content: 'summary 42' }, finish_reason: 'stop' }] });
const frame = data => new TextEncoder().encode('data: ' + JSON.stringify(data) + '\r\n\r\n');
const sse = start => new Response(new ReadableStream({ start }), { headers: { 'Content-Type': 'text/event-stream' } });
const stream = (...events) => sse(c => { events.forEach(event => c.enqueue(frame(event))); c.close(); });
const search = (options = {}) => clients.executeApiModelWebSearch({ config: main, query, webSearch: true, ...options });
const hasWeb = [{ type: 'web_search' }];

function mock(respond) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), ...init, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    return respond(call, calls.length);
  };
  return calls;
}

test('Responses SSE: searching keeps idle alive; deltas, item.done, completed and inline links merge once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  let controller;
  const calls = mock(() => sse(c => { controller = c; }));
  const pending = search({ ttfbTimeoutMs: 200, idleTimeoutMs: 100, timeoutMs: 3000 });
  await turn();
  const push = (type, fields) => controller.enqueue(frame({ type: 'response.' + type, ...fields }));
  push('reasoning_summary_text.delta', { delta: 'summary' });
  push('reasoning_text.delta', { delta: 'reason' });
  push('web_search_call.in_progress');
  await turn();
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(70);
    push('web_search_call.searching');
    await turn();
  }
  push('web_search_call.completed');
  push('output_text.annotation.added', { annotation: citation('annotation') });
  push('output_item.done', { item: {
    type: 'web_search_call', results: [{ ...link('raw'), snippet: 'indexed snippet' }], action: { sources: [link('action')] }
  } });
  const answer = note + ' [手册](https://ref.test/markdown) https://ref.test/bare';
  push('output_text.delta', { delta: note });
  push('output_text.delta', { delta: answer.slice(note.length) });
  push('output_item.done', { item: message(answer, [citation('item')]) });
  push('completed', { response: result(message(answer, [citation('raw'), citation('terminal')])) });
  controller.close();
  const out = await pending;
  assert.equal(calls.length, 1);
  const [{ url, method, redirect, body }] = calls;
  assert.equal(url, 'https://model.test/v1/responses');
  assert.equal(method, 'POST');
  assert.equal(redirect, 'error');
  assert.equal(body.stream, true);
  assert.ok(body.input.includes(query));
  assert.deepEqual(body.tools, hasWeb);
  assert.deepEqual(body.include, ['web_search_call.results']);
  assert.deepEqual(body.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(out.protocol, 'responses');
  assert.equal(out.webSearchUsed, true);
  assert.equal(out.telemetry.reasoningChunks, 2);
  assert.equal(out.telemetry.webSearchCalls, 5);
  assert.equal(out.content.split(note).length, 2, 'terminal replay must not duplicate the text');
  assert.deepEqual(out.sources.map(s => s.url).sort(),
    ['action', 'annotation', 'bare', 'item', 'markdown', 'raw', 'terminal'].map(name => link(name).url));
  assert.equal(out.sources.find(s => s.url === link('raw').url).snippet, 'indexed snippet');
  assert.equal(out.sources.find(s => s.url === link('markdown').url).title, '手册');
  assert.equal(out.telemetry.finishReason, 'completed');
});

test('Responses without deltas recover text and citations from output_item.done or response.done', async () => {
  const item = message(note, [citation('manual')]);
  const calls = mock((_, i) => i === 1 ? stream({ type: 'response.output_item.done', item })
    : stream({ type: 'response.done', response: result(item, { type: 'web_search_call', results: [link('raw')] }) }));
  for (const n of [1, 2]) {
    const out = await search();
    assert.equal(out.content, note);
    assert.equal(out.sources.length, n);
    assert.ok(out.sources.some(s => s.url === link('manual').url));
  }
  assert.equal(calls.length, 2);
});

test('Responses JSON: 400/422 peel include then reasoning, never dropping tools or switching model early', async () => {
  for (const status of [400, 422]) {
    const calls = mock((_, i) => i <= (status === 400 ? 1 : 2) ? new Response(null, { status }) :
      json(message(note, [citation('json')]), { type: 'web_search_call', results: [link('result')], action: { sources: [link('source')] } }));
    const out = await search();
    assert.equal(out.content, note);
    assert.equal(out.webSearchUsed, true);
    assert.deepEqual(out.sources.map(s => s.url).sort(), ['json', 'result', 'source'].map(name => link(name).url));
    assert.equal(calls.length, status === 400 ? 2 : 3);
    calls.forEach(({ body, url }, i) => {
      assert.ok(url.endsWith('/responses'));
      assert.equal(body.model, 'primary');
      assert.deepEqual(body.tools, hasWeb);
      assert.equal(Object.hasOwn(body, 'include'), i === 0);
      assert.equal(Object.hasOwn(body, 'reasoning'), i < 2);
    });
  }
});

test('406/415 retry non-stream Responses once; 404/405/501 and tool rejection fall back without tools', async () => {
  for (const status of [406, 415, 404, 405, 501, 422]) {
    const nonStream = [406, 415].includes(status);
    const calls = mock(({ body, url }, i) => {
      if (i === 1 || (status === 422 && body.tools)) return new Response(null, { status });
      return url.endsWith('/responses') ? json(message(note)) : chat();
    });
    const out = await search();
    const { url, body } = calls.at(-1);
    assert.equal(calls.length, status === 422 ? 4 : 2);
    assert.ok(calls.every(c => c.body.model === 'primary'));
    assert.equal(out.webSearchUsed, nonStream);
    if (nonStream) {
      assert.equal(body.stream, false);
      assert.deepEqual(body.tools, hasWeb);
      assert.equal(out.protocol, 'responses');
    } else {
      assert.ok(!body.tools && !body.include);
      if (status !== 422) {
        assert.ok(url.endsWith('/chat/completions'));
        assert.equal(out.protocol, 'chat');
      }
    }
  }
});

test('failed/error frames never publish partial text or echo the upstream body', async () => {
  for (const type of ['response.failed', 'error']) {
    const error = { message: 'PRIVATE-MARKER', code: 'PRIVATE-CODE' };
    const calls = mock(() => stream({ type: 'response.output_text.delta', delta: 'PRIVATE-PARTIAL' },
      { type, error, response: { status: 'failed', error } }));
    await assert.rejects(search(), err => {
      assert.ok(err.code || err.apiModelReason);
      assert.doesNotMatch(err.message + JSON.stringify(err), /PRIVATE-|fixture-main/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('Responses idle, total, tied TTFB and caller cancellation terminate stalled transports without replay', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  for (const code of ['API_MODEL_STREAM_IDLE_TIMEOUT', 'API_MODEL_TOTAL_TIMEOUT', 'API_MODEL_TTFB_TIMEOUT', 'CALLER_ABORTED']) {
    const abort = new AbortController();
    const calls = mock(() => code === 'API_MODEL_TTFB_TIMEOUT' ? new Promise(() => {}) :
      sse(c => c.enqueue(frame({ type: 'response.web_search_call.searching' }))));
    const check = assert.rejects(search({
      signal: abort.signal, timeoutMs: 100, ttfbTimeoutMs: 100, idleTimeoutMs: code.includes('IDLE') ? 50 : 150
    }), { code });
    await turn();
    if (code === 'CALLER_ABORTED') abort.abort();
    else t.mock.timers.tick(code.includes('IDLE') ? 50 : 100);
    await check;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, true);
  }
});

test('two full TTFB stalls still leave gpt-5.6-luna a usable window in the default chain', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const calls = mock((_, i) => i < 3 ? new Promise(() => {}) :
    new Promise(resolve => setTimeout(() => resolve(json(message(note))), 150)));
  const pending = search({ config: { ...main, apiModel: undefined }, timeoutMs: 1000 });
  await turn();
  for (const elapsed of [550, 270, 150]) {
    t.mock.timers.tick(elapsed);
    await turn();
  }
  assert.deepEqual(calls.map(c => c.body.model), chain.split(','));
  assert.deepEqual(calls.map(c => c.signal.aborted), [true, true, false]);
  assert.ok(calls.slice(1).every(c => !('reasoning' in c.body) && !('reasoning_effort' in c.body)));
  const out = await pending;
  assert.equal(out.model, 'gpt-5.6-luna');
  assert.deepEqual(out.fallback.attempts.map(a => a.errorCode), ['API_MODEL_TTFB_TIMEOUT', 'API_MODEL_TTFB_TIMEOUT', null]);
  assert.equal(out.content, note);
});

test('Responses 401 bypasses other primary models without copying primary credentials or bodies', async () => {
  const calls = mock((_, i) => i === 1 ? new Response('PRIVATE-BODY', { status: 401 }) : json(message(note)));
  const out = await search({ config: { ...main, ...backup, apiModel: chain } });
  assert.equal(out.fallback.usedFallbackEndpoint, true);
  assert.deepEqual(calls.map(c => c.body.model), ['muse-ember-1.1', 'rescue']);
  assert.equal(calls[1].url, 'https://backup.test/v1/responses');
  assert.equal(calls[1].headers.Authorization, 'Bearer ' + backup.apiModelFallbackKey);
  assert.ok(!JSON.stringify(calls[1]).includes(main.apiModelKey));
  assert.doesNotMatch(JSON.stringify(out.fallback), /PRIVATE-BODY|fixture-|https:/);
});

const channels = {
  searchEndpoint: 'https://libre.test/search', defaultParams: { format: 'json' },
  searchShChatEndpoint: 'https://search2api.test/chat', perplexityApiUrl: 'https://perplexity.test',
  tavilyApiKey: 'fixture-tavily', tavilyProvider: 'rest', tavilyApiUrl: 'https://tavily.test',
  exaApiKey: 'fixture-exa', exaApiUrl: 'https://exa.test', serperApiKey: 'fixture-serper', serperApiUrl: 'https://serper.test'
};
const research = (config = {}, options = {}) => executeSmartResearch({
  input: query, config: { ...channels, ...main, ...config }, healthStore: createProviderHealthStore(),
  timeoutMs: 2500, ...options
});
const down = () => new Response('PRIVATE-ERROR', { status: 503 });
const modelCalls = calls => calls.filter(c => c.url.startsWith(main.apiModelUrl));
const successIds = out => out.attempts.filter(a => a.status === 'up').map(a => a.provider);

test('default search starts alongside the index; URLs enter RRF and cross-check, advisory enters tool-free Chat', async () => {
  const shared = link('shared');
  const observations = [];
  const monitor = { record: (id, event) => observations.push({ id, ...event }) };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = mock(async ({ url }) => {
    if (url.startsWith('https://serper.test')) {
      await gate; // Fail if the router waits on the index before launching API Model.
      return Response.json({ organic: [{ title: shared.title, link: shared.url, snippet: 'indexed release notes 42' }] });
    }
    if (url.endsWith('/responses')) {
      release();
      return json(message(note, [citation('shared')]), { type: 'web_search_call', results: [link('native')] });
    }
    if (url.startsWith(main.apiModelUrl)) return chat();
    return down();
  });
  const out = await research({}, { monitor });
  const requests = modelCalls(calls);
  assert.deepEqual(requests.map(c => c.url), ['https://model.test/v1/responses', 'https://model.test/v1/chat/completions']);
  const [first, second] = requests.map(c => c.body);
  assert.equal(first.instructions, clients.DEFAULT_API_MODEL_WEB_SEARCH_PROMPT);
  assert.deepEqual(first.tools, hasWeb);
  assert.deepEqual(first.reasoning, { effort: 'low', summary: 'auto' });
  assert.equal(second.tools, undefined);
  assert.ok(second.messages[1].content.includes(note) && second.messages[1].content.includes(shared.url));
  assert.equal(out.answer, 'summary 42');
  assert.deepEqual(successIds(out).sort(), ['apimodel', 'apimodel_search', 'serper']);
  assert.equal(observations.filter(row => row.id === 'apimodel').length, 2);
  assert.equal(observations.some(row => row.id === 'apimodel_search'), false);
  const { items, evidenceBlocks, advisoryAnswers, crossCheck } = out.pipeline;
  for (const blocks of [evidenceBlocks, advisoryAnswers]) {
    assert.ok(blocks.some(row => row.provider === 'apimodel_search' && row.quality === 'ok' && row.content.includes(note)));
  }
  const matches = items.filter(item => item.url === shared.url);
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].matchedProviders.toSorted(), ['apimodel_search', 'serper']);
  assert.ok(Math.abs(matches[0].rrfScore - 2 / 61) < 1e-10);
  assert.equal(crossCheck.corroboratedItems, 1);
  assert.equal(crossCheck.confidence, 'medium');
  assert.ok(items.some(item => item.url === link('native').url && item.matchedProviders.includes('apimodel_search')));
  assert.ok(!items.some(item => !item.url && item.provider === 'apimodel_search'));
});

test('summarize:false still returns native advisory and Markdown sources after all six peers fail', async () => {
  const calls = mock(({ url }) => url.endsWith('/responses') ? json(message(note + ' [参考](https://ref.test/manual)')) : down());
  const out = await research({}, { summarize: false });
  assert.equal(out.ok, true);
  assert.deepEqual(successIds(out), ['apimodel_search']);
  assert.equal(out.attempts.filter(a => a.status === 'down').length, 6);
  assert.equal(modelCalls(calls).length, 1);
  assert.ok(out.evidence.some(block => block.includes(note)));
  assert.ok(out.sources.some(s => s.url === link('manual').url && s.provider === 'apimodel_search'));
  const md = formatSmartResearchResult(out);
  assert.match(md, /## AI 问答摘要.*API Model 联网搜索/);
  assert.ok(md.includes(note) && md.includes(link('manual').url));
  assert.doesNotMatch(md, /Grok|PRIVATE-ERROR/i);
});

test('synthesis rescues empty evidence; both searches twice; off and search never synthesize with no evidence', async () => {
  for (const mode of ['synthesis', 'both', 'off', 'search']) {
    const calls = mock(({ url, body }) => {
      if (!url.startsWith(main.apiModelUrl) || mode === 'search') return down();
      const first = body.instructions === clients.DEFAULT_API_MODEL_WEB_SEARCH_PROMPT;
      return json(message(first ? note : 'synthesis 42', [citation(first ? 'first' : 'last')]));
    });
    const out = await research({ apiModelWebSearch: mode });
    const expected = { synthesis: ['apimodel'], both: ['apimodel_search', 'apimodel'], off: [], search: [] }[mode];
    assert.deepEqual(successIds(out), expected);
    assert.equal(out.ok, Boolean(expected.length));
    const callsHere = modelCalls(calls);
    assert.equal(callsHere.length, mode === 'search' ? 1 : expected.length);
    if (!expected.length) continue;
    for (const { url, body } of callsHere) {
      assert.ok(url.endsWith('/responses'));
      assert.deepEqual(body.tools, hasWeb);
    }
    const last = callsHere.at(-1).body;
    assert.match(last.instructions, /web_search/);
    assert.notEqual(last.instructions, clients.DEFAULT_API_MODEL_WEB_SEARCH_PROMPT);
    if (mode === 'both') assert.ok(last.input.includes(note));
    assert.equal(out.answer, 'synthesis 42');
    assert.ok(out.sources.some(s => s.url === link('last').url));
  }
});

test('off allows only an evidence-based Chat; cooldown blocks search and auth walls cannot become evidence', async () => {
  const calls = mock(({ url }) => {
    if (url.startsWith('https://serper.test')) return Response.json({ organic: [{ title: 'Release', link: link('v42').url }] });
    if (url.endsWith('/responses')) return json(message('Please sign in'));
    return url.startsWith(main.apiModelUrl) ? chat() : down();
  });
  const out = await research({ apiModelWebSearch: 'off' });
  assert.equal(out.answer, 'summary 42');
  const healthStore = createProviderHealthStore();
  const blocked = await research({}, { healthStore, summarize: false });
  assert.equal(blocked.pipeline.advisoryAnswers.length, 0);
  assert.ok(blocked.attempts.some(a => a.provider === 'apimodel_search' && a.status === 'down'));
  const fp = computeProviderFingerprint('grok', main);
  assert.equal(healthStore.getCooldown('apimodel', fp).inCooldown, true);
  const cooled = await research({}, { healthStore, summarize: false });
  assert.ok(cooled.attempts.some(a => a.provider === 'apimodel_search' && a.skippedReason === 'cooldown'));
  assert.deepEqual(modelCalls(calls).map(c => c.url), ['https://model.test/v1/chat/completions', 'https://model.test/v1/responses']);
  healthStore.clearCooldown('grok');
  assert.equal(healthStore.getCooldown('apimodel_search', fp).inCooldown, false);
});

const legacy = {
  grokApiUrl: main.apiModelUrl, grokApiKey: main.apiModelKey, grokModel: 'old',
  grokFallbackApiUrl: backup.apiModelFallbackUrl, grokFallbackModel: 'rescue', grokFallbackApiKey: backup.apiModelFallbackKey,
  grokTtfbTimeoutMs: 9000, grokTotalTimeoutMs: 90000, grokIdleTimeoutMs: 8000, grokReasoningEffort: 'medium', grokSystemPrompt: 'custom'
};

test('old config, export and error aliases remain readable; only canonical config is published', () => {
  assert.equal(clients.DEFAULT_API_MODEL, chain);
  assert.equal(DEFAULT_CONFIG.apiModel, chain);
  assert.equal(DEFAULT_CONFIG.apiModelWebSearch, 'search');
  assert.equal(clients.normalizeApiModelWebSearch('bad'), 'search');
  assert.equal(clients.executeGrokWebSearch, clients.executeApiModelWebSearch);
  assert.equal(clients.grokCandidateBudgetMs, clients.apiModelCandidateBudgetMs);
  for (const suffix of ['REASONING_EFFORT', 'SYSTEM_PROMPT', 'TTFB_TIMEOUT_MS', 'IDLE_TIMEOUT_MS', 'TOTAL_TIMEOUT_MS']) {
    assert.equal(clients['DEFAULT_GROK_' + suffix], clients['DEFAULT_API_MODEL_' + suffix]);
  }
  for (const suffix of ['TTFB_TIMEOUT', 'STREAM_IDLE_TIMEOUT', 'TOTAL_TIMEOUT', 'TRUNCATED', 'EMPTY_RESPONSE', 'REASONING_ONLY']) {
    assert.equal(classifyProviderError(clients.makeGrokError('GROK_' + suffix)).errorType,
      classifyProviderError(clients.makeApiModelError('API_MODEL_' + suffix)).errorType);
  }
  const resolved = clients.resolveFusionConfig({ ...legacy, apiModel: '  ' });
  const expected = {
    ...main, ...backup, apiModel: 'old', apiModelTtfbTimeoutMs: 9000, apiModelTotalTimeoutMs: 90000,
    apiModelIdleTimeoutMs: 8000, apiModelReasoningEffort: 'medium', apiModelSystemPrompt: 'custom'
  };
  for (const [k, v] of Object.entries(expected)) assert.equal(resolved[k], v);
  const config = clients.getFusionPublicConfig({ ...legacy, ...main });
  assert.equal(config.apiModel, main.apiModel);
  assert.ok(config.hasApiModelKey && config.hasApiModelFallback && config.hasApiModelFallbackKey);
  assert.doesNotMatch(JSON.stringify(config), /fixture-main|fixture-secondary/);
  for (const cfg of [DEFAULT_CONFIG, resolved, config]) assert.ok(!Object.keys(cfg).some(k => /grok/i.test(k)));
});

test('monitor restores historical IDs into a single canonical profile, without expanding safeDetails', () => {
  const monitor = createMonitoringState();
  const point = { ts: new Date().toISOString(), status: 'down', source: 'runtime', action: 'call' };
  monitor.importHistory({ grok: [point] });
  assert.equal(monitor.get('apimodel').status, 'down');
  monitor.record('apimodel_search', { ok: true, source: 'runtime', action: 'search' });
  for (const id of ['apimodel_search', 'grok', 'apimodel']) {
    assert.equal(monitor.get(id).status, 'up');
    assert.equal(monitor.getLatestCheck(id).action, 'search');
    assert.equal(getProviderProfile(id).id, 'apimodel');
    assert.equal(monitor.getHistory(id).length, 2);
  }
  assert.equal(MONITOR_PROVIDER_IDS.length, 8);
  assert.deepEqual(Object.keys(monitor.exportHistory()).filter(id => /grok|apimodel/.test(id)), ['apimodel']);
  const row = logEvent('info', 'monitoring', 'safe', { provider: 'apimodel', action: 'apimodel', ...backup, body: 'private' });
  assert.deepEqual(row.details, { provider: 'apimodel', action: 'apimodel' });
});

test('server startup uses nonblank env, alias, legacy runtime and default in order', async () => {
  // Intercept boot before any filesystem, Supabase, logger or listener side effects.
  const code = (await readFile(new URL('../src/server.js', import.meta.url), 'utf8')).replace(/^import [^;]+;/gm, '');
  const boot = async (env, runtime = legacy) => {
    let captured;
    await runInNewContext('(async () => {' + code + '\n})()', {
      ...clients, process: { env }, getRuntimeConfigPath: () => '', loadRuntimeConfig: async () => runtime,
      configureLogger() {}, supabaseEnabled: () => false,
      createApp: config => { captured = config; return { app: { listen() {} } }; }
    });
    return captured;
  };
  const env = { GROK_MODEL: 'legacy-env', APIMODEL: 'alias', API_MODEL: 'first', API_MODEL_KEY: 'first-key',
    GROK_API_KEY: 'old-key', API_MODEL_WEB_SEARCH: 'both', API_MODEL_TTFB_TIMEOUT_MS: ' ', GROK_TTFB_TIMEOUT_MS: '5555' };
  const preferred = await boot(env);
  assert.equal(preferred.apiModel, 'first');
  assert.equal(preferred.apiModelKey, 'first-key');
  assert.equal(preferred.apiModelWebSearch, 'both');
  assert.equal(preferred.apiModelTtfbTimeoutMs, 5555);
  assert.equal((await boot({ ...env, API_MODEL: '' })).apiModel, 'alias');
  assert.equal((await boot({ ...env, API_MODEL: ' ', APIMODEL: '' })).apiModel, 'legacy-env');
  assert.equal((await boot({}, { ...legacy, apiModel: 'current' })).apiModel, 'current');
  assert.equal((await boot({})).apiModel, 'old');
  assert.equal((await boot({}, {})).apiModel, chain);
});

async function fixture(t, cfg = legacy) {
  const { app, monitoring } = createApp({
    ...cfg, mcpAuthToken: 'fixture-mcp', adminAuthEnabled: false, saveRuntimeConfig: async () => {},
    hfEndpoint: 'https://hf.test', hfSpaceId: 'fixture/search'
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = (path, body, headers = {}, method = body ? 'POST' : 'GET') => localFetch(origin + path, {
    method, redirect: 'error', headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body)
  });
  return { request, monitoring };
}

test('createApp normalizes before defaults; both test aliases and all model-list routes use the canonical service', async t => {
  const { request, monitoring } = await fixture(t);
  const calls = mock(({ url }) => url.endsWith('/models') ? Response.json({ data: [{ id: 'sample' }] })
    : url.endsWith('/responses') ? json(message(note)) : chat());
  const config = await (await request('/api/admin/config')).json();
  assert.equal(config.fusion.apiModel, 'old');
  assert.equal(config.fusion.apiModelWebSearch, 'search');
  for (const [id, webSearch] of [['apimodel', true], ['grok', false]]) {
    const fp = computeProviderFingerprint('apimodel', legacy);
    defaultProviderHealth.recordFailure('grok', fp, new Error('HTTP 401'));
    const res = await (await request('/api/admin/test/' + id, { query, webSearch })).json();
    assert.equal(res.ok, true);
    assert.equal(res.webSearchUsed, webSearch);
    assert.equal(monitoring.get('apimodel').status, 'up');
    assert.equal(defaultProviderHealth.getCooldown('apimodel', fp).inCooldown, false);
  }
  assert.equal(monitoring.getHistory('apimodel').length, 2);
  for (const id of ['fusion', 'apimodel', 'grok']) {
    assert.deepEqual((await (await request('/api/admin/' + id + '/models')).json()).models, ['sample']);
  }
  assert.deepEqual(calls.map(c => new URL(c.url).pathname), ['/v1/responses', '/v1/chat/completions', '/v1/models', '/v1/models', '/v1/models']);
  const changed = await request('/api/admin/config', { grokModel: 'old-edit', grokTtfbTimeoutMs: 7000 }, {}, 'PUT');
  assert.equal((await changed.json()).fusion.apiModel, 'old-edit');
});

test('fallback keys in both env namespaces and runtime are write-only, even in owner views', async t => {
  process.env.GROK_FALLBACK_API_KEY = 'old-write-only';
  process.env.API_MODEL_FALLBACK_KEY = 'new-write-only';
  const { request } = await fixture(t, { ...legacy, ...main });
  const forbidden = /(?:old|new)-write-only|fixture-secondary|API_MODEL_FALLBACK_KEY|GROK_FALLBACK_API_KEY|apiModelFallbackKey|grokFallbackApiKey/;
  assert.doesNotMatch(JSON.stringify(buildKeyReveal(legacy)), forbidden);
  for (const path of ['env-page', 'env-reveal', 'keys/reveal']) {
    const response = await request('/api/admin/' + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await response.text(), forbidden);
  }
  const config = await (await request('/api/admin/config')).json();
  assert.equal(config.fusion.apiModel, main.apiModel);
  assert.equal(config.envOverrides.apiModelFallbackKey, true);
});

test('MCP checks each request, warns for each env alias and writes API_MODEL only as a Variable', async t => {
  process.env.HF_WRITE_TOKEN = 'fixture-write';
  const { request } = await fixture(t);
  const calls = mock(({ method }) => Response.json(method === 'GET' ? [] : {}));
  const headers = { Authorization: 'Bearer fixture-mcp', Accept: 'application/json, text/event-stream' };
  let id = 0;
  const rpc = (method, params, auth = headers) => request('/mcp', {
    jsonrpc: '2.0', method, params, ...(method.startsWith('notifications/') ? {} : { id: ++id })
  }, auth);
  const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  headers['mcp-session-id'] = init.headers.get('mcp-session-id');
  await init.text();
  assert.ok(headers['mcp-session-id']);
  assert.ok((await rpc('notifications/initialized', {})).ok);
  const params = syncHf => ({ name: 'fusion_switch_model', arguments: { model: 'local', syncHf } });
  const change = async syncHf => {
    const raw = await (await rpc('tools/call', params(syncHf))).text();
    const data = raw.split(/\r?\n/).find(line => line.startsWith('data:'));
    return JSON.parse(JSON.parse(data ? data.slice(5) : raw).result.content[0].text);
  };
  assert.equal((await rpc('tools/call', params(true), { ...headers, Authorization: '' })).status, 401);
  for (const key of ['API_MODEL', 'APIMODEL', 'GROK_MODEL']) {
    process.env[key] = 'override';
    assert.ok((await change(false)).warning.includes(key));
    delete process.env[key];
  }
  assert.equal(calls.length, 0);
  assert.equal((await change(true)).hf_sync.ok, true);
  assert.deepEqual(calls.filter(c => c.method !== 'GET').map(c => [c.url, c.method, c.body.key, c.body.value]),
    [['https://hf.test/api/spaces/fixture/search/variables', 'POST', 'API_MODEL', 'local']]);
});
