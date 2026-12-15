const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const byId = (id) => document.getElementById(id);
const text = (id, value) => { if (byId(id)) byId(id).textContent = value; };
const make = (tag, value = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
};
const button = (label, className = 'soft-button') => {
  const node = make('button', label, className);
  node.type = 'button';
  return node;
};
const live = (value = '') => {
  const node = make('p', value, 'inline-hint');
  node.setAttribute('role', 'status');
  return node;
};
const readValue = (node) => node.type === 'checkbox' ? node.checked : node.value.trim();
const defaults = { channels: 'libresearch', status: 'monitoring', access: 'client', security: 'session' };
const providers = {
  libresearch: { name: 'LibreSearch', purpose: '检索通用网页，不抓取正文。', fields: { searchEndpoint: 'searchEndpoint', categories: 'defaultParams.categories', language: 'defaultParams.language', safesearch: 'defaultParams.safesearch', timeRange: 'defaultParams.time_range' }, keys: [] },
  search2api: { name: 'Search-2api', purpose: '用于对话检索；重要结论应交叉核对。', fields: { searchShEndpoint: 'searchShChatEndpoint' }, keys: ['search2apiBearer', 'search2apiCookie'] },
  apimodel: {
    name: 'API Model', purpose: '原生联网搜索，并交叉核对各渠道证据后汇总。',
    fields: {
      apiModelUrl: 'fusion.apiModelUrl', apiModel: 'fusion.apiModel', apiModelWebSearch: 'fusion.apiModelWebSearch',
      apiModelFallbackUrl: 'fusion.apiModelFallbackUrl', apiModelFallbackModel: 'fusion.apiModelFallbackModel'
    },
    keys: ['apiModelKey', 'apiModelFallbackKey'], billed: true
  },
  tavily: { name: 'Tavily', purpose: '检索、抽取正文或查看站点地图；避免无节制批量调用。', fields: { tavilyEnabled: 'fusion.tavilyEnabled', tavilyProvider: 'fusion.tavilyProvider', tavilyApiUrl: 'fusion.tavilyApiUrl', tavilyMcpUrl: 'fusion.tavilyMcpUrl', tavilyMcpSearchTool: 'fusion.tavilyMcpSearchTool', tavilyMcpExtractTool: 'fusion.tavilyMcpExtractTool', tavilyMcpMapTool: 'fusion.tavilyMcpMapTool' }, keys: ['tavilyApiKey', 'tavilyMcpToken'], billed: true },
  firecrawl: { name: 'Firecrawl', purpose: '用于抓取正文，不是搜索引擎。', fields: { firecrawlApiUrl: 'fusion.firecrawlApiUrl' }, keys: ['firecrawlApiKey'], billed: true },
  perplexity: { name: 'Perplexity', purpose: '用于带来源的问答；登录凭据过期后需更新。', fields: { perplexityModelSelect: 'perplexityModel' }, keys: [] },
  serper: { name: 'Serper', purpose: '用于查找 Google 搜索结果，避免高频批量测试。', fields: { serperApiUrl: 'serper.serperApiUrl' }, keys: ['serperApiKey'], billed: true },
  exa: { name: 'Exa', purpose: '按语义查找相关网页，适合补充关键词检索。', fields: { exaApiUrl: 'exa.exaApiUrl' }, keys: ['exaApiKey'], billed: true }
};
const ids = Object.keys(providers);
const providerRoles = { libresearch: '网页检索', search2api: '对话检索', apimodel: '联网与汇总大脑', tavily: '搜索与正文', firecrawl: '网页抓取', perplexity: '研究问答', serper: '搜索索引', exa: '语义搜索' };
const providerRole = (id, item) => item?.profile?.typeZh || providerRoles[id];
const pairedGroups = ['access', 'security'];
const aliases = {
  libresearch: 'channels:libresearch', search2api: 'channels:search2api', fusion: 'channels:keys', keys: 'channels:keys',
  apimodel: 'channels:apimodel', prompt: 'channels:prompt', tavily: 'channels:tavily', firecrawl: 'channels:firecrawl',
  preview: 'tests:libresearch-test', search: 'tests:libresearch-test', 'fusion-test': 'tests:apimodel-test', fetch: 'tests:tavily-test',
  runtime: 'status:runtime', monitoring: 'status:monitoring'
};
// Restrict reveal to previously exposed key-center rows, excluding management and pool credentials.
const revealIds = new Set(['libresearchEndpoint', 'search2apiBearer', 'search2apiCookie', 'search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy', 'apiModelUrl', 'apiModel', 'apiModelKey', 'apiModelFallbackUrl', 'apiModelFallbackModel', 'tavilyApiKey', 'tavilyMcpToken', 'firecrawlApiKey', 'serperApiUrl', 'serperApiKey', 'exaApiUrl', 'exaApiKey', 'mcpAuthToken']);
const keyMeta = {
  search2apiBearer: ['接口访问密钥', true], search2apiCookie: ['上游登录 Cookie', false, true],
  apiModelKey: ['API Model 访问密钥', true], apiModelFallbackKey: ['API Model 备用密钥（仅写入）', true],
  tavilyApiKey: ['官方接口密钥', true], tavilyMcpToken: ['转接服务令牌', true],
  firecrawlApiKey: ['Firecrawl 访问密钥', true], serperApiKey: ['Serper 访问密钥', true], exaApiKey: ['Exa 访问密钥', true],
  search2apiBaseUrl: ['Search-2api 代理出口', false, true], searxngEngineProxy: ['LibreSearch 引擎代理', false, true],
  searxngProxy: ['LibreSearch 全局代理', false, true], adminToken: ['管理口令', false], mcpAuthToken: ['MCP 访问密钥', true]
};
const hfVariables = {
  apiModelUrl: 'API_MODEL_URL', apiModel: 'API_MODEL', apiModelWebSearch: 'API_MODEL_WEB_SEARCH',
  apiModelFallbackUrl: 'API_MODEL_FALLBACK_URL', apiModelFallbackModel: 'API_MODEL_FALLBACK_MODEL',
  serperApiUrl: 'SERPER_API_URL', exaApiUrl: 'EXA_API_URL'
};
const hfKeyNames = {
  search2apiBearer: 'SEARCH_SH_API_KEY', search2apiCookie: 'SEARCH_SH_COOKIE', apiModelKey: 'API_MODEL_KEY',
  apiModelFallbackKey: 'API_MODEL_FALLBACK_KEY',
  tavilyApiKey: 'TAVILY_API_KEY', tavilyMcpToken: 'TAVILY_MCP_TOKEN', firecrawlApiKey: 'FIRECRAWL_API_KEY',
  serperApiKey: 'SERPER_API_KEY', exaApiKey: 'EXA_API_KEY', search2apiBaseUrl: 'SEARCH_SH_BASE_URL',
  searxngEngineProxy: 'SEARXNG_ENGINE_PROXY_URL', searxngProxy: 'SEARXNG_PROXY_URL', adminToken: 'ADMIN_TOKEN', mcpAuthToken: 'MCP_AUTH_TOKEN',
  ...hfVariables
};
const panelMap = new Map();
const workspace = new Map();
const keyViews = new Map();
const baseline = new Map();
const pendingSync = new Set(); // Non-secret config field IDs only.
const workbench = $('.workbench');
let route = 'channels:libresearch';
let appliedHash = ''; // Last hash actually shown; restore it if history moves during a write.
let routeVersion = 0;
let sessionVersion = 0;
let allowed = false;
let persistence = {};
let keyStatus = new Map();
let providerStatus = new Map();
let configLoaded = false;
let providerApi = false;
let statusRead = 0;
let configRead = 0;
let reveal = null;
let activeWrite = false;
let modelOptions = ['muse-ember-1.1', 'gpt-6-luna', 'gpt-5.6-luna'];
let toastTimer;
let nextCredentialEditor = 0;
let activeProbe = null;
let liveLogs = null;
const maxLogRows = 500;

function notify(message, kind = '') {
  const host = byId('toastHost');
  host.replaceChildren(make('div', message, `toast-item ${kind}`));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => host.replaceChildren(), 4200);
}

function status(message, kind = '') {
  const node = byId('runtimeStatus');
  node.textContent = message;
  node.classList.toggle('ok', kind === 'ok');
  node.classList.toggle('fail', kind === 'fail');
}

