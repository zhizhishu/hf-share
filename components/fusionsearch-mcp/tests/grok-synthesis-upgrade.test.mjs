// Root-fix upgrade tests for API Model synthesis (offline, mocked fetch only).
//
// Covers:
//   1. query-relevant excerpting (evidenceExcerpt.js)
//   2. fused evidence pipeline + budgeted synthesis prompt + Markdown formatting
//   3. two-tier API Model timeout (TTFB / stream-idle / total cap) with real cancellation
//   4. reasoning_effort default + 400/422 auto-strip + multi-model budget fallback
//   5. structured degradation classification (reasoning-only / truncated / empty)
//   6. MCP progress ticks + heartbeats + caller-signal cancellation

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeRrfScores,
  extractQueryTerms,
  formatBudgetedSection,
  passageScore,
  relevantExcerpt
} from '../src/evidenceExcerpt.js';
import {
  buildEvidencePipeline,
  buildResearchSynthesisPrompt
} from '../src/fusionOrchestrator.js';
import {
  DEFAULT_API_MODEL_REASONING_EFFORT,
  executeApiModelWebSearch,
  getFusionPublicConfig,
  apiModelCandidateBudgetMs,
  makeApiModelError,
  normalizeReasoningEffort,
  resolveFusionConfig
} from '../src/fusionClients.js';
import {
  classifyProviderError,
  computeProviderFingerprint,
  createProviderHealthStore,
  describeProviderFailure
} from '../src/providerHealth.js';
import {
  createMcpProgressReporter,
  createProgressReporter,
  noopProgressReporter
} from '../src/progressReporter.js';
import { executeSmartResearch, formatSmartResearchResult } from '../src/smartRouter.js';
import { SMART_STRATEGIES } from '../src/smartStrategies.js';

const QUERY = 'docker networking bridge overlay';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function abortError() {
  return new DOMException('The operation was aborted', 'AbortError');
}

// SSE response whose chunks are delivered with per-chunk delays.
function sseResponse(chunks, { signal, delayMs = 0 } = {}) {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(abortError());
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const delay = typeof delayMs === 'function' ? delayMs(index) : delayMs;
      if (delay > 0) await sleep(delay);
      if (signal?.aborted) {
        controller.error(abortError());
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]));
      index += 1;
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// Emits `initialChunks`, then stalls until the request signal aborts.
function stallingSseResponse(initialChunks, signal) {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(abortError());
        return;
      }
      if (index < initialChunks.length) {
        controller.enqueue(encoder.encode(initialChunks[index]));
        index += 1;
        return;
      }
      await new Promise((resolve) => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 3000);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      controller.error(abortError());
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

// Never-ending active stream: keeps emitting content until the request signal aborts.
function endlessSseResponse(signal, { delayMs = 10 } = {}) {
  const encoder = new TextEncoder();
  let counter = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(abortError());
        return;
      }
      await sleep(delayMs);
      if (signal?.aborted) {
        controller.error(abortError());
        return;
      }
      counter += 1;
      controller.enqueue(encoder.encode(
        `data: ${JSON.stringify({ choices: [{ delta: { content: `token-${counter} ` } }] })}\n\n`
      ));
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function apiModelConfig(overrides = {}) {
  return {
    apiModelUrl: 'https://model.test/v1',
    apiModelKey: 'fixture-api-key',
    apiModel: 'fixture-api-model',
    ...overrides
  };
}

// --- 1. evidenceExcerpt -----------------------------------------------------

test('extractQueryTerms normalizes, strips URLs/stop words, and emits CJK bigrams', () => {
  const terms = extractQueryTerms(
    'How does the official Docker Networking documentation explain https://docs.test/x? 类型系统'
  );
  assert.ok(terms.has('docker'));
  assert.ok(terms.has('networking'));
  assert.equal(terms.has('how'), false);
  assert.equal(terms.has('the'), false);
  assert.equal(terms.has('official'), false);
  assert.equal(terms.has('documentation'), false);
  assert.equal(terms.has('docs'), false, 'URL targets must be stripped');
  assert.ok(terms.has('类型'));
  assert.ok(terms.has('型系'));
  assert.ok(terms.has('系统'));
  assert.equal(terms.has('ty'), false);
});

