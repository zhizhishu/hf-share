// Track B remediation guards (defect-first regression tests).
//
// Covers:
//   1. /clawemail reverse proxy stays ahead of express.json + the parent siteGate,
//      including /ext/*, /assets/* and the /api/events SSE stream, and never asks
//      for the FusionSearch ADMIN_TOKEN; the separate Claw outbound gate is untouched.
//   2. ADMIN_AUTH_ENABLED=true with an empty ADMIN_TOKEN refuses startup and the auth
//      module itself fails closed; messages list variable names only.
//   3. Site gate disabled vs explicitly-enabled-without-password (fail closed);
//      /status reports the truthful gate state.
//   4. GET /readyz: public JSON, bounded real probes of enabled services, no HTTP 200
//      HTML false positive, CloudSpace restore-status contract, /health compatibility,
//      and readiness failures never kill the process.
//   5. Old banned Space default and stale five-source wording are gone.
//
// Run: node --test tests/remediation-guards.test.mjs
// All fixtures live under tests/.tmp-remediation and are removed afterwards.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CONFIG,
  buildReadinessTargets,
  collectReadiness,
  createApp,
  readCloudspaceRestoreStatus,
  resolveCloudspaceRestoreRequested
} from '../src/app.js';
import { ADMIN_AUTH_VARIABLE_NAMES, createAuth, resolveAdminAuthConfiguration } from '../src/auth.js';
import { createSiteGate } from '../src/siteGate.js';
import { configureLogger, getRecentMemoryLogs } from '../src/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_PATH = path.join(__dirname, '../src/app.js');
const TEST_TMP = path.join(__dirname, '.tmp-remediation');
const GATE_COVER_MARKER = 'FusionSearch · Access';
const READINESS_SERVICE_KEYS = ['clawemail', 'cloudspace', 'fusion', 'icloud', 'libresearch', 'perplexity', 'search2api'];

const ENV_KEYS = [
  'ADMIN_AUTH_ENABLED', 'ADMIN_TOKEN', 'SESSION_SECRET', 'MCP_AUTH_TOKEN',
  'SITE_GATE_PASSWORD', 'SITE_GATE_ENABLED',
  'MOUNT_MAIL', 'MAIL_UPSTREAM', 'MAIL_PORT', 'MAIL_HEALTH_URL',
  'MOUNT_ICLOUD', 'ICLOUD_PORT', 'ICLOUD_HEALTH_URL', 'GATE_PASSWORD',
  'MOUNT_SUBSTORE', 'SUBSTORE_UPSTREAM', 'SUBSTORE_GATEWAY_PORT',
  'CLOUDSPACE_HEALTH_URL', 'CLOUDSPACE_HEALTH_PATH', 'CLOUDSPACE_RESTORE_STATUS_FILE',
  'SUPABASE_RESTORE_ON_START', 'SUPABASE_BACKUP_ENABLED',
  'ENABLE_GATEWAY_PROXY', 'LIBRESEARCH_BASE_URL', 'LIBRESEARCH_HEALTH_URL',
  'SEARCH2API_BASE_URL', 'SEARCH2API_HEALTH_URL',
  'PERPLEXITY_TOKEN_CONFIG', 'PERPLEXITY_API_URL', 'PERPLEXITY_HEALTH_URL',
  'READINESS_PROBE_TIMEOUT_MS',
  'APP_GIT_SHA', 'ICLOUD_HME_SHA', 'APP_BUILT_AT',
  'SEARCH_ENDPOINT', 'FUSIONSEARCH_AUTO_PROBE_ENABLED'
];

let savedEnv = new Map();
let logSeq = 0;

before(() => {
  savedEnv = new Map(ENV_KEYS.map((name) => [name, process.env[name]]));
  resetEnv({});
  fs.rmSync(TEST_TMP, { recursive: true, force: true });
  fs.mkdirSync(TEST_TMP, { recursive: true });
  // Keep every log write (including standalone createAuth warnings) inside tests/.
  configureLogger({ logDir: path.join(TEST_TMP, 'global-logs') });
});

after(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(TEST_TMP, { recursive: true, force: true });
});

function resetEnv(overrides = {}) {
  for (const name of ENV_KEYS) delete process.env[name];
  process.env.FUSIONSEARCH_AUTO_PROBE_ENABLED = 'false';
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[name] = String(value);
  }
}

function nextLogDir() {
  const dir = path.join(TEST_TMP, `logs-${++logSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function startApp(t, config = {}) {
  const { app } = createApp({ searchEndpoint: '', logDir: nextLogDir(), ...config });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  return { app, server, origin: `http://127.0.0.1:${server.address().port}` };
}

function startStub(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks)
      };
      requests.push(entry);
      try {
        handler(req, res, entry);
      } catch (error) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: String(error?.message || error) }));
      }
    });
  });
  const listening = new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  server.listen(0, '127.0.0.1');
  return listening.then(() => {
    t.after(() => {
      server.closeAllConnections?.();
      server.close();
    });
    return { server, baseUrl: `http://127.0.0.1:${server.address().port}`, requests };
  });
}

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readSseFrames(response, wanted) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const frames = [];
  while (frames.length < wanted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      frames.push(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
    }
  }
  await reader.cancel().catch(() => {});
  return frames;
}

function resStub() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    type() { return this; },
    send(payload) { this.body = payload; return this; }
  };
}

// ---------------------------------------------------------------------------
// 1. Startup / auth fail-closed
// ---------------------------------------------------------------------------

