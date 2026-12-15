import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyProviderError,
  computeProviderFingerprint,
  createProviderHealthStore,
  sanitizeErrorMessage
} from '../src/providerHealth.js';
import {
  assessModelAnswerQuality,
  executeSmartFetch,
  executeSmartResearch,
  shouldAutoSummarize
} from '../src/smartRouter.js';
import { buildEvidencePipeline, tokenSet } from '../src/fusionOrchestrator.js';

test('classifyProviderError separates hard auth, soft 403, rate limit and cutoff cancellation', () => {
  const err401 = new Error('HTTP 401 unauthorized');
  err401.status = 401;
  assert.equal(classifyProviderError(err401).errorType, 'auth_error');

  const err403 = new Error('HTTP 403 Cloudflare edge block');
  err403.status = 403;
  assert.equal(classifyProviderError(err403).errorType, 'network_error');

  const err429 = new Error('HTTP 429 too many requests');
  err429.status = 429;
  err429.retryAfter = '2';
  const rateLimited = classifyProviderError(err429);
  assert.equal(rateLimited.errorType, 'rate_limited');
  assert.equal(rateLimited.retryAfterMs, 30_000);

  const cutoff = new Error('cutoff aborted');
  cutoff.name = 'AbortError';
  cutoff.code = 'CUTOFF_CANCELLED';
  cutoff.isCutoffCancel = true;
  assert.equal(classifyProviderError(cutoff).errorType, 'cancelled');
});

test('sanitizeErrorMessage redacts bearer, provider tokens, cookies, userinfo and query credentials', () => {
  const dirty = [
    'Bearer sk-live-secret',
    'fc-firecrawl-secret th-tavily-secret hf_huggingface_secret',
    'https://user:pass@example.test/path?key=querysecret&api_key=apiquerysecret&token=tokensecret',
    '__Secure-session=cookiesecret; cf_clearance=clearancesecret'
  ].join(' ');
  const clean = sanitizeErrorMessage(dirty);

  for (const secret of [
    'sk-live-secret',
    'fc-firecrawl-secret',
    'th-tavily-secret',
    'hf_huggingface_secret',
    'user:pass',
    'querysecret',
    'apiquerysecret',
    'tokensecret',
    'cookiesecret',
    'clearancesecret'
  ]) {
    assert.equal(clean.includes(secret), false, `expected ${secret} to be redacted`);
  }
  assert.ok(clean.length <= 300);
});

test('provider health store hard-cools auth first failure, soft-cools after 3, and fingerprint changes clear stale state', () => {
  let now = 10_000;
  const store = createProviderHealthStore({
    clock: () => now,
    softCooldownMs: 1_000,
    maxSoftCooldownMs: 4_000,
    hardCooldownMs: 5_000,
    softWindowMs: 10_000
  });
  const config = { serperApiKey: 'fake-serper-key' };
  const fp = computeProviderFingerprint('serper', config);

  const err401 = new Error('HTTP 401 unauthorized');
  err401.status = 401;
  const hard = store.recordFailure('serper', fp, err401);
  assert.equal(hard.errorType, 'auth_error');
  assert.equal(hard.inCooldown, true);
  assert.equal(store.getCooldown('serper', fp).isHard, true);

  assert.equal(store.getCooldown('serper', computeProviderFingerprint('serper', { serperApiKey: 'rotated-key' })).inCooldown, false);

  const network = new Error('fetch failed');
  assert.equal(store.recordFailure('serper', fp, network).inCooldown, false);
  assert.equal(store.recordFailure('serper', fp, network).inCooldown, false);
  const third = store.recordFailure('serper', fp, network);
  assert.equal(third.errorType, 'network_error');
  assert.equal(third.failureCount, 3);
  assert.equal(third.inCooldown, true);
  assert.equal(store.getCooldown('serper', fp).inCooldown, true);

  now += 1_001;
  assert.equal(store.getCooldown('serper', fp).inCooldown, false);
  store.recordFailure('serper', fp, network);
  store.recordFailure('serper', fp, network);
  assert.equal(store.recordFailure('serper', fp, network).inCooldown, true);
  store.clearCooldown('serper');
  assert.equal(store.getCooldown('serper', fp).inCooldown, false);
});