test('relevantExcerpt picks query-relevant passages, keeps early metadata, and drops reference/link farms', () => {
  const text = [
    '# Docker Networking Guide',
    'Proceedings of the Docker Conference 2024, published in the Journal of Container Systems.',
    'Pricing and promotional boilerplate unrelated to the topic.',
    '## Abstract',
    'Docker networking defaults to bridge networks; overlay networks connect swarm services across hosts.',
    '## References',
    '[1] https://ref-1.example.test/paper [2] https://ref-2.example.test/paper',
    '## Methods',
    'We benchmarked bridge and overlay networking latency with host mode.'
  ].join('\n\n');

  const excerpt = relevantExcerpt(text, 'docker networking bridge overlay', 350);
  assert.ok(excerpt.length <= 350, `excerpt must obey the char limit: ${excerpt.length}`);
  assert.ok(excerpt.includes('# Docker Networking Guide'), 'early title metadata must survive');
  assert.ok(excerpt.includes('Docker Conference 2024'), 'venue/year metadata must survive');
  assert.ok(excerpt.includes('bridge networks'), 'the on-topic abstract passage must be selected');
  assert.ok(excerpt.includes('benchmarked bridge and overlay'), 'the methods passage must be selected');
  assert.equal(excerpt.includes('ref-1.example.test'), false, 'References links must not win budget');
  assert.ok(
    excerpt.indexOf('# Docker Networking Guide') < excerpt.indexOf('bridge networks'),
    'selected passages must keep document order'
  );

  const terms = extractQueryTerms('docker networking');
  const relevant = passageScore('Docker networking bridge', terms);
  const references = passageScore('## References', terms);
  assert.ok(relevant > 0);
  assert.ok(references < relevant);
  const linkFarm = Array.from({ length: 20 }, (_, index) => `https://link-${index}.example.test/x`).join(' ');
  assert.ok(passageScore(linkFarm, terms) <= -4, 'link density penalty is capped at 4');

  assert.equal(relevantExcerpt('', 'q', 100), '');
  assert.equal(relevantExcerpt('abc', 'q', 0), '');
  assert.equal(relevantExcerpt('short', 'q', 100), 'short');
  const truncated = relevantExcerpt('x'.repeat(1000), 'q', 100);
  assert.ok(truncated.length > 0 && truncated.length <= 100);
});

test('computeRrfScores sums 1/(60+rank) per provider list and normalizes URLs', () => {
  const scores = computeRrfScores([
    [{ url: 'https://a.test/x' }, { url: 'https://b.test/y' }],
    [{ url: 'https://a.test/x' }]
  ], 60);
  assert.ok(Math.abs(scores.get('a.test/x') - (1 / 61 + 1 / 61)) < 1e-12);
  assert.ok(Math.abs(scores.get('b.test/y') - 1 / 62) < 1e-12);
});

test('formatBudgetedSection reserves advisory budget and never exceeds maxChars', () => {
  const section = formatBudgetedSection({
    headerText: 'H'.repeat(80),
    items: [
      { title: 'A', url: 'https://a.test/x', content: 'docker networking bridge overlay '.repeat(200) },
      { title: 'B', url: 'https://b.test/x', description: 'docker networking', content: 'overlay detail '.repeat(200) }
    ],
    advisoryAnswers: [{ provider: 'perplexity', content: 'advisory answer '.repeat(400) }],
    maxChars: 2500,
    query: QUERY
  });
  assert.ok(section.totalChars <= 2500);
  assert.ok(section.advisoryText.length > 0);
  assert.ok(section.itemsText.includes('[1] A'));
  assert.ok(section.itemsText.includes('[2] B'), 'items are compressed, never silently dropped');
});

// --- 2. pipeline + synthesis prompt + Markdown ------------------------------

function pipelineSources() {
  return [
    {
      provider: 'libresearch',
      title: 'Docker networking guide',
      url: 'https://libre-1.example.test/docker-networking',
      description: 'Docker networking overview'
    },
    {
      provider: 'libresearch',
      title: 'Bridge vs overlay',
      url: 'https://libre-2.example.test/bridge-overlay',
      description: 'Compare bridge and overlay networks'
    },
    {
      provider: 'tavily',
      title: 'Docker networking guide',
      url: 'https://libre-1.example.test/docker-networking',
      description: 'Docker networking overview'
    },
    {
      provider: 'serper',
      title: 'Overlay networks',
      url: 'https://serper-1.example.test/overlay',
      description: 'Overlay networking and swarm'
    }
  ];
}

