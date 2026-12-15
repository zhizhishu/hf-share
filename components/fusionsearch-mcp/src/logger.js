import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { sanitizeErrorMessage } from './providerHealth.js';

const DEFAULT_LIMIT = 120;
const MAX_MEMORY_ENTRIES = 500;
const scopes = new Set(['app', 'admin', 'admin-test', 'config', 'hf-secrets', 'keys', 'monitoring', 'perplexity', 'probe', 'providers', 'security', 'server', 'supabase']);
const providers = new Set(['libresearch', 'search2api', 'apimodel', 'grok', 'tavily', 'firecrawl', 'perplexity', 'serper', 'exa', 'all']);
const statuses = new Set(['up', 'down', 'warning', 'paused', 'ok', 'failed']);
const phases = new Set(['start', 'result', 'finish', 'skipped']);
const sources = new Set(['config-check', 'probe', 'runtime']);
const actions = new Set(['configuration', 'search', 'models', 'initialize', 'scrape', 'pool', 'health', 'call', 'batch', 'search-sh', 'search2api-status', 'apimodel', 'grok', 'tavily-search', 'tavily-fetch', 'fusion-fetch', 'firecrawl-fetch', 'fusion-map', 'perplexity', 'serper', 'exa', 'fusion-models']);
const reasons = new Set(['passed', 'not_configured', 'configuration_only', 'auth_error', 'forbidden', 'billing_required', 'rate_limited', 'upstream_error', 'timeout', 'network_error', 'invalid_response', 'empty_response', 'empty_pool', 'pool_unverified', 'provider_error', 'invalid_input', 'operation_failed', 'models_only', 'handshake_only', 'pool_only',
  'config_error', 'quality_error', 'parameter_error', 'parse_error', 'runtime_error', 'fallback_used']);
const numbers = ['responseTimeMs', 'httpStatus', 'count', 'uptime24hSamples', 'runtime24hSamples', 'probe24hSamples'];
const listeners = new Set();
const entries = [];
let logFilePath = path.join(process.cwd(), 'logs', 'fusionsearch.log');
let directoryReady;
let pendingWrite = Promise.resolve();
let pendingWrites = 0;

export function configureLogger({ logDir = process.env.LOG_DIR } = {}) {
  if (directoryReady) return;
  const targetDir = logDir || path.join(process.cwd(), 'logs');
  logFilePath = path.join(targetDir, 'fusionsearch.log');
  directoryReady = mkdir(targetDir, { recursive: true }).catch(() => {});
}

export function subscribeLogs(listener) {
  if (typeof listener !== 'function') throw new TypeError('Expected log listener');
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRecentMemoryLogs(limit = DEFAULT_LIMIT, filters = {}) {
  return select(entries, limit, filters);
}

export function logEvent(level, scope, message, details = {}) {
  configureLogger();
  const entry = Object.freeze({
    id: randomUUID(),
    ts: new Date().toISOString(),
    level: normalizeLevel(level),
    scope: scopes.has(scope) ? scope : 'app',
    message: redactMessage(message),
    details: Object.freeze(safeDetails(details))
  });
  entries.push(entry);
  if (entries.length > MAX_MEMORY_ENTRIES) entries.shift();
  if (pendingWrites < MAX_MEMORY_ENTRIES) {
    pendingWrites++;
    pendingWrite = pendingWrite.then(() => directoryReady).then(() => appendFile(logFilePath, `${JSON.stringify(entry)}\n`, 'utf8'))
      .catch(() => {}).finally(() => { pendingWrites--; });
  }
  for (const listener of listeners) {
    try { Promise.resolve(listener(entry)).catch(() => {}); } catch { /* logging is advisory */ }
  }
  return entry;
}

export async function readLogEntries({ limit = DEFAULT_LIMIT, level = '', scope = '', q = '' } = {}) {
  configureLogger();
  await pendingWrite;
  const persisted = await readPersistedEntries().catch(() => []);
  const byId = new Map([...persisted, ...entries].map((entry) => [entry.id, entry]));
  return select([...byId.values()].sort((a, b) => a.ts.localeCompare(b.ts)), limit, { level, scope, q }).reverse();
}

export function getLogFilePath() {
  configureLogger();
  return logFilePath;
}

export function matchesLogFilter(entry, { level = '', scope = '', q = '' } = {}) {
  if ((level && level !== entry.level) || (scope && !entry.scope.includes(scope.toLowerCase()))) return false;
  const words = q.trim().slice(0, 120).toLowerCase().split(/\s+/u).filter(Boolean);
  if (!words.length) return true;
  const fields = [entry.ts, entry.level, entry.scope, entry.message, ...Object.values(entry.details || {})].join(' ').toLowerCase();
  return words.every(word => fields.includes(word));
}

function select(rows, limit, filters = {}) {
  const bounded = Math.min(Math.max(Number.parseInt(limit, 10) || DEFAULT_LIMIT, 1), MAX_MEMORY_ENTRIES);
  return rows.filter(entry => matchesLogFilter(entry, filters)).slice(-bounded);
}

async function readPersistedEntries() {
  const raw = await readFile(logFilePath, 'utf8');
  return raw.split(/\r?\n/u).filter(Boolean).flatMap((line, index) => {
    try {
      const row = JSON.parse(line);
      const ts = safeTimestamp(row.ts);
      if (!ts) return [];
      const modern = isLogId(row.id);
      return [{ id: modern ? row.id : `legacy-${index}`, ts, level: normalizeLevel(row.level),
        scope: scopes.has(row.scope) ? row.scope : 'app',
        message: modern ? redactMessage(row.message) : '旧日志（原文与详情已隐藏）',
        details: modern ? safeDetails(row.details) : {} }];
    } catch { return []; }
  });
}

function normalizeLevel(level) {
  return ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info';
}

function redactMessage(value) {
  if (typeof value !== 'string') return '运行记录';
  const text = value.slice(0, 4_096)
    .replace(/\bhttps?:\/\/[^\s<>"']+/giu, (part) => {
      try { const url = new URL(part); return `${url.origin}/[redacted]`; } catch { return '[redacted URL]'; }
    })
    .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]*/giu, 'Cookie: [redacted]')
    .replace(/(?:["']?\b(?:[\w-]*(?:token|secret|password|cookie|api[_-]?key)|authorization)["']?)\s*[:=]\s*(?:Bearer\s+)?(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/giu, '[redacted]')
    .replace(/\b(?:tvly|exa|serper)[-_][\w-]+/giu, '[redacted]');
  return sanitizeErrorMessage(text) || '运行记录';
}

function isLogId(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}

function safeTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) ? value : null;
}

function safeDetails(value) {
  const input = value && typeof value === 'object' ? value : {};
  const safe = {};
  for (const [key, choices] of Object.entries({ provider: providers, status: statuses, source: sources, action: actions, reason: reasons, phase: phases })) {
    if (choices.has(input[key])) safe[key] = input[key];
  }
  if (isLogId(input.batchId)) safe.batchId = input.batchId;
  if (safeTimestamp(input.checkedAt)) safe.checkedAt = input.checkedAt;
  for (const key of numbers) if (Number.isSafeInteger(input[key]) && input[key] >= 0) safe[key] = input[key];
  for (const key of ['uptime24h', 'probe24h', 'runtime24h']) {
    if (input[key] === null || (Number.isFinite(input[key]) && input[key] >= 0 && input[key] <= 100)) safe[key] = input[key];
  }
  return safe;
}