async function request(url, { method = 'GET', body, signal, cache } = {}) {
  const session = sessionVersion;
  const response = await fetch(url, {
    method, signal, cache, credentials: 'same-origin',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  if (response.status === 401 && session === sessionVersion && !url.endsWith('/login') && !signal?.aborted) lockSession();
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== 'object') {
    const error = new Error('管理接口未确认操作结果');
    error.status = response.status;
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}

function context() {
  const version = routeVersion;
  const session = sessionVersion;
  return () => allowed && version === routeVersion && session === sessionVersion;
}

function endReveal() {
  if (!reveal) return;
  const old = reveal;
  reveal = null;
  old.controller.abort();
  clearTimeout(old.timer);
  old.view.card.classList.remove('revealed');
  old.view.code.textContent = old.view.mask;
  old.view.eye.textContent = '查看';
  old.view.eye.setAttribute('aria-pressed', 'false');
  old.view.copy.hidden = true;
  old.value = '';
}

function clearTransient() {
  endReveal();
  $$('[data-transient]').forEach((node) => { node.value = ''; });
  $$('.key-clear-box').forEach((node) => { node.checked = false; });
  for (const views of keyViews.values()) for (const view of views) view.closeEditor?.();
  $$('.test-feedback').forEach(resetTestResult);
  $$('.key-feedback').forEach((node) => { node.textContent = ''; });
  workspace.forEach((entry) => { entry.report.textContent = ''; });
  text('perplexityCookieHint', '需要云端写回配置；是否热更新以返回结果为准。');
}

async function toggleReveal(view) {
  if (!allowed || activeWrite || !revealIds.has(view.id) || !view.canReveal || !view.configured || view.card.closest('[hidden]')) return;
  if (reveal?.view === view) { endReveal(); return; }
  endReveal();
  const current = context();
  const selected = { view, controller: new AbortController(), value: '' };
  reveal = selected;
  view.eye.textContent = '取消查看';
  try {
    const payload = await request('/api/admin/keys/reveal', { signal: selected.controller.signal, cache: 'no-store' });
    if (reveal !== selected || !current() || !view.card.isConnected) return;
    const value = payload.ok === true && Object.hasOwn(payload.values || {}, view.id) ? payload.values[view.id] : null;
    if (typeof value !== 'string' || !value) { endReveal(); view.feedback.textContent = '无可查看的值。'; return; }
    selected.value = value;
    selected.deadline = Date.now() + 30_000;
    selected.timer = setTimeout(() => { if (reveal === selected) endReveal(); }, 30_000);
    view.code.textContent = selected.value;
    view.card.classList.add('revealed');
    view.eye.textContent = '隐藏';
    view.eye.setAttribute('aria-pressed', 'true');
    view.copy.hidden = false;
    view.feedback.textContent = '';
  } catch {
    if (reveal === selected) { endReveal(); view.feedback.textContent = '未能读取该项，请重试。'; }
  }
}

function checkRevealDeadline() {
  if (reveal?.deadline && Date.now() >= reveal.deadline) endReveal();
}

document.addEventListener('visibilitychange', checkRevealDeadline);
window.addEventListener('pagehide', () => { ++routeVersion; stopLiveLogs(); clearTransient(); });
window.addEventListener('pageshow', () => { if (allowed) ensureLiveLogs(); });

function createKeyView(id, { edit = false, revealable = false, label = keyMeta[id]?.[0] || id } = {}) {
  const card = make('article', '', 'key-status-card');
  card.dataset.keyId = id;
  const title = make('strong', label);
  const code = make('code', '尚未读取');
  const controls = make('div', '', 'key-actions');
  const eye = button('查看');
  eye.setAttribute('aria-label', `查看或隐藏${label}`);
  eye.setAttribute('aria-pressed', 'false');
  eye.hidden = true;
  const copy = button('复制');
  copy.setAttribute('aria-label', `复制${label}`);
  copy.hidden = true;
  const feedback = live();
  feedback.classList.add('key-feedback');
  const view = { id, card, title, code, eye, copy, feedback, canReveal: revealable, mask: '尚未读取' };
  if (revealable) {
    controls.append(eye, copy);
    eye.addEventListener('click', () => void toggleReveal(view));
    copy.addEventListener('click', async () => {
      checkRevealDeadline();
      if (reveal?.view !== view || !reveal.value || !allowed || card.closest('[hidden]')) return;
      const selected = reveal;
      try {
        await navigator.clipboard.writeText(selected.value);
        if (reveal === selected) feedback.textContent = '已复制，请妥善处理剪贴板。';
      } catch { if (reveal === selected) feedback.textContent = '无法复制，请检查浏览器权限。'; }
    });
  }
  const well = make('div', '', 'credential-well');
  well.append(code, controls);
  card.append(title, well);
  if (edit) {
    const editor = make('div', '', 'credential-editor');
    editor.id = `credential-editor-${++nextCredentialEditor}`;
    const change = button('更换', 'soft-button credential-toggle');
    change.setAttribute('aria-expanded', 'false');
    change.setAttribute('aria-controls', editor.id);
    change.setAttribute('aria-label', `更换 ${label}`);
    editor.hidden = true;
    controls.append(change);
    const labelNode = make('label', '', 'field');
    const input = make('input');
    input.type = 'password';
    input.autocomplete = 'new-password';
    input.dataset.transient = '';
    input.placeholder = '留空不改';
    labelNode.append(make('span', `更换 ${label}`), input);
    editor.append(labelNode);
    view.input = input;
    if (keyMeta[id]?.[1]) {
      const clearLabel = make('label', '', 'check-row');
      const clear = make('input', '', 'key-clear-box');
      clear.type = 'checkbox';
      clearLabel.append(clear, make('span', '清除运行时值（不会删除云端值）'));
      editor.append(clearLabel);
      view.clear = clear;
    }
    if (keyMeta[id]?.[2]) editor.append(make('small', '仅支持写回云端，确认写入后须重启。'));
    view.closeEditor = () => {
      editor.hidden = true;
      change.setAttribute('aria-expanded', 'false');
      change.setAttribute('aria-label', `更换 ${label}`);
      change.textContent = '更换';
      input.value = '';
      if (view.clear) view.clear.checked = false;
    };
    change.addEventListener('click', () => {
      if (!allowed || activeWrite) return;
      if (!editor.hidden) { view.closeEditor(); return; }
      endReveal();
      editor.hidden = false;
      change.setAttribute('aria-expanded', 'true');
      change.setAttribute('aria-label', `取消更换 ${label}`);
      change.textContent = '取消更换';
      input.focus();
    });
    card.append(editor);
  }
  card.append(feedback);
  if (!keyViews.has(id)) keyViews.set(id, []);
  keyViews.get(id).push(view);
  return view;
}

function updateKeyViews() {
  endReveal();
  for (const [id, views] of keyViews) {
    const item = keyStatus.get(id);
    for (const view of views) {
      view.configured = item?.configured === true;
      view.mask = item ? (view.configured ? item.masked || '已配置（隐藏）' : '未设置') : '尚未读取';
      view.code.textContent = view.mask;
      view.eye.hidden = !view.canReveal || !view.configured;
      view.card.classList.toggle('configured', view.configured);
    }
  }
}

function applyKeyStatus(rows = []) {
  for (const row of rows) keyStatus.set(row.id, row);
  updateKeyViews();
}

function hfOptions() {
  const block = make('div', '', 'sync-options');
  const label = make('label', '', 'check-row');
  const toggle = make('input');
  toggle.type = 'checkbox';
  toggle.checked = true;
  label.append(toggle, make('span', '同时尝试同步支持写回的项目'));
  const tokenLabel = make('label', '', 'field');
  const token = make('input');
  token.type = 'password';
  token.autocomplete = 'new-password';
  token.dataset.transient = '';
  tokenLabel.classList.add('temporary-hf-token');
  tokenLabel.append(make('span', '临时写回令牌'), token);
  const syncVisibility = () => {
    tokenLabel.hidden = !toggle.checked || persistence.hf === true;
    if (tokenLabel.hidden) token.value = '';
  };
  toggle.addEventListener('change', syncVisibility);
  block.addEventListener('hf-readiness', syncVisibility);
  block.append(label, tokenLabel);
  return { block, toggle, token };
}

function readEdit(view) {
  const value = view.input?.value.trim();
  if (view.clear?.checked) return { id: view.id, clear: true };
  return value ? { id: view.id, value } : null;
}

function remoteResult(sync) {
  if (!sync || typeof sync.requested !== 'boolean') return '云端写回结果未知';
  if (!sync.requested) return '本次未写回云端';
  const written = sync.updatedKeys?.length || 0;
  const failed = (sync.failedKeys || sync.results?.filter((item) => item.ok === false).map((item) => item.key) || []).length;
  if (sync.ok === true && written > 0 && !failed) return `云端已确认写入 ${written} 项`;
  if (written) return `云端已确认写入 ${written} 项，另有 ${failed || '部分'} 项未确认`;
  return '云端写回未成功，请检查云端配置或权限';
}

function confirmedWrite(sync, key) {
  return Boolean(key && sync?.requested === true && sync.updatedKeys?.includes(key));
}

function describeEdit(edit, reply) {
  const changed = reply.changed?.includes(edit.id);
  const written = confirmedWrite(reply.hfSync, hfKeyNames[edit.id]);
  if (!changed) return { message: '未确认更改，保留输入', retain: true };
  if (reply.envOnlyChanged?.includes(edit.id) || keyMeta[edit.id]?.[2]) {
    return written ? { message: '已写入云端，重启后生效' } : { message: '未确认云端写入，未在运行中生效', retain: true };
  }
  if (edit.clear) return { message: '已清除运行时值；未删除云端值' };
  if (reply.hfSync?.requested === true && !written) return { message: '运行时已更新，云端未确认；可重试同步', retain: true };
  return { message: written ? '运行时已更新，云端已写入' : '运行时已更新，未确认重启后保留' };
}

async function saveEdits(edits, sync, report, current, rotate = false) {
  const writeHf = sync.toggle.checked;
  const session = sessionVersion;
  const reply = await request('/api/admin/keys', {
    method: 'PUT', body: { edits, writeHf, hfToken: writeHf ? sync.token.value.trim() || undefined : undefined, ...(rotate ? { rotateSessionSecret: true } : {}) }
  });
  if (reply.ok !== true) throw new Error('未确认密钥更改');
  if (reply.adminRequiresLogin && session === sessionVersion) {
    const confirmed = rotate ? '会话已重置' : (reply.changed?.includes('adminToken') ? '管理口令已更新，会话已重置' : '会话已失效');
    lockSession(`${confirmed}；${remoteResult(reply.hfSync)}。请重新登录。`);
    return null;
  }
  if (!current()) return null;
  ++configRead;
  applyKeyStatus(reply.keyStatus || []);
  if (typeof reply.auth?.mcpAuthEnabled === 'boolean') text('mcpAuthState', reply.auth.mcpAuthEnabled ? '已启用' : '未启用');
  report.textContent = remoteResult(reply.hfSync);
  return reply;
}

async function singleKeySave(view, sync, current) {
  const edit = readEdit(view);
  if (!edit) { view.feedback.textContent = '没有要提交的更改。'; return; }
  if (keyMeta[view.id]?.[2] && !sync.toggle.checked) { view.feedback.textContent = '此项必须启用云端写回。'; return; }
  endReveal();
  const reply = await saveEdits([edit], sync, view.feedback, current);
  if (!reply || !current()) return;
  const outcome = describeEdit(edit, reply);
  view.feedback.textContent = `${outcome.message}。`;
  if (!outcome.retain) { view.closeEditor(); sync.token.value = ''; }
  await refreshAfterWrite(current);
}

function action(node, report, run, { write = false, section } = {}) {
  node.addEventListener('click', async () => {
    if (!allowed) return;
    if (write && activeWrite) { report.textContent = '另一次保存正在进行，请稍后重试。'; return; }
    const current = context();
    const panel = panelMap.get(route);
    const inputs = write ? $$('input, select, textarea', panel.closest('.paired-workspace') || panel).filter((input) => !input.disabled) : [];
    if (write) {
      endReveal();
      activeWrite = true;
      inputs.forEach((input) => { input.disabled = true; });
    }
    if (section) section.saving = true;
    node.disabled = true;
    try { await run(current); }
    catch {
      if (current()) {
        const message = write ? '操作结果未确认；输入保留，请核对状态后重试。' : '未能完成操作，请重试。';
        if (report.classList.contains('test-feedback')) setTestResult(report, message, 'down');
        else if (report.id !== 'runtimeStatus') report.textContent = message;
        if (report.id === 'runtimeStatus') notify(message);
        if (write) await refreshAfterWrite(current);
      }
    } finally {
      if (section) section.saving = false;
      node.disabled = section ? !allowed || !configLoaded : node.id === 'refreshConfig' && !allowed;
      if (write) {
        // A hashchange may still be queued when the write finishes. Restore before unlocking.
        if (current() && window.location.hash !== appliedHash) blockWriteNavigation();
        activeWrite = false;
        inputs.forEach((input) => { input.disabled = false; });
      }
    }
  });
}

function fieldValue(path, cfg) {
  return path.split('.').reduce((value, key) => value?.[key], cfg);
}

function setField(name, value) {
  const node = byId(name);
  if (node.type === 'checkbox') node.checked = Boolean(value);
  else {
    if (name === 'perplexityModelSelect' && value && ![...node.options].some((option) => option.value === value)) {
      const option = make('option', value);
      option.value = value;
      node.append(option);
    }
    node.value = value == null ? '' : String(value);
  }
  if (name === 'tavilyProvider') renderTavily();
  if (name === 'apiModel') renderApiModel();
}

function readinessLabel(value) {
  return value === true ? '已配置' : value === false ? '未配置' : '未知';
}

function persistenceSpecs() {
  const grid = make('dl', '', 'spec-grid persistence-specs');
  for (const [label, value, key] of [
    ['生效时机', '以保存结果为准'], ['远程备份', '未知', 'backup'],
    ['云端写回', '未知', 'sync'], ['重启保留', '须核对实际写回或恢复结果']
  ]) {
    const item = make('div');
    const detail = make('dd', value);
    if (key) detail.dataset.persistenceField = key;
    item.append(make('dt', label), detail);
    grid.append(item);
  }
  return grid;
}

function renderPersistence(flags) {
  const backup = readinessLabel(flags?.supabaseBackupEnabled);
  const sync = readinessLabel(flags?.hfSecretSyncReady);
  $$('[data-persistence-field="backup"]').forEach((node) => { node.textContent = backup; });
  $$('[data-persistence-field="sync"]').forEach((node) => { node.textContent = sync; });
  text('persistenceStatus', `远程备份：${backup} · 云端写回：${sync}。这是配置状态，不代表保存、写回或恢复已完成。`);
}

function readConfig(cfg, { initial = false } = {}) {
  const mappings = [...Object.values(providers).map((row) => row.fields), { apiModelSystemPrompt: 'fusion.apiModelSystemPrompt' }];
  for (const mapping of mappings) for (const [name, path] of Object.entries(mapping)) {
    const node = byId(name);
    const previous = baseline.get(name);
    const value = fieldValue(path, cfg);
    if (initial || !baseline.has(name) || (previous === readValue(node) && !pendingSync.has(name))) {
      setField(name, value);
      baseline.set(name, readValue(node));
    } else {
      baseline.set(name, node.type === 'checkbox' ? Boolean(value) : String(value ?? '').trim());
    }
  }
  persistence = {
    hf: cfg.persistence?.hfSecretSyncReady ?? cfg.hfSecrets?.canWrite
  };
  renderPersistence(cfg.persistence);
  const hf = readinessLabel(cfg.persistence?.hfSecretSyncReady);
  text('hfSpaceIdState', cfg.hfSecrets?.spaceId || '未配置');
  text('hfCanWriteState', hf);
  text('currentOriginState', window.location.origin);
  text('configPath', cfg.runtimeConfigPath || '仅运行时');
  text('configPathMirror', cfg.runtimeConfigPath || '仅运行时');
  text('search2apiProjectUrl', cfg.searchShProjectUrl || '未配置');
  text('search2apiBaseUrl', cfg.searchShBaseUrl || '未配置');
  text('keyState', cfg.hasSearchShApiKey ? '已配置' : '未配置');
  const sources = [['API Model', cfg.fusion?.hasApiModelKey], ['Tavily', cfg.fusion?.hasTavilyCredentials], ['Firecrawl', cfg.fusion?.hasFirecrawlApiKey], ['Perplexity', cfg.perplexityConfigured], ['Serper', cfg.serper?.hasSerperAccess], ['Exa', cfg.exa?.hasExaAccess]];
  text('fusionKeyState', sources.filter(([, configured]) => configured).map(([name]) => name).join('、') || '暂无');
  text('perplexityCookieState', cfg.perplexityCookieConfigured ? '已配置（不显示明文）' : '未配置');
  text('perplexityConfiguredState', cfg.perplexityConfigured ? '已配置' : '未配置');
  const apiModelEnv = Object.keys(providers.apimodel.fields).filter((id) => cfg.envOverrides?.[id]);
  byId('apiModelEnvLock').hidden = !apiModelEnv.length;
  text('apiModelEnvLock', '部分设置来自环境变量。若未成功写回，重启后可能恢复原值。');
  applyKeyStatus(cfg.keyStatus || []);
  $$('.sync-options').forEach((node) => node.dispatchEvent(new Event('hf-readiness')));
  const legacyTokenField = byId('securityHfTokenField');
  legacyTokenField.hidden = persistence.hf === true || !byId('syncSecurityHfSecrets').checked;
  if (legacyTokenField.hidden) byId('securityHfToken').value = '';
  byId('securityHfReady').hidden = persistence.hf !== true;
  configLoaded = true;
  workspace.forEach((section) => { if (!section.saving) section.save.disabled = false; });
}

async function loadConfig(current, initial = false) {
  const read = ++configRead;
  const cfg = await request('/api/admin/config');
  if (!current() || read !== configRead) return;
  readConfig(cfg, { initial });
}

function configPatch(mapping, names) {
  const patch = {};
  for (const name of names) {
    const path = mapping[name];
    const value = readValue(byId(name));
    const [, property] = path.split('.');
    if (path.startsWith('defaultParams.')) (patch.defaultParams ||= {})[property] = value;
    else patch[property || path] = value;
  }
  return patch;
}

async function saveWorkspace(section, current) {
  if (!configLoaded) { section.report.textContent = '请先读取设置。'; return; }
  endReveal();
  const { mapping, editors, sync, report } = section;
  const changed = Object.keys(mapping).filter((id) => baseline.get(id) !== readValue(byId(id)) || (sync?.toggle.checked && pendingSync.has(id)));
  if (changed.some((id) => {
    const node = byId(id);
    const value = readValue(node);
    if (!value) return id === 'apiModel' || id === 'searchEndpoint';
    return node.type === 'url' && !validHttpUrl(value);
  })) {
    report.textContent = '请检查必填地址或模型顺序。';
    return;
  }
  const edits = editors.map(readEdit).filter(Boolean);
  const skipped = edits.filter((edit) => keyMeta[edit.id]?.[2] && !sync?.toggle.checked);
  const keyEdits = edits.filter((edit) => !skipped.includes(edit));
  const variableNames = changed.filter((id) => hfVariables[id] && sync?.toggle.checked && readValue(byId(id)));
  for (const id of variableNames) keyEdits.push({ id, value: readValue(byId(id)) });
  const configNames = changed.filter((id) => !variableNames.includes(id));
  const messages = skipped.length ? ['仅云端项目未提交：请启用写回。'] : [];
  if (!configNames.length && !keyEdits.length) { report.textContent = messages.join(' ') || '没有要提交的更改。'; return; }
  report.textContent = '正在提交本页更改…';
  let retainToken = false;
  let reread = false;
  if (configNames.length) {
    const expected = configPatch(mapping, configNames);
    try {
      const response = await request('/api/admin/config', { method: 'PUT', body: expected });
      if (!current()) return;
      ++configRead;
      if (response.ok === false) throw new Error('未确认设置更改');
      const acknowledged = configNames.filter((id) => {
        const actual = fieldValue(mapping[id], response);
        const sent = readValue(byId(id));
        const normalizesEmpty = ['apiModelSystemPrompt', 'tavilyApiUrl', 'firecrawlApiUrl', 'serperApiUrl', 'exaApiUrl'].includes(id);
        return actual !== undefined && (actual === sent || (sent === '' && normalizesEmpty));
      });
      for (const id of acknowledged) {
        const value = fieldValue(mapping[id], response);
        setField(id, value);
        baseline.set(id, readValue(byId(id)));
        if (hfVariables[id]) pendingSync.delete(id);
      }
      if (acknowledged.length) messages.push(`设置：服务已确认 ${acknowledged.length} 项；重启后是否保留未确认。`);
      if (acknowledged.length < configNames.length) messages.push('部分设置结果未确认，保留输入。');
      reread = true;
    } catch { if (current()) messages.push('设置结果未确认，保留输入；请核对后重试。'); reread = true; }
  }
  if (!current()) return;
  if (keyEdits.length) {
    try {
      const reply = await saveEdits(keyEdits, sync, report, current);
      if (!reply || !current()) return;
      messages.push(`密钥及写回：${remoteResult(reply.hfSync)}。`);
      for (const edit of keyEdits) {
        const outcome = describeEdit(edit, reply);
        const view = editors.find((row) => row.id === edit.id);
        const label = view?.title.textContent || byId(edit.id)?.closest('label')?.querySelector('span')?.textContent || '接口设置';
        messages.push(`${label}：${outcome.message}。`);
        if (outcome.retain) retainToken = true;
        else if (view) view.closeEditor();
        if (!view && reply.changed?.includes(edit.id)) {
          baseline.set(edit.id, edit.value);
          if (outcome.retain) pendingSync.add(edit.id);
          else pendingSync.delete(edit.id);
        }
      }
      reread = true;
    } catch {
      if (current()) messages.push('密钥更改结果未确认，保留输入；请核对后重试。');
      retainToken = true;
      reread = true;
    }
  }
  if (!current()) return;
  if (sync && !retainToken && !skipped.length) sync.token.value = '';
  report.textContent = messages.join(' ');
  if (reread) await refreshAfterWrite(current);
}

function validHttpUrl(value) {
  try { return ['https:', 'http:'].includes(new URL(value).protocol); }
  catch { return false; }
}

async function refreshAfterWrite(current) {
  const results = await Promise.allSettled([loadConfig(current), loadProviderStatus(current)]);
  if (current() && results.some((item) => item.status === 'rejected')) notify('部分状态未能回读，可点击刷新。');
}

function renderTavily() {
  const provider = byId('tavilyProvider').value || 'rest';
  $$('input[name="tavilyProviderChoice"]').forEach((choice) => { choice.checked = choice.value === provider; });
  $$('[data-tavily-provider-option]').forEach((option) => {
    const active = option.dataset.tavilyProviderOption === provider;
    option.classList.toggle('active', active);
    option.setAttribute('aria-checked', String(active));
  });
  $$('[data-tavily-provider-panel]').forEach((panel) => { panel.hidden = panel.dataset.tavilyProviderPanel !== provider; });
}

function apiModelChain() { return [...new Set(byId('apiModel').value.split(',').map((model) => model.trim()).filter(Boolean))]; }

function renderApiModel() {
  const chain = apiModelChain();
  const edit = (next, focusIndex) => {
    if (activeWrite) return;
    byId('apiModel').value = next.join(',');
    renderApiModel();
    if (focusIndex !== undefined) (byId('apiModelChainList').children[focusIndex]?.querySelector('button:not([disabled])') || byId('apiModel')).focus();
  };
  byId('apiModelChainList').replaceChildren(...chain.map((model, i) => {
    const item = make('li', '', 'chain-item');
    const ops = make('span', '', 'chain-ops');
    for (const [label, delta] of [['上移', -1], ['下移', 1], ['移除', 0]]) {
      const op = button(label, 'chain-op');
      op.setAttribute('aria-label', `${label} ${model}`);
      op.disabled = delta !== 0 && !chain[i + delta];
      op.addEventListener('click', () => {
        const next = [...chain];
        if (!delta) next.splice(i, 1);
        else [next[i], next[i + delta]] = [next[i + delta], next[i]];
        edit(next, Math.min(i + delta, next.length - 1));
      });
      ops.append(op);
    }
    item.append(make('span', String(i + 1), 'chain-rank'), make('span', model, 'chain-name'), make('span', i ? '备用' : '主模型', 'chain-tag'), ops);
    return item;
  }));
  byId('apiModelList').replaceChildren(...[...new Set([...chain, ...modelOptions])].map((model) => {
    const chosen = chain.includes(model);
    const option = button(model, `model-card${chosen ? ' active' : ''}`);
    option.setAttribute('aria-pressed', String(chosen));
    option.addEventListener('click', () => {
      edit(chosen ? chain.filter((entry) => entry !== model) : [...chain, model]);
      [...byId('apiModelList').children].find((node) => node.textContent === model)?.focus();
    });
    return option;
  }));
  text('apiModelHint', chain.length ? `当前顺序 ${chain.length} 个模型，首个优先。` : '请选择至少一个模型。');
}

const statusLabels = { up: '正常', warning: '待确认', down: '异常', paused: '未启用', cooldown: '暂停重试', configured: '配置已检查，尚未实测', unknown: '还未检查' };
const reasonLabels = { auth_error: '凭据验证失败', config_error: '设置不完整', rate_limited: '调用频率受限', timeout: '请求超时', network_error: '连接失败', provider_error: '服务返回错误', parse_error: '返回内容无法读取' };
const probeActions = { configuration: '核对配置', search: '搜索实测', models: '模型目录', initialize: '握手', scrape: '正文抓取', pool: '账号池', health: '服务健康', call: '实际调用' };
const connectivityChecks = ['models', 'initialize', 'pool', 'health'];
const probeAction = (action) => Object.hasOwn(probeActions, action) ? probeActions[action] : '状态记录';
function displayState(id, item) {
  if (!item) return 'unknown';
  if (item.configured === false) return 'paused';
  if (item.inCooldown === true || item.cooldown?.inCooldown === true) return 'cooldown';
  if (item.status === 'paused') return 'paused';
  if (item.source === 'config-check') return 'configured';
  if (!item.checkedAt) return 'unknown';
  return Object.hasOwn(statusLabels, item.status) ? item.status : 'unknown';
}

function checkedLine(id, item) {
  if (!item?.checkedAt) {
    return item?.configured === false ? '当前未启用，填写配置并保存后可用' : '尚无调用或体检记录，可点「就地测试」或「立即检测」验证';
  }
  const date = new Date(item.checkedAt);
  if (!Number.isFinite(date.getTime())) return '检查时间未知';
  return [date.toLocaleString('zh-CN'), Number.isFinite(item.responseTimeMs) ? `${item.responseTimeMs} ms` : '', item.source ? probeAction(item.action) : '来源未知'].filter(Boolean).join(' · ');
}

function cooldownText(item) {
  const remaining = item.cooldown?.cooldownUntil ? item.cooldown.cooldownUntil - Date.now() : item.cooldown?.remainingMs;
  const duration = Number.isFinite(remaining) ? `约 ${Math.max(0, Math.ceil(remaining / 1000))} 秒 · ` : '';
  const reason = item.cooldown?.errorType;
  return `${duration}${Object.hasOwn(reasonLabels, reason) ? reasonLabels[reason] : '近期调用未通过'}`;
}

function resetControl(id, item, report) {
  if (!providerApi || displayState(id, item) !== 'cooldown') return null;
  const reset = button('恢复尝试');
  action(reset, report, async (current) => {
    const reply = await request(`/api/admin/providers/${id}/reset-cooldown`, { method: 'POST' });
    if (!current()) return;
    if (reply.ok !== true || reply.provider?.id !== id || reply.provider.inCooldown || reply.provider.cooldown?.inCooldown) throw new Error('未确认恢复');
    ++statusRead;
    providerStatus.set(id, reply.provider);
    renderProviderStatus();
    if (route === 'status:monitoring') await loadMonitoring(current);
    if (current()) notify('已解除暂停，尚未实测。');
  });
  return reset;
}

function renderProviderStatus() {
  for (const [id, section] of workspace) {
    if (!ids.includes(id)) continue;
    const item = providerStatus.get(id);
    const state = displayState(id, item);
    const entry = $(`.subnav-item[data-subview="${id}"]`);
    $('.channel-nav-state', entry).textContent = state === 'configured' ? '仅配置检查' : statusLabels[state];
    entry.dataset.state = state;
    section.role.textContent = providerRole(id, item);
    section.state.textContent = statusLabels[state];
    section.state.dataset.state = state;
    section.checked.textContent = state === 'cooldown' ? `${checkedLine(id, item)} · ${cooldownText(item)}` : checkedLine(id, item);
    const reset = resetControl(id, item, section.checked);
    section.resume.replaceChildren(...(reset ? [reset] : []));
    // Profiles supply usage guidance; suppress dated price/allowance claims in descriptions.
    const clean = (value) => String(value || '').replace(/免费不限量，|免费\s*2500\s*次烧完即断|每次约\s*\$[\d.]+/g, '').replace(/，）/g, '）');
    if (item?.profile) {
      const good = clean(item.profile.goodForZh).replace(/[；。]+$/, '');
      const bad = clean(item.profile.notGoodForZh).replace(/[。]+$/, '');
      section.purpose.textContent = `适合：${good}；不适合：${bad}。`;
    }
  }
  const configured = [...providerStatus.values()].filter((row) => row.configured === true).length;
  const disabled = [...providerStatus.values()].filter((row) => row.configured === false).length;
  const unknown = ids.length - configured - disabled;
  const summary = byId('configSummary');
  summary.textContent = `已配置 ${configured} · 未启用 ${disabled}${unknown ? ` · 未知 ${unknown}` : ''}`;
  summary.hidden = !allowed || !providerStatus.size;
  text('serperConfiguredState', providerStatus.get('serper')?.configured === true ? '已配置' : '尚待确认');
  text('exaConfiguredState', providerStatus.get('exa')?.configured === true ? '已配置' : '尚待确认');
}

async function loadProviderStatus(current) {
  const read = ++statusRead;
  let rows;
  let additive = false;
  try {
    const reply = await request('/api/admin/providers');
    if (reply.ok !== true || !Array.isArray(reply.providers)) throw new Error('渠道状态不可用');
    rows = reply.providers;
    additive = true;
  } catch (error) {
    if (!current() || error.status === 401) return;
    const reply = await request('/api/admin/monitoring');
    if (reply.ok !== true || !Array.isArray(reply.services)) throw new Error('监控状态不可用');
    rows = reply.services;
  }
  if (!current() || read !== statusRead) return;
  providerApi = additive;
  providerStatus = new Map(rows.filter((row) => ids.includes(row.id)).map((row) => [row.id, row]));
  const masked = rows.flatMap((row) => Array.isArray(row.secrets) ? row.secrets : []);
  if (masked.length) applyKeyStatus(masked);
  renderProviderStatus();
}

function renderMonitoring(snapshot, only = null) {
  const observed = new Map(snapshot.services.filter((row) => ids.includes(row.id)).map((row) => [row.id, row]));
  const rows = ids.map((id) => observed.get(id) || { id });
  const known = [...observed.values()];
  const unknownConfig = rows.filter((row) => typeof row.configured !== 'boolean').length;
  const countLabel = (count, unknown) => unknown ? `${count}（${unknown} 未知）` : String(count);
  const tally = new Map();
  for (const row of rows) {
    const state = displayState(row.id, row);
    tally.set(state, (tally.get(state) || 0) + 1);
  }
  text('monitoringCount', String(rows.length));
  text('monitoringConfigured', countLabel(known.filter((row) => row.configured === true).length, unknownConfig));
  text('monitoringUnchecked', countLabel(known.filter((row) => !row.checkedAt && !row.history?.length).length, ids.length - known.length));
  text('monitoringDisabled', countLabel(known.filter((row) => row.configured === false).length, unknownConfig));
  text('monitoringHint', [snapshot.probe?.skipped ? '体检暂不能再次运行' : '', ...[...tally].map(([state, count]) => `${statusLabels[state]} ${count}`)].filter(Boolean).join(' / ') || '暂无状态');
  byId('monitorBars').replaceChildren(...rows.map((row) => {
    const state = displayState(row.id, row);
    const bar = button('', `monitor-bar ${['up', 'down', 'paused'].includes(state) ? state : 'warning'}`);
    bar.title = `${providers[row.id].name}：${statusLabels[state]}`;
    bar.setAttribute('aria-label', bar.title);
    bar.addEventListener('click', () => {
      const target = byId(`monitor-card-${row.id}`);
      target?.focus();
    });
    return bar;
  }));
  const cards = rows.filter((row) => !only || only.has(row.id)).map((row) => {
    const state = displayState(row.id, row);
    const card = make('article', '', 'uptimer-card');
    card.id = `monitor-card-${row.id}`;
    card.tabIndex = -1;
    const title = make('div', '', 'uptimer-title-group');
    const badge = make('span', statusLabels[state], 'channel-state');
    badge.dataset.state = state;
    title.append(make('strong', providers[row.id].name), badge);
    const meta = make('div', '', 'uptimer-meta-group');
    const go = button('去配置', 'uptimer-quick-btn');
    go.addEventListener('click', () => navigate(`channels:${row.id}`));
    const last = row.latestCheck;
    const summary = [last ? probeAction(last.action) : '', safeText(last?.message || row.message, 160), Number.isFinite(last?.responseTimeMs) ? `${last.responseTimeMs} ms` : '', last?.ts ? new Date(last.ts).toLocaleTimeString('zh-CN') : ''].filter(Boolean).join(' · ');
    const diagnostic = state === 'down' && last?.status !== 'down' ? safeText(row.message, 160) : state === 'cooldown' ? cooldownText(row) : '';
    const detail = make('p', [diagnostic, summary].filter(Boolean).join('；') || checkedLine(row.id, row), 'uptimer-msg');
    detail.dataset.probeStatus = last?.status || '';
    const reset = resetControl(row.id, row, detail);
    const probe = button(providers[row.id].billed ? '测一下（可能扣费）' : '测一下', 'uptimer-probe-btn');
    probe.setAttribute('aria-label', `${probe.textContent} ${providers[row.id].name}`);
    probe.addEventListener('click', () => void runProbe(true, row.id));
    meta.append(go, probe);
    if (reset) meta.append(reset);
    const grid = make('div', '', 'history-grid');
    const history = (Array.isArray(row.history) ? row.history : []).slice(-48);
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label', `最近 48 个刻度，${history.length} 条记录`);
    const rate = make('div', '', 'uptimer-rate');
    const statRows = [['能力实测', row.uptime24h, row.uptime24hSamples], ['真实调用', row.runtime24h, row.runtime24hSamples], ['端点探测', row.probe24h, row.probe24hSamples]].filter(([, value, samples]) => samples > 0 && Number.isFinite(value));
    for (const [label, value, samples] of statRows) rate.append(make('small', `${label} ${value.toFixed(1)}% · ${samples} 样本`));
    if (!statRows.length) rate.append(make('small', '暂无实测样本'));
    rate.title = '最近 24 小时内保留的样本；端点探测不代表搜索或对话能力';
    for (const point of [...Array(48 - history.length).fill(null), ...history]) {
      const trusted = point?.source === 'runtime' || (point?.source === 'probe' && (['search', 'scrape'].includes(point.action) || connectivityChecks.includes(point.action)));
      const type = !point ? 'empty' : point.source === 'config-check' ? 'configured' : trusted ? point.status : 'unknown';
      const cell = make('span', '', `history-cell ${['up', 'down', 'paused', 'empty', 'warning', 'configured'].includes(type) ? type : 'unknown'}`);
      const date = point ? new Date(point.ts) : null;
      cell.title = point ? `${date && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '时间未知'} · ${type === 'unknown' ? '记录来源未知' : `${probeAction(point.action)} · ${statusLabels[type] || '待确认'}`}` : '暂无记录';
      grid.append(cell);
    }
    card.append(title, make('small', providerRole(row.id, providerStatus.get(row.id)), 'uptimer-role'), grid, rate, detail, meta);
    return card;
  });
  if (only) for (const card of cards) byId(card.id)?.replaceWith(card);
  else byId('monitoringServices').replaceChildren(...cards);
  setProbeBusy();
}

function applyMonitoring(snapshot, only = null) {
  if (snapshot.ok !== true || !Array.isArray(snapshot.services)) throw new Error('未确认状态');
  for (const row of snapshot.services) {
    if (ids.includes(row.id) && (!only || only.has(row.id))) providerStatus.set(row.id, { ...providerStatus.get(row.id), ...row });
  }
  renderProviderStatus();
  renderMonitoring({ ...snapshot, services: ids.map((id) => providerStatus.get(id)).filter(Boolean) }, only);
}

async function loadMonitoring(current) {
  if (!activeProbe) text('monitoringHint', '读取中…');
  const read = ++statusRead;
  const snapshot = await request('/api/admin/monitoring');
  if (current() && read === statusRead && !activeProbe) applyMonitoring(snapshot);
}

function setProbeBusy() {
  const busy = Boolean(activeProbe);
  byId('monitoringServices').setAttribute('aria-busy', String(busy));
  for (const node of [byId('probeMonitoring'), byId('deepProbeMonitoring'), ...$$('.uptimer-probe-btn')]) {
    node.disabled = busy;
    node.classList.toggle('is-loading', busy && (activeProbe.buttonId === node.id || (activeProbe.id && node.closest('.uptimer-card')?.id === `monitor-card-${activeProbe.id}`)));
  }
  for (const id of ids) {
    const card = byId(`monitor-card-${id}`);
    const probing = busy && activeProbe.targets.has(id) && !activeProbe.completed.has(id);
    card?.classList.toggle('is-probing', probing);
    card?.setAttribute('aria-busy', String(probing));
  }
}

function flashProbe(id, status, measured) {
  if (!measured) return;
  const card = byId(`monitor-card-${id}`);
  if (!card) return;
  card.classList.add(status === 'down' ? 'flash-down' : status === 'up' ? 'flash-up' : 'flash-probe');
  $('.history-cell:last-child', card)?.classList.add('is-fresh');
}

function newProbeBatchId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runProbe(deep, id = null) {
  if (!allowed || route !== 'status:monitoring' || activeProbe) return;
  if (deep && !window.confirm(id
    ? `${providers[id].name} 将发起检测。${providers[id].billed ? '此操作可能消耗调用额度。' : '将按此渠道支持的方式探测。'}是否继续？`
    : '将检测全部渠道；Tavily REST、Firecrawl、Serper、Exa 可能消耗额度。是否继续？')) return;
  const current = context();
  const targets = new Set(id ? [id] : ids);
  const batchId = newProbeBatchId();
  const run = { id, batchId, targets, completed: new Set(), buttonId: id ? null : deep ? 'deepProbeMonitoring' : 'probeMonitoring' };
  activeProbe = run;
  ++statusRead;
  setProbeBusy();
  text('monitoringHint', `${id ? providers[id].name : '检测批次'}运行中…`);
  try {
    const snapshot = await request(`/api/admin/monitoring/probe${id ? `/${id}` : ''}`, { method: 'POST', body: { force: true, deep, ...(batchId ? { batchId } : {}) } });
    if (!current() || activeProbe !== run) return;
    if (snapshot.probe?.skipped) {
      const seconds = snapshot.probe.retryAfterSec;
      const message = `${safeText(snapshot.probe.reason, 80) || '本次未运行'}${Number.isFinite(seconds) ? `，约 ${seconds} 秒后可重试` : ''}`;
      text('monitoringHint', message);
      notify(message);
      return;
    }
    if (!Array.isArray(snapshot.probe?.results)) throw new Error('检测结果未确认');
    const pending = new Set(snapshot.probe.results.filter((row) => targets.has(row.provider) && !run.completed.has(row.provider)).map((row) => row.provider));
    if (!byId('monitoringServices').children.length) applyMonitoring(snapshot);
    else if (pending.size) applyMonitoring(snapshot, pending);
    for (const row of snapshot.probe.results) if (pending.has(row.provider)) flashProbe(row.provider, row.status, row.source === 'probe');
    const counts = snapshot.probe.results;
    const message = `检测完成：${counts.length} 项，${counts.filter((row) => row.status === 'down').length} 项异常，${counts.filter((row) => row.source === 'config-check').length} 项仅核对配置或未启用`;
    text('monitoringHint', message);
    notify(message);
  } catch {
    if (current()) { text('monitoringHint', '未确认本次检测结果，可刷新查看已记录结果。'); notify('未确认检测结果。'); }
  } finally {
    if (activeProbe === run) { activeProbe = null; setProbeBusy(); }
  }
}

function applyProbeLog(entry) {
  if (route !== 'status:monitoring') return;
  const d = entry.details || {};
  const probe = entry.scope === 'probe' && d.phase === 'result';
  const runtime = entry.scope === 'monitoring' && d.source === 'runtime';
  if ((!probe && !runtime) || !ids.includes(d.provider)) return;
  const run = probe ? activeProbe : null;
  if (run && (d.batchId !== run.batchId || !run.targets.has(d.provider) || run.completed.has(d.provider))) return;
  if (!byId(`monitor-card-${d.provider}`) || !d.checkedAt || !['config-check', 'probe', 'runtime'].includes(d.source)) return;
  const previous = providerStatus.get(d.provider) || { id: d.provider };
  const history = previous.history || [];
  const point = { ts: d.checkedAt, status: d.status, source: d.source, action: d.action, responseTimeMs: d.responseTimeMs, reason: d.reason };
  const duplicate = (previous.latestCheck?.ts === point.ts && previous.latestCheck?.source === point.source && previous.latestCheck?.action === point.action)
    || history.some((p) => p.ts === point.ts && p.source === point.source && p.action === point.action);
  if (previous.latestCheck?.ts > point.ts || (!run && duplicate)) return;
  const weakerCheck = d.source === 'config-check' || (connectivityChecks.includes(d.action) && (!connectivityChecks.includes(previous.action) || (previous.action === 'pool' && d.action === 'health')));
  const knownFailure = previous.status === 'down' && d.status !== 'down' && weakerCheck;
  const message = safeText(entry.message, 160) || '已收到检测结果';
  const row = { ...previous, configured: d.status !== 'paused',
    ...(knownFailure ? {} : { status: d.status, checkedAt: d.checkedAt, source: d.source, action: d.action, message, responseTimeMs: d.responseTimeMs }),
    latestCheck: { ...point, message }, history: (duplicate || point.source === 'config-check' ? history : [...history, point]).slice(-48) };
  for (const key of ['uptime24h', 'uptime24hSamples', 'runtime24h', 'runtime24hSamples', 'probe24h', 'probe24hSamples']) row[key] = d[key];
  run?.completed.add(d.provider);
  providerStatus.set(d.provider, row);
  renderMonitoring({ services: [...providerStatus.values()] }, new Set([d.provider]));
  if (!duplicate) flashProbe(d.provider, d.status, d.source === 'probe' || runtime);
  text('monitoringHint', `${run ? '运行中' : runtime ? '新调用记录' : '新检测记录'} · ${providers[d.provider].name}：${probeAction(d.action)}，${message}`);
}

function stopLiveLogs() {
  const stream = liveLogs;
  liveLogs = null;
  if (!stream) return;
  stream.source?.close();
  clearTimeout(stream.filterTimer);
  stream.viewer.replaceChildren();
  stream.jump.hidden = true;
  stream.unseen = 0;
  stream.state.textContent = '离线';
  stream.state.classList.remove('is-live');
  stream.pause.setAttribute('aria-pressed', 'false');
  stream.pause.textContent = '暂停';
}

function setLogState(stream, message, connected = false) {
  stream.state.textContent = message;
  stream.state.classList.toggle('is-live', connected);
}

function queryTokens(value) {
  return value.trim().slice(0, 120).toLowerCase().split(/\s+/u).filter(Boolean);
}

function highlighted(tag, value, words) {
  const node = make(tag);
  if (!words.length) { node.textContent = value; return node; }
  const pattern = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  let offset = 0;
  for (const match of value.matchAll(new RegExp(pattern, 'giu'))) {
    node.append(document.createTextNode(value.slice(offset, match.index)), make('mark', match[0], 'log-hit'));
    offset = match.index + match[0].length;
  }
  node.append(document.createTextNode(value.slice(offset)));
  return node;
}

function makeLogRow(entry, fresh, words) {
  const row = make('article', '', fresh ? 'log-entry is-new' : 'log-entry');
  row.dataset.level = entry.level;
  row.dataset.ts = entry.ts;
  const header = make('div', '', 'log-entry-head');
  header.append(highlighted('span', entry.level, words), highlighted('strong', safeText(entry.scope, 80), words), highlighted('time', entry.ts, words));
  const d = entry.details || {};
  const details = [providers[d.provider]?.name || (d.provider === 'all' ? '全源' : ''), d.action && probeAction(d.action), d.status, d.reason, d.httpStatus && `HTTP ${d.httpStatus}`, Number.isFinite(d.responseTimeMs) && `${d.responseTimeMs} ms`].filter(Boolean).join(' · ');
  row.append(header, highlighted('p', safeText(entry.message, 240) || '无摘要', words));
  if (details) row.append(highlighted('small', details, words));
  return row;
}

function updateJumpPill(stream) {
  stream.jump.hidden = stream.viewer.scrollTop <= 32;
  if (stream.jump.hidden) stream.unseen = 0;
  stream.jump.textContent = stream.unseen ? `回到最新（+${stream.unseen} 条）` : '回到最新';
}

function syncLogViewState(stream) {
  const count = stream.viewer.querySelectorAll('.log-entry').length;
  if (!count && !stream.viewer.firstElementChild) stream.viewer.append(make('p', stream.query.value.trim() || stream.level.value || stream.scope.value.trim() ? '暂无匹配日志' : '暂无日志记录', 'log-empty'));
  if (stream.kind === 'logs') text('logCount', String(count));
  else stream.countNode.textContent = `${count} 条`;
  updateJumpPill(stream);
}

function addLogRows(stream, entries, fresh = false) {
  const viewer = stream.viewer;
  viewer.querySelector('.log-empty')?.remove();
  const words = queryTokens(stream.query.value);
  const top = viewer.getBoundingClientRect().top;
  const anchor = viewer.scrollTop > 32 && Array.from(viewer.children).find(el => el.getBoundingClientRect().bottom > top);
  const oldY = anchor && anchor.getBoundingClientRect().top;
  let added = 0;
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || stream.seen.has(entry.id) || (stream.level.value && entry.level !== stream.level.value)
      || !entry.scope.includes(stream.scope.value.trim().toLowerCase())) continue;
    const fields = [entry.ts, entry.level, entry.scope, entry.message, ...Object.values(entry.details || {})].join(' ').toLowerCase();
    if (!words.every(word => fields.includes(word))) continue;
    stream.seen.add(entry.id);
    if (stream.seen.size > 600) stream.seen.delete(stream.seen.values().next().value);
    if (stream.clearedAt && entry.ts <= stream.clearedAt && !fresh) continue;
    const row = makeLogRow(entry, fresh, words);
    const before = Array.from(viewer.children).find(el => el.dataset.ts <= entry.ts);
    viewer.insertBefore(row, before || null);
    added++;
  }
  const cap = stream.kind === 'logs' ? Math.min(maxLogRows, Math.max(1, Number.parseInt(byId('logLimit').value, 10) || 200)) : 200;
  while (viewer.children.length > cap) viewer.lastElementChild.remove();
  if (anchor && added) {
    if (anchor.isConnected) viewer.scrollTop += anchor.getBoundingClientRect().top - oldY;
    if (fresh) stream.unseen += added;
  }
  syncLogViewState(stream);
}