test('ADMIN_AUTH_ENABLED=true without ADMIN_TOKEN refuses startup and names variables only', () => {
  resetEnv({ ADMIN_AUTH_ENABLED: 'true' });
  assert.throws(
    () => createApp({ searchEndpoint: '', logDir: nextLogDir() }),
    (error) => {
      assert.equal(error.code, 'ADMIN_AUTH_MISCONFIGURED');
      assert.match(error.message, /ADMIN_AUTH_ENABLED/);
      assert.match(error.message, /ADMIN_TOKEN/);
      assert.deepEqual(error.variables, [...ADMIN_AUTH_VARIABLE_NAMES]);
      // Names only — no value placeholders, no env dump.
      assert.doesNotMatch(error.message, /ADMIN_TOKEN=/);
      return true;
    }
  );

  resetEnv({ ADMIN_AUTH_ENABLED: 'true', ADMIN_TOKEN: 'fixture-admin-token-only' });
  assert.doesNotThrow(() => createApp({ searchEndpoint: '', logDir: nextLogDir() }));
});

test('the real server entrypoint refuses to start and names the missing variable', () => {
  const env = { ...process.env };
  for (const name of ENV_KEYS) delete env[name];
  for (const name of Object.keys(env)) {
    if (name.startsWith('SUPABASE_')) delete env[name];
  }
  env.ADMIN_AUTH_ENABLED = 'true';
  env.PORT = '0';
  env.LOG_DIR = nextLogDir();
  env.RUNTIME_CONFIG_PATH = path.join(TEST_TMP, 'runtime-entrypoint.json');
  env.NODE_ENV = 'test';

  const result = spawnSync(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    encoding: 'utf8',
    timeout: 20_000
  });
  assert.equal(result.status, 1, `server.js must exit non-zero, got ${result.status}: ${result.stderr}`);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  assert.match(output, /ADMIN_AUTH_ENABLED/);
  assert.match(output, /ADMIN_TOKEN/);
  assert.match(output, /ADMIN_AUTH_MISCONFIGURED/);
  assert.doesNotMatch(output, /ADMIN_TOKEN=/);
});

test('resolveAdminAuthConfiguration distinguishes disabled from misconfigured', () => {
  assert.deepEqual(resolveAdminAuthConfiguration({}), { enabled: false, tokenConfigured: false });
  assert.deepEqual(resolveAdminAuthConfiguration({ adminToken: 'fixture-ignored' }), {
    enabled: false,
    tokenConfigured: true
  });
  assert.throws(
    () => resolveAdminAuthConfiguration({ adminAuthEnabled: true, adminToken: '' }),
    (error) => error.code === 'ADMIN_AUTH_MISCONFIGURED'
  );
});

test('auth module fails closed instead of authenticating when enabled without a token', () => {
  const auth = createAuth({ adminAuthEnabled: true, adminToken: '' });
  assert.equal(auth.adminAuthEnabled, true);
  assert.equal(auth.adminTokenMissing, true);
  assert.equal(auth.verifyAdminToken(''), false);
  assert.equal(auth.verifyAdminToken('anything'), false);

  // Standalone createAuth warns with variable names only (the resolver throw is not
  // reached when the module is used outside createApp).
  const warning = getRecentMemoryLogs(50, { scope: 'security' }).find((entry) =>
    entry.message.includes('ADMIN_TOKEN is empty')
  );
  assert.ok(warning, 'standalone createAuth must warn about the missing admin token');
  assert.match(warning.message, /ADMIN_AUTH_ENABLED/);
  assert.match(warning.message, /ADMIN_TOKEN/);
  assert.doesNotMatch(warning.message, /ADMIN_TOKEN=/);

  const guarded = resStub();
  let nextCalled = false;
  auth.requireAdmin({ headers: {} }, guarded, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(guarded.statusCode, 503);
  assert.equal(guarded.body.error.code, 'ADMIN_AUTH_MISCONFIGURED');

  const loginRes = resStub();
  auth.login({ body: { token: '' }, headers: {} }, loginRes);
  assert.equal(loginRes.statusCode, 503);
  assert.equal(loginRes.body.error.code, 'ADMIN_AUTH_MISCONFIGURED');

  // Correctly configured still works; disabled keeps the legacy open behavior.
  const configured = createAuth({ adminAuthEnabled: true, adminToken: 'fixture-admin-token' });
  assert.equal(configured.verifyAdminToken('fixture-admin-token'), true);
  assert.equal(configured.verifyAdminToken('wrong'), false);
  const disabled = createAuth({ adminAuthEnabled: false, adminToken: '' });
  let disabledNext = false;
  disabled.requireAdmin({ headers: {} }, resStub(), () => { disabledNext = true; });
  assert.equal(disabledNext, true);
});

test('site gate distinguishes disabled from explicitly enabled without password (fail closed)', () => {
  const disabled = createSiteGate({});
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.state, 'disabled');
  let reached = false;
  disabled.middleware({ path: '/admin', headers: {} }, resStub(), () => { reached = true; });
  assert.equal(reached, true);

  const misconfigured = createSiteGate({ password: '', enabled: true });
  assert.equal(misconfigured.enabled, false);
  assert.equal(misconfigured.state, 'misconfigured');
  const blocked = resStub();
  let blockedNext = false;
  misconfigured.middleware({ path: '/admin', method: 'GET', headers: { accept: 'text/html' } }, blocked, () => {
    blockedNext = true;
  });
  assert.equal(blockedNext, false);
  assert.equal(blocked.statusCode, 503);
  assert.equal(blocked.body.error.code, 'SITE_GATE_MISCONFIGURED');

  resetEnv({ SITE_GATE_ENABLED: 'true' });
  assert.throws(
    () => createApp({ searchEndpoint: '', logDir: nextLogDir() }),
    (error) => {
      assert.equal(error.code, 'SITE_GATE_MISCONFIGURED');
      assert.match(error.message, /SITE_GATE_ENABLED/);
      assert.match(error.message, /SITE_GATE_PASSWORD/);
      return true;
    }
  );
});