test('buildEvidencePipeline removes duplicate Summary/Content, keeps blocks intact, splits AI answers and applies RRF', () => {
  const duplicated = {
    provider: 'libresearch',
    title: 'Dup',
    url: 'https://dup.example.test/x',
    description: 'docker networking bridge summary',
    content: 'docker networking bridge summary and much more detail about overlay networking'
  };
  const dupPipeline = buildEvidencePipeline({ query: QUERY, sources: [duplicated], limit: 5 });
  const dupItem = dupPipeline.items[0];
  assert.equal(dupItem.description, '', 'content that starts with the description must clear the duplicate summary');
  assert.ok(dupItem.content.startsWith('docker networking bridge summary'));

  const blocks = [
    { provider: 'libresearch', title: 'LibreSearch dump', content: 'DUMP-MARKER libresearch result dump' },
    { provider: 'search2api', title: 'Search-2api answer', content: 'SEARCH2API-MARKER unique answer with [Spec](https://spec.test/x)' },
    { provider: 'perplexity', title: 'Perplexity answer', content: 'PERPLEXITY-MARKER unique answer' }
  ];
  const pipeline = buildEvidencePipeline({
    query: QUERY,
    sources: pipelineSources(),
    evidenceBlocks: blocks,
    attempts: [{ provider: 'libresearch', status: 'up' }],
    limit: 10
  });

  assert.equal(pipeline.evidenceBlocks, blocks, 'raw evidence blocks must stay on the pipeline');
  assert.ok(
    pipeline.items.every((item) => !`${item.description} ${item.content}`.includes('DUMP-MARKER')),
    'whole-provider index dumps must not be re-normalized when URL evidence exists'
  );
  assert.deepEqual(
    pipeline.advisoryAnswers.map((answer) => answer.provider).sort(),
    ['perplexity', 'search2api']
  );
  assert.ok(pipeline.advisoryAnswers.some((answer) => answer.content.includes('SEARCH2API-MARKER')));
  assert.ok(pipeline.items.every((item) => !/SEARCH2API-MARKER|PERPLEXITY-MARKER/.test(item.content)));

  const deduped = buildEvidencePipeline({
    query: 'q',
    sources: [{ provider: 'libresearch', title: 'x', url: 'https://x.test/a' }],
    evidenceBlocks: [
      { provider: 'search2api', content: 'short' },
      { provider: 'search2api', content: 'longer answer text' }
    ],
    limit: 5
  });
  assert.equal(deduped.advisoryAnswers.length, 1);
  assert.equal(deduped.advisoryAnswers[0].content, 'longer answer text');

  const fallback = buildEvidencePipeline({
    query: 'q',
    evidenceBlocks: [{ provider: 'fetch', title: 'page', content: 'page body text' }]
  });
  assert.ok(fallback.items.length >= 1, 'block-only pipelines still normalize non-AI blocks as evidence');

  const fetchDump = buildEvidencePipeline({
    query: 'q',
    sources: [{ provider: 'firecrawl', title: 'page', url: 'https://page.example.test/a' }],
    evidenceBlocks: [{ provider: 'fetch', title: 'dump', content: 'FETCH-DUMP-MARKER' }],
    limit: 5
  });
  assert.ok(
    fetchDump.items.every((item) => !`${item.description} ${item.content}`.includes('FETCH-DUMP-MARKER')),
    'generic fetch dumps are excluded once fetched URL evidence exists'
  );

  const rrfItem = pipeline.items.find((item) => item.url.includes('libre-1.example.test'));
  assert.ok(Math.abs(rrfItem.rrfScore - (1 / 61 + 1 / 61)) < 1e-12, 'cross-provider URL gets summed RRF');

  const normal = buildEvidencePipeline({ query: QUERY, sources: pipelineSources(), limit: 10 });
  const suspect = buildEvidencePipeline({
    query: QUERY,
    sources: pipelineSources().map((source) => ({ ...source, quality: 'suspect' })),
    limit: 10
  });
  const normalItem = normal.items.find((item) => item.url.includes('libre-1.example.test'));
  const suspectItem = suspect.items.find((item) => item.url.includes('libre-1.example.test'));
  assert.equal(normalItem.quality, undefined);
  assert.equal(suspectItem.quality, 'suspect');
  assert.ok(
    Math.abs(suspectItem.score / normalItem.score - 0.35) < 1e-9,
    'RRF boost must not break the exact 0.35x suspect downweight'
  );
});

test('buildResearchSynthesisPrompt obeys maxPromptChars and never re-appends raw evidence blocks', () => {
  const items = Array.from({ length: 12 }, (_, index) => ({
    provider: 'libresearch',
    title: `Evidence ${index + 1}`,
    url: `https://evidence-${index + 1}.example.test/doc`,
    description: 'docker networking bridge '.repeat(40),
    content: 'overlay networking detail '.repeat(200),
    matchedProviders: ['libresearch', 'tavily'],
    score: 5,
    relevance: 1
  }));
  const pipeline = {
    query: QUERY,
    items,
    attempts: [{ provider: 'libresearch', status: 'up' }],
    advisoryAnswers: [{ provider: 'perplexity', content: 'advisory '.repeat(1000) }],
    evidenceBlocks: [{ provider: 'libresearch', content: 'RAW-MARKER dump' }],
    crossCheck: {
      confidence: 'medium',
      reasons: ['2 个 provider 返回可用证据'],
      topCorroboration: [{ title: 'Evidence 1', providerCount: 2, providers: ['libresearch', 'tavily'] }],
      singleSourceTopCount: 0,
      providerCoverage: []
    }
  };

  const prompt = buildResearchSynthesisPrompt(pipeline, { maxPromptChars: 5000 });
  assert.ok(prompt.length <= 5000, `prompt length ${prompt.length} must respect maxPromptChars`);
  assert.equal(prompt.includes('Raw evidence blocks'), false);
  assert.equal(prompt.includes('RAW-MARKER'), false);
  assert.ok(prompt.includes('User question:'));
  assert.ok(prompt.includes('AI advisory answers'));

  const tiny = buildResearchSynthesisPrompt(pipeline, { maxPromptChars: 200 });
  assert.ok(tiny.length <= 200);
});