function logParams(stream, snapshot = false) {
  const params = new URLSearchParams();
  if (stream.level.value) params.set('level', stream.level.value);
  if (stream.scope.value.trim()) params.set('scope', stream.scope.value.trim().slice(0, 80));
  if (stream.query.value.trim()) params.set('q', stream.query.value.trim().slice(0, 120));
  if (snapshot) params.set('limit', stream.kind === 'logs' ? byId('logLimit').value || '200' : '120');
  return params;
}

async function loadLogs(current, stream = liveLogs) {
  if (!stream || stream.paused) return;
  const revision = stream.revision;
  const reply = await request(`/api/admin/logs?${logParams(stream, true)}`);
  if (!current() || stream !== liveLogs || revision !== stream.revision || stream.paused) return;
  if (reply.ok !== true || !Array.isArray(reply.entries)) throw new Error('日志未读取');
  if (stream.kind === 'logs') text('logFilePath', reply.logFilePath || '未知');
  addLogRows(stream, [...reply.entries].reverse());
}

function connectLogs(stream) {
  stream.source?.close();
  stream.source = null;
  ++stream.revision;
  const current = context();
  if (stream.paused && stream.kind !== 'monitoring') { setLogState(stream, '已暂停'); return; }
  let fallbackLoaded = false;
  const snapshot = () => {
    if (fallbackLoaded) return;
    fallbackLoaded = true;
    void loadLogs(current, stream).catch(() => { if (stream === liveLogs && !stream.paused && !stream.state.classList.contains('is-live')) setLogState(stream, '实时日志断开，快照未读取'); });
  };
  if (typeof EventSource !== 'function') { setLogState(stream, '实时不可用 · 快照'); snapshot(); return; }
  setLogState(stream, '正在连接');
  let source;
  try { source = new EventSource(stream.kind === 'monitoring' ? '/api/admin/logs/stream' : `/api/admin/logs/stream?${logParams(stream)}`); }
  catch { setLogState(stream, '实时不可用 · 快照'); snapshot(); return; }
  stream.source = source;
  const active = () => current() && liveLogs === stream && stream.source === source;
  let opened = false;
  let initialized = false;
  const receive = (handler) => (event) => {
    if (!active()) return;
    try { handler(JSON.parse(event.data)); } catch { /* malformed events must not mark the stream live */ }
  };
  source.addEventListener('open', () => { if (active()) { opened = true; initialized = false; setLogState(stream, '正在读取初始记录'); } });
  source.addEventListener('init', receive((rows) => {
    if (!opened || !Array.isArray(rows)) return;
    initialized = true;
    fallbackLoaded = false;
    if (!stream.paused) addLogRows(stream, rows);
    if (stream.kind === 'monitoring' && activeProbe) rows.forEach(applyProbeLog);
    setLogState(stream, stream.paused ? '已暂停日志视图' : 'LIVE', !stream.paused);
  }));
  source.addEventListener('log', receive((entry) => {
    if (!initialized) return;
    if (!stream.paused) addLogRows(stream, [entry], true);
    if (stream.kind === 'monitoring') applyProbeLog(entry);
  }));
  source.addEventListener('auth', () => {
    if (!active()) return;
    lockSession('实时日志会话已失效，请重新登录。');
  });
  source.addEventListener('error', () => {
    if (!active()) return;
    opened = false;
    initialized = false;
    if (stream.paused) { setLogState(stream, '已暂停日志视图'); return; }
    setLogState(stream, source.readyState === EventSource.CLOSED ? '实时日志断开 · 快照' : '连接中断 · 正在重连');
    snapshot();
  });
}

