import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { callTavilyMcpTool, resetTavilyMcpCache } from '../src/tavilyMcpClient.js';
import { executeTavilyExtractOnly, executeTavilySearchOnly } from '../src/fusionClients.js';
import { computeProviderFingerprint, createProviderHealthStore } from '../src/providerHealth.js';
import { executeSmartFetch, executeSmartResearch, formatSmartFetchResult, formatSmartResearchResult } from '../src/smartRouter.js';

const mcp = { tavilyMcpUrl: 'https://mcp.test/rpc', tavilyMcpToken: 'fixture' };
const url = 'https://page.test/doc';
const ok = { structuredContent: { results: ['one'] } };

test.afterEach(resetTavilyMcpCache);

function fixture(run = () => ok, overrides = {}) {
  const calls = { connected: 0, listed: 0, tools: [], closed: 0, timeouts: [] };
  const options = {
    createTransport: () => ({}),
    createClient: () => ({
      async connect(_, { timeout }) {
        calls.timeouts.push(timeout);
        calls.connected++;
      },
      async listTools(_, { timeout }) {
        calls.timeouts.push(timeout);
        calls.listed++;
        return { tools: [
          { name: 'tavily_search' },
          { name: 'extract', inputSchema: { properties: { urls: {} } } },
          { name: 'site_map' }
        ] };
      },
      async callTool(request, _, { timeout, signal }) {
        calls.tools.push(request);
        calls.timeouts.push(timeout);
        return run(calls.tools.length, signal);
      },
      async close() { calls.closed++; }
    }),
    retryDelaysMs: [0, 0],
    ...overrides
  };
  const invoke = ({ config = mcp, signal, timeout = 5000, intent = 'search' } = {}) =>
    callTavilyMcpTool(config, intent, { query: 'fixture', url, maxDepth: 2 }, timeout, signal, options);
  return { calls, invoke };
}

test('two calls share one connect + listTools; cached schemas and payload extraction still work', async () => {
  const { calls, invoke } = fixture(n => n === 1 ? ok : { content: [{ type: 'text', text: '{"text":"doc"}' }] });
  assert.deepEqual(await invoke(), { toolName: 'tavily_search', payload: ok.structuredContent });
  assert.deepEqual(await invoke({ intent: 'extract' }), { toolName: 'extract', payload: { text: 'doc' } });
  assert.deepEqual(calls.tools[1].arguments, { urls: [url] });
  assert.deepEqual([calls.connected, calls.listed, calls.tools.length], [1, 1, 2]);
});

test('fusionClients through real SDK and offline HTTP mock: four POSTs first, one POST next', async t => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    assert.equal(String(endpoint), mcp.tavilyMcpUrl);
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(init.body);
    posts.push(method);
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = {
      initialize: { protocolVersion: params?.protocolVersion, capabilities: {}, serverInfo: { name: 'fixture', version: '1' } },
      'tools/list': { tools: ['search', 'extract'].map(name => ({ name, inputSchema: { type: 'object' } })) },
      'tools/call': { content: [{ type: 'text', text: JSON.stringify({ results: [{ url, raw_content: 'doc' }] }) }] }
    }[method];
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const search = await executeTavilySearchOnly({ config: mcp, query: 'example' });
  assert.equal(search.results[0].url, url);
  const extract = await executeTavilyExtractOnly({ config: mcp, url });
  assert.equal(extract.content, 'doc');
  assert.deepEqual(posts, ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'tools/call']);
});

test('HTTP 522 evicts the bad session, reconnects and succeeds on the first retry', async () => {
  const { calls, invoke } = fixture(n => {
    if (n === 1) throw new Error('Error POSTing to endpoint (HTTP 522)');
    return ok;
  });
  assert.deepEqual((await invoke()).payload, ok.structuredContent);
  assert.deepEqual([calls.connected, calls.listed, calls.closed], [2, 2, 1]);
});

test('network retries and MCP setup stages share one shrinking budget', async () => {
  let now = 1000;
  const { calls, invoke } = fixture(n => {
    if (n === 1) throw Object.assign(new Error('disconnected'), { code: 'ECONNRESET' });
    if (n === 2) throw new Error('socket hang up');
    return ok;
  }, { now: () => now += 10 });
  await invoke();
  assert.equal(calls.connected, 3);
  assert.equal(calls.timeouts.length, 9);
  assert.ok(calls.timeouts.every((ms, i, list) => ms > 0 && ms < (list[i - 1] ?? 5000)));
});