test('pickHalfOpenFallback picks the earliest-expiring cooldown when every index provider is paused', () => {
  let now = 50_000;
  const store = createProviderHealthStore({
    clock: () => now,
    softFailureThreshold: 1,
    softCooldownMs: 1_000,
    hardCooldownMs: 8_000
  });
  const config = {
    searchEndpoint: 'https://libre.example.test/search',
    exaApiKey: 'fake-exa-key'
  };
  const libreFp = computeProviderFingerprint('libresearch', config);
  const exaFp = computeProviderFingerprint('exa', config);

  store.recordFailure('libresearch', libreFp, new Error('fetch failed'));
  now += 100;
  const err401 = new Error('HTTP 401 unauthorized');
  err401.status = 401;
  store.recordFailure('exa', exaFp, err401);

  assert.equal(store.pickHalfOpenFallback(['libresearch', 'exa'], config), 'libresearch');
  store.clearCooldown();
  assert.equal(store.pickHalfOpenFallback(['libresearch', 'exa'], config), null);
});

test('assessModelAnswerQuality blocks auth walls, marks empty refusals suspect, and passes concise factual answers', () => {
  assert.deepEqual(
    assessModelAnswerQuality('Please sign in to continue.'),
    { ok: false, quality: 'auth_wall', reason: 'auth_wall_or_login_required' }
  );

  const refusal = assessModelAnswerQuality("I'm sorry, I cannot answer that.");
  assert.equal(refusal.ok, false);
  assert.equal(refusal.quality, 'suspect');

  const conciseFact = assessModelAnswerQuality('Tesla was founded in 2003 by Martin Eberhard and Marc Tarpenning.');
  assert.equal(conciseFact.ok, true);
  assert.equal(conciseFact.quality, 'ok');
});

test('tokenSet emits CJK bigrams and suspect evidence is downweighted by 0.35x', () => {
  const tokens = tokenSet('TypeScript 类型系统');
  assert.equal(tokens.has('typescript'), true);
  assert.equal(tokens.has('类型'), true);
  assert.equal(tokens.has('型系'), true);
  assert.equal(tokens.has('系统'), true);
  assert.equal(tokens.has('ty'), false);

  const query = 'TypeScript 类型系统';
  const source = {
    provider: 'libresearch',
    title: 'TypeScript 类型系统入门',
    url: 'https://example.test/typescript-types',
    description: 'TypeScript 类型系统 类型兼容性 类型推断'
  };
  const normal = buildEvidencePipeline({ query, sources: [source], limit: 5 }).items[0];
  const suspect = buildEvidencePipeline({
    query,
    sources: [{ ...source, quality: 'suspect' }],
    limit: 5
  }).items[0];

  assert.ok(normal.relevance > 0, 'Chinese query relevance must not be zero');
  assert.equal(suspect.quality, 'suspect');
  assert.ok(Math.abs((suspect.score / normal.score) - 0.35) < 1e-9);
});

test('shouldAutoSummarize requires two providers, five items, and a question/comparison or enough weighted length', () => {
  const attempts = [
    { provider: 'libresearch', status: 'up' },
    { provider: 'serper', status: 'up' }
  ];
  const fiveItems = { items: [{}, {}, {}, {}, {}] };
  for (const provider of ['apimodel', 'apimodel_search']) {
    assert.equal(shouldAutoSummarize({
      query: 'TypeScript 是什么？', pipeline: fiveItems, attempts: [attempts[0], { provider, status: 'up' }]
    }), provider === 'apimodel_search');
  }
  assert.equal(shouldAutoSummarize({ query: 'TypeScript 是什么？', pipeline: fiveItems, attempts }), true);
  assert.equal(shouldAutoSummarize({ query: 'Tesla', pipeline: fiveItems, attempts }), false);
  assert.equal(
    shouldAutoSummarize({ query: 'typescript type narrowing reference guide', pipeline: fiveItems, attempts }),
    true
  );
  assert.equal(
    shouldAutoSummarize({ query: 'TypeScript 是什么？', pipeline: { items: [{}, {}, {}, {}] }, attempts }),
    false
  );
  assert.equal(
    shouldAutoSummarize({ query: 'TypeScript 是什么？', pipeline: fiveItems, attempts: attempts.slice(0, 1) }),
    false
  );
});

