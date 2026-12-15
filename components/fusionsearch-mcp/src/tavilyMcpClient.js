import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { extractHttpStatus } from './providerHealth.js';

const RETRY_STATUS = new Set([500, 502, 503, 504, 520, 521, 522, 523, 524]);
const MIN_RETRY_BUDGET_MS = 1500;
const CACHE_TTL_MS = 10 * 60_000;
let cache;

// Evict immediately, but drain concurrent calls before closing their shared transport.
function evict(owner, session) {
  if (owner.session === session) owner.session = null;
  clearTimeout(session.expiryTimer);
  if (session.users !== 0) return;
  if (!session.tools) session.setup.abort();
  void Promise.resolve().then(() => session.client.close()).catch(() => {});
}

export function resetTavilyMcpCache() {
  if (cache?.session) evict(cache, cache.session);
  cache = undefined;
}

function createSession(owner, resolved, remaining, { createClient, createTransport, now = Date.now, cacheTtlMs = CACHE_TTL_MS }) {
  const url = new URL(resolved.tavilyMcpUrl);
  const init = { requestInit: { headers: { Authorization: 'Bearer ' + resolved.tavilyMcpToken } } };
  // The transport outlives the first caller. Never bind requestInit to a caller's signal.
  const transport = createTransport ? createTransport(url, init) : new StreamableHTTPClientTransport(url, init);
  const client = createClient ? createClient() : new Client({ name: 'fusionsearch-mcp', version: '1.0.0' });
  const setup = new AbortController();
  const session = { client, setup, users: 0, expiresAt: Infinity };
  session.ready = (async () => {
    const { signal } = setup;
    await client.connect(transport, { signal, timeout: Math.min(remaining(), 15_000) });
    signal.throwIfAborted();
    const listed = await client.listTools(undefined, { signal, timeout: Math.min(remaining(), 20_000) });
    signal.throwIfAborted();
    session.tools = listed?.tools || [];
    session.expiresAt = now() + cacheTtlMs;
    // Bound idle SSE lifetime even when no further calls arrive.
    session.expiryTimer = setTimeout(() => evict(owner, session), cacheTtlMs).unref();
  })();
  session.ready.catch(() => {});
  return session;
}

function canRetry(error, status, reused, toolError) {
  if (RETRY_STATUS.has(status)) return true;
  if (toolError) return false;
  if (status != null) return reused && (status === 404 || status === 410);
  return /fetch failed|network request failed|socket hang up|ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT)|connection (?:closed|lost)|not connected/iu
    .test([error?.code, error?.cause?.code, error?.message ?? error].join(' '));
}