test('formatSmartResearchResult omits the raw ## 证据 dump but keeps result.evidence on the object', () => {
  const result = {
    ok: true,
    mode: 'keyword',
    query: QUERY,
    attempts: [{ provider: 'libresearch', status: 'up', responseTimeMs: 12 }],
    summarize: false,
    evidence: ['## LibreSearch\nRAW-PROVIDER-DUMP'],
    sources: [{ title: 'Docker networking guide', url: 'https://libre-1.example.test/docker-networking', provider: 'libresearch' }],
    pipeline: {
      query: QUERY,
      items: [],
      advisoryAnswers: [{ provider: 'search2api', content: 'AI-ONLY-FACT-42' }],
      crossCheck: {
        confidence: 'low',
        reasons: ['1 个 provider 返回可用证据'],
        providerCoverage: [],
        topCorroboration: []
      }
    }
  };
  const markdown = formatSmartResearchResult(result);
  assert.equal(markdown.includes('## 证据'), false, 'raw multi-provider dump section must be gone');
  assert.equal(markdown.includes('RAW-PROVIDER-DUMP'), false);
  assert.ok(markdown.includes('## AI 问答摘要（Perplexity / Search-2api / API Model 联网搜索）'));
  assert.ok(markdown.includes('AI-ONLY-FACT-42'));
  assert.ok(markdown.includes('## 信源'));
  assert.ok(markdown.includes('https://libre-1.example.test/docker-networking'));
  assert.deepEqual(result.evidence, ['## LibreSearch\nRAW-PROVIDER-DUMP'], 'JS evidence array stays untouched');
});

// --- 3. two-tier API Model timeout + true cancellation ---------------------------

test('active API Model stream emitting reasoning + content across > idleTimeoutMs succeeds', async (t) => {
  const original = globalThis.fetch;
  const chunks = [
    // 20 chunks * 20ms ≈ 400-500ms total, well beyond the 250ms idle timeout.
    ...Array.from({ length: 4 }, () => `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] })}\n\n`),
    ...Array.from({ length: 12 }, (_, index) => `data: ${JSON.stringify({ choices: [{ delta: { content: `answer-${index} ` } }] })}\n\n`),
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n'
  ];
  let capturedSignal;
  globalThis.fetch = async (input, init = {}) => {
    capturedSignal = init.signal;
    return sseResponse(chunks, { signal: init.signal, delayMs: 20 });
  };
  t.after(() => { globalThis.fetch = original; });

  const result = await executeApiModelWebSearch({
    config: apiModelConfig(),
    query: 'slow synthesis',
    timeoutMs: 5000,
    idleTimeoutMs: 250
  });
  assert.match(result.content, /answer-11/);
  assert.equal(result.telemetry.reasoningChunks, 4);
  assert.ok(result.telemetry.contentChunks >= 12);
  assert.equal(result.telemetry.finishReason, 'stop');
  assert.equal(capturedSignal?.aborted, false);
});

test('stalled TTFB yields API_MODEL_TTFB_TIMEOUT, aborts the fetch signal, and never replays non-stream', async (t) => {
  const original = globalThis.fetch;
  let calls = 0;
  let capturedSignal;
  globalThis.fetch = (input, init = {}) => {
    calls += 1;
    capturedSignal = init.signal;
    return new Promise((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(abortError());
        return;
      }
      init.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  };
  t.after(() => { globalThis.fetch = original; });

  await assert.rejects(
    executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 1000, idleTimeoutMs: 40 }),
    (error) => {
      assert.equal(error.code, 'API_MODEL_TTFB_TIMEOUT');
      assert.equal(error.apiModelReason, 'ttfb_timeout');
      assert.equal(error.name, 'TimeoutError');
      assert.match(describeProviderFailure(error), /timeout: ttfb/u);
      assert.equal(classifyProviderError(error).errorType, 'timeout');
      return true;
    }
  );
  assert.equal(calls, 1, 'timeouts must not replay the request as non-stream');
  assert.equal(capturedSignal?.aborted, true, 'the fetch abort signal must be aborted');
});

test('mid-stream stall yields API_MODEL_STREAM_IDLE_TIMEOUT, aborts fetch, and never replays non-stream', async (t) => {
  const original = globalThis.fetch;
  let calls = 0;
  let capturedSignal;
  globalThis.fetch = async (input, init = {}) => {
    calls += 1;
    capturedSignal = init.signal;
    return stallingSseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] })}\n\n`
    ], init.signal);
  };
  t.after(() => { globalThis.fetch = original; });

  await assert.rejects(
    executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 1000, idleTimeoutMs: 60 }),
    (error) => {
      assert.equal(error.code, 'API_MODEL_STREAM_IDLE_TIMEOUT');
      assert.equal(error.apiModelReason, 'stream_idle_timeout');
      assert.match(describeProviderFailure(error), /stream_idle/u);
      assert.equal(classifyProviderError(error).errorType, 'timeout');
      return true;
    }
  );
  assert.equal(calls, 1);
  assert.equal(capturedSignal?.aborted, true);
});

test('mid-stream stall aborts even when the mocked body ignores the abort signal', async (t) => {
  const original = globalThis.fetch;
  let calls = 0;
  let capturedSignal;
  const encoder = new TextEncoder();
  globalThis.fetch = async (input, init = {}) => {
    calls += 1;
    capturedSignal = init.signal;
    let emitted = false;
    // Deliberately NOT wired to init.signal: the stream itself never errors on abort.
    const stream = new ReadableStream({
      async pull(controller) {
        if (!emitted) {
          emitted = true;
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial ' } }] })}\n\n`
          ));
          return;
        }
        await new Promise(() => {});
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  t.after(() => { globalThis.fetch = original; });

  await assert.rejects(
    executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 1000, idleTimeoutMs: 50 }),
    (error) => {
      assert.equal(error.code, 'API_MODEL_STREAM_IDLE_TIMEOUT');
      return true;
    }
  );
  assert.equal(calls, 1);
  assert.equal(capturedSignal?.aborted, true);
});

