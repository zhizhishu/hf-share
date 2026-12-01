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
  grok: { name: 'Grok', purpose: '综合多个来源的证据，不替代独立网页检索。', fields: { grokApiUrl: 'fusion.grokApiUrl', grokModel: 'fusion.grokModel' }, keys: ['grokApiKey'] },
  tavily: { name: 'Tavily', purpose: '检索、抽取正文或查看站点地图；避免无节制批量调用。', fields: { tavilyEnabled: 'fusion.tavilyEnabled', tavilyProvider: 'fusion.tavilyProvider', tavilyApiUrl: 'fusion.tavilyApiUrl', tavilyMcpUrl: 'fusion.tavilyMcpUrl', tavilyMcpSearchTool: 'fusion.tavilyMcpSearchTool', tavilyMcpExtractTool: 'fusion.tavilyMcpExtractTool', tavilyMcpMapTool: 'fusion.tavilyMcpMapTool' }, keys: ['tavilyApiKey', 'tavilyMcpToken'], billed: true },
  firecrawl: { name: 'Firecrawl', purpose: '用于抓取正文，不是搜索引擎。', fields: { firecrawlApiUrl: 'fusion.firecrawlApiUrl' }, keys: ['firecrawlApiKey'], billed: true },
  perplexity: { name: 'Perplexity', purpose: '用于带来源的问答；登录凭据过期后需更新。', fields: { perplexityModelSelect: 'perplexityModel' }, keys: [] },
  serper: { name: 'Serper', purpose: '用于查找 Google 搜索结果，避免高频批量测试。', fields: { serperApiUrl: 'serper.serperApiUrl' }, keys: ['serperApiKey'], billed: true },
  exa: { name: 'Exa', purpose: '按语义查找相关网页，适合补充关键词检索。', fields: { exaApiUrl: 'exa.exaApiUrl' }, keys: ['exaApiKey'], billed: true }
};
const ids = Object.keys(providers);
const providerRoles = { libresearch: '网页检索', search2api: '对话检索', grok: '汇总大脑', tavily: '搜索与正文', firecrawl: '网页抓取', perplexity: '研究问答', serper: '搜索索引', exa: '语义搜索' };
const providerRole = (id, item) => item?.profile?.typeZh || providerRoles[id];
const pairedGroups = ['access', 'security'];
const aliases = {
  libresearch: 'channels:libresearch', search2api: 'channels:search2api', fusion: 'channels:keys', keys: 'channels:keys',
  grok: 'channels:grok', prompt: 'channels:prompt', tavily: 'channels:tavily', firecrawl: 'channels:firecrawl',
  preview: 'tests:libresearch-test', search: 'tests:libresearch-test', 'fusion-test': 'tests:grok-test', fetch: 'tests:tavily-test',
  runtime: 'status:runtime', monitoring: 'status:monitoring'
};
// Restrict reveal to previously exposed key-center rows, excluding management and pool credentials.
const revealIds = new Set(['libresearchEndpoint', 'search2apiBearer', 'search2apiCookie', 'search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy', 'grokApiUrl', 'grokModel', 'grokApiKey', 'tavilyApiKey', 'tavilyMcpToken', 'firecrawlApiKey', 'serperApiUrl', 'serperApiKey', 'exaApiUrl', 'exaApiKey', 'mcpAuthToken']);
const keyMeta = {
  search2apiBearer: ['接口访问密钥', true], search2apiCookie: ['上游登录 Cookie', false, true],
  grokApiKey: ['Grok 访问密钥', true], tavilyApiKey: ['官方接口密钥', true], tavilyMcpToken: ['转接服务令牌', true],
  firecrawlApiKey: ['Firecrawl 访问密钥', true], serperApiKey: ['Serper 访问密钥', true], exaApiKey: ['Exa 访问密钥', true],
  search2apiBaseUrl: ['Search-2api 代理出口', false, true], searxngEngineProxy: ['LibreSearch 引擎代理', false, true],
  searxngProxy: ['LibreSearch 全局代理', false, true], adminToken: ['管理口令', false], mcpAuthToken: ['MCP 访问密钥', true]
};
const hfVariables = { grokApiUrl: 'GROK_API_URL', grokModel: 'GROK_MODEL', serperApiUrl: 'SERPER_API_URL', exaApiUrl: 'EXA_API_URL' };
const hfKeyNames = {
  search2apiBearer: 'SEARCH_SH_API_KEY', search2apiCookie: 'SEARCH_SH_COOKIE', grokApiKey: 'GROK_API_KEY',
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
let modelOptions = ['grok-4.7', 'grok-4.6'];
let toastTimer;
let nextCredentialEditor = 0;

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
window.addEventListener('pagehide', () => { ++routeVersion; clearTransient(); });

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
  if (name === 'grokModel') renderGrok();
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
  const mappings = [...Object.values(providers).map((row) => row.fields), { grokSystemPrompt: 'fusion.grokSystemPrompt' }];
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
  const sources = [['Grok', cfg.fusion?.hasGrokApiKey], ['Tavily', cfg.fusion?.hasTavilyCredentials], ['Firecrawl', cfg.fusion?.hasFirecrawlApiKey], ['Perplexity', cfg.perplexityConfigured], ['Serper', cfg.serper?.hasSerperAccess], ['Exa', cfg.exa?.hasExaAccess]];
  text('fusionKeyState', sources.filter(([, configured]) => configured).map(([name]) => name).join('、') || '暂无');
  text('perplexityCookieState', cfg.perplexityCookieConfigured ? '已配置（不显示明文）' : '未配置');
  text('perplexityConfiguredState', cfg.perplexityConfigured ? '已配置' : '未配置');
  const grokEnv = ['grokApiUrl', 'grokModel'].filter((id) => cfg.envOverrides?.[id]);
  byId('grokEnvLock').hidden = !grokEnv.length;
  text('grokEnvLock', '当前地址或模型由托管设置提供；未确认写回的更改，重启后可能被覆盖。');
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
    if (!value) return id === 'grokModel' || id === 'searchEndpoint';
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
        const normalizesEmpty = ['grokSystemPrompt', 'tavilyApiUrl', 'firecrawlApiUrl', 'serperApiUrl', 'exaApiUrl'].includes(id);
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
        messages.push(`${view?.title.textContent || (edit.id === 'grokModel' ? '模型顺序' : '接口地址')}：${outcome.message}。`);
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

function grokChain() { return [...new Set(byId('grokModel').value.split(',').map((model) => model.trim()).filter(Boolean))]; }

function renderGrok() {
  const chain = grokChain();
  const edit = (next, focusIndex) => {
    if (activeWrite) return;
    byId('grokModel').value = next.join(',');
    renderGrok();
    if (focusIndex !== undefined) (byId('grokChainList').children[focusIndex]?.querySelector('button:not([disabled])') || byId('grokModel')).focus();
  };
  byId('grokChainList').replaceChildren(...chain.map((model, i) => {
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
  byId('grokModelList').replaceChildren(...[...new Set([...chain, ...modelOptions])].map((model) => {
    const chosen = chain.includes(model);
    const option = button(model, `model-card${chosen ? ' active' : ''}`);
    option.setAttribute('aria-pressed', String(chosen));
    option.addEventListener('click', () => {
      edit(chosen ? chain.filter((entry) => entry !== model) : [...chain, model]);
      [...byId('grokModelList').children].find((node) => node.textContent === model)?.focus();
    });
    return option;
  }));
  text('grokModelHint', chain.length ? `当前顺序 ${chain.length} 个模型，首个优先。` : '请选择至少一个模型。');
}

const statusLabels = { up: '正常', warning: '待确认', down: '异常', paused: '未启用', cooldown: '暂停重试', configured: '配置已检查，尚未实测', unknown: '还未检查' };
const reasonLabels = { auth_error: '凭据验证失败', config_error: '设置不完整', rate_limited: '调用频率受限', timeout: '请求超时', network_error: '连接失败', provider_error: '服务返回错误', parse_error: '返回内容无法读取' };
function displayState(id, item) {
  if (!item) return 'unknown';
  if (item.configured === false) return 'paused';
  if (item.inCooldown === true || item.cooldown?.inCooldown === true) return 'cooldown';
  if (item.status === 'paused') return 'paused';
  if (providers[id]?.billed && item.source === 'probe' && item.status === 'up') return 'configured';
  if (!item.checkedAt) return 'unknown';
  return Object.hasOwn(statusLabels, item.status) ? item.status : 'unknown';
}

function checkedLine(id, item) {
  if (!item?.checkedAt) {
    return item?.configured === false ? '当前未启用，填写配置并保存后可用' : '尚无调用或体检记录，可点「就地测试」或「立即检测」验证';
  }
  const date = new Date(item.checkedAt);
  if (!Number.isFinite(date.getTime())) return '检查时间未知';
  const configuredProbe = providers[id]?.billed && item.source === 'probe';
  return [date.toLocaleString('zh-CN'), !configuredProbe && Number.isFinite(item.responseTimeMs) ? `${item.responseTimeMs} ms` : '', item.source === 'probe' ? (configuredProbe ? '配置检查' : '体检') : '调用记录'].filter(Boolean).join(' · ');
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

function renderMonitoring(snapshot) {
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
  byId('monitoringServices').replaceChildren(...rows.map((row) => {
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
    const detail = make('p', state === 'cooldown' ? cooldownText(row) : checkedLine(row.id, row), 'uptimer-msg');
    const reset = resetControl(row.id, row, detail);
    meta.append(go);
    if (reset) meta.append(reset);
    const grid = make('div', '', 'history-grid');
    const history = (Array.isArray(row.history) ? row.history : []).slice(-48);
    grid.setAttribute('role', 'img');
    grid.setAttribute('aria-label', `最近 48 个刻度，${history.length} 条记录`);
    // The aggregate cannot be presented as a measured rate when probes and calls share the history.
    const outcomes = history.filter((point) => point.status !== 'paused');
    const verifiedRate = Number.isFinite(row.uptime24h) && outcomes.length > 0
      && outcomes.every((point) => point.source && point.source !== 'probe');
    const rate = make('small', verifiedRate ? `${row.uptime24h.toFixed(1)}%` : '未知', 'uptimer-rate');
    rate.title = verifiedRate ? '服务端记录可用率' : '暂无可确认的实测可用率';
    for (const point of [...Array(48 - history.length).fill(null), ...history]) {
      // Legacy history omits source: an up point for a billed channel might only be a config probe.
      const unverified = point?.status === 'up' && providers[row.id].billed && !point.source;
      const type = point ? (providers[row.id].billed && point.source === 'probe' && point.status === 'up' ? 'configured' : unverified ? 'warning' : point.status) : 'empty';
      const cell = make('span', '', `history-cell ${['up', 'down', 'paused', 'empty'].includes(type) ? type : 'warning'}`);
      const date = point ? new Date(point.ts || point.checkedAt) : null;
      cell.title = point ? `${date && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '时间未知'} · ${unverified ? '状态已记录，未区分配置检查与实测' : statusLabels[type] || '待确认'}` : '暂无记录';
      grid.append(cell);
    }
    card.append(title, make('small', providerRole(row.id, providerStatus.get(row.id)), 'uptimer-role'), grid, rate, detail, meta);
    return card;
  }));
}

async function loadMonitoring(current, probe = false) {
  text('monitoringHint', probe ? '体检中…' : '读取中…');
  const read = ++statusRead;
  const snapshot = await request(`/api/admin/monitoring${probe ? '/probe' : ''}`, probe ? { method: 'POST', body: {} } : {});
  if (!current() || read !== statusRead) return;
  if (snapshot.ok !== true || !Array.isArray(snapshot.services)) throw new Error('未确认状态');
  for (const row of snapshot.services) {
    if (ids.includes(row.id)) providerStatus.set(row.id, { ...providerStatus.get(row.id), ...row });
  }
  renderProviderStatus();
  renderMonitoring(snapshot);
}

async function loadLogs(current) {
  const target = byId('logViewer');
  target.textContent = '读取中…';
  const params = new URLSearchParams({ limit: byId('logLimit').value || '120' });
  if (byId('logLevel').value) params.set('level', byId('logLevel').value);
  if (byId('logScope').value.trim()) params.set('scope', byId('logScope').value.trim());
  const reply = await request(`/api/admin/logs?${params}`);
  if (!current()) return;
  if (reply.ok !== true) throw new Error('日志未读取');
  text('logFilePath', reply.logFilePath || '未知');
  text('logCount', String(reply.count ?? 0));
  target.replaceChildren(...(reply.entries || []).map((entry) => {
    const row = make('article', '', 'log-entry');
    const header = make('div', '', 'log-entry-head');
    header.append(make('span', entry.level || '未知'), make('strong', safeText(entry.scope || '应用', 80)), make('time', safeText(entry.ts, 80)));
    row.append(header, make('p', safeText(entry.message, 240) || '无摘要'));
    return row;
  }));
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
  testGrokFromPreview: ['grok', () => ({ ...query('testGrokQuery'), extraSources: 2, model: byId('testGrokOverride').checked ? readValue(byId('grokModel')) || undefined : undefined }), (p) => [responseLine(p.model && `模型 ${safeText(p.model, 100)}`), [p.answer, p.content, p.text, p.summary].find((value) => typeof value === 'string')]],
  listGrokModelsFromTests: ['/api/admin/fusion/models', null, (p) => {
    modelOptions = (p.models || []).filter((item) => typeof item === 'string');
    renderGrok();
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
  if (route === 'status:monitoring') await loadMonitoring(current);
  else if (route === 'status:logs') await loadLogs(current);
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
  for (const id of ['auditSearch2api', 'testGrok', 'listGrokModels', 'savePerplexityModel', 'testPerplexity', 'testSerper', 'testExa']) byId(id)?.closest('.test-row')?.remove();
  for (const id of ['keysWriteHfRow', 'keysHfTokenField', 'keysHfReady', 'keyStatusHint', 'syncGrokHfSecrets', 'grokHfTokenField', 'grokHfReady']) {
    const node = byId(id);
    (node?.closest('label') || node)?.remove();
  }
  byId('saveKeys').closest('.test-row').remove();
  for (const id of [...ids, 'prompt']) {
    const panel = panelMap.get(`channels:${id}`);
    const spec = providers[id];
    const section = { mapping: spec?.fields || { grokSystemPrompt: 'fusion.grokSystemPrompt' }, editors: [], report: live(), save: button(id === 'prompt' ? '保存汇总提示词' : '保存本渠道修改', 'primary-button') };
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
      const view = createKeyView(key, { edit: true, revealable: true });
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
    title.replaceWith(make('h3', '就地测试'));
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
  for (const id of ['libresearchEndpoint', 'search2apiBearer', 'search2apiCookie', 'search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy', 'grokApiUrl', 'grokModel', 'grokApiKey', 'tavilyApiKey', 'tavilyMcpToken', 'firecrawlApiKey', 'perplexityTokenConfig', 'perplexityApiKey', 'serperApiUrl', 'serperApiKey', 'exaApiUrl', 'exaApiKey', 'adminToken', 'mcpAuthToken']) {
    const proxy = ['search2apiBaseUrl', 'searxngEngineProxy', 'searxngProxy'].includes(id);
    const label = { libresearchEndpoint: 'LibreSearch 地址', grokApiUrl: 'Grok 接口地址', grokModel: 'Grok 模型顺序', serperApiUrl: 'Serper 接口地址', exaApiUrl: 'Exa 接口地址', perplexityTokenConfig: 'Perplexity Cookie 池', perplexityApiKey: 'Perplexity 内部池访问密钥', adminToken: '管理口令' }[id] || keyMeta[id]?.[0];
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
showRoute(window.location.hash, false);
byId('grokModel').addEventListener('input', renderGrok);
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
action(byId('probeMonitoring'), byId('monitoringHint'), (current) => loadMonitoring(current, true));
action(byId('loadLogs'), byId('logViewer'), loadLogs);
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
action(byId('resetGrokPrompt'), workspace.get('prompt').report, () => {
  byId('grokSystemPrompt').value = '';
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
