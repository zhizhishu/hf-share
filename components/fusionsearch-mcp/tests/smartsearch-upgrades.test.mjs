// SmartSearch v2 升级集成测试（工兵 2 范围）：
//   1. providerProfiles —— 8 源画像结构与字段完整性
//   2. buildMonitoringSnapshot —— profile / cooldown / errorType / inCooldown 增强且向后兼容
//   3. GET /api/admin/providers —— 8 源统一结构（画像+状态+冷却+配置+脱敏密钥）
//   4. POST /api/admin/providers/:id/reset-cooldown —— 手动解除冷却
//   5. /api/admin/keys/reveal 与 /api/admin/env-reveal —— Cache-Control: no-store
//
// 全部使用假的本地配置值；不触达任何真实上游（测试只打本地起的 express 实例的管理接口，
// 不发起任何 provider 调用）。运行方式：node --test tests/smartsearch-upgrades.test.mjs
// 依赖工兵 1 的 src/providerHealth.js（契约 §1 导出名）。

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PROVIDER_PROFILES, getAllProviderProfiles, getProviderProfile } from '../src/providerProfiles.js';
import { buildMonitoringSnapshot, createMonitoringState } from '../src/monitoring.js';
import { createProviderHealthStore, computeProviderFingerprint, defaultProviderHealth } from '../src/providerHealth.js';
import { createApp } from '../src/app.js';

const EXPECTED_ORDER = ['libresearch', 'search2api', 'grok', 'tavily', 'firecrawl', 'perplexity', 'serper', 'exa'];
const EXPECTED_ROLES = new Set(['search', 'ai_answer', 'fetch', 'synthesis']);

// ---- 假的本地配置值（不是真实凭据；127.0.0.1:9 是不可达地址，且测试根本不会触发上游调用）----
const FAKE_GROK_KEY = 'sk-fake-test-only-not-real';
const FAKE_SERPER_KEY = 'fake-serper-key-not-real';
const FAKE_EXA_KEY = 'fake-exa-key-not-real';
const FAKE_TAVILY_KEY = 'tvly-fake-key-not-real';
const FAKE_FIRECRAWL_KEY = 'fc-fake-key-not-real';

const fakeConfig = {
  searchEndpoint: 'http://127.0.0.1:9/search',
  searchShChatEndpoint: 'https://search2api.test/v1/chat/completions',
  searchShApiKey: 'fixture-search2api-key',
  grokApiUrl: 'http://127.0.0.1:9/v1',
  grokApiKey: FAKE_GROK_KEY,
  grokModel: 'grok-fake-test',
  tavilyApiKey: FAKE_TAVILY_KEY,
  firecrawlApiKey: FAKE_FIRECRAWL_KEY,
  perplexityApiUrl: 'https://fixture-user:fixture-pass@perplexity.test:8443/private-path?token=fixture-query#fixture-fragment',
  perplexityModel: 'fixture-perplexity-model',
  serperApiKey: FAKE_SERPER_KEY,
  exaApiKey: FAKE_EXA_KEY
};

// 这些环境变量若存在于测试机器上会影响 keyStatus/门禁判定，统一在测试进程内移除
// （只影响本进程，不读值、不打印、不外传）。
const ENV_VARS_TO_CLEAR = [
  'GROK_API_KEY', 'GROK_API_URL', 'GROK_MODEL',
  'TAVILY_API_KEY', 'TAVILY_MCP_TOKEN', 'TAVILY_HIKARI_TOKEN',
  'FIRECRAWL_API_KEY', 'SERPER_API_KEY', 'SERPER_API_URL',
  'EXA_API_KEY', 'EXA_API_URL', 'SEARCH_ENDPOINT',
  'SEARCH_SH_API_KEY', 'API_MASTER_KEY', 'SEARCH_SH_COOKIE',
  'PERPLEXITY_API_KEY', 'PERPLEXITY_TOKEN_CONFIG',
  'SITE_GATE_PASSWORD', 'MOUNT_MAIL', 'MOUNT_SUBSTORE',
  'HF_WRITE_TOKEN', 'HF_SPACE_ID', 'SPACE_ID'
];

let server;
let baseUrl;
let logDir;

