import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { createApp, DEFAULT_CONFIG } from '../src/app.js';
import { configureLogger, getRecentMemoryLogs, readLogEntries } from '../src/logger.js';
import { buildMonitoringSnapshot, createMonitoringState } from '../src/monitoring.js';
import { computeProviderFingerprint, defaultProviderHealth } from '../src/providerHealth.js';

const localFetch = globalThis.fetch;
const originalEnv = process.env;
const logDir = await mkdtemp(join(tmpdir(), 'fusion-monitor-'));
configureLogger({ logDir });
const config = {
  ...DEFAULT_CONFIG,
  adminAuthEnabled: true, adminToken: 'fixture-admin', sessionSecret: 'fixture-session',
  mcpAuthToken: 'fixture-mcp', apiModel: 'original',
  tavilyApiUrl: 'https://tavily.test', tavilyApiKey: 'fixture-tavily',
  hfEndpoint: 'https://hf.test', hfSpaceId: 'fixture/search'
};
const backupKey = 'fixture-opaque-backup-credential';

beforeEach(() => {
  // In particular, the env viewer tests must never read the host environment.
  process.env = {
    NO_PROXY: '127.0.0.1,localhost', FUSIONSEARCH_AUTO_PROBE_ENABLED: 'false',
    HF_WRITE_TOKEN: 'fixture-write', GROK_MODEL: 'original'
  };
  globalThis.fetch = async () => { throw new Error('unmocked outbound fetch'); };
  defaultProviderHealth.clearCooldown();
});

after(async () => {
  globalThis.fetch = localFetch;
  process.env = originalEnv;
  defaultProviderHealth.clearCooldown();
  await readLogEntries(); // Drain pending writes before removing the isolated log directory.
  await rm(logDir, { recursive: true, force: true });
});

const latestLog = (scope = 'monitoring') => getRecentMemoryLogs(1, { scope })[0];
const tavily = (state) => buildMonitoringSnapshot(config, state).services.find(({ id }) => id === 'tavily');

test('failed and successful initialize probes cannot clear a failed call, even after export/import', () => {
  const state = createMonitoringState();
  state.record('tavily', { source: 'runtime', action: 'call', status: 'down' });
  for (const status of ['down', 'up']) {
    state.record('tavily', { source: 'probe', action: 'initialize', status });
    assert.equal(state.get('tavily').action, 'call');
    assert.equal(state.getLatestCheck('tavily').status, status);
  }
  const restored = createMonitoringState();
  restored.importHistory(state.exportHistory());
  for (const monitor of [state, restored]) {
    const row = tavily(monitor);
    assert.equal(row.status, 'down');
    assert.equal(row.latestCheck.status, 'up');
    assert.equal(row.uptime24h, 0);
    assert.equal(row.probe24h, 50);
    assert.equal(row.history.length, 3);
    monitor.record('tavily', { source: 'runtime', ok: true });
    assert.equal(tavily(monitor).status, 'up');
  }
});

test('weak observations cannot evict an unresolved search failure; a real scrape or expiry releases it', () => {
  const state = createMonitoringState();
  state.record('tavily', { source: 'probe', action: 'search', ok: false });
  state.record('tavily', { source: 'config-check', action: 'configuration', ok: false });
  for (let i = 0; i < 52; i++) {
    state.record('tavily', { source: 'probe', action: 'initialize', ok: true, batchId: 'fixture-batch' });
  }
  const restored = createMonitoringState();
  restored.importHistory(state.exportHistory());
  assert.equal(tavily(restored).history.length, 48);
  assert.equal(tavily(restored).status, 'down');
  restored.record('tavily', { source: 'probe', action: 'scrape', ok: true });
  assert.equal(tavily(restored).status, 'up');
  const expired = new Date(Date.now() - 25 * 3600_000).toISOString();
  state.record('tavily', { source: 'runtime', status: 'down', checkedAt: expired });
  assert.equal(tavily(state).status, 'warning');
  state.record('tavily', { source: 'probe', action: 'initialize', ok: true });
  assert.equal(tavily(state).status, 'up');
});