test('SmartSearch failure diagnostics omit opaque credentials and upstream response bodies', async (t) => {
  const credential = 'fixture-opaque-value';
  const bodyMarker = 'fixture-upstream-response-body';
  const failure = new Error(`HTTP 401 unauthorized: ${credential} ${bodyMarker}`);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw failure; };
  t.after(() => { globalThis.fetch = originalFetch; });

  const config = {
    searchEndpoint: 'https://libre.test/search',
    defaultParams: { format: 'json' },
    searchShChatEndpoint: 'https://search2api.test/chat',
    searchShApiKey: credential,
    tavilyApiKey: credential,
    firecrawlApiKey: credential
  };
  const events = [];
  const monitor = { record: (id, event) => events.push({ id, ...event }) };
  const urlResult = await executeSmartFetch({ config, url: 'https://target.test/page', monitor });
  assert.equal(urlResult.ok, false);
  assert.match(urlResult.attempts.find((attempt) => attempt.provider === 'html_fetch')?.message, /HTTP 401/);

  const healthStore = createProviderHealthStore();
  const result = await executeSmartResearch({ config, input: 'fixture keyword', summarize: false, healthStore, monitor });
  const attempt = result.attempts.find((entry) => entry.provider === 'search2api');
  assert.equal(attempt?.errorType, 'auth_error');
  const cooldown = healthStore.getCooldown('search2api', computeProviderFingerprint('search2api', config));
  assert.equal(cooldown.inCooldown, true);
  assert.match(cooldown.reason, /auth_error/);
  assert.ok(events.some((event) => event.id === 'tavily' && event.source === 'smart_fetch'));
  const diagnostics = JSON.stringify([urlResult.attempts, result.attempts, result.evidence, cooldown, events]);
  assert.ok(!diagnostics.includes(credential));
  assert.ok(!diagnostics.includes(bodyMarker));
});

test('executeSmartResearch races fast sources, applies cooldown skips, and cancels slow stragglers without cooling them down', async (t) => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const config = {
    searchEndpoint: 'https://libre.test/search',
    defaultParams: { format: 'json' },
    searchShChatEndpoint: 'https://search2api.test/chat',
    searchShApiKey: 'fake-search2api-key',
    perplexityApiUrl: 'https://perplexity.test',
    perplexityApiKey: 'fake-perplexity-key',
    tavilyProvider: 'rest',
    tavilyApiUrl: 'https://tavily.test',
    tavilyApiKey: 'fake-tavily-key',
    serperApiUrl: 'https://serper.test',
    serperApiKey: 'fake-serper-key',
    exaApiUrl: 'https://exa.test',
    exaApiKey: 'fake-exa-key',
    apiModelUrl: 'https://model.test',
    apiModelKey: 'fake-api-key',
    apiModelWebSearch: 'off'
  };
  const healthStore = createProviderHealthStore();
  const exaFp = computeProviderFingerprint('exa', config);
  const exaAuthError = new Error('HTTP 401 unauthorized');
  exaAuthError.status = 401;
  healthStore.recordFailure('exa', exaFp, exaAuthError);

  globalThis.fetch = (input, init = {}) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://libre.test/')) {
      return Promise.resolve(jsonResponse({
        answers: [],
        results: makeSearchResults('libre', 5),
        suggestions: []
      }));
    }
    if (url.startsWith('https://serper.test/')) {
      return Promise.resolve(jsonResponse({
        organic: makeSearchResults('serper', 5).map((item) => ({
          title: item.title,
          link: item.url,
          snippet: item.content
        }))
      }));
    }
    if (url.startsWith('https://tavily.test/')) {
      return delayedResponse({ results: makeSearchResults('tavily', 5) }, 250);
    }
    if (url.startsWith('https://exa.test/')) {
      return delayedResponse({ results: makeSearchResults('exa', 5) }, 250);
    }
    if (url.startsWith('https://search2api.test/')) {
      return abortableSlowResponse('data: {"choices":[{"delta":{"content":"TypeScript narrowing answer 12345"}}]}\n\ndata: [DONE]\n\n', 500, init.signal);
    }
    if (url.startsWith('https://perplexity.test/')) {
      return abortableSlowResponse({
        model: 'perplexity-search',
        choices: [{ message: { content: 'TypeScript narrowing answer 12345' } }],
        sources: []
      }, 500, init.signal, true);
    }
    return Promise.reject(new Error(`unexpected network access in test: ${url}`));
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const observations = [];
  const startedAt = Date.now();
  const result = await executeSmartResearch({
    config,
    input: 'TypeScript narrowing',
    limit: 5,
    deep: false,
    summarize: false,
    timeoutMs: 5_000,
    cutoffMs: 30,
    healthStore,
    monitor: { record: (id) => observations.push(id) }
  });
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 220, `expected cutoff near 30ms plus overhead, got ${elapsedMs}ms`);
  assert.equal(result.attempts.find((attempt) => attempt.provider === 'libresearch')?.status, 'up');
  assert.equal(result.attempts.find((attempt) => attempt.provider === 'serper')?.status, 'up');

  const exaAttempt = result.attempts.find((attempt) => attempt.provider === 'exa');
  assert.equal(exaAttempt?.status, 'paused');
  assert.equal(exaAttempt?.skippedReason, 'cooldown');
  assert.equal(calls.some((url) => url.startsWith('https://exa.test/')), false);
  assert.ok(!observations.includes('exa'), 'a cooldown skip is not a monitoring observation');

  for (const provider of ['tavily', 'search2api', 'perplexity']) {
    const attempt = result.attempts.find((item) => item.provider === provider);
    assert.equal(attempt?.status, 'cancelled', `${provider} should be cutoff-cancelled`);
    assert.equal(attempt?.errorType, 'cancelled');
    assert.ok(!observations.includes(provider), `${provider} cancellation must not reach the monitor`);
    assert.equal(
      healthStore.getCooldown(provider, computeProviderFingerprint(provider, config)).inCooldown,
      false,
      `${provider} cancellation must not create cooldown`
    );
  }
});