before(async () => {
  process.env.FUSIONSEARCH_AUTO_PROBE_ENABLED = 'false';
  for (const name of ENV_VARS_TO_CLEAR) {
    delete process.env[name];
  }
  defaultProviderHealth.clearCooldown();
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fusion-test-logs-'));
  const { app } = createApp({ ...fakeConfig, logDir });
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1');
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  defaultProviderHealth.clearCooldown();
  server?.close();
});

test('GET /api/admin/config exposes readiness only after normal admin login', async (t) => {
  const adminToken = 'fixture-admin-token';
  const { app } = createApp({
    ...fakeConfig, logDir, adminAuthEnabled: true, adminToken, sessionSecret: 'fixture-session-secret'
  });
  const lockedServer = app.listen(0, '127.0.0.1');
  t.after(() => lockedServer.close());
  await new Promise((resolve, reject) => {
    lockedServer.once('listening', resolve);
    lockedServer.once('error', reject);
  });
  const origin = `http://127.0.0.1:${lockedServer.address().port}`;
  const denied = await fetch(`${origin}/api/admin/config`);
  assert.equal(denied.status, 401);
  assert.equal(Object.hasOwn(await denied.json(), 'persistence'), false);

  const login = await fetch(`${origin}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: adminToken })
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie);
  await login.text();
  const headers = { Cookie: setCookie.split(';', 1)[0] };
  const hfToken = 'fixture-hf-write-token';
  const check = async (hfSecretSyncReady) => {
    const res = await fetch(`${origin}/api/admin/config`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.persistence, { supabaseBackupEnabled: false, hfSecretSyncReady });
    assert.ok(!JSON.stringify(body).includes(hfToken));
  };
  t.after(() => {
    delete process.env.HF_WRITE_TOKEN;
    delete process.env.HF_SPACE_ID;
  });
  await check(false);
  process.env.HF_WRITE_TOKEN = hfToken;
  await check(false);
  process.env.HF_SPACE_ID = 'fixture/space';
  await check(true);
  delete process.env.HF_WRITE_TOKEN;
  await check(false);
});

test('Search-2api status clears cooldown only when models passes and omits probe bodies', async (t) => {
  const originalFetch = globalThis.fetch;
  const fingerprint = computeProviderFingerprint('search2api', fakeConfig);
  const bodyMarker = 'fixture-upstream-probe-body';
  let modelsStatus = 401;
  globalThis.fetch = async (url, init) => {
    if (url === `${baseUrl}/api/admin/test/search2api-status`) return originalFetch(url, init);
    if (url === 'https://api.github.com/repos/lza6/Search-2api/commits/main') return Response.json({});
    if (url === 'https://search2api.test/') return new Response(bodyMarker);
    if (url === 'https://search2api.test/v1/models') return new Response(bodyMarker, { status: modelsStatus });
    throw new Error('Unexpected fixture fetch destination');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    defaultProviderHealth.clearCooldown('search2api');
  });
  defaultProviderHealth.recordFailure('search2api', fingerprint, new Error('HTTP 401 unauthorized'));
  const check = async () => {
    const response = await fetch(`${baseUrl}/api/admin/test/search2api-status`, { method: 'POST' });
    assert.equal(response.status, 200);
    const { runtime } = await response.json();
    assert.equal(runtime.ok, true);
    assert.equal(runtime.root.ok, true);
    assert.equal(runtime.models.ok, modelsStatus === 200);
    assert.equal(runtime.models.status, modelsStatus);
    assert.ok(!JSON.stringify(runtime).includes(bodyMarker));
    return defaultProviderHealth.getCooldown('search2api', fingerprint).inCooldown;
  };
  assert.equal(await check(), true);
  modelsStatus = 200;
  assert.equal(await check(), false);
});

test('monitor publishes safe diagnostics and ignores cancelled observations', () => {
  const monitor = createMonitoringState();
  const serviceId = 'grok';
  const credential = 'fixture-monitor-token';
  const bodyMarker = 'fixture-monitor-body';
  const safe = monitor.record(serviceId, { ok: true, message: `ready Bearer ${credential}` });
  assert.equal(safe.message, 'ready Bearer [REDACTED]');
  const history = structuredClone(monitor.getHistory(serviceId));
  assert.equal(monitor.record(serviceId, { status: 'cancelled' }), null);
  assert.equal(monitor.record(serviceId, { errorType: 'cancelled' }), null);
  const service = buildMonitoringSnapshot(fakeConfig, monitor).services.find((item) => item.id === serviceId);
  assert.equal(service.status, 'up');
  assert.equal(service.message, safe.message);
  assert.deepEqual(service.history, history);
  assert.equal(service.uptime24h, 100);

  const failure = monitor.record(serviceId, { ok: false, error: new Error(`HTTP 500 ${bodyMarker} ${credential}`) });
  assert.match(failure.message, /HTTP 500/);
  assert.ok(!failure.message.includes(bodyMarker));
  assert.ok(!failure.message.includes(credential));
});

test('GET /health keeps its status and reports only validated build metadata', async () => {
  const values = {
    APP_GIT_SHA: 'ABCDEF0' + '1'.repeat(33),
    ICLOUD_HME_SHA: '1234567' + 'a'.repeat(33),
    APP_BUILT_AT: '2026-12-01T10:00:00Z'
  };
  const old = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  try {
    for (const [name, value] of Object.entries(values)) process.env[name] = value;
    const stamped = await fetch(`${baseUrl}/health`);
    assert.equal(stamped.status, 200);
    assert.equal(stamped.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await stamped.json(), { status: 'ok', build: {
      gitSha: values.APP_GIT_SHA.toLowerCase(), gitShortSha: 'abcdef0',
      icloudHmeSha: values.ICLOUD_HME_SHA, icloudHmeShortSha: '1234567', builtAt: values.APP_BUILT_AT
    } });
    delete process.env.APP_GIT_SHA;
    process.env.ICLOUD_HME_SHA = 'invalid-value-must-not-leak';
    process.env.APP_BUILT_AT = 'invalid-value-must-not-leak';
    const unstamped = await fetch(`${baseUrl}/health`);
    assert.deepEqual(await unstamped.json(), { status: 'ok', build: {
      gitSha: 'dev', gitShortSha: 'dev', icloudHmeSha: 'unknown', icloudHmeShortSha: 'unknown', builtAt: 'unknown'
    } });
  } finally {
    for (const [name, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('getAllProviderProfiles() 含 8 源且字段完整', () => {
  const profiles = getAllProviderProfiles();
  assert.equal(profiles.length, 8);
  assert.deepEqual(profiles.map((p) => p.id), EXPECTED_ORDER);
  assert.equal(profiles, PROVIDER_PROFILES);

  for (const profile of profiles) {
    for (const key of ['id', 'name', 'role', 'typeZh', 'typeEn', 'billed', 'goodForZh', 'notGoodForZh', 'goodForEn', 'notGoodForEn', 'fields']) {
      assert.ok(Object.hasOwn(profile, key), `${profile.id} 缺少字段 ${key}`);
    }
    assert.ok(EXPECTED_ROLES.has(profile.role), `${profile.id} role 非法: ${profile.role}`);
    assert.equal(typeof profile.billed, 'boolean');
    assert.ok(profile.name.length > 0);
    assert.ok(profile.typeZh.length > 0);
    assert.ok(profile.typeEn.length > 0);
    assert.ok(profile.goodForZh.length > 0, `${profile.id} goodForZh 不能为空`);
    assert.ok(profile.notGoodForZh.length > 0, `${profile.id} notGoodForZh 不能为空`);
    assert.ok(profile.goodForEn.length > 0);
    assert.ok(profile.notGoodForEn.length > 0);
    assert.ok(profile.fields && typeof profile.fields === 'object');
    assert.ok(Object.hasOwn(profile.fields, 'urlKey'), `${profile.id} fields 缺 urlKey`);
    assert.ok(Object.hasOwn(profile.fields, 'modelKey'), `${profile.id} fields 缺 modelKey`);
    assert.ok(Array.isArray(profile.fields.secretKeys), `${profile.id} fields.secretKeys 必须是数组`);
  }

  // 契约 §2 点名的计费归属：serper/exa/tavily/firecrawl 计费，其余免费。
  assert.equal(getProviderProfile('serper').billed, true);
  assert.equal(getProviderProfile('exa').billed, true);
  assert.equal(getProviderProfile('tavily').billed, true);
  assert.equal(getProviderProfile('firecrawl').billed, true);
  assert.equal(getProviderProfile('libresearch').billed, false);
  assert.equal(getProviderProfile('search2api').billed, false);
  assert.equal(getProviderProfile('grok').billed, false);
  assert.equal(getProviderProfile('perplexity').billed, false);

  // 契约示例形状：grok 是 synthesis，fields 映射齐。
  const grok = getProviderProfile('grok');
  assert.equal(grok.role, 'synthesis');
  assert.equal(grok.typeZh, 'AI 汇总大脑');
  assert.equal(grok.fields.urlKey, 'grokApiUrl');
  assert.equal(grok.fields.modelKey, 'grokModel');
  assert.deepEqual([...grok.fields.secretKeys], ['grokApiKey']);

  assert.equal(getProviderProfile('no-such-provider'), null);
});

test('buildMonitoringSnapshot 正确附带 profile 与 cooldown（且保持旧字段兼容）', () => {
  const config = {
    grokApiUrl: 'http://127.0.0.1:9/v1',
    grokApiKey: 'sk-fake-monitoring-only',
    grokModel: 'grok-fake-test'
  };
  const monitor = createMonitoringState();
  const healthStore = createProviderHealthStore();
  const fingerprint = computeProviderFingerprint('grok', config);
  const authError = Object.assign(new Error('invalid api key'), { status: 401 });
  const failure = healthStore.recordFailure('grok', fingerprint, authError);
  assert.equal(failure.inCooldown, true, '硬失败应立即进入冷却');
  monitor.record('grok', { ok: false, message: 'Grok 401 测试失败', errorType: 'auth_error' });

  const snapshot = buildMonitoringSnapshot(config, monitor, healthStore);

  // 向后兼容：旧结构字段一个不少。
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.count, 8);
  assert.ok(Array.isArray(snapshot.keyStatus));
  for (const service of snapshot.services) {
    for (const key of ['id', 'name', 'type', 'configured', 'status', 'statusLabel', 'message', 'history', 'uptime24h']) {
      assert.ok(Object.hasOwn(service, key), `service ${service.id} 缺少兼容字段 ${key}`);
    }
  }

  const grok = snapshot.services.find((service) => service.id === 'grok');
  assert.ok(grok.profile, 'grok 应带 profile');
  assert.equal(grok.profile.role, 'synthesis');
  assert.equal(grok.profile.billed, false);
  assert.ok(grok.profile.goodForZh.length > 0);
  assert.ok(grok.profile.notGoodForZh.length > 0);
  assert.ok(grok.profile.fields && typeof grok.profile.fields === 'object');
  assert.equal(grok.inCooldown, true);
  assert.ok(grok.cooldown, 'grok 应带 cooldown 对象');
  assert.equal(grok.cooldown.inCooldown, true);
  assert.equal(grok.errorType, 'auth_error', '最近事件带 errorType 应透出');
  assert.match(grok.message, /冷却中/, '冷却中且非 paused 时 message 应提示冷却');

  const serper = snapshot.services.find((service) => service.id === 'serper');
  assert.equal(serper.inCooldown, false);
  assert.ok(serper.cooldown);
  assert.equal(serper.cooldown.inCooldown, false);
  assert.equal(serper.errorType, null, '无 errorType 的事件应透出 null');
  assert.equal(serper.profile.billed, true);
  assert.doesNotMatch(serper.message, /冷却中/);
});

test('GET /api/admin/providers 返回 8 源统一结构', async () => {
  const res = await fetch(`${baseUrl}/api/admin/providers`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.count, 8);
  assert.deepEqual(body.providers.map((p) => p.id), EXPECTED_ORDER);

  for (const provider of body.providers) {
    assert.ok(provider.profile && typeof provider.profile === 'object', `${provider.id} 缺 profile`);
    assert.ok(EXPECTED_ROLES.has(provider.profile.role));
    assert.ok(provider.profile.goodForZh.length > 0);
    assert.equal(typeof provider.status, 'string');
    assert.equal(typeof provider.statusLabel, 'string');
    assert.equal(typeof provider.configured, 'boolean');
    assert.equal(typeof provider.inCooldown, 'boolean');
    assert.ok(provider.cooldown && Object.hasOwn(provider.cooldown, 'inCooldown'), `${provider.id} 缺 cooldown.inCooldown`);
    assert.ok(provider.configValues && Object.hasOwn(provider.configValues, 'url'), `${provider.id} 缺 configValues.url`);
    assert.ok(Object.hasOwn(provider.configValues, 'model'), `${provider.id} 缺 configValues.model`);
    assert.ok(Array.isArray(provider.secrets), `${provider.id} secrets 必须是数组`);
    for (const secretRow of provider.secrets) {
      for (const key of ['id', 'label', 'configured', 'masked', 'source']) {
        assert.ok(Object.hasOwn(secretRow, key), `${provider.id} secret 行缺 ${key}`);
      }
    }
  }

  const perplexity = body.providers.find((p) => p.id === 'perplexity');
  assert.equal(perplexity.configValues.url, 'https://perplexity.test:8443');
  assert.equal(perplexity.configValues.model, fakeConfig.perplexityModel);

  const grok = body.providers.find((p) => p.id === 'grok');
  assert.equal(grok.configValues.url, fakeConfig.grokApiUrl);
  assert.equal(grok.configValues.model, fakeConfig.grokModel);
  const grokKeyRow = grok.secrets.find((row) => row.id === 'grokApiKey');
  assert.ok(grokKeyRow, 'grok secrets 应含 grokApiKey 行');
  assert.equal(grokKeyRow.configured, true);
  assert.ok(grokKeyRow.masked.length > 0, '已配置的密钥应给出脱敏预览');

  // 脱敏红线：响应里绝不出现任何假密钥的完整明文。
  const serialized = JSON.stringify(body);
  for (const fakeKey of [FAKE_GROK_KEY, FAKE_SERPER_KEY, FAKE_EXA_KEY, FAKE_TAVILY_KEY, FAKE_FIRECRAWL_KEY]) {
    assert.ok(!serialized.includes(fakeKey), `providers 响应泄露了明文密钥片段: ${fakeKey.slice(0, 6)}...`);
  }
});

test('POST /api/admin/providers/:id/reset-cooldown 成功清除冷却', async () => {
  defaultProviderHealth.clearCooldown();
  // 用与 createApp 相同的 grok 配置计算指纹，注入一次硬失败（auth_error → 立即冷却）。
  const fingerprint = computeProviderFingerprint('grok', fakeConfig);
  const authError = Object.assign(new Error('invalid api key'), { status: 401 });
  const failure = defaultProviderHealth.recordFailure('grok', fingerprint, authError);
  assert.equal(failure.inCooldown, true);

  // 前置确认：统一视图里 grok 确实处于冷却中（同时验证指纹对齐）。
  const beforeBody = await (await fetch(`${baseUrl}/api/admin/providers`)).json();
  const grokBefore = beforeBody.providers.find((p) => p.id === 'grok');
  assert.equal(grokBefore.inCooldown, true, '注入硬失败后 grok 应处于冷却中');

  // 未知渠道 → 404，且不影响现有冷却。
  const badRes = await fetch(`${baseUrl}/api/admin/providers/no-such-provider/reset-cooldown`, { method: 'POST' });
  assert.equal(badRes.status, 404);

  const res = await fetch(`${baseUrl}/api/admin/providers/grok/reset-cooldown`, { method: 'POST' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.id, 'grok');
  assert.ok(body.cooldown && typeof body.cooldown === 'object');
  assert.equal(body.cooldown.inCooldown, false, 'reset 后返回的冷却状态应为已解除');
  assert.ok(body.provider, 'reset 应返回该渠道最新统一状态');
  assert.equal(body.provider.id, 'grok');
  assert.equal(body.provider.inCooldown, false);

  // 后置确认：再查统一视图，grok 冷却已消失。
  const afterBody = await (await fetch(`${baseUrl}/api/admin/providers`)).json();
  const grokAfter = afterBody.providers.find((p) => p.id === 'grok');
  assert.equal(grokAfter.inCooldown, false);
  assert.equal(grokAfter.cooldown.inCooldown, false);
});

test('/api/admin/keys/reveal 与 /api/admin/env-reveal 返回 Cache-Control: no-store', async () => {
  for (const route of ['/api/admin/keys/reveal', '/api/admin/env-reveal']) {
    const res = await fetch(`${baseUrl}${route}`);
    assert.equal(res.status, 200, `${route} 应返回 200（测试环境未启用 admin 口令）`);
    assert.equal(res.headers.get('cache-control'), 'no-store', `${route} 必须带 Cache-Control: no-store`);
    // 只排空响应体，绝不读取/断言其中的明文值。
    await res.text();
  }
});