test('active stream exceeding totalTimeoutMs yields API_MODEL_TOTAL_TIMEOUT and aborts fetch', async (t) => {
  const original = globalThis.fetch;
  let capturedSignal;
  let calls = 0;
  globalThis.fetch = async (input, init = {}) => {
    calls += 1;
    capturedSignal = init.signal;
    return endlessSseResponse(init.signal, { delayMs: 10 });
  };
  t.after(() => { globalThis.fetch = original; });

  const startedAt = Date.now();
  await assert.rejects(
    executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 150, idleTimeoutMs: 1000 }),
    (error) => {
      assert.equal(error.code, 'API_MODEL_TOTAL_TIMEOUT');
      assert.equal(error.apiModelReason, 'total_timeout');
      assert.equal(error.name, 'TimeoutError');
      assert.match(describeProviderFailure(error), /total_cap/u);
      assert.equal(classifyProviderError(error).errorType, 'timeout');
      return true;
    }
  );
  assert.ok(Date.now() - startedAt < 1500, 'total cap must fire quickly');
  assert.equal(calls, 1, 'total timeout must not replay as non-stream');
  assert.equal(capturedSignal?.aborted, true);
});

// --- 4. reasoning_effort + model fallback -----------------------------------

test('API Model reasoning_effort defaults to high and config exposes the tuning knobs', async (t) => {
  assert.equal(DEFAULT_API_MODEL_REASONING_EFFORT, 'high');
  assert.equal(normalizeReasoningEffort(undefined), 'high');
  assert.equal(normalizeReasoningEffort(''), 'high');
  assert.equal(normalizeReasoningEffort('OFF'), 'off');
  assert.equal(normalizeReasoningEffort('XHigh'), 'xhigh');
  assert.equal(normalizeReasoningEffort('nonsense'), 'high');
  assert.equal(resolveFusionConfig({}).apiModelReasoningEffort, 'high');
  assert.equal(resolveFusionConfig({ apiModelReasoningEffort: 'off' }).apiModelReasoningEffort, 'off');
  const publicConfig = getFusionPublicConfig({});
  assert.equal(publicConfig.apiModelReasoningEffort, 'high');
  assert.equal(publicConfig.apiModelIdleTimeoutMs, 30_000);
  assert.equal(publicConfig.apiModelTotalTimeoutMs, 180_000);

  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (input, init = {}) => {
    bodies.push(JSON.parse(init.body));
    return jsonResponse({ choices: [{ message: { role: 'assistant', content: 'ok answer' }, finish_reason: 'stop' }] });
  };
  t.after(() => { globalThis.fetch = original; });

  const result = await executeApiModelWebSearch({ config: apiModelConfig(), query: 'q' });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(result.content, 'ok answer');
  assert.equal(result.telemetry.finishReason, 'stop');
});

test('HTTP 400/422 auto-strips reasoning_effort and retries the same candidate once', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });

  for (const status of [400, 422]) {
    const bodies = [];
    let calls = 0;
    globalThis.fetch = async (input, init = {}) => {
      calls += 1;
      bodies.push(JSON.parse(init.body));
      if (calls === 1) {
        return new Response('upstream-body-marker', { status, statusText: 'Rejected' });
      }
      return jsonResponse({ choices: [{ message: { content: 'rescued without effort' }, finish_reason: 'stop' }] });
    };
    const result = await executeApiModelWebSearch({
      config: apiModelConfig(),
      query: 'q',
      timeoutMs: 20_000,
      reasoningEffort: 'xhigh'
    });
    assert.equal(calls, 2, `status ${status}: exactly one compat retry`);
    assert.equal(bodies[0].reasoning_effort, 'xhigh');
    assert.equal(Object.hasOwn(bodies[1], 'reasoning_effort'), false, `status ${status}: retry must omit effort`);
    assert.equal(result.content, 'rescued without effort');
  }
});