test('GET /status reports the truthful site gate state when the gate is disabled', async (t) => {
  resetEnv({});
  const { origin } = await startApp(t);
  const status = await (await fetch(`${origin}/status`)).json();
  assert.equal(status.siteGateState, 'disabled');
  assert.equal(status.siteGateEnabled, false);
  assert.equal(status.readyzEndpoint, '/readyz');

  // No optional service mounted and ENABLE_GATEWAY_PROXY off: /readyz is still
  // public JSON, core/perplexity are disabled, and the aggregate is green.
  const ready = await fetch(`${origin}/readyz`);
  assert.equal(ready.status, 200);
  assert.match(ready.headers.get('content-type') || '', /application\/json/);
  const readyBody = await ready.json();
  assert.equal(readyBody.ok, true);
  assert.deepEqual(Object.keys(readyBody.services).sort(), READINESS_SERVICE_KEYS);
  for (const name of ['libresearch', 'search2api', 'perplexity', 'clawemail', 'icloud', 'cloudspace']) {
    assert.equal(readyBody.services[name].enabled, false, `${name} must be disabled by default`);
    assert.equal(readyBody.services[name].ok, null);
    assert.equal(readyBody.services[name].reason, 'disabled');
  }
});

// ---------------------------------------------------------------------------
// 2. ClawEmail reverse proxy ordering / scope
// ---------------------------------------------------------------------------