test('runtime errors expose only classified causes, validated HTTP status and safe messages', () => {
  const state = createMonitoringState();
  const raw = 'Error POSTing to endpoint (HTTP 522) private-upstream-body Bearer fixture-private';
  const event = state.record('tavily', { ok: false, source: 'smart_fetch', error: new Error(raw), reason: 'raw-text' });
  const log = latestLog();
  assert.equal(log.details.httpStatus, 522);
  assert.equal(log.details.reason, 'network_error');
  assert.match(log.message, /^渠道调用未通过（.*HTTP 522/);
  assert.equal(event.reason, null);
  assert.doesNotMatch(JSON.stringify([event, log]), /private-upstream-body|fixture-private|raw-text/);
  for (const [fields, expected] of [
    [{ httpStatus: 429, error: new Error('HTTP 503') }, 429],
    [{ error: { statusCode: 401 } }, 401],
    [{ httpStatus: 999, message: '响应 502 private-upstream-body' }, 502],
    [{ httpStatus: 400.5, error: { status: 99 }, message: 'HTTP 600' }, null]
  ]) {
    const normalized = state.record('tavily', { ok: false, ...fields });
    assert.equal(normalized.httpStatus, expected);
    assert.equal(latestLog().details.httpStatus, expected ?? undefined);
    assert.doesNotMatch(latestLog().message, /private-upstream-body/);
  }
  for (const errorType of ['config_error', 'parameter_error', 'parse_error', 'quality_error', 'runtime_error']) {
    state.record('apimodel', { ok: false, errorType, message: 'private-upstream-body' });
    assert.equal(latestLog().details.reason, errorType);
    assert.doesNotMatch(latestLog().message, /private-upstream-body/);
  }
  state.record('apimodel', { ok: true, fallbackUsed: true });
  assert.equal(latestLog().details.reason, 'fallback_used');
});

// Only this loopback client bypasses the outbound fetch stub. No redirects.
async function fixture(t, overrides = {}) {
  const saved = [];
  const settings = { ...config, ...overrides, saveRuntimeConfig: async (value) => saved.push(value) };
  const { app, monitoring } = createApp(settings);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const request = (path, method = 'GET', body, headers = {}) => localFetch(origin + path, {
    method, redirect: 'error', headers: { 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body)
  });
  const login = await request('/api/admin/login', 'POST', { token: config.adminToken });
  assert.equal(login.status, 200);
  await login.text();
  const Cookie = login.headers.get('set-cookie').split(';')[0];
  const admin = (path, method, body) => request('/api/admin' + path, method, body, { Cookie });
  return { admin, request, saved, monitoring };
}

function cool(id) {
  const fp = computeProviderFingerprint(id, config);
  defaultProviderHealth.recordFailure(id, fp, new Error('HTTP 401'));
  const active = () => defaultProviderHealth.getCooldown(id, fp).inCooldown;
  assert.equal(active(), true);
  return active;
}

test('admin map returns sitemap results without declaring Tavily healthy or clearing its cooldown', async (t) => {
  const { admin, monitoring } = await fixture(t);
  const cooling = cool('tavily');
  const urls = [];
  const url = 'https://docs.test/guide';
  let recovered = false;
  globalThis.fetch = async (address) => {
    urls.push(String(address));
    if (String(address) === 'https://docs.test/sitemap.xml') return new Response(`<urlset><url><loc>${url}</loc></url></urlset>`);
    return recovered ? Response.json({ results: [url] }) : new Response('private-provider-body', { status: 522 });
  };
  const run = async () => (await admin('/test/fusion-map', 'POST', { url })).json();
  const result = await run();
  assert.equal(result.ok, true);
  assert.equal(result.source, 'fallback');
  assert.deepEqual(result.results, [url]);
  assert.deepEqual(urls, ['https://tavily.test/map', 'https://docs.test/sitemap.xml']);
  assert.equal(monitoring.get('tavily').status, 'down');
  assert.equal(latestLog().details.httpStatus, 522);
  assert.equal(latestLog('admin-test').details.status, 'failed');
  assert.equal(cooling(), true);
  recovered = true;
  assert.equal((await run()).source, 'tavily');
  assert.equal(monitoring.get('tavily').status, 'up');
  assert.equal(cooling(), false);
});

function mockHf({ variables = [], reject = false } = {}) {
  const writes = [];
  globalThis.fetch = async (url, init) => {
    assert.match(url, /^https:\/\/hf\.test\/api\/spaces\/fixture\/search\/(variables|secrets)$/);
    assert.equal(init.headers.Authorization, 'Bearer fixture-write');
    const section = url.split('/').at(-1);
    if (init.method === 'GET') return Response.json(section === 'variables' ? variables : []);
    writes.push({ section, method: init.method, ...JSON.parse(init.body) });
    return reject ? new Response(backupKey, { status: 503 }) : Response.json({});
  };
  return writes;
}