test('multi-model chain reserves ~72% for the primary and a fast secondary rescues after a TTFB timeout', async (t) => {
  const original = globalThis.fetch;
  const bodies = [];
  let calls = 0;
  let primarySignal;
  globalThis.fetch = (input, init = {}) => {
    calls += 1;
    bodies.push(JSON.parse(init.body));
    if (calls === 1) {
      primarySignal = init.signal;
      return new Promise((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(abortError());
          return;
        }
        init.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    return Promise.resolve(jsonResponse({
      choices: [{ message: { content: 'secondary model answer' }, finish_reason: 'stop' }]
    }));
  };
  t.after(() => { globalThis.fetch = original; });

  assert.equal(apiModelCandidateBudgetMs(20_000, 0, 2), 14_400, 'primary gets ~72% of the total budget');
  assert.equal(apiModelCandidateBudgetMs(20_000, 0, 1), 20_000);

  const result = await executeApiModelWebSearch({
    config: apiModelConfig({ apiModel: 'primary-model,secondary-model' }),
    query: 'q',
    timeoutMs: 20_000,
    idleTimeoutMs: 40,
    reasoningEffort: 'high'
  });
  assert.equal(calls, 2);
  assert.equal(bodies[0].model, 'primary-model');
  assert.equal(bodies[0].reasoning_effort, 'high');
  assert.equal(bodies[1].model, 'secondary-model');
  assert.equal(
    Object.hasOwn(bodies[1], 'reasoning_effort'),
    false,
    'a timed-out primary must be rescued by a fast secondary without long thinking'
  );
  assert.equal(result.content, 'secondary model answer');
  assert.equal(result.model, 'secondary-model');
  assert.equal(primarySignal?.aborted, true);
});

// --- 5. structured degradation ---------------------------------------------

test('API Model reasoning-only / truncated / empty responses classify safely without leaking bodies', async (t) => {
  const original = globalThis.fetch;
  const store = createProviderHealthStore();
  const reasoningOnly = makeApiModelError('API_MODEL_REASONING_ONLY', 'reasoning_only', 'API Model 仅输出思考过程，未产出正文');
  for (let index = 0; index < 5; index += 1) {
    store.recordFailure('apimodel', 'fp', reasoningOnly);
  }
  assert.equal(store.getCooldown('apimodel', 'fp').inCooldown, false, 'quality_error must never cool API Model down');

  t.after(() => { globalThis.fetch = original; });

  const scenarios = [
    {
      name: 'reasoning only',
      chunks: [
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'only thinking' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n'
      ],
      code: 'API_MODEL_REASONING_ONLY',
      errorType: 'quality_error',
      description: '渠道调用失败（quality_error: reasoning_only，仅思考无正文）'
    },
    {
      name: 'length truncation',
      chunks: [
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
        'data: [DONE]\n\n'
      ],
      code: 'API_MODEL_TRUNCATED',
      errorType: 'quality_error',
      description: '渠道调用失败（quality_error: truncated，长度截断）'
    }
  ];

  for (const scenario of scenarios) {
    let calls = 0;
    globalThis.fetch = async (input, init = {}) => {
      calls += 1;
      return sseResponse(scenario.chunks, { signal: init.signal });
    };
    await assert.rejects(
      executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 2000 }),
      (error) => {
        assert.equal(error.code, scenario.code, scenario.name);
        assert.equal(classifyProviderError(error).errorType, scenario.errorType, scenario.name);
        assert.equal(describeProviderFailure(error), scenario.description, scenario.name);
        return true;
      }
    );
    assert.equal(calls, 1, `${scenario.name}: no non-stream replay`);
  }

  // Empty SSE → allowed non-stream fallback → still empty → structured provider_error.
  let emptyCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    emptyCalls += 1;
    if (emptyCalls === 1) return sseResponse(['data: [DONE]\n\n'], { signal: init.signal });
    return jsonResponse({});
  };
  await assert.rejects(
    executeApiModelWebSearch({ config: apiModelConfig(), query: 'q', timeoutMs: 2000 }),
    (error) => {
      assert.equal(error.code, 'API_MODEL_EMPTY_RESPONSE');
      assert.equal(error.apiModelReason, 'empty_response');
      assert.equal(classifyProviderError(error).errorType, 'provider_error');
      assert.equal(describeProviderFailure(error), '渠道调用失败（provider_error: empty_response，返回空内容）');
      return true;
    }
  );
  assert.equal(emptyCalls, 2, 'empty SSE may try one non-stream request');

  const leaky = makeApiModelError(
    'API_MODEL_EMPTY_RESPONSE',
    'empty_response',
    'upstream-body-marker sk-live-secret-token'
  );
  const described = describeProviderFailure(leaky);
  assert.equal(described, '渠道调用失败（provider_error: empty_response，返回空内容）');
  assert.equal(described.includes('upstream-body-marker'), false);
  assert.equal(described.includes('sk-live-secret-token'), false);
});

// --- 6. progress + cancellation --------------------------------------------

test('createProgressReporter serializes monotonic ticks, heartbeats, and stops before completion', async () => {
  const events = [];
  const reporter = createProgressReporter({
    send: async (progress, message) => { events.push({ progress, message }); },
    toolName: 't',
    sendTimeoutMs: 200,
    heartbeatIntervalMs: 20
  });
  assert.equal(reporter.enabled, true);
  await reporter.tick('one');
  await reporter.tick('two');
  assert.deepEqual(events.map((event) => event.progress), [1, 2]);
  assert.deepEqual(events.map((event) => event.message), ['[t] one', '[t] two']);

  await reporter.withHeartbeat(async () => { await sleep(80); }, 'hb');
  const countAtReturn = events.length;
  assert.ok(events.some((event) => event.message === '[t] hb'), 'heartbeat should fire while work runs');
  await sleep(80);
  assert.equal(events.length, countAtReturn, 'no heartbeat tick may fire after completion');
});

test('createProgressReporter disables itself quietly when a send times out', async () => {
  let sends = 0;
  const reporter = createProgressReporter({
    send: () => { sends += 1; return new Promise(() => {}); },
    sendTimeoutMs: 25
  });
  const startedAt = Date.now();
  // The mocked send never settles and therefore leaves no real handle behind, while the
  // reporter's send timeout is deliberately unref'd (a progress tick must never keep a
  // server process alive). Hold one ref'd handle for the awaited window only, so the
  // unref'd send timeout can fire instead of the event loop draining mid-test.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    await reporter.tick('hang');
  } finally {
    clearInterval(keepAlive);
  }
  assert.ok(Date.now() - startedAt < 1000, 'a hung send must not stall the caller');
  assert.equal(reporter.disabled, true);
  await reporter.tick('ignored');
  assert.equal(sends, 1, 'disabled reporter stops sending');
});