test('401 and other hard HTTP errors are never retried or cached; tool errors are not network errors', async () => {
  const statuses = [401, 400, 403, 422, 429];
  const { calls, invoke } = fixture(n => {
    if (n <= statuses.length) throw new Error('HTTP ' + statuses[n - 1] + ': fetch failed');
    return { isError: true, content: [{ type: 'text', text: 'fetch failed' }] };
  });
  for (const status of statuses) await assert.rejects(invoke(), new RegExp('HTTP ' + status));
  assert.deepEqual([calls.connected, calls.closed], [5, 5]);
  await assert.rejects(invoke(), /fetch failed/);
  assert.equal(calls.tools.length, 6);
});

test('404/410 only retry on reused sessions and a fresh 404 is terminal', async () => {
  const { calls, invoke } = fixture(n => {
    if (n === 2 || n === 5) throw new Error('HTTP 404');
    if (n === 4) throw new Error('HTTP 410');
    return ok;
  });
  await invoke();
  await invoke();
  await assert.rejects(invoke(), /HTTP 404/);
  assert.deepEqual([calls.connected, calls.tools.length, calls.closed], [3, 5, 3]);
});

test('tool 5xx retries at most twice, even if longer backoffs are supplied', async () => {
  const { calls, invoke } = fixture(() => ({
    isError: true, content: [{ type: 'text', text: 'HTTP 503' }]
  }), { retryDelaysMs: [0, 0, 0] });
  await assert.rejects(invoke(), /HTTP 503/);
  assert.equal(calls.connected, 3);
});

test('the total budget covers setup, calls, and retry delay, including a stalled transport', async () => {
  let now = 1000;
  const { calls, invoke } = fixture(() => {
    now += 3400;
    throw new Error('fetch failed');
  }, { now: () => now, retryDelaysMs: [250] });
  await assert.rejects(invoke(), /fetch failed/);
  assert.equal(calls.connected, 1);
  resetTavilyMcpCache();
  const stalled = fixture(() => new Promise(() => {}));
  await assert.rejects(stalled.invoke({ timeout: 40 }), { name: 'TimeoutError' });
  assert.equal(stalled.calls.connected, 1);
});

test('concurrent cold calls share a handshake; cancelling one request does not cancel its peer', async () => {
  const caller = new AbortController();
  let requestSignal, releasePeer;
  const { calls, invoke } = fixture((n, signal) => {
    if (n === 1) {
      requestSignal = signal;
      return new Promise(() => {});
    }
    return new Promise(resolve => { releasePeer = resolve; });
  });
  const pending = invoke({ signal: caller.signal });
  const peer = invoke({ intent: 'map' });
  await nextTurn();
  caller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(requestSignal.aborted, true);
  assert.equal(calls.closed, 0);
  releasePeer(ok);
  assert.equal((await peer).toolName, 'site_map');
  assert.deepEqual([calls.connected, calls.listed, calls.tools.length], [1, 1, 2]);
});

test('abort interrupts backoff and prevents reconnect', { timeout: 1500 }, async () => {
  const caller = new AbortController();
  const { calls, invoke } = fixture(() => { throw new Error('HTTP 522'); }, { retryDelaysMs: [3000] });
  const pending = invoke({ signal: caller.signal });
  await nextTurn();
  assert.equal(calls.closed, 1);
  caller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls.connected, 1);
});

test('URL, token, TTL and explicit reset each invalidate the cached session', async () => {
  let time = 10;
  const { calls, invoke } = fixture(undefined, { now: () => time, cacheTtlMs: 500 });
  await invoke();
  time += 500;
  await invoke();
  const changed = { ...mcp, tavilyMcpUrl: 'https://another.test/mcp' };
  await invoke({ config: changed });
  const config = { ...changed, tavilyMcpToken: 'rotated' };
  await invoke({ config });
  resetTavilyMcpCache();
  await invoke({ config });
  assert.deepEqual([calls.connected, calls.listed, calls.closed], [5, 5, 4]);
});

const config = {
  tavilyApiUrl: 'https://tavily.test', tavilyApiKey: 'fixture',
  firecrawlApiUrl: 'https://fire.test', firecrawlApiKey: 'fixture'
};