test('MOUNT_MAIL proxy forwards /clawemail ext, assets and SSE before express.json and the parent gate', async (t) => {
  const upstream = await startStub(t, (req, res, entry) => {
    const pathname = entry.url.split('?')[0];
    if (pathname === '/ext/open_api/settings') {
      json(res, 200, { marker: 'claw-upstream-ext-settings' });
      return;
    }
    if (pathname === '/assets/app.js') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/javascript; charset=utf-8');
      res.end('window.__mailAsset = 1;');
      return;
    }
    if (pathname === '/ext/api/new_address') {
      json(res, 200, {
        marker: 'claw-upstream-new-address',
        rawBody: entry.body.toString('utf8'),
        contentType: entry.headers['content-type'] || ''
      });
      return;
    }
    if (pathname === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store'
      });
      res.write('event: ready\ndata: {"ok":true}\n\n');
      setTimeout(() => {
        if (res.writableEnded) return;
        res.write('event: mail\ndata: {"id":"fixture-mail"}\n\n');
        res.end();
      }, 20);
      return;
    }
    if (pathname === '/api/admin/session') {
      json(res, 200, { marker: 'claw-upstream-admin-session' });
      return;
    }
    json(res, 404, { marker: 'claw-upstream-unknown', path: pathname });
  });

  resetEnv({
    MOUNT_MAIL: 'true',
    MAIL_UPSTREAM: upstream.baseUrl,
    SITE_GATE_PASSWORD: 'fixture-gate-password',
    SITE_GATE_ENABLED: 'true',
    ADMIN_AUTH_ENABLED: 'true',
    ADMIN_TOKEN: 'fixture-admin-token'
  });
  const { origin } = await startApp(t);

  // The parent cover gate is really on for /admin...
  const cover = await fetch(`${origin}/admin`, { headers: { accept: 'text/html' } });
  assert.equal(cover.status, 200);
  assert.match(cover.headers.get('content-type') || '', /text\/html/);
  assert.match(await cover.text(), new RegExp(GATE_COVER_MARKER));

  // ...and the FusionSearch admin token is really on (401 without a cookie).
  const adminDenied = await fetch(`${origin}/api/admin/config`);
  assert.equal(adminDenied.status, 401);
  await adminDenied.text();

  // /ext/* reaches the mail app's own gate boundary: no cover, no admin token —
  // even for a browser-style Accept: text/html request.
  const ext = await fetch(`${origin}/clawemail/ext/open_api/settings`, { headers: { accept: 'text/html' } });
  assert.equal(ext.status, 200);
  assert.match(ext.headers.get('content-type') || '', /application\/json/);
  assert.deepEqual(await ext.json(), { marker: 'claw-upstream-ext-settings' });

  // Static assets are proxied with the prefix stripped (never replaced by cover HTML).
  const asset = await fetch(`${origin}/clawemail/assets/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type') || '', /javascript/);
  assert.equal(await asset.text(), 'window.__mailAsset = 1;');

  // A JSON body reaches the upstream untouched: express.json has not consumed it.
  const payload = JSON.stringify({ prefix: 'fixture-prefix', nested: { n: 1 } });
  const created = await fetch(`${origin}/clawemail/ext/api/new_address`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: payload
  });
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.rawBody, payload);
  assert.match(createdBody.contentType, /application\/json/);

  // SSE streams through without buffering into the cover page.
  const sse = await fetch(`${origin}/clawemail/api/events`, { headers: { accept: 'text/event-stream' } });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type') || '', /text\/event-stream/);
  const frames = await readSseFrames(sse, 2);
  assert.equal(frames.length, 2);
  assert.match(frames[0], /event: ready/);
  assert.match(frames[1], /event: mail/);
  assert.doesNotMatch(frames.join('\n'), new RegExp(GATE_COVER_MARKER));

  // A path that collides with a FusionSearch route name still belongs to the mail app.
  const session = await fetch(`${origin}/clawemail/api/admin/session`);
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { marker: 'claw-upstream-admin-session' });

  // Prefix is stripped before forwarding, exactly as the mail app expects.
  const seen = upstream.requests.map((request) => request.url.split('?')[0]);
  for (const expected of ['/ext/open_api/settings', '/assets/app.js', '/ext/api/new_address', '/api/events', '/api/admin/session']) {
    assert.ok(seen.includes(expected), `upstream should receive ${expected}; saw ${seen.join(', ')}`);
  }
  assert.ok(!seen.some((value) => value.startsWith('/clawemail')), 'proxy must strip the /clawemail prefix');
});

test('site gate still covers /clawemail when the proxy is not mounted (no ungated gateway alias)', async (t) => {
  resetEnv({ SITE_GATE_PASSWORD: 'fixture-gate-password', ENABLE_GATEWAY_PROXY: 'true' });
  const { origin } = await startApp(t);

  // Browser navigation gets the cover, not the SearXNG catch-all behind the gateway
  // proxy (an ungated alias would surface a 502/HTML from the wrong upstream).
  const browser = await fetch(`${origin}/clawemail/ext/open_api/settings`, { headers: { accept: 'text/html' } });
  assert.equal(browser.status, 200);
  assert.match(await browser.text(), new RegExp(GATE_COVER_MARKER));

  // Machine request gets the gate JSON, never a proxied response.
  const machine = await fetch(`${origin}/clawemail/ext/open_api/settings`, { headers: { accept: 'application/json' } });
  assert.equal(machine.status, 401);
  assert.equal((await machine.json()).error.code, 'GATE_REQUIRED');
});

test('source order keeps the /clawemail proxy before express.json and siteGate', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const mailProxy = source.indexOf("pathname === '/clawemail'");
  const cloudProxy = source.indexOf("pathname === '/cloudspace'");
  const jsonParser = source.indexOf('app.use(express.json());');
  const gate = source.indexOf('app.use(siteGate.middleware);');
  assert.ok(mailProxy > -1, 'mail proxy registration must exist');
  assert.ok(cloudProxy > -1, 'cloudspace proxy registration must exist');
  assert.ok(mailProxy < jsonParser, '/clawemail proxy must be registered before express.json');
  assert.ok(cloudProxy < jsonParser, '/cloudspace proxy must be registered before express.json');
  assert.ok(jsonParser < gate, 'express.json must stay before siteGate.middleware');
  assert.ok(mailProxy < gate, '/clawemail proxy must be registered before siteGate.middleware');

  // The static exemption must not exist: it would create an ungated /clawemail
  // alias whenever the proxy is unmounted but the gateway catch-all is enabled.
  const gateSource = fs.readFileSync(path.join(__dirname, '../src/siteGate.js'), 'utf8');
  const exemptStart = gateSource.indexOf('const EXEMPT_PATH_RE');
  const exemptBlock = gateSource.slice(exemptStart, gateSource.indexOf(';', exemptStart) + 1);
  assert.ok(!/clawemail/.test(exemptBlock), 'siteGate must not statically exempt /clawemail');
  assert.match(exemptBlock, /readyz\$/);
});

// ---------------------------------------------------------------------------
// 3. /readyz
// ---------------------------------------------------------------------------

test('GET /readyz is public JSON with real enabled-service probes, stamps and /health compatibility', async (t) => {
  const upstream = await startStub(t, (req, res, entry) => {
    if (entry.url === '/mail/health') return json(res, 200, { ok: true });
    if (entry.url === '/cloud/health') return json(res, 200, { ok: true, gateway: { ok: true } });
    if (entry.url === '/icloud/api/accounts') return json(res, 200, { success: true, data: [{ id: 'fixture' }] });
    if (entry.url === '/searxng/healthz') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('OK');
      return;
    }
    if (entry.url === '/search2api/') {
      return json(res, 200, { message: 'Welcome to Search-2api', version: '7.1.0-fusionsearch' });
    }
    if (entry.url === '/perplexity/health') {
      return json(res, 200, { status: 'healthy', service: 'perplexity-mcp', pool: { total: 1, available: 1 } });
    }
    json(res, 404, { error: 'unknown' });
  });

  resetEnv({
    MOUNT_MAIL: 'true',
    MOUNT_ICLOUD: 'true',
    MOUNT_SUBSTORE: 'true',
    ENABLE_GATEWAY_PROXY: 'true',
    MAIL_HEALTH_URL: `${upstream.baseUrl}/mail/health`,
    CLOUDSPACE_HEALTH_URL: `${upstream.baseUrl}/cloud/health`,
    ICLOUD_HEALTH_URL: `${upstream.baseUrl}/icloud/api/accounts`,
    LIBRESEARCH_HEALTH_URL: `${upstream.baseUrl}/searxng/healthz`,
    SEARCH2API_HEALTH_URL: `${upstream.baseUrl}/search2api/`,
    PERPLEXITY_HEALTH_URL: `${upstream.baseUrl}/perplexity/health`,
    PERPLEXITY_TOKEN_CONFIG: 'fixture-perplexity-cookie-secret',
    GATE_PASSWORD: 'fixture-gate-password',
    SITE_GATE_PASSWORD: 'fixture-cover-password',
    ADMIN_AUTH_ENABLED: 'true',
    ADMIN_TOKEN: 'fixture-admin-token',
    APP_GIT_SHA: 'A'.repeat(40),
    APP_BUILT_AT: '2026-12-01T10:00:00Z'
  });
  const { origin } = await startApp(t);

  const response = await fetch(`${origin}/readyz`, { headers: { accept: 'text/html' } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();

  assert.equal(body.ok, true);
  assert.deepEqual(Object.keys(body.services).sort(), READINESS_SERVICE_KEYS);
  for (const name of ['fusion', 'libresearch', 'search2api', 'perplexity', 'clawemail', 'icloud', 'cloudspace']) {
    assert.equal(body.services[name].enabled, true, `${name} must be enabled`);
    assert.equal(body.services[name].ok, true, `${name} must be ready`);
  }
  assert.equal(body.services.cloudspace.restore.requested, false);
  assert.equal(body.services.cloudspace.restore.status, 'not_required');
  assert.equal(body.stamps.gitSha, 'a'.repeat(40));
  assert.equal(body.stamps.gitShortSha, 'aaaaaaa');
  assert.equal(body.stamps.builtAt, '2026-12-01T10:00:00Z');
  assert.match(body.stamps.generatedAt, /^\d{4}-\d{2}-\d{2}T/);

  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes('fixture-gate-password'), 'readiness payload must not leak the iCloud gate secret');
  assert.ok(!serialized.includes('fixture-admin-token'), 'readiness payload must not leak the admin token');
  assert.ok(!serialized.includes('fixture-perplexity-cookie-secret'), 'readiness payload must not leak the perplexity config');

  for (const path of ['/mail/health', '/cloud/health', '/icloud/api/accounts', '/searxng/healthz', '/search2api/', '/perplexity/health']) {
    assert.ok(upstream.requests.some((request) => request.url === path), `readiness must probe ${path}`);
  }

  const icloudCall = upstream.requests.find((request) => request.url === '/icloud/api/accounts');
  assert.ok(icloudCall, 'iCloud readiness must perform a real request');
  assert.equal(
    icloudCall.headers.authorization,
    `Basic ${Buffer.from('claw:fixture-gate-password').toString('base64')}`
  );

  // /health keeps its original shape.
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await health.json(), {
    status: 'ok',
    build: {
      gitSha: 'a'.repeat(40),
      gitShortSha: 'aaaaaaa',
      icloudHmeSha: 'unknown',
      icloudHmeShortSha: 'unknown',
      builtAt: '2026-12-01T10:00:00Z'
    }
  });
});

test('GET /readyz rejects HTTP 200 HTML, 5xx and timeouts without killing the process', async (t) => {
  let mode = 'html';
  const upstream = await startStub(t, (req, res) => {
    if (mode === 'html') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><title>lock page</title>');
      return;
    }
    if (mode === 'error') return json(res, 500, { ok: false });
    if (mode === 'hang') return; // never respond; client timeout must bound it
  });

  resetEnv({
    MOUNT_MAIL: 'true',
    MAIL_HEALTH_URL: `${upstream.baseUrl}/mail/health`,
    READINESS_PROBE_TIMEOUT_MS: '80'
  });
  const { origin } = await startApp(t);

  const html = await fetch(`${origin}/readyz`);
  assert.equal(html.status, 503);
  assert.match(html.headers.get('content-type') || '', /application\/json/);
  const htmlBody = await html.json();
  assert.equal(htmlBody.ok, false);
  assert.equal(htmlBody.services.clawemail.ok, false);
  assert.equal(htmlBody.services.clawemail.reason, 'non_json_response');
  assert.ok(!JSON.stringify(htmlBody).includes('lock page'));

  mode = 'error';
  const failed = await fetch(`${origin}/readyz`);
  assert.equal(failed.status, 503);
  const failedBody = await failed.json();
  assert.equal(failedBody.services.clawemail.reason, 'http_error');

  mode = 'hang';
  const startedAt = Date.now();
  const timedOut = await fetch(`${origin}/readyz`);
  const elapsed = Date.now() - startedAt;
  assert.equal(timedOut.status, 503);
  const timedOutBody = await timedOut.json();
  assert.equal(timedOutBody.services.clawemail.reason, 'timeout');
  assert.ok(elapsed < 2_000, `probe timeout must stay bounded (took ${elapsed}ms)`);

  // The readiness failures above must leave the process serving traffic.
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');
});

test('readiness ignores disabled services and never probes them', async () => {
  const calls = [];
  const snapshot = await collectReadiness({
    env: {},
    fetchImpl: async (url) => {
      calls.push(url);
      throw new Error('disabled services must not be probed');
    }
  });
  assert.equal(snapshot.ok, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(Object.keys(snapshot.services).sort(), READINESS_SERVICE_KEYS);
  for (const name of ['libresearch', 'search2api', 'perplexity', 'clawemail', 'icloud', 'cloudspace']) {
    assert.deepEqual(snapshot.services[name], { enabled: false, ok: null, reason: 'disabled' });
  }
  assert.equal(snapshot.services.fusion.ok, true);
});

test('core libresearch/search2api readiness covers gateway-enabled services and fails on hung/HTML/5xx core', async (t) => {
  let libreMode = 'ok';
  let search2apiMode = 'ok';
  const upstream = await startStub(t, (req, res, entry) => {
    if (entry.url === '/searxng/healthz') {
      if (libreMode === 'hang') return; // bounded client timeout must fire
      if (libreMode === 'error') return json(res, 500, { error: 'searxng down' });
      if (libreMode === 'html') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end('<html><title>lock page</title></html>');
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('OK');
      return;
    }
    if (entry.url === '/search2api/') {
      if (search2apiMode === 'hang') return;
      if (search2apiMode === 'error') return json(res, 503, { detail: 'search2api down' });
      if (search2apiMode === 'html') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end('<html><title>fallback page</title></html>');
        return;
      }
      return json(res, 200, { message: 'Welcome to Search-2api', version: '7.1.0-fusionsearch' });
    }
    json(res, 404, { error: 'unknown' });
  });

  resetEnv({
    ENABLE_GATEWAY_PROXY: 'true',
    LIBRESEARCH_HEALTH_URL: `${upstream.baseUrl}/searxng/healthz`,
    SEARCH2API_HEALTH_URL: `${upstream.baseUrl}/search2api/`,
    READINESS_PROBE_TIMEOUT_MS: '80'
  });
  const { origin } = await startApp(t);

  const healthy = await fetch(`${origin}/readyz`);
  assert.equal(healthy.status, 200);
  const healthyBody = await healthy.json();
  assert.equal(healthyBody.services.libresearch.ok, true);
  assert.equal(healthyBody.services.search2api.ok, true);

  libreMode = 'error';
  const libreFailed = await fetch(`${origin}/readyz`);
  assert.equal(libreFailed.status, 503);
  assert.equal((await libreFailed.json()).services.libresearch.reason, 'http_error');

  libreMode = 'ok';
  search2apiMode = 'html';
  const search2apiHtml = await fetch(`${origin}/readyz`);
  assert.equal(search2apiHtml.status, 503);
  assert.equal((await search2apiHtml.json()).services.search2api.reason, 'non_json_response');

  search2apiMode = 'error';
  const search2apiFailed = await fetch(`${origin}/readyz`);
  assert.equal(search2apiFailed.status, 503);
  assert.equal((await search2apiFailed.json()).services.search2api.reason, 'http_error');

  search2apiMode = 'ok';
  libreMode = 'hang';
  const startedAt = Date.now();
  const libreTimeout = await fetch(`${origin}/readyz`);
  assert.equal(libreTimeout.status, 503);
  assert.equal((await libreTimeout.json()).services.libresearch.reason, 'timeout');
  assert.ok(Date.now() - startedAt < 2_000, 'core probe timeout must stay bounded');

  // Standalone default: gateway off means the core services are neutral, never red.
  resetEnv({ ENABLE_GATEWAY_PROXY: 'false', LIBRESEARCH_HEALTH_URL: `${upstream.baseUrl}/searxng/healthz` });
  const disabled = await fetch(`${origin}/readyz`);
  assert.equal(disabled.status, 200);
  const disabledBody = await disabled.json();
  assert.equal(disabledBody.services.libresearch.enabled, false);
  assert.equal(disabledBody.services.libresearch.ok, null);
  assert.equal(disabledBody.services.search2api.enabled, false);
});

test('libresearch readiness accepts the known SearXNG /config JSON contract and rejects HTML', async () => {
  const env = {
    ENABLE_GATEWAY_PROXY: 'true',
    LIBRESEARCH_HEALTH_URL: 'http://searxng.test/config',
    SEARCH2API_HEALTH_URL: 'http://search2api.test/'
  };
  const healthySearch2Api = () => Response.json({ message: 'Welcome to Search-2api', version: '7.1.0-fusionsearch' });

  const jsonConfig = await collectReadiness({
    env,
    fetchImpl: async (url) => (url.endsWith('/config') ? Response.json({ default_locale: 'zh-CN', engines: [], categories: [] }) : healthySearch2Api())
  });
  assert.equal(jsonConfig.ok, true);
  assert.equal(jsonConfig.services.libresearch.ok, true);

  const textOk = await collectReadiness({
    env,
    fetchImpl: async (url) =>
      url.endsWith('/config')
        ? new Response('OK', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
        : healthySearch2Api()
  });
  assert.equal(textOk.services.libresearch.ok, true);

  // SearXNG /healthz is a literal "OK" and Flask may label it text/html; the
  // exact-body check must accept that known contract without accepting cover HTML.
  const flaskHtmlOk = await collectReadiness({
    env,
    fetchImpl: async (url) =>
      url.endsWith('/config')
        ? new Response('OK', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
        : healthySearch2Api()
  });
  assert.equal(flaskHtmlOk.services.libresearch.ok, true);

  const html = await collectReadiness({
    env,
    fetchImpl: async (url) =>
      url.endsWith('/config')
        ? new Response('<!doctype html><title>cover</title>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
        : healthySearch2Api()
  });
  assert.equal(html.ok, false);
  assert.equal(html.services.libresearch.reason, 'non_json_response');
});

test('perplexity readiness is enabled only by PERPLEXITY_TOKEN_CONFIG and fails on unhealthy local health', async (t) => {
  let mode = 'healthy';
  const upstream = await startStub(t, (req, res, entry) => {
    if (entry.url !== '/perplexity/health') return json(res, 404, { error: 'unknown' });
    if (mode === 'healthy') {
      return json(res, 200, { status: 'healthy', service: 'perplexity-mcp', pool: { total: 1, available: 1 } });
    }
    if (mode === 'starting') return json(res, 200, { status: 'starting', service: 'perplexity-mcp' });
    return json(res, 500, { status: 'error' });
  });

  resetEnv({
    PERPLEXITY_TOKEN_CONFIG: 'fixture-perplexity-cookie-secret',
    PERPLEXITY_HEALTH_URL: `${upstream.baseUrl}/perplexity/health`
  });
  const { origin } = await startApp(t);

  const healthy = await fetch(`${origin}/readyz`);
  assert.equal(healthy.status, 200);
  const healthyBody = await healthy.json();
  assert.equal(healthyBody.services.perplexity.enabled, true);
  assert.equal(healthyBody.services.perplexity.ok, true);
  assert.ok(!JSON.stringify(healthyBody).includes('fixture-perplexity-cookie-secret'));

  mode = 'starting';
  const starting = await fetch(`${origin}/readyz`);
  assert.equal(starting.status, 503);
  assert.equal((await starting.json()).services.perplexity.reason, 'unhealthy');

  mode = 'error';
  const failed = await fetch(`${origin}/readyz`);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).services.perplexity.reason, 'http_error');

  // Removing the enabling config disables the probe instead of leaving a stale red.
  const before = upstream.requests.filter((request) => request.url === '/perplexity/health').length;
  resetEnv({});
  const disabled = await fetch(`${origin}/readyz`);
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).services.perplexity.enabled, false);
  assert.equal(upstream.requests.filter((request) => request.url === '/perplexity/health').length, before);
});

test('CloudSpace readiness honors scriptHub enabled state but not a deliberately disabled optional component', async () => {
  const env = { MOUNT_SUBSTORE: 'true', CLOUDSPACE_HEALTH_URL: 'http://cloudspace.test/health' };
  const down = await collectReadiness({
    env,
    fetchImpl: async () => Response.json({ ok: true, stratus: { enabled: true, ok: false } })
  });
  assert.equal(down.ok, false);
  assert.equal(down.services.cloudspace.reason, 'component_unhealthy');

  const disabled = await collectReadiness({
    env,
    fetchImpl: async () => Response.json({ ok: true, stratus: { enabled: false, ok: false } })
  });
  assert.equal(disabled.ok, true, 'a deliberately disabled scriptHub must not fail readiness');

  const healthy = await collectReadiness({
    env,
    fetchImpl: async () => Response.json({ ok: true, stratus: { enabled: true, ok: true, betaEnabled: false } })
  });
  assert.equal(healthy.ok, true);
});

test('readiness discards non-JSON and oversized bodies instead of allocating/reading them', async () => {
  let htmlCancel = false;
  let htmlTextCalled = false;
  const htmlResponse = {
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
    body: { cancel: async () => { htmlCancel = true; } },
    text: async () => {
      htmlTextCalled = true;
      return '<!doctype html><title>cover</title>';
    }
  };
  const html = await collectReadiness({
    env: { MOUNT_MAIL: 'true', MAIL_HEALTH_URL: 'http://mail.test/health' },
    fetchImpl: async () => htmlResponse
  });
  assert.equal(html.services.clawemail.reason, 'non_json_response');
  assert.equal(htmlCancel, true, 'non-JSON body must be cancelled/discarded');
  assert.equal(htmlTextCalled, false, 'non-JSON body must not be read');

  let largeCancel = false;
  let largeTextCalled = false;
  const oversizedResponse = {
    status: 200,
    headers: {
      get: (name) => {
        const key = name.toLowerCase();
        if (key === 'content-type') return 'application/json';
        if (key === 'content-length') return String(1024 * 1024);
        return null;
      }
    },
    body: { cancel: async () => { largeCancel = true; } },
    text: async () => {
      largeTextCalled = true;
      return '{}';
    }
  };
  const oversized = await collectReadiness({
    env: { MOUNT_MAIL: 'true', MAIL_HEALTH_URL: 'http://mail.test/health' },
    fetchImpl: async () => oversizedResponse
  });
  assert.equal(oversized.services.clawemail.reason, 'response_too_large');
  assert.equal(largeCancel, true, 'oversized body must be cancelled');
  assert.equal(largeTextCalled, false, 'oversized body must not be read via text()');
});

// ---------------------------------------------------------------------------
// 4. CloudSpace restore status contract
// ---------------------------------------------------------------------------

test('effective restore switch mirrors the shell default chain', () => {
  assert.equal(resolveCloudspaceRestoreRequested({ env: {} }), false);
  assert.equal(resolveCloudspaceRestoreRequested({ env: { SUPABASE_RESTORE_ON_START: 'true' } }), true);
  assert.equal(resolveCloudspaceRestoreRequested({ env: { SUPABASE_BACKUP_ENABLED: 'true' } }), true);
  assert.equal(
    resolveCloudspaceRestoreRequested({ env: { SUPABASE_RESTORE_ON_START: '', SUPABASE_BACKUP_ENABLED: 'true' } }),
    true
  );
  assert.equal(
    resolveCloudspaceRestoreRequested({ env: { SUPABASE_RESTORE_ON_START: 'false', SUPABASE_BACKUP_ENABLED: 'true' } }),
    false
  );
});

test('CloudSpace restore status gates readiness: pending/failed/missing/invalid fail, restored/empty pass', async (t) => {
  const filePath = path.join(TEST_TMP, 'restore-status.json');
  const writeStatus = (value) => fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  const iso = '2026-12-01T10:00:00.000Z';

  const baseEnv = {
    MOUNT_SUBSTORE: 'true',
    CLOUDSPACE_HEALTH_URL: 'http://127.0.0.1:9/__cloudspace/health',
    CLOUDSPACE_RESTORE_STATUS_FILE: filePath,
    SUPABASE_RESTORE_ON_START: 'true'
  };
  const healthyFetch = async () => Response.json({ ok: true });

  const restoreFor = async (env = baseEnv) => readCloudspaceRestoreStatus({ env });

  writeStatus({ status: 'pending', reason: 'snapshot_download', updatedAt: iso, secretNote: 'must-not-leak' });
  let restore = await restoreFor();
  assert.deepEqual(
    { requested: restore.requested, ok: restore.ok, status: restore.status, reason: restore.reason },
    { requested: true, ok: false, status: 'pending', reason: 'snapshot_download' }
  );

  writeStatus({ status: 'failed', reason: 'checksum_mismatch', updatedAt: iso });
  restore = await restoreFor();
  assert.equal(restore.ok, false);
  assert.equal(restore.reason, 'checksum_mismatch');

  writeStatus({ status: 'restored', updatedAt: iso });
  restore = await restoreFor();
  assert.equal(restore.ok, true);
  assert.equal(restore.status, 'restored');

  writeStatus({ status: 'empty', updatedAt: iso });
  restore = await restoreFor();
  assert.equal(restore.ok, true, 'first-bucket empty initialization is a valid ready state');

  writeStatus({ status: 'disabled', updatedAt: iso });
  restore = await restoreFor();
  assert.equal(restore.ok, false, 'disabled contradicts an explicit restore request');
  assert.equal(restore.reason, 'restore_disabled');

  writeStatus({ status: 'nonsense', updatedAt: iso });
  assert.equal((await restoreFor()).reason, 'restore_status_invalid');

  writeStatus({ status: 'restored', updatedAt: 'not-a-date' });
  assert.equal((await restoreFor()).reason, 'restore_status_invalid');

  fs.writeFileSync(filePath, '{not json', 'utf8');
  assert.equal((await restoreFor()).reason, 'restore_status_invalid');

  fs.rmSync(filePath, { force: true });
  assert.equal((await restoreFor()).reason, 'restore_status_missing');

  // A hung filesystem read is bounded too: readiness reports missing instead of hanging.
  // The synthetic readFile never settles and holds no real handle, while the readiness read
  // timeout is deliberately unref'd (a readiness probe must never keep the process alive).
  // Hold one ref'd handle for the awaited window only so that unref'd timeout can fire.
  const hungStarted = Date.now();
  const keepAlive = setInterval(() => {}, 1_000);
  let hung;
  try {
    hung = await readCloudspaceRestoreStatus({
      env: baseEnv,
      readFile: () => new Promise(() => {}),
      timeoutMs: 60
    });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(hung.ok, false);
  assert.equal(hung.reason, 'restore_status_missing');
  assert.ok(Date.now() - hungStarted < 1_000, 'restore status read must be bounded');

  // Restore not requested => neutral, file absence must not block readiness.
  const neutral = await restoreFor({ ...baseEnv, SUPABASE_RESTORE_ON_START: 'false' });
  assert.deepEqual(neutral, { requested: false, ok: true, status: 'not_required', reason: 'not_requested' });

  // Compatibility default: SUPABASE_BACKUP_ENABLED=true also requires the status file.
  const backupOnly = await restoreFor({
    ...baseEnv,
    SUPABASE_RESTORE_ON_START: undefined,
    SUPABASE_BACKUP_ENABLED: 'true'
  });
  assert.equal(backupOnly.requested, true);
  assert.equal(backupOnly.reason, 'restore_status_missing');

  // End-to-end: the restore verdict flips /readyz and the public payload stays sanitized.
  resetEnv({
    MOUNT_SUBSTORE: 'true',
    CLOUDSPACE_HEALTH_URL: 'http://127.0.0.1:9/__cloudspace/health',
    CLOUDSPACE_RESTORE_STATUS_FILE: filePath,
    SUPABASE_RESTORE_ON_START: 'true'
  });
  const snapshot = await collectReadiness({ env: process.env, fetchImpl: healthyFetch });
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.services.cloudspace.ok, false);
  assert.equal(snapshot.services.cloudspace.reason, 'restore_status_missing');
  assert.equal(snapshot.services.cloudspace.restore.requested, true);

  writeStatus({ status: 'pending', reason: 'snapshot_download', updatedAt: iso, secretNote: 'must-not-leak' });
  const pending = await collectReadiness({ env: process.env, fetchImpl: healthyFetch });
  assert.equal(pending.ok, false);
  assert.equal(pending.services.cloudspace.restore.status, 'pending');
  const serialized = JSON.stringify(pending);
  assert.ok(!serialized.includes('must-not-leak'), 'restore payload must only expose enum status/reason/updatedAt');
  assert.ok(!serialized.includes(filePath), 'restore payload must not expose the host file path');

  writeStatus({ status: 'restored', updatedAt: iso, secretNote: 'must-not-leak' });
  const restored = await collectReadiness({ env: process.env, fetchImpl: healthyFetch });
  assert.equal(restored.ok, true);
  assert.equal(restored.services.cloudspace.ok, true);

  t.diagnostic('restore status matrix exercised with on-disk fixture under tests/.tmp-remediation');
});

// ---------------------------------------------------------------------------
// 5. iCloud is not globally loopback-locked
// ---------------------------------------------------------------------------

test('iCloud readiness accepts a non-loopback override (all-in-one loopback is only a default)', async () => {
  const env = {
    MOUNT_ICLOUD: 'true',
    ICLOUD_HEALTH_URL: 'http://icloud:8081/api/accounts',
    GATE_PASSWORD: 'fixture-gate-password'
  };
  const targets = buildReadinessTargets({ env });
  assert.equal(targets.icloud.url, 'http://icloud:8081/api/accounts');

  const calls = [];
  const snapshot = await collectReadiness({
    env,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return Response.json({ success: true, data: [] });
    }
  });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(calls.map((call) => call.url), ['http://icloud:8081/api/accounts']);
  assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('claw:fixture-gate-password').toString('base64')}`);

  // Default only when no override exists: documented all-in-one co-located address.
  const defaults = buildReadinessTargets({ env: { MOUNT_ICLOUD: 'true', ICLOUD_PORT: '18081' } });
  assert.equal(defaults.icloud.url, 'http://127.0.0.1:18081/api/accounts');

  // Split-container upstream overrides are honored for the other pre-gate mounts too.
  const derived = buildReadinessTargets({
    env: { MOUNT_MAIL: 'true', MAIL_UPSTREAM: 'http://mail:3100/', MOUNT_SUBSTORE: 'true', SUBSTORE_UPSTREAM: 'http://cloudspace:7861' }
  });
  assert.equal(derived.clawemail.url, 'http://mail:3100/health');
  assert.equal(derived.cloudspace.url, 'http://cloudspace:7861/__cloudspace/health');
});

test('readiness probe helper never exits or signals the process', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  assert.ok(!source.includes('process.exit('), 'app.js must not exit the process from readiness paths');
  assert.ok(!source.includes('process.kill('), 'app.js must not signal child processes from readiness paths');

  const start = source.indexOf('export async function collectReadiness');
  const end = source.indexOf('\n  return { app, monitoring };', start);
  const body = source.slice(start, end > start ? end : undefined);
  assert.ok(body.length > 0);
  assert.ok(!body.includes('process.exit'), 'collectReadiness must not exit the process');
  assert.ok(!body.includes('process.kill'), 'collectReadiness must not signal child processes');
});

// ---------------------------------------------------------------------------
// 6. Static drift guards
// ---------------------------------------------------------------------------

test('banned old Space default and stale five-source wording are gone', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  assert.equal(DEFAULT_CONFIG.searchEndpoint, '');
  assert.ok(!source.includes('echocq-libresearch.hf.space'), 'old banned Space default must not return');
  assert.equal(/five provider layers/.test(source), false);
  assert.match(
    source,
    /eight provider layers: LibreSearch, Search-2api, Grok\/OpenAI-compatible, Tavily, Firecrawl, Perplexity, Serper, and Exa/
  );
});