test('createMcpProgressReporter wires notifications/progress and falls back to noop without a token', async () => {
  assert.equal(noopProgressReporter.enabled, false);
  assert.equal(createMcpProgressReporter({}).enabled, false);
  assert.equal(createMcpProgressReporter({ _meta: { progressToken: 1 } }).enabled, false);

  const notifications = [];
  const extra = {
    _meta: { progressToken: 0 },
    sendNotification: async (notification) => { notifications.push(notification); }
  };
  const reporter = createMcpProgressReporter(extra, 'smart_research');
  assert.equal(reporter.enabled, true);
  await reporter.tick('a');
  await reporter.tick('b');
  assert.deepEqual(notifications.map((item) => item.params.progress), [1, 2]);
  assert.equal(notifications[0].method, 'notifications/progress');
  assert.equal(notifications[0].params.progressToken, 0);
  assert.equal(notifications[0].params.message, '[smart_research] a');
});

function searchRows(count = 6) {
  return Array.from({ length: count }, (_, index) => ({
    title: `TypeScript narrowing guide ${index + 1}`,
    url: `https://shared-${index + 1}.example.test/typescript-narrowing`,
    content: `TypeScript narrowing type predicates and control flow analysis ${index + 1}`,
    snippet: `TypeScript narrowing type predicates and control flow analysis ${index + 1}`
  }));
}

function researchConfig() {
  return {
    searchEndpoint: 'https://libre.test/search',
    defaultParams: { format: 'json' },
    tavilyEnabled: true,
    tavilyProvider: 'rest',
    tavilyApiUrl: 'https://tavily.test',
    tavilyApiKey: 'fixture-tavily-key',
    serperApiUrl: 'https://serper.test',
    serperApiKey: 'fixture-serper-key',
    exaEnabled: false,
    apiModelUrl: 'https://model.test/v1',
    apiModelKey: 'fixture-api-key',
    apiModel: 'fixture-api-model',
    apiModelReasoningEffort: 'high',
    apiModelWebSearch: 'off'
  };
}

function researchFetchMock({ apiModel } = {}) {
  const rows = searchRows();
  const apiModelBodies = [];
  const apiModelSignals = [];
  return {
    apiModelBodies,
    apiModelSignals,
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      if (url.hostname === 'libre.test') return jsonResponse({ results: rows });
      if (url.hostname === 'tavily.test') return jsonResponse({ results: rows });
      if (url.hostname === 'serper.test') {
        return jsonResponse({ organic: rows.map((row) => ({ title: row.title, link: row.url, snippet: row.content })) });
      }
      if (url.hostname === 'model.test') {
        apiModelSignals.push(init.signal);
        apiModelBodies.push(JSON.parse(init.body));
        return apiModel(init);
      }
      throw new Error(`unexpected network access in test: ${url}`);
    }
  };
}