export async function callTavilyMcpTool(resolved, intent, values, timeoutMs, signal, options = {}) {
  signal?.throwIfAborted();
  if (!resolved.tavilyMcpUrl) throw new Error('Tavily MCP URL is not configured');
  if (!resolved.tavilyMcpToken) throw new Error('Tavily MCP bearer token is not configured');

  const { retryDelaysMs = [250, 600], now = Date.now } = options;
  const deadline = now() + Number(timeoutMs ?? 60_000);
  const timeout = new DOMException('Tavily MCP request timed out', 'TimeoutError');
  const remaining = () => {
    const ms = deadline - now();
    if (!Number.isFinite(ms) || ms <= 0) throw timeout;
    return ms;
  };
  const fingerprint = createHash('sha256').update(resolved.tavilyMcpUrl).update('\0')
    .update(resolved.tavilyMcpToken).digest('hex');
  if (cache?.fingerprint !== fingerprint) {
    resetTavilyMcpCache();
    cache = { fingerprint, session: null };
  }
  // A late retry for old credentials must not evict or replace a newer configuration.
  const owner = cache;
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  const requestSignal = controller.signal;
  const timer = setTimeout(() => controller.abort(timeout), remaining());
  signal?.addEventListener('abort', abort, { once: true });
  // Bound waits even for a pending shared handshake, or a transport ignoring cancellation.
  const stopped = new Promise((_, reject) => {
    requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true });
  });
  stopped.catch(() => {});
  try {
    for (let attempt = 0; ; attempt++) {
      requestSignal.throwIfAborted();
      if (owner.session && now() >= owner.session.expiresAt) evict(owner, owner.session);
      const reused = Boolean(owner.session?.tools);
      const session = owner.session ??= createSession(owner, resolved, remaining, options);
      session.users++;
      let toolError = false;
      let delay;
      let failure;
      try {
        await Promise.race([session.ready, stopped]);
        requestSignal.throwIfAborted();
        const tool = selectTavilyMcpTool(session.tools, intent, resolved);
        const result = await Promise.race([
          session.client.callTool(
            { name: tool.name, arguments: buildTavilyMcpArguments(tool, intent, values) },
            undefined,
            { signal: requestSignal, timeout: remaining() }
          ),
          stopped
        ]);
        requestSignal.throwIfAborted();
        remaining();
        if (result?.isError) {
          toolError = true;
          throw new Error(extractMcpErrorText(result) || 'Tavily MCP tool ' + tool.name + ' returned an error');
        }
        return { toolName: tool.name, payload: extractMcpPayload(result) };
      } catch (error) {
        const status = extractHttpStatus(error);
        if ((!toolError || status != null) && (!requestSignal.aborted || session.users === 1)) {
          evict(owner, session);
        }
        requestSignal.throwIfAborted();
        delay = retryDelaysMs[attempt];
        if (attempt >= 2 || delay == null || !canRetry(error, status, reused, toolError)
          || remaining() - delay < MIN_RETRY_BUDGET_MS) throw error;
        failure = error;
      } finally {
        session.users--;
        if (owner !== cache || owner.session !== session) evict(owner, session);
      }
      await sleep(delay, undefined, { signal: requestSignal });
      if (remaining() < MIN_RETRY_BUDGET_MS) throw failure;
    }
  } catch (error) {
    requestSignal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function selectTavilyMcpTool(tools, intent, resolved) {
  const overrideKey = {
    search: 'tavilyMcpSearchTool',
    extract: 'tavilyMcpExtractTool',
    map: 'tavilyMcpMapTool'
  }[intent];
  const override = (resolved[overrideKey] || '').trim();
  if (override) {
    const matched = tools.find((tool) => tool.name === override);
    if (matched) return matched;
    throw new Error(`Tavily MCP tool "${override}" was not found. Available tools: ${tools.map((tool) => tool.name).join(', ') || 'none'}`);
  }

  const exactNames = {
    search: ['tavily_search', 'search', 'web_search'],
    extract: ['tavily_extract', 'extract', 'web_fetch', 'fetch', 'scrape'],
    map: ['tavily_map', 'map', 'web_map', 'site_map']
  }[intent];
  const exact = tools.find((tool) => exactNames.includes(tool.name));
  if (exact) return exact;

  const hints = {
    search: ['search'],
    extract: ['extract', 'fetch', 'scrape'],
    map: ['map', 'crawl']
  }[intent];
  const scored = tools
    .map((tool) => ({
      tool,
      score: hints.reduce((sum, hint) => sum + (tool.name.toLowerCase().includes(hint) ? 1 : 0), 0)
    }))
    .sort((a, b) => b.score - a.score);
  if (scored[0]?.score > 0) return scored[0].tool;

  throw new Error(`No Tavily MCP ${intent} tool found. Available tools: ${tools.map((tool) => tool.name).join(', ') || 'none'}`);
}

function buildTavilyMcpArguments(tool, intent, values) {
  const props = tool?.inputSchema?.properties || {};
  const hasSchema = Object.keys(props).length > 0;
  const args = {};
  const set = (aliases, value) => {
    if (value === undefined || value === null || value === '') return;
    const key = hasSchema ? aliases.find((alias) => Object.hasOwn(props, alias)) : aliases[0];
    if (key) args[key] = value;
  };

  if (intent === 'search') {
    set(['query', 'q', 'searchQuery'], values.query);
    set(['max_results', 'maxResults', 'limit', 'count', 'num_results'], values.maxResults);
    set(['search_depth', 'searchDepth'], 'advanced');
    set(['include_raw_content', 'includeRawContent'], false);
    set(['include_answer', 'includeAnswer'], false);
  } else if (intent === 'extract') {
    if (hasSchema && Object.hasOwn(props, 'urls')) {
      args.urls = [values.url];
    } else {
      set(['url', 'uri'], values.url);
      set(['urls'], [values.url]);
    }
    set(['format'], 'markdown');
  } else if (intent === 'map') {
    set(['url', 'uri'], values.url);
    set(['instructions'], values.instructions);
    set(['max_depth', 'maxDepth'], values.maxDepth);
    set(['max_breadth', 'maxBreadth'], values.maxBreadth);
    set(['limit', 'maxResults'], values.limit);
    set(['timeout'], values.timeout);
  }

  return args;
}

function extractMcpPayload(result) {
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const texts = Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text.trim())
        .filter(Boolean)
    : [];
  for (const text of texts) {
    try {
      return JSON.parse(text);
    } catch {
      // Keep looking for structured JSON text before falling back to plain text.
    }
  }
  return texts.length === 1 ? { text: texts[0] } : { content: texts, text: texts.join('\n') };
}

function extractMcpErrorText(result) {
  return Array.isArray(result?.content)
    ? result.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n')
        .trim()
    : '';
}