function ensureLiveLogs() {
  if (!allowed || liveLogs || !['status:monitoring', 'status:logs'].includes(route)) return;
  const kind = route.split(':')[1];
  const panel = kind === 'monitoring' ? byId('liveLogPanel') : panelMap.get(route);
  liveLogs = { kind, panel, viewer: byId(kind === 'monitoring' ? 'monitorLogViewer' : 'logViewer'), state: $('[data-log-state]', panel),
    level: kind === 'monitoring' ? $('[data-log-level]', panel) : byId('logLevel'), scope: kind === 'monitoring' ? $('[data-log-scope]', panel) : byId('logScope'),
    jump: $('[data-log-jump]', panel), unseen: 0, countNode: $('[data-log-count]', panel), query: $('[data-log-query]', panel) || byId('logQuery'),
    pause: $('[data-log-pause]', panel), paused: false, source: null, seen: new Set(), revision: 0 };
  connectLogs(liveLogs);
  if (kind === 'logs') void loadLogs(context(), liveLogs).catch(() => notify('历史日志读取失败'));
}

function bindLogControls() {
  for (const panel of [byId('liveLogPanel'), panelMap.get('status:logs')]) {
    const viewer = $('.log-viewer', panel);
    viewer.addEventListener('scroll', () => { if (liveLogs?.panel === panel) updateJumpPill(liveLogs); }, { passive: true });
    for (const node of $$('[data-log-jump], [data-log-top], [data-log-bottom]', panel)) {
      node.addEventListener('click', () => { viewer.scrollTop = node.hasAttribute('data-log-bottom') ? viewer.scrollHeight : 0; if (liveLogs?.panel === panel) updateJumpPill(liveLogs); });
    }
    const pause = $('[data-log-pause]', panel);
    pause.addEventListener('click', () => {
      const stream = liveLogs;
      if (!stream || stream.panel !== panel) return;
      stream.paused = !stream.paused;
      pause.setAttribute('aria-pressed', String(stream.paused));
      pause.textContent = stream.paused ? '恢复实时' : '暂停';
      if (stream.paused && stream.kind === 'monitoring') { ++stream.revision; setLogState(stream, '已暂停日志视图'); }
      else connectLogs(stream);
    });
    $('[data-log-clear]', panel).addEventListener('click', () => {
      const stream = liveLogs;
      if (!stream || stream.panel !== panel) return;
      ++stream.revision;
      stream.clearedAt = new Date().toISOString();
      stream.viewer.replaceChildren();
      syncLogViewState(stream);
    });
    const refilter = (immediate = false) => {
      const stream = liveLogs;
      if (!stream || stream.panel !== panel) return;
      clearTimeout(stream.filterTimer);
      const apply = () => {
        if (stream !== liveLogs) return;
        stream.viewer.replaceChildren();
        stream.seen.clear();
        stream.clearedAt = null;
        if (stream.kind === 'logs') text('logCount', '0');
        stream.unseen = 0;
        syncLogViewState(stream);
        connectLogs(stream);
        void loadLogs(context(), stream).catch(() => notify('历史日志读取失败'));
      };
      if (immediate === true) apply(); else stream.filterTimer = setTimeout(apply, 200);
    };
    const input = $('[data-log-query]', panel) || byId('logQuery');
    input.addEventListener('input', refilter);
    input.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) refilter(true); });
    ($('[data-log-level]', panel) || byId('logLevel')).addEventListener('change', refilter);
    ($('[data-log-scope]', panel) || byId('logScope')).addEventListener('input', refilter);
  }
}