test('admin config validates, persists and clears fallback settings, syncing only non-secret variables', async (t) => {
  const { admin, request, saved } = await fixture(t);
  const writes = mockHf();
  const put = (body) => admin('/config', 'PUT', body);
  assert.equal((await request('/api/admin/config', 'PUT', { apiModelFallbackKey: backupKey })).status, 401);
  assert.equal((await (await admin('/config')).json()).fusion.apiModelTtfbTimeoutMs, 60_000);
  for (const apiModelTtfbTimeoutMs of [1999, 600001, 2000.5]) assert.equal((await put({ apiModelTtfbTimeoutMs })).status, 400);
  for (const apiModelFallbackUrl of ['https://u:p@test.invalid', 'https://host.test/?token=x', 'file:///not-http']) {
    assert.equal((await put({ apiModelFallbackUrl })).status, 400);
  }
  assert.equal(saved.length, 0);
  const values = {
    apiModelUrl: 'https://api.test/v1', apiModelWebSearch: 'both', apiModelTtfbTimeoutMs: 82000,
    apiModelFallbackUrl: 'https://backup.test/v1', apiModelFallbackModel: 'alt1,alt2'
  };
  const updated = await put({ ...values, apiModelFallbackKey: backupKey, syncApiModelHfSecrets: true });
  assert.equal(updated.status, 200);
  for (const response of [updated, await admin('/config')]) {
    const data = await response.json();
    for (const [key, value] of Object.entries(values)) assert.equal(data.fusion[key], value);
    assert.equal(data.fusion.hasApiModelFallbackKey, true);
    assert.equal(data.fusion.hasApiModelFallback, true);
    assert.equal(Object.hasOwn(data.fusion, 'apiModelFallbackKey'), false);
    assert.ok(!JSON.stringify(data).includes(backupKey));
  }
  assert.equal(saved[0].apiModelFallbackKey, backupKey);
  assert.equal(saved[0].apiModelTtfbTimeoutMs, values.apiModelTtfbTimeoutMs);
  assert.deepEqual(writes.map(({ key }) => key).sort(), [
    'API_MODEL', 'API_MODEL_FALLBACK_MODEL', 'API_MODEL_FALLBACK_URL', 'API_MODEL_URL', 'API_MODEL_WEB_SEARCH'
  ]);
  assert.equal(writes.find(({ key }) => key === 'API_MODEL_WEB_SEARCH').value, 'both');
  assert.ok(writes.every(({ section, method }) => section === 'variables' && method === 'POST'));
  assert.ok(!JSON.stringify(writes).includes(backupKey));
  const cleared = await (await put({ clearApiModelFallbackKey: true })).json();
  assert.equal(cleared.fusion.hasApiModelFallback, false);
  assert.equal(cleared.fusion.hasApiModelFallbackKey, false);
  assert.equal(saved.at(-1).apiModelFallbackKey, '');
});

test('fallback key is write-only, never posted as a variable or echoed on sync failure', async (t) => {
  process.env.GROK_FALLBACK_API_KEY = backupKey;
  process.env.GROK_FALLBACK_API_URL = 'https://owner:private-url@old-backup.test/v1';
  process.env.API_MODEL_FALLBACK_KEY = backupKey;
  process.env.API_MODEL_FALLBACK_URL = 'https://owner:private-url@backup.test/v1';
  const { admin } = await fixture(t);
  const edit = async () => (await admin('/keys', 'PUT', { edits: [{ id: 'grokFallbackApiKey', value: backupKey }] })).json();
  const writes = mockHf();
  const result = await edit();
  assert.equal(result.hfSync.ok, true);
  assert.deepEqual(writes.map(({ section, key }) => [section, key]), [['secrets', 'API_MODEL_FALLBACK_KEY']]);
  const conflict = mockHf({ variables: [{ key: 'API_MODEL_FALLBACK_KEY' }] });
  assert.equal((await edit()).hfSync.ok, false);
  assert.equal(conflict.length, 0);
  mockHf({ reject: true });
  const rejected = await edit();
  assert.equal(rejected.hfSync.ok, false);
  assert.ok(!JSON.stringify([result, rejected, getRecentMemoryLogs()]).includes(backupKey));
  for (const path of ['/keys/status', '/keys/reveal', '/env-reveal', '/env-page']) {
    const response = await admin(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /fixture-opaque-backup-credential|private-url/);
  }
});