test('half-open fallback probes the sole configured index even when other index providers are absent or disabled', async (t) => {
  const config = {
    searchEndpoint: 'https://libre.test/search',
    defaultParams: { format: 'json' },
    tavilyEnabled: false,
    tavilyApiKey: 'fixture-disabled-tavily-key',
    serperEnabled: false,
    serperApiKey: 'fixture-disabled-serper-key'
  };
  const healthStore = createProviderHealthStore();
  const fingerprint = computeProviderFingerprint('libresearch', config);
  healthStore.recordFailure('libresearch', fingerprint, new Error('HTTP 401 unauthorized'));
  assert.equal(healthStore.getCooldown('libresearch', fingerprint).inCooldown, true);

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    calls.push(url.origin + url.pathname);
    if (url.origin !== 'https://libre.test' || url.pathname !== '/search') throw new Error('Unexpected fixture destination');
    return jsonResponse({ results: makeSearchResults('libre', 5) });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await executeSmartResearch({ config, healthStore, input: 'TypeScript narrowing', summarize: false });
  const attempt = result.attempts.find((entry) => entry.provider === 'libresearch');
  assert.equal(attempt?.status, 'up');
  assert.ok(calls.length > 0 && calls.every((url) => url === 'https://libre.test/search'));
  assert.equal(healthStore.getCooldown('libresearch', fingerprint).inCooldown, false);
});

function makeSearchResults(prefix, count) {
  return Array.from({ length: count }, (_, index) => ({
    title: `TypeScript narrowing ${prefix} result ${index + 1}`,
    url: `https://${prefix}-${index + 1}.example.test/typescript-narrowing`,
    content: `TypeScript narrowing type predicates and control flow analysis ${index + 1}`,
    snippet: `TypeScript narrowing type predicates and control flow analysis ${index + 1}`
  }));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function delayedResponse(payload, delayMs) {
  return new Promise((resolve) => {
    setTimeout(() => resolve(jsonResponse(payload)), delayMs);
  });
}

function abortableSlowResponse(payload, delayMs, signal, asJson = false) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve(asJson ? jsonResponse(payload) : new Response(payload, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      }));
    }, delayMs);
    signal?.addEventListener?.('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted', 'AbortError'));
    }, { once: true });
  });
}