function safeText(value, limit = 600) {
  if (typeof value !== 'string') return '';
  // Do not render raw upstream error details. Bound and mask common credential forms in previews/logs.
  return value.replace(/\bBearer\s+\S+|\b(?:sk-|fc-|th-|hf_)[\w-]+|(?:__Secure-[\w.-]+|__Host-[\w.-]+|cf_clearance)=[^\s;]+/gi, '[已隐藏]')
    .replace(/(https?:\/\/)[^/\s]+@/gi, '$1[已隐藏]@')
    .replace(/([?&](?:key|api_key|token)=)[^&#\s]+/gi, '$1[已隐藏]')
    .replace(/\b(?:authorization|cookie|token|api[_-]?key|secret|password)\s*[:=]\s*[^\n]+/gi, '[已隐藏]')
    .slice(0, limit);
}

const query = (id) => ({ query: byId(id).value.trim() });
const url = (id) => ({ url: byId(id).value.trim() });
const number = (value, unit = '') => Number.isFinite(value) ? `${value}${unit}` : '';
const responseLine = (...parts) => parts.filter(Boolean).join(' · ');
const testErrorLabels = new Map([
  ['INVALID_JSON', '测试请求格式无效'], ['INVALID_ADMIN_INPUT', '请检查测试输入'],
  ['ADMIN_INTERNAL_ERROR', '管理接口未能完成测试']
]);
const testStatusLabels = new Map([
  [401, '上游授权未通过'], [403, '上游拒绝访问'], [429, '上游限制调用频率'],
  [408, '请求超时'], [504, '请求超时']
]);

function testFailureReason(error, httpFailure = false) {
  // Never display upstream message, body, or failure snippets. Perplexity's login-wall
  // and missing-URL responses currently have message only, so they remain generic.
  return testErrorLabels.get(error?.code)
    || (!httpFailure && testStatusLabels.get(error?.status))
    || (httpFailure ? '测试结果未确认，请重试' : '测试未通过，请检查已保存设置');
}

function auditPassed(payload) {
  return payload.ok === true && payload.upstream?.ok === true && payload.runtime?.models?.ok === true;
}

const tests = {
  testSearch: ['search', () => ({ ...query('testQuery'), ...(byId('testLibreFilters').checked ? {
    categories: readValue(byId('categories')) || undefined, language: readValue(byId('language')) || 'auto',
    safesearch: readValue(byId('safesearch')) || undefined, time_range: readValue(byId('timeRange'))
  } : {}) }), (p) => [number(p.resultCount, ' 条结果'), p.summary]],
  testSearchSh: ['search-sh', () => ({ prompt: byId('testPrompt').value.trim() }), (p) => [p.mode === 'stream' ? '流式对话' : p.mode === 'non-stream' ? '非流式对话' : '', p.answer]],
  auditSearch2apiFromTests: ['search2api-status', () => ({}), (p) => {
    const upstream = p.upstream?.ok === true ? (p.upstream.stale ? '上游已较久未更新' : '上游可访问') : '上游未确认';
    const runtime = p.runtime?.models?.ok === true ? '模型接口可访问' : p.runtime?.root?.ok === true ? '服务根路径可访问，模型接口未确认' : '运行接口未确认';
    text('search2apiUpstreamState', upstream);
    text('search2apiRuntimeState', runtime);
    return [responseLine(upstream, runtime), '此检查不是对话实测，不能确认登录 Cookie。'];
  }],
  testApiModelFromPreview: ['/api/admin/test/apimodel', () => ({
    ...query('testApiModelQuery'), extraSources: 2, webSearch: byId('testApiModelWebSearch').checked,
    model: byId('testApiModelOverride').checked ? readValue(byId('apiModel')) || undefined : undefined
  }), (p) => [
    responseLine(p.model && `模型 ${safeText(p.model, 100)}`, p.protocol === 'responses' ? 'Responses' : 'Chat',
      p.telemetry?.webSearchCalls > 0 ? '收到联网事件' : p.webSearchUsed ? '已请求联网，未确认调用' : '未使用原生联网'),
    [p.answer, p.content, p.text, p.summary].find((value) => typeof value === 'string')
  ]],
  listApiModelsFromTests: ['/api/admin/apimodel/models', null, (p) => {
    modelOptions = (p.models || []).filter((item) => typeof item === 'string');
    renderApiModel();
    return [`网关返回 ${modelOptions.length} 个候选模型`, modelOptions.join('\n')];
  }],
  testTavilySearch: ['tavily-search', () => ({ ...query('testTavilyQuery'), maxResults: 5 }), (p) => [number(p.resultCount, ' 条结果'), (p.results || []).slice(0, 5).map((item) => safeText(item.title, 100)).filter(Boolean).join('\n')]],
  testTavilyFetch: ['tavily-fetch', () => url('testFetchUrl'), (p) => [number(p.length, ' 字符'), p.preview]],
  testFusionFetch: ['fusion-fetch', () => url('testFetchUrl'), (p) => [responseLine(safeText(p.provider, 40), number(p.length, ' 字符')), p.preview]],
  testFusionMap: ['fusion-map', () => ({ ...url('testMapUrl'), maxDepth: 1, maxBreadth: 20, limit: 30, timeout: 30 }), (p) => {
    const links = Array.isArray(p.links) ? p.links : [];
    return [number(p.total ?? p.count ?? (Array.isArray(p.links) ? links.length : null), ' 条链接'), links.slice(0, 6).map((item) => safeText(typeof item === 'string' ? item : item.url, 90)).filter(Boolean).join('\n')];
  }],
  testFirecrawlFetch: ['firecrawl-fetch', () => url('testFirecrawlUrl'), (p) => [responseLine(safeText(p.provider, 40), number(p.length, ' 字符')), p.preview]],
  testPerplexityFromTests: ['perplexity', () => ({ ...query('testPerplexityQuery'), model: byId('testPerplexityOverride').checked ? readValue(byId('perplexityModelSelect')) || undefined : undefined }), (p) => [responseLine(safeText(p.model, 100), number(p.elapsed, ' ms')), p.snippet]],
  testSerperFromTests: ['serper', () => query('testSerperQuery'), (p) => [responseLine(number(p.sourceCount, ' 条结果'), number(p.elapsed, ' ms'), number(p.credits, ' 次额度')), p.snippet]],
  testExaFromTests: ['exa', () => query('testExaQuery'), (p) => [responseLine(number(p.sourceCount, ' 条结果'), number(p.elapsed, ' ms'), number(p.costDollars, ' 美元')), p.snippet]]
};

function resetTestResult(container) {
  if (container.hasAttribute('data-primary-test-result')) setTestResult(container, '等待运行', 'unknown');
  else container.replaceChildren();
}

function setTestResult(container, message, state, headline = '', preview = '') {
  const header = make('div', '', 'test-result-header');
  const status = make('span', message, 'channel-state');
  status.dataset.state = state;
  header.append(status);
  const body = make('div', headline, 'test-result-body');
  body.setAttribute('role', 'status');
  const safePreview = safeText(preview);
  if (safePreview) {
    const details = make('details', '', 'admin-details');
    details.append(make('summary', '查看结果摘要'), make('pre', safePreview, 'output'));
    body.append(details);
  }
  header.setAttribute('role', 'status');
  container.replaceChildren(header, body);
}

function bindTests(testArea) {
  let primary = true;
  for (const node of $$('button[id]', testArea)) {
    const test = tests[node.id];
    if (!test) continue;
    const [path, input, summary] = test;
    const feedback = make('div', '', 'test-feedback');
    if (primary) { feedback.dataset.primaryTestResult = ''; primary = false; }
    resetTestResult(feedback);
    (node.closest('.test-row') || node).after(feedback);
    action(node, feedback, async (current) => {
      setTestResult(feedback, '正在执行…', 'warning');
      const body = input?.();
      if (body?.url === '' || body?.query === '' || body?.prompt === '') { setTestResult(feedback, '请填写测试输入。', 'warning'); return; }
      if (body?.url && !validHttpUrl(body.url)) { setTestResult(feedback, '请输入完整的 HTTP 或 HTTPS 网址。', 'warning'); return; }
      try {
        const payload = await request(path.startsWith('/') ? path : `/api/admin/test/${path}`, input ? { method: 'POST', body } : {});
        if (!current()) return;
        const audit = path === 'search2api-status';
        const pass = audit ? auditPassed(payload) : payload.ok === true;
        const [headline, preview] = pass || audit ? summary(payload) : [];
        const outcome = audit ? (pass ? '上游和模型接口可访问（不是对话实测）' : '检查未全部通过') : pass ? '操作通过' : testFailureReason(payload.error);
        setTestResult(feedback, outcome, pass ? 'up' : audit ? 'warning' : 'down', headline, preview);
      } catch (error) {
        if (current()) setTestResult(feedback, testFailureReason(error, true), 'down');
      } finally {
        if (current()) await loadProviderStatus(current).catch(() => { if (current()) notify('渠道状态未能回读，可点击刷新。'); });
      }
    });
  }
}

async function loadPerplexity(current) {
  const reply = await request('/api/admin/perplexity/models');
  if (!current()) return;
  if (reply.ok !== true || !Array.isArray(reply.groups)) throw new Error('未读取模型');
  const select = byId('perplexityModelSelect');
  const selected = select.value;
  select.replaceChildren(...reply.groups.map((group) => {
    const options = make('optgroup');
    options.label = group.label;
    for (const model of group.models || []) {
      const opt = make('option', `${model.id}${model.default ? '（默认）' : ''}${model.slowWarning ? '（较慢）' : ''}`);
      opt.value = model.id;
      options.append(opt);
    }
    return options;
  }));
  setField('perplexityModelSelect', selected);
  text('perplexityModelHint', '选择模型后点「保存本渠道修改」。实测可单独使用当前选择。');
}

function normalizeRoute(hash = '') {
  const raw = hash.replace(/^#/, '').trim();
  const alias = Object.hasOwn(aliases, raw) ? aliases[raw] : raw;
  const [group, sub] = alias.split(':');
  if (group === 'tests') {
    const provider = sub?.endsWith('-test') ? sub.slice(0, -5) : 'libresearch';
    return [`channels:${ids.includes(provider) ? provider : 'libresearch'}`, 'test'];
  }
  if (group === 'sources' || group === 'fusion') {
    const fallback = group === 'sources' ? 'libresearch' : 'keys';
    return [panelMap.has(`channels:${sub}`) ? `channels:${sub}` : `channels:${fallback}`];
  }
  if (group === 'mcp') return ['access:client'];
  if (group === 'deploy') return ['access:saving', ['docker', 'hf', 'routes'].includes(sub) ? sub : 'docker'];
  if (group === 'status' && sub === 'runtime') return ['access:saving', 'runtime'];
  if (panelMap.has(alias)) return [alias];
  return [Object.hasOwn(defaults, group) ? `${group}:${defaults[group]}` : 'channels:libresearch'];
}

function blockWriteNavigation() {
  if (window.location.hash !== appliedHash) {
    // replaceState does not fire another hashchange; do not automatically leave on settle.
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}${appliedHash}`);
  }
  notify('保存进行中，已留在当前页面。查看保存结果后可再次切换。');
}

function showRoute(hash, focus = true) {
  if (allowed && activeWrite) { blockWriteNavigation(); return false; }
  appliedHash = hash;
  const [next, target] = normalizeRoute(hash);
  if (next !== route) {
    ++routeVersion;
    stopLiveLogs();
    clearTransient();
    route = next;
  }
  const [group, sub] = route.split(':');
  panelMap.forEach((panel, key) => {
    panel.hidden = key !== route && !(pairedGroups.includes(group) && key.startsWith(`${group}:`));
    panel.classList.toggle('active-panel', key === route);
  });
  $$('.paired-workspace').forEach((pair) => { pair.hidden = pair.dataset.pair !== group; });
  $('.sub-rail').hidden = group === 'channels';
  byId('mobileChannelNav').hidden = group !== 'channels';
  if (group === 'channels') byId('mobileChannelSelect').value = sub;
  $$('.subnav-group').forEach((nav) => {
    const active = nav.dataset.subnavGroup === group;
    nav.hidden = !active;
    nav.classList.toggle('active', active);
  });
  $$('.rail-item[data-group], .subnav-item[data-subview]').forEach((item) => {
    const active = item.dataset.group === group || (item.closest('.subnav-group')?.dataset.subnavGroup === group && item.dataset.subview === sub);
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  if (!allowed || !focus) return true;
  const panel = panelMap.get(route);
  let heading = $('h2', panel);
  if (target === 'test') heading = $('.provider-test h3', panel) || heading;
  if (target && route === 'access:saving') {
    byId('advancedDiagnostics').open = true;
    heading = $(`[data-diagnostic="${target}"] h2`, panel) || heading;
  }
  if (heading) {
    heading.tabIndex = -1;
    if (target) {
      heading.focus();
      heading.scrollIntoView({ block: 'start' });
    } else {
      window.scrollTo({ top: 0, behavior: 'auto' });
      heading.focus({ preventScroll: true });
    }
  }
  return true;
}

function navigate(next) {
  if (allowed && activeWrite) { blockWriteNavigation(); return; }
  const hash = `#${next}`;
  if (window.location.hash === hash) { showRoute(hash); return; }
  window.location.hash = hash;
}

async function hydrate(current) {
  ensureLiveLogs();
  if (route === 'status:monitoring') await loadMonitoring(current);
  else if (route === 'status:logs' && !liveLogs) await loadLogs(current);
  else if (route === 'channels:perplexity') await loadPerplexity(current);
  else if (route === 'channels:keys') {
    const reply = await request('/api/admin/keys/status');
    if (current() && reply.ok === true) applyKeyStatus(reply.keyStatus || []);
  }
}

function prepareLayout() {
  for (const old of $$('.view-panel')) {
    const group = old.dataset.groupPanel;
    const sub = old.dataset.viewPanel;
    if (group === 'tests') continue;
    if (group === 'deploy' || (group === 'status' && sub === 'runtime')) {
      old.hidden = false;
      old.className = 'diagnostic-block';
      old.dataset.diagnostic = sub;
      old.removeAttribute('data-group-panel');
      old.removeAttribute('data-view-panel');
      byId('advancedDiagnostics').append(old);
      continue;
    }
    const nextGroup = ['sources', 'fusion'].includes(group) ? 'channels' : group === 'mcp' ? 'access' : group;
    const nextSub = group === 'mcp' ? 'client' : sub;
    old.dataset.groupPanel = nextGroup;
    old.dataset.viewPanel = nextSub;
    panelMap.set(`${nextGroup}:${nextSub}`, old);
  }
  const directory = $('[data-subnav-group="channels"]');
  directory.prepend(make('p', '渠道目录', 'directory-title'));
  $('.workbench-rail').append(directory);
  const mobileSelect = byId('mobileChannelSelect');
  for (const entry of $$('.subnav-item[data-subview]', directory)) {
    const option = make('option', entry.textContent.trim());
    option.value = entry.dataset.subview;
    mobileSelect.append(option);
  }
  mobileSelect.addEventListener('change', () => {
    if (activeWrite) mobileSelect.value = route.split(':')[1];
    navigate(`channels:${mobileSelect.value}`);
  });
  for (const group of pairedGroups) {
    const pair = make('div', '', 'paired-workspace');
    pair.dataset.pair = group;
    pair.hidden = true;
    for (const [key, panel] of panelMap) if (key.startsWith(`${group}:`)) pair.append(panel);
    $('.panel-stage').append(pair);
  }
  byId('persistenceStatus').after(persistenceSpecs());
  for (const id of ['auditSearch2api', 'testApiModel', 'listApiModels', 'savePerplexityModel', 'testPerplexity', 'testSerper', 'testExa']) byId(id)?.closest('.test-row')?.remove();
  for (const id of ['keysWriteHfRow', 'keysHfTokenField', 'keysHfReady', 'keyStatusHint', 'syncApiModelHfSecrets', 'apiModelHfTokenField', 'apiModelHfReady']) {
    const node = byId(id);
    (node?.closest('label') || node)?.remove();
  }
  byId('saveKeys').closest('.test-row').remove();
  for (const id of [...ids, 'prompt']) {
    const panel = panelMap.get(`channels:${id}`);
    const spec = providers[id];
    const section = { mapping: spec?.fields || { apiModelSystemPrompt: 'fusion.apiModelSystemPrompt' }, editors: [], report: live(), save: button(id === 'prompt' ? '保存汇总提示词' : '保存本渠道修改', 'primary-button') };
    section.save.disabled = true;
    const settings = spec ? make('section', '', 'channel-settings') : panel;
    let testColumn;
    if (spec) {
      const title = $('.panel-title', panel);
      const heading = $('h2', title);
      heading.textContent = spec.name;
      $('svg', title)?.remove();
      section.role = make('span', providerRoles[id], 'channel-role');
      title.append(section.role);
      const note = $('.panel-note', panel);
      section.purpose = note || make('p', spec.purpose, 'panel-note');
      section.state = make('span', '还未检查', 'channel-state');
      section.checked = live(checkedLine(id));
      section.resume = make('div');
      const overview = make('div', '', 'channel-overview');
      overview.append(section.state, section.checked, section.resume);
      const primary = make('div', '', 'channel-intro');
      primary.append(title, section.purpose);
      const header = make('header', '', 'channel-header');
      header.append(primary, overview);
      const split = make('div', '', 'channel-split');
      testColumn = make('div', '', 'channel-testing');
      const settingsTitle = make('h3', '配置规格');
      settings.append(settingsTitle, ...panel.children);
      const jumps = make('div', '', 'channel-jumps');
      const jump = (label, target) => {
        const control = button(label);
        control.addEventListener('click', () => {
          const destination = target();
          if (!destination) return;
          destination.tabIndex = -1;
          destination.focus({ preventScroll: true });
          destination.scrollIntoView({ block: 'start' });
        });
        return control;
      };
      jumps.append(jump('配置', () => settingsTitle), jump('就地测试', () => $('.provider-test h3', testColumn)));
      primary.append(jumps);
      split.append(settings, testColumn);
      panel.classList.add('channel-workspace');
      panel.append(header, split);
      const entry = $(`.subnav-item[data-subview="${id}"]`);
      entry.classList.add('channel-nav-item');
      const lamp = make('i', '', 'status-lamp');
      lamp.setAttribute('aria-hidden', 'true');
      entry.prepend(lamp);
      entry.append(make('small', '还未检查', 'channel-nav-state'));
    }
    const keyGrid = make('div', '', 'key-status-grid');
    for (const key of spec?.keys || []) {
      const view = createKeyView(key, { edit: true, revealable: revealIds.has(key) });
      section.editors.push(view);
      keyGrid.append(view.card);
    }
    if (id === 'perplexity') {
      for (const [key, label] of [['perplexityTokenConfig', '账号 Cookie 池'], ['perplexityApiKey', '内部池访问密钥']]) keyGrid.append(createKeyView(key, { label }).card);
    }
    if (keyGrid.children.length) settings.append(make('h3', '凭据', 'section-divider-title'), keyGrid);
    if (section.editors.length || Object.keys(section.mapping).some((name) => hfVariables[name])) {
      section.sync = hfOptions();
      settings.append(section.sync.block);
    }
    const saveRow = make('div', '', 'test-row workspace-save');
    saveRow.append(section.save, section.report);
    settings.append(saveRow);
    workspace.set(id, section);
    action(section.save, section.report, (current) => saveWorkspace(section, current), { write: true, section });
    if (!spec) continue;
    const testArea = $(`[data-group-panel="tests"][data-view-panel="${id}-test"]`);
    const title = $('.panel-title', testArea);
    title.replaceWith(make('h3', id === 'apimodel' ? 'API Model 实测' : '就地测试'));
    testArea.hidden = false;
    testArea.className = 'provider-test';
    testArea.removeAttribute('data-group-panel');
    testArea.removeAttribute('data-view-panel');
    const note = $('.panel-note', testArea);
    note.textContent = `默认使用已保存设置。${spec.billed ? '点击会发起真实请求并消耗额度。' : '点击才会发起测试请求。'}`;
    if (id === 'tavily') {
      const fallback = button('测试融合抓取（可回退）');
      fallback.id = 'testFusionFetch';
      const details = make('details', '', 'admin-details');
      details.append(make('summary', '高级抓取验证'), make('p', '使用上方正文地址，可能走 Tavily 或 Firecrawl，并消耗额度。'), fallback);
      testArea.append(details);
    }
    for (const control of $$('input:not([type="checkbox"])', testArea)) {
      const label = { testFetchUrl: '抽取正文网址', testMapUrl: '站点地图网址', testFirecrawlUrl: '抓取网址', testPrompt: '对话问题' }[control.id] || '测试问题或关键词';
      control.setAttribute('aria-label', label);
    }
    const recovery = make('section', '', 'channel-recovery');
    recovery.append(make('h3', '保存与恢复'), persistenceSpecs(), make('small', '备份与写回标记只说明能力，不是本次操作的凭证。'));
    testColumn.append(testArea, recovery);
    bindTests(testArea);
  }
  const keyGrid = byId('keyStatusGrid');
  for (const id of ['libresearchEndpoint', 'search2apiBearer', 'search2apiCookie', 'search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy', 'apiModelUrl', 'apiModel', 'apiModelKey', 'apiModelFallbackUrl', 'apiModelFallbackModel', 'apiModelFallbackKey', 'tavilyApiKey', 'tavilyMcpToken', 'firecrawlApiKey', 'perplexityTokenConfig', 'perplexityApiKey', 'serperApiUrl', 'serperApiKey', 'exaApiUrl', 'exaApiKey', 'adminToken', 'mcpAuthToken']) {
    const proxy = ['search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy'].includes(id);
    const label = { libresearchEndpoint: 'LibreSearch 地址', apiModelUrl: 'API Model 接口地址', apiModel: 'API Model 模型顺序', apiModelFallbackUrl: 'API Model 备用地址', apiModelFallbackModel: 'API Model 备用模型顺序', serperApiUrl: 'Serper 接口地址', exaApiUrl: 'Exa 接口地址', perplexityTokenConfig: 'Perplexity Cookie 池', perplexityApiKey: 'Perplexity 内部池访问密钥', adminToken: '管理口令' }[id] || keyMeta[id]?.[0];
    const view = createKeyView(id, { label, edit: proxy, revealable: revealIds.has(id) });
    keyGrid.append(view.card);
    if (proxy) {
      const sync = hfOptions();
      const save = button('保存此代理');
      view.card.append(sync.block, save);
      action(save, view.feedback, (current) => singleKeySave(view, sync, current), { write: true });
    }
  }
  for (const [id, host, label] of [['adminToken', 'adminCredential', '更新管理口令'], ['mcpAuthToken', 'mcpCredential', '保存访问密钥']]) {
    const view = createKeyView(id, { edit: true, revealable: id === 'mcpAuthToken' });
    const sync = hfOptions();
    const save = button(label, 'primary-button');
    view.card.append(sync.block, save);
    byId(host).append(view.card);
    action(save, view.feedback, (current) => singleKeySave(view, sync, current), { write: true });
  }
  byId('perplexityCookieInput').dataset.transient = '';
  byId('securityHfToken').dataset.transient = '';
  byId('adminTokenInput').dataset.transient = '';
  for (const id of ['perplexityCookieHint', 'securityHint', 'monitoringHint', 'loginHint']) byId(id).setAttribute('role', 'status');
  text('perplexityCookieHint', '单独保存账号凭据：需要云端写回配置，是否热更新以返回结果为准。');
  text('clientMcpUrl', new URL('/mcp', window.location.origin).href);
}

function lockSession(message = '请登录后继续。') {
  stopLiveLogs();
  activeProbe = null;
  setProbeBusy();
  ++sessionVersion;
  ++routeVersion;
  allowed = false;
  configLoaded = false;
  baseline.clear();
  pendingSync.clear();
  clearTransient();
  workspace.forEach((entry) => { entry.save.disabled = true; });
  workbench.hidden = true;
  byId('logoutAdmin').hidden = true;
  byId('refreshConfig').disabled = true;
  byId('loginPanel').hidden = false;
  byId('configSummary').hidden = true;
  text('configSummary', '');
  renderPersistence();
  text('loginHint', message);
  status('待登录');
}

function applySession(session) {
  if (session.adminAuthEnabled && !session.adminAuthenticated) { lockSession(); return; }
  ++sessionVersion;
  allowed = true;
  workbench.hidden = false;
  byId('loginPanel').hidden = true;
  byId('logoutAdmin').hidden = !session.adminAuthEnabled;
  byId('refreshConfig').disabled = false;
  text('adminAuthState', session.adminAuthEnabled ? '已登录' : '未启用');
  text('mcpAuthState', session.mcpAuthEnabled ? '已启用' : '未启用');
  status('连接中');
}

async function refreshActive(initial = false) {
  const current = context();
  await loadConfig(current, initial);
  if (!current()) return;
  await loadProviderStatus(current);
  if (!current()) return;
  await hydrate(current);
  if (current()) status('已连接', 'ok');
}

function refreshFailed(current) {
  if (!current()) return;
  status('读取失败', 'fail');
  byId('configSummary').hidden = true;
  notify('部分数据未读取，请点击刷新。');
}

prepareLayout();
bindLogControls();
showRoute(window.location.hash, false);
byId('apiModel').addEventListener('input', renderApiModel);
$$('input[name="tavilyProviderChoice"]').forEach((node) => node.addEventListener('change', () => {
  byId('tavilyProvider').value = node.value;
  renderTavily();
}));
$$('.rail-item[data-group]').forEach((node) => node.addEventListener('click', (event) => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(`${node.dataset.group}:${defaults[node.dataset.group]}`);
}));
$$('.subnav-item[data-subview]').forEach((node) => node.addEventListener('click', () => navigate(`${node.closest('.subnav-group').dataset.subnavGroup}:${node.dataset.subview}`)));
window.addEventListener('hashchange', () => {
  if (window.location.hash === appliedHash || !showRoute(window.location.hash) || !allowed) return;
  const current = context();
  if (!configLoaded || byId('runtimeStatus').textContent === '正在读取' || byId('runtimeStatus').textContent === '连接中') {
    void refreshActive(!configLoaded).catch(() => refreshFailed(current));
  } else {
    const task = route.startsWith('channels:') ? Promise.all([loadProviderStatus(current), hydrate(current)]) : hydrate(current);
    void task.catch(() => { if (current()) notify('读取失败，请点击刷新重试。'); });
  }
});

action(byId('refreshConfig'), byId('runtimeStatus'), async (current) => {
  endReveal();
  status('正在读取');
  try { await refreshActive(); }
  catch { refreshFailed(current); }
});
action(byId('refreshMonitoring'), byId('monitoringHint'), (current) => loadMonitoring(current));
byId('probeMonitoring').addEventListener('click', () => void runProbe(false));
byId('deepProbeMonitoring').addEventListener('click', () => void runProbe(true));
action(byId('loadLogs'), byId('logViewer'), async (current) => {
  const stream = liveLogs;
  if (!stream || stream.paused) return;
  if (typeof EventSource === 'function' && (!stream.source || stream.source.readyState === EventSource.CLOSED)) connectLogs(stream);
  await loadLogs(current, stream);
});
action(byId('copyMcpUrl'), byId('runtimeStatus'), async (current) => {
  await navigator.clipboard.writeText(byId('clientMcpUrl').textContent);
  if (current()) notify('已复制接入地址。', 'ok');
});
action(byId('checkRuntime'), byId('runtimeCheckHint'), async (current) => {
  const [runtime, health] = await Promise.all([request('/status'), request('/health')]);
  if (!current()) return;
  text('mcpEndpoint', runtime.mcpEndpoint || '/mcp');
  text('healthState', health.status === 'ok' ? '进程已响应' : '待确认');
  text('runtimeCheckHint', '已读取进程状态。');
});
action(byId('resetApiModelPrompt'), workspace.get('prompt').report, () => {
  byId('apiModelSystemPrompt').value = '';
  workspace.get('prompt').report.textContent = '保存空白提示词后，服务将恢复默认提示词。';
});
byId('syncSecurityHfSecrets').addEventListener('change', () => {
  byId('securityHfTokenField').hidden = persistence.hf === true || !byId('syncSecurityHfSecrets').checked;
  if (byId('securityHfTokenField').hidden) byId('securityHfToken').value = '';
});
action(byId('rotateSession'), byId('securityHint'), async (current) => {
  if (!byId('rotateSessionSecret').checked) { text('securityHint', '请勾选会话重置确认。'); return; }
  endReveal();
  const sync = { toggle: byId('syncSecurityHfSecrets'), token: byId('securityHfToken') };
  await saveEdits([], sync, byId('securityHint'), current, true);
}, { write: true });
action(byId('savePerplexityCookie'), byId('perplexityCookieHint'), async (current) => {
  const input = byId('perplexityCookieInput');
  const cookieJson = input.value.trim();
  if (!cookieJson) { text('perplexityCookieHint', '请先填写账号凭据 JSON。'); return; }
  endReveal();
  text('perplexityCookieHint', '正在尝试写入…');
  try {
    const reply = await request('/api/admin/perplexity/cookie', { method: 'POST', body: { cookieJson } });
    if (!current()) return;
    if (reply.ok !== true || !reply.results?.some((item) => item.key === 'PERPLEXITY_TOKEN_CONFIG' && item.ok === true)) throw new Error('写回未确认');
    input.value = '';
    text('perplexityCookieHint', reply.hotReloaded === true ? '云端已写入，当前服务已热更新。' : reply.hotReloaded === false ? '云端已写入；未热更新，重启服务后生效。' : '云端已写入；热更新状态未知。');
    await refreshAfterWrite(current);
  } catch (error) {
    if (!current()) return;
    const invalid = ['INVALID_INPUT', 'INVALID_JSON', 'INVALID_STRUCTURE', 'INVALID_TOKEN_FIELDS'].includes(error.code);
    const unready = ['HF_SPACE_ID_MISSING', 'HF_WRITE_TOKEN_MISSING'].includes(error.code);
    text('perplexityCookieHint', invalid ? '账号凭据格式不符合要求，输入保留。' : unready ? '服务未配置云端写回，输入保留。' : '未确认云端写入，输入保留以便重试。');
  }
}, { write: true });

byId('loginAdmin').addEventListener('click', async () => {
  const login = byId('loginAdmin');
  const input = byId('adminTokenInput');
  const token = input.value.trim();
  if (!token) { text('loginHint', '请先输入管理口令。'); return; }
  login.disabled = true;
  input.value = '';
  text('loginHint', '正在验证口令…');
  try {
    const session = await request('/api/admin/login', { method: 'POST', body: { token } });
    applySession(session);
    showRoute(window.location.hash);
    if (allowed) await refreshActive(true);
  } catch {
    if (allowed) notify('已登录，但读取失败。请刷新。');
    else text('loginHint', '登录未确认，请再次输入口令。');
  } finally { login.disabled = false; }
});
byId('adminTokenInput').addEventListener('keydown', (event) => { if (event.key === 'Enter') byId('loginAdmin').click(); });
byId('logoutAdmin').addEventListener('click', async () => {
  lockSession('正在退出…');
  const version = sessionVersion;
  byId('loginAdmin').disabled = true;
  try {
    await request('/api/admin/logout', { method: 'POST' });
    if (version === sessionVersion) text('loginHint', '已退出，请重新登录。');
  } catch { if (version === sessionVersion) text('loginHint', '退出结果未确认；请关闭页面或重新登录。'); }
  finally { byId('loginAdmin').disabled = false; }
});

try {
  const session = await request('/api/admin/session');
  applySession(session);
  if (allowed) { showRoute(window.location.hash); await refreshActive(true); }
} catch {
  if (allowed) { status('读取失败', 'fail'); byId('configSummary').hidden = true; notify('部分数据未读取，请点击刷新。'); }
  else lockSession('未能确认登录状态，请重新登录。');
}