test('HF writes canonicalize old model names, keep credentials secret and fail closed on an unknown category', async t => {
  const { admin } = await fixture(t);
  const submit = async secrets => (await admin('/hf-secrets', 'PUT', { secrets })).json();
  const writes = mockHf();
  const out = await submit([
    { key: 'APIMODEL', value: 'sample' }, { key: 'GROK_API_URL', value: 'https://model.test/v1' },
    { key: 'GROK_FALLBACK_MODEL', value: 'rescue' }, { key: 'GROK_API_KEY', value: 'fixture-old-main' },
    { key: 'GROK_FALLBACK_API_KEY', value: backupKey }
  ]);
  assert.equal(out.ok, true);
  assert.deepEqual(writes.map(({ section, key }) => [section, key]), [
    ['variables', 'API_MODEL'], ['variables', 'API_MODEL_URL'], ['variables', 'API_MODEL_FALLBACK_MODEL'],
    ['secrets', 'API_MODEL_KEY'], ['secrets', 'API_MODEL_FALLBACK_KEY']
  ]);
  assert.doesNotMatch(JSON.stringify(out), /fixture-old-main|fixture-opaque-backup-credential/);
  for (const variables of [{ text: 'invalid listing' }, [{ key: 'API_MODEL_KEY' }]]) {
    const blocked = mockHf({ variables });
    const denied = await submit([{ key: 'API_MODEL_KEY', value: 'fixture-credential' }]);
    assert.equal(denied.ok, false);
    assert.deepEqual(blocked, []);
  }
});

async function mcpSession(request, authorized = true) {
  const headers = { Accept: 'application/json, text/event-stream' };
  if (authorized) headers.Authorization = 'Bearer ' + config.mcpAuthToken;
  let id = 0;
  const rpc = async (method, params, notification = false) => {
    const body = { jsonrpc: '2.0', method, params, ...(notification ? {} : { id: ++id }) };
    const response = await request('/mcp', 'POST', body, headers);
    assert.ok(response.ok, 'MCP request ' + method);
    if (method === 'initialize') headers['mcp-session-id'] = response.headers.get('mcp-session-id');
    const text = await response.text();
    if (notification) return;
    const data = text.split(/\r?\n/).find((line) => line.startsWith('data:'));
    const envelope = JSON.parse(data ? data.slice(5) : text);
    assert.ok(envelope.result && !envelope.result.isError);
    return envelope.result;
  };
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  await rpc('notifications/initialized', {}, true);
  return async (args) => {
    const result = await rpc('tools/call', { name: 'fusion_switch_model', arguments: args });
    return JSON.parse(result.content[0].text);
  };
}

test('authenticated MCP model switch clears only API Model, warns on env override and syncs only on explicit request', async (t) => {
  const { request, saved } = await fixture(t);
  const writes = mockHf();
  assert.equal((await request('/mcp', 'POST', {})).status, 401);
  const change = await mcpSession(request);
  const apiModelCooling = cool('apimodel');
  const tavilyCooling = cool('tavily');
  const local = await change({ model: 'local' });
  assert.equal(local.ok, true);
  assert.equal(local.previous_model, 'original');
  assert.equal(local.current_model, 'local');
  assert.match(local.warning, /GROK_MODEL.*重启/);
  assert.equal(saved.at(-1).apiModel, 'local');
  assert.equal(apiModelCooling(), false);
  assert.equal(tavilyCooling(), true);
  assert.equal(writes.length, 0);
  const synced = await change({ model: 'synced', syncHf: true });
  assert.equal(synced.hf_sync.ok, true);
  assert.equal(synced.warning, undefined);
  assert.deepEqual(writes.map(({ section, method, key, value }) => [section, method, key, value]),
    [['variables', 'POST', 'API_MODEL', 'synced']]);
  mockHf({ reject: true });
  const failed = await change({ model: 'retry', syncHf: true });
  assert.equal(failed.hf_sync.ok, false);
  assert.match(failed.warning, /GROK_MODEL/);
  assert.ok(!JSON.stringify(failed).includes(backupKey));
});

test('anonymous MCP cannot trigger a remote config write', async (t) => {
  const { request, saved } = await fixture(t, { mcpAuthToken: '' });
  let hfCalls = 0;
  globalThis.fetch = async () => {
    hfCalls++;
    throw new Error('anonymous call must not contact HF');
  };
  const change = await mcpSession(request, false);
  const result = await change({ model: 'local', syncHf: true });
  assert.equal(result.ok, true);
  assert.equal(saved.at(-1).apiModel, 'local');
  assert.equal(result.hf_sync.error.code, 'MCP_AUTH_REQUIRED');
  assert.equal(hfCalls, 0);
});