// Controlled providers: no requests leave this process.
function qualityFixture(t, { failAnswer = false, blocked = [] } = {}) {
  const config = {searchEndpoint:'https://libre.test/search', defaultParams:{format:'json'}, searchShChatEndpoint:'https://search2api.test/chat', perplexityApiUrl:'https://perplexity.test', tavilyEnabled:true,tavilyProvider:'rest',tavilyApiUrl:'https://tavily.test',tavilyApiKey:'fixture',serperApiUrl:'https://serper.test',serperApiKey:'fixture',exaApiUrl:'https://exa.test',exaApiKey:'fixture'};
  const signals = {}, timeline = [], citation = 'https://libre-1.example.test/typescript-narrowing'; let calls = 0;
  const original = globalThis.fetch; t.after(() => {globalThis.fetch = original;});
  globalThis.fetch = async (input, init={}) => {
    const u = new URL(input), id = u.hostname.split('.')[0];
    if (u.pathname === '/extract') { timeline.push('page-start'); const r = await delayedResponse({results:[{raw_content:'TypeScript page content 2026'}]},100); timeline.push('page-end'); return r; }
    if (blocked.includes(id)) { signals[id] = init.signal; return abortableSlowResponse({},500,init.signal,true); }
    const rows = makeSearchResults(id,8);
    if (id === 'libre') return jsonResponse({results:rows});
    if (id === 'tavily' || id === 'exa') return jsonResponse({results:rows});
    if (id === 'serper') return jsonResponse({organic:rows.map(x=>({...x,link:x.url}))});
    if (id === 'search2api' || id === 'perplexity') {
      if (id === 'search2api') { calls++; if (failAnswer) return jsonResponse({},500); }
      const r=await abortableSlowResponse({choices:[{message:{content:`TypeScript 2026 documentation [Spec](${citation})`}}]},120,init.signal,true);
      timeline.push(id+'-end'); return r;
    }
    throw new Error('unexpected fixture destination');
  };
  return {run: opts => executeSmartResearch({config,input:'TypeScript narrowing',summarize:false,healthStore:createProviderHealthStore(),cutoffMs:30,aiCutoffMs:300,...opts}),signals,timeline,calls:()=>calls,citation};
}
test('AI answers enter evidence after index cutoff', async t => {
  const f=qualityFixture(t,{blocked:['tavily']});const out=await f.run();
  for (const id of ['search2api','perplexity']) assert.ok(out.pipeline.evidenceBlocks.some(b=>b.provider===id));
  assert.equal(f.signals.tavily.aborted,true);
});
test('deep reading overlaps both AI answers and retains both pages', async t => {
  const f=qualityFixture(t);const start=performance.now();const out=await f.run({deep:true});
  t.diagnostic(`fixture ${Math.round(performance.now()-start)}ms; ${f.timeline.join(',')}; pages=${out.fetched.length}`);
  assert.deepEqual(f.timeline.slice(0,2),['page-start','page-start']);assert.equal(out.fetched.filter(x=>x.ok).length,2);
  for (const id of ['search2api','perplexity']) assert.ok(out.pipeline.evidenceBlocks.some(b=>b.provider===id));
  assert.equal(f.calls(),1);assert.ok(out.sources.some(s=>s.url===f.citation));
  assert.ok(out.pipeline.items.find(i=>i.url===f.citation)?.matchedProviders.includes('search2api'));
});
test('upstream rejection does not replay Search-2api request',async t=>{const f=qualityFixture(t,{failAnswer:true});const out=await f.run();assert.equal(f.calls(),1);assert.equal(out.attempts.find(x=>x.provider==='search2api').status,'down');});
test('cutoff reaches each index HTTP transport',async t=>{
  // At least two fast providers must settle before the cutoff is armed.
  for (const id of ['tavily','serper','exa']) {const f=qualityFixture(t,{blocked:[id]});await f.run();assert.equal(f.signals[id].aborted,true,id);}
});
test('late failures cannot undo provider or global resets',()=>{
  const s=createProviderHealthStore(), id='apimodel';for(const target of [id,id,undefined]){const gen=s.getGeneration(id);s.clearCooldown(target);assert.equal(s.recordFailure(id,'fp',new Error('HTTP 401'),[],{generation:gen}).stale,true);assert.equal(s.getCooldown(id,'fp').inCooldown,false);}
});
test('URL research auto returns short text directly, questions request synthesis',async t=>{
  const orig=globalThis.fetch;t.after(()=>globalThis.fetch=orig);let apiModelCalls=0;
  globalThis.fetch=async(u)=>{if(String(u).includes('model.test')){apiModelCalls++;return jsonResponse({choices:[{message:{content:'fixture answer'}}]});}return new Response('Short fixture article.');};
  const opts={input:'https://article.test/page',config:{apiModelUrl:'https://model.test/v1',apiModelKey:'fixture',apiModel:'fixture',apiModelWebSearch:'off'},summarize:'auto'};
  const short=await executeSmartResearch(opts);assert.equal(short.summarize,false);assert.ok(short.summarySkippedReason);assert.equal(apiModelCalls,0);
  const asked=await executeSmartResearch({...opts,question:'What does it say?'});assert.equal(asked.summarize,true);assert.ok(apiModelCalls>0);
});

test('Search-2api rejects HTTP 200 error frames without using partial output as evidence', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const body of ['data: {"choices":[{"delta":{"content":"partial fixture output"}}]}\n\ndata: {"choices":[{"finish_reason":"error","delta":{"content":"opaque-error-marker"}}]}\n\n', 'data: opaque-error-marker\n\n', '{"error":true,"content":"opaque-error-marker"}']) {
    let calls = 0;
    globalThis.fetch = async url => {
      if (String(url) !== 'https://search2api.test/chat') throw new Error('Other fixture provider unavailable');
      calls++; return new Response(body);
    };
    const result = await executeSmartResearch({config:{searchShChatEndpoint:'https://search2api.test/chat'},input:'local fixture',summarize:false,healthStore:createProviderHealthStore()});
    assert.equal(calls,1);assert.equal(result.attempts.find(a=>a.provider==='search2api').status,'down');
    assert.ok(!JSON.stringify(result).includes('opaque-error-marker'));assert.ok(!result.pipeline.evidenceBlocks.some(b=>b.provider==='search2api'));
  }
});