test('executeSmartResearch emits monotonic MCP progress + heartbeats and stops them on completion', async (t) => {
  const original = globalThis.fetch;
  const notifications = [];
  const extra = {
    _meta: { progressToken: 'fixture-token' },
    sendNotification: async (notification) => { notifications.push(notification); }
  };
  const progress = createMcpProgressReporter(extra, 'smart_research', {
    sendTimeoutMs: 500,
    heartbeatIntervalMs: 20
  });
  const contentChunks = Array.from({ length: 6 }, (_, index) => (
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `think-${index}` } }] })}\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { content: `answer-${index}; ` } }] })}\n\n`
  ));
  const mock = researchFetchMock({
    apiModel: (init) => sseResponse(contentChunks, { signal: init.signal, delayMs: 20 })
  });
  globalThis.fetch = mock.fetch;
  t.after(() => { globalThis.fetch = original; });

  const result = await executeSmartResearch({
    config: researchConfig(),
    input: 'TypeScript narrowing type guard',
    summarize: true,
    strategy: 'fast',
    timeoutMs: 4000,
    progress,
    healthStore: createProviderHealthStore()
  });

  assert.equal(result.attempts.find((attempt) => attempt.provider === 'apimodel')?.status, 'up');
  assert.match(result.answer, /answer-5/);
  assert.ok(Array.isArray(result.evidence) && result.evidence.length > 0, 'raw evidence stays on the JS result');

  const progressValues = notifications.map((item) => item.params.progress);
  assert.deepEqual(
    progressValues,
    [...progressValues].sort((left, right) => left - right),
    'progress numbers must be monotonic'
  );
  assert.equal(new Set(progressValues).size, progressValues.length, 'progress numbers must be unique');
  const messages = notifications.map((item) => item.params.message);
  assert.ok(messages.every((message) => message.startsWith('[smart_research] ')));
  assert.ok(messages.some((message) => message.includes('搜索开始')));
  assert.ok(messages.some((message) => message.includes('证据管线已构建')));
  assert.ok(messages.some((message) => message.includes('API Model 汇总开始')));
  assert.ok(messages.some((message) => message.includes('API Model 汇总完成')));
  assert.ok(messages.some((message) => message.includes('API Model 汇总思考/生成中')), 'heartbeat should fire during synthesis');

  const countAtReturn = notifications.length;
  await sleep(90);
  assert.equal(notifications.length, countAtReturn, 'zero heartbeats may fire after research resolves');

  const apiModelPrompt = mock.apiModelBodies[0].messages[1].content;
  assert.ok(apiModelPrompt.includes('User question:'));
  assert.equal(apiModelPrompt.includes('Raw evidence blocks'), false);
  assert.ok(apiModelPrompt.length <= SMART_STRATEGIES.fast.synthesisMaxChars);
});

test('executeSmartResearch preserves the precise API Model TTFB diagnostic instead of a generic settle timeout', async (t) => {
  const original = globalThis.fetch;
  let apiModelSignal;
  const mock = researchFetchMock({
    apiModel: (init) => {
      apiModelSignal = init.signal;
      return new Promise((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(abortError());
          return;
        }
        init.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
  });
  globalThis.fetch = mock.fetch;
  t.after(() => { globalThis.fetch = original; });

  const config = { ...researchConfig(), apiModelIdleTimeoutMs: 40, apiModelTotalTimeoutMs: 3000 };
  const result = await executeSmartResearch({
    config,
    input: 'TypeScript narrowing type guard',
    summarize: true,
    strategy: 'fast',
    healthStore: createProviderHealthStore()
  });
  const apiModelAttempt = result.attempts.find((attempt) => attempt.provider === 'apimodel');
  assert.equal(apiModelAttempt?.status, 'down');
  assert.equal(apiModelAttempt?.errorType, 'timeout');
  assert.match(apiModelAttempt?.message, /timeout: ttfb/u, 'the +2s settle grace must keep the precise diagnostic');
  assert.equal(apiModelSignal?.aborted, true);
  assert.equal(result.answer, '');
});

test('executeSmartResearch still succeeds when progress sends hang and the reporter disables itself', async (t) => {
  const original = globalThis.fetch;
  let sendAttempts = 0;
  const progress = createProgressReporter({
    send: () => { sendAttempts += 1; return new Promise(() => {}); },
    toolName: 'smart_research',
    sendTimeoutMs: 20
  });
  const mock = researchFetchMock({
    apiModel: async () => jsonResponse({
      choices: [{ message: { role: 'assistant', content: 'answer despite broken progress' }, finish_reason: 'stop' }]
    })
  });
  globalThis.fetch = mock.fetch;
  t.after(() => { globalThis.fetch = original; });

  // Same fixture constraint as above: the hanging send holds no handle and the reporter's
  // send timeout is unref'd, so keep the loop alive with one ref'd handle for the awaited
  // research call only (cleared in finally) instead of widening any timeout.
  const keepAlive = setInterval(() => {}, 1_000);
  let result;
  try {
    result = await executeSmartResearch({
      config: researchConfig(),
      input: 'TypeScript narrowing type guard',
      summarize: true,
      strategy: 'fast',
      timeoutMs: 3000,
      progress,
      healthStore: createProviderHealthStore()
    });
  } finally {
    clearInterval(keepAlive);
  }
  assert.equal(result.answer, 'answer despite broken progress');
  assert.equal(result.ok, true);
  assert.ok(sendAttempts >= 1);
  assert.equal(progress.disabled, true, 'a timed-out progress channel is disabled, not thrown');
});

test('executeSmartResearch forwards caller abort to the in-flight API Model fetch and marks it cancelled', async (t) => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const notifications = [];
  const progress = createProgressReporter({
    send: async (value, message) => {
      notifications.push({ value, message });
      if (message.includes('API Model 汇总思考/生成中')) controller.abort();
    },
    toolName: 'smart_research',
    sendTimeoutMs: 500,
    heartbeatIntervalMs: 15
  });
  const mock = researchFetchMock({
    apiModel: (init) => new Promise((resolve, reject) => {
      if (init.signal?.aborted) {
        reject(abortError());
        return;
      }
      init.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    })
  });
  globalThis.fetch = mock.fetch;
  t.after(() => { globalThis.fetch = original; });

  const healthStore = createProviderHealthStore();
  const config = researchConfig();
  const result = await executeSmartResearch({
    config,
    input: 'TypeScript narrowing type guard',
    summarize: true,
    strategy: 'fast',
    timeoutMs: 5000,
    signal: controller.signal,
    progress,
    healthStore
  });

  const apiModelAttempt = result.attempts.find((attempt) => attempt.provider === 'apimodel');
  assert.equal(apiModelAttempt?.status, 'cancelled');
  assert.equal(apiModelAttempt?.errorType, 'cancelled');
  assert.equal(apiModelAttempt?.cancelled, true);
  assert.equal(result.answer, '');
  assert.equal(mock.apiModelSignals[0]?.aborted, true, 'upstream API Model fetch signal must be aborted');
  const cooldown = healthStore.getCooldown('apimodel', computeProviderFingerprint('apimodel', config));
  assert.equal(cooldown.inCooldown, false, 'caller cancellation must not cool API Model down');
  assert.ok(notifications.some((item) => item.message.includes('API Model 汇总思考/生成中')));
});