test('smart_fetch skips cooled Tavily entirely, goes straight to Firecrawl, and resets Firecrawl health', async t => {
  const healthStore = createProviderHealthStore({ clock: () => 1000, hardCooldownMs: 4500 });
  for (const id of ['tavily', 'firecrawl']) {
    healthStore.recordFailure(id, computeProviderFingerprint(id, config), new Error(id === 'tavily' ? 'HTTP 401' : 'HTTP 522'));
  }
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { markdown: 'fire' } }));
  const result = await executeSmartFetch({ config, url, healthStore });
  assert.equal(result.provider, 'firecrawl');
  assert.deepEqual(result.attempts[0], {
    provider: 'tavily', status: 'paused', skippedReason: 'cooldown',
    message: '冷却中（剩余 5s）', responseTimeMs: 0, errorType: 'auth_error'
  });
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[0]), ['https://fire.test/scrape']);
  assert.equal(healthStore.snapshot(config).firecrawl, undefined);
});

test('smart_fetch records real failure reasons, but not disabled providers, HTML or caller cancellation', async t => {
  const healthStore = createProviderHealthStore({ softFailureThreshold: 1 });
  const events = [];
  const monitor = { record: (id, event) => events.push({ id, ...event }) };
  t.mock.method(globalThis, 'fetch', async endpoint => endpoint === url
    ? new Response('<p>html</p>') : new Response('body-marker', { status: 522 }));
  const result = await executeSmartFetch({ config, url, healthStore, monitor });
  assert.equal(result.provider, 'html-fetch');
  assert.equal(JSON.stringify(result.attempts).includes('body-marker'), false);
  assert.deepEqual(events.map(e => [e.id, e.error.status, e.errorType]), [
    ['tavily', 522, 'network_error'], ['firecrawl', 522, 'network_error']
  ]);
  assert.deepEqual(Object.keys(healthStore.snapshot(config)), ['tavily', 'firecrawl']);
  healthStore.clearCooldown();
  await executeSmartFetch({ config: {}, url, healthStore });
  const cancelled = await executeSmartFetch({ config, url, healthStore, signal: AbortSignal.abort() });
  assert.equal(cancelled.attempts[0].status, 'cancelled');
  assert.deepEqual(healthStore.snapshot(config), {});
});

test('URL and deep research share fetch health and surface API Model fallback in attempts, Markdown and monitor', async t => {
  const cfg = { ...config, searchEndpoint: 'https://libre.test/search', defaultParams: { format: 'json' },
    apiModelUrl: 'https://model.test', apiModelKey: 'fixture', apiModel: 'first,second', apiModelWebSearch: 'off' };
  const healthStore = createProviderHealthStore();
  healthStore.recordFailure('tavily', computeProviderFingerprint('tavily', cfg), new Error('HTTP 401'));
  const events = [];
  const monitor = { record: (id, event) => events.push({ id, ...event }) };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    calls.push(String(endpoint));
    switch (new URL(endpoint).hostname) {
      case 'fire.test': return Response.json({ data: { markdown: 'example document' } });
      case 'libre.test': return Response.json({ results: [{ url, title: 'example', content: 'example document' }] });
      case 'model.test': return JSON.parse(init.body).model === 'first'
        ? new Response('private-upstream-marker', { status: 503 })
        : Response.json({ choices: [{ message: { content: 'summary' }, finish_reason: 'stop' }] });
      default: throw new Error('unconfigured mock');
    }
  });
  for (const input of [url, 'example document']) {
    const result = await executeSmartResearch({ config: cfg, input, deep: true, summarize: true, healthStore, monitor });
    const apiModel = result.attempts.find(a => a.provider === 'apimodel');
    assert.equal(apiModel.model, 'second');
    assert.equal(apiModel.fallback.used, true);
    assert.equal(apiModel.fallback.attempts[0].httpStatus, 503);
    assert.doesNotMatch(JSON.stringify(apiModel), /private-upstream-marker|https:|fixture/);
    assert.match((input === url ? formatSmartFetchResult : formatSmartResearchResult)(result), /已降级至 second/);
    if (input !== url) assert.equal(result.fetched[0].provider, 'firecrawl');
  }
  assert.equal(calls.some(endpoint => endpoint.includes('tavily.test')), false);
  assert.equal(events.filter(e => e.id === 'apimodel' && e.fallbackUsed && /已降级至 second/.test(e.message)).length, 2);
});
