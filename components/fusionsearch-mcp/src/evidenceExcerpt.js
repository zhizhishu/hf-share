// Query-relevant evidence excerpting, reciprocal-rank fusion (RRF) and budgeted prompt
// sections for API Model synthesis.
//
// MIT-adapted from:
//   - konbakuyomu/smartsearch (src/smart_search/evidence.py): query term extraction,
//     passage scoring, link/bibliography filtering and query-relevant excerpt selection.
//   - yoloshii/gigaxity-deep-research (src/search/fusion.py, src/synthesis/source_formatting.py):
//     reciprocal-rank fusion scoring and budgeted synthesis formatting.
// See THIRD_PARTY_NOTICES.md for attribution.
//
// Pure functions only: no I/O, no network, no dependency outside the Node stdlib.

const STOP_WORDS = new Set([
  'the', 'and', 'how', 'does', 'what', 'official', 'documentation', 'only', 'from', 'with',
  'this', 'that', 'which', 'when', 'where', 'please', 'explain', 'compare', 'using', 'use',
  'latest', 'sources', 'source', 'read', 'summary', 'results', 'in', 'on', 'of', 'to', 'by',
  'as', 'or', 'at', 'an', 'be', 'it', 'is', 'are', 'for'
]);

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.%-]+/gu;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const BIBLIOGRAPHY_HEADING_RE = /^\s*(?:#{1,6}\s*)?(?:references|bibliography|参考文献)\s*$/imu;
const HEADING_LINE_RE = /^\s*#{1,6}\s+(.+?)\s*$/u;
const METADATA_YEAR_RE = /\b(?:19|20)\d{2}\b/u;
const METADATA_CONTEXT_RE = /conference|published|publication|journal|NIPS|NeurIPS|发表|出版|年/iu;
const METADATA_DOI_RE = /DOI:|10\.\d{4,9}\/|PMCID:/iu;
const MAX_EXCERPT_PASSAGES = 7;

function normalizeText(value = '') {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[–—−]/gu, '-');
}

function escapeRegExp(value = '') {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

// Split a query into searchable terms: ASCII words (plus their hyphen-split parts) and
// CJK bigrams. URLs and common English stop words are dropped so a long natural-language
// question does not drown the actual subject terms.
export function extractQueryTerms(query) {
  const terms = new Set();
  const normalized = normalizeText(query)
    .replace(/https?:\/\/\S+/gu, ' ');
  if (!normalized) return terms;

  for (const token of normalized.match(ASCII_TOKEN_RE) || []) {
    // The token class allows '.'/'%'/'-' for node.js / muse-ember-1.1 / 100%; trim only trailing
    // separators so a sentence-ending period does not turn a query term into a non-match.
    const cleaned = token.replace(/[.\-_%]+$/u, '');
    const parts = cleaned.split('-').filter(Boolean);
    if (!STOP_WORDS.has(cleaned) && cleaned.length >= 2) terms.add(cleaned);
    for (const part of parts) {
      if (part.length >= 2 && !STOP_WORDS.has(part)) terms.add(part);
    }
  }

  for (const run of normalized.match(CJK_RUN_RE) || []) {
    if (run.length === 1) {
      terms.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      terms.add(run.slice(index, index + 2));
    }
  }

  return terms;
}

// Score how much of `text` covers the query terms. Link-farm paragraphs and
// References/Bibliography sections are pushed down so they never win the excerpt budget.
export function passageScore(text, terms = new Set()) {
  const normalized = normalizeText(text);
  if (!normalized) return 0;
  const searchTerms = terms instanceof Set ? terms : new Set(terms || []);
  let matched = 0;
  for (const term of searchTerms) {
    if (!term) continue;
    if (CJK_CHAR_RE.test(term)) {
      if (normalized.includes(term)) matched += 1;
      continue;
    }
    const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`, 'u');
    if (pattern.test(normalized)) matched += 1;
  }

  const linkCount = (normalized.match(/https?:\/\//gu) || []).length +
    (normalized.match(/\]\(/gu) || []).length;
  const linkPenalty = Math.min(4, linkCount * 0.25);
  const bibliographyPenalty = BIBLIOGRAPHY_HEADING_RE.test(String(text ?? '')) ? 3 : 0;
  return matched - linkPenalty - bibliographyPenalty;
}

function headingWeight(heading = '') {
  const text = String(heading).toLowerCase();
  if (/references|bibliography|参考文献/u.test(text)) {
    return { weight: -5.0, bibliography: true };
  }
  if (/abstract|summary|conclusion|摘要|结论/u.test(text)) {
    return { weight: 1.5, bibliography: false };
  }
  if (/results|discussion|experimental|materials|methods|结果|讨论|实验|材料/u.test(text)) {
    return { weight: 1.0, bibliography: false };
  }
  return { weight: 0.25, bibliography: false };
}

function chunkParagraph(paragraph, width) {
  if (paragraph.length <= width) return [paragraph];
  const chunks = [];
  for (let start = 0; start < paragraph.length; start += width) {
    chunks.push(paragraph.slice(start, start + width));
  }
  return chunks;
}

function isMetadataChunk(chunk) {
  const text = String(chunk || '').trim();
  if (!text) return false;
  if (text.length <= 350 && /^#{1,6}\s+\S/u.test(text) && !/https?:\/\//iu.test(text) &&
    !/^#{1,6}\s*(?:references|bibliography|参考文献)\s*$/imu.test(text)) return true;
  if (METADATA_DOI_RE.test(text)) return true;
  if (METADATA_YEAR_RE.test(text) && METADATA_CONTEXT_RE.test(text)) return true;
  return false;
}

// Pick the passages of `content` that best answer `query` while keeping the early
// metadata (title/DOI/venue) and the original document order.
export function relevantExcerpt(content, query, limit = 1800) {
  const text = typeof content === 'string' ? content : String(content ?? '');
  if (!text) return '';
  const maxChars = Number(limit);
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;

  const terms = extractQueryTerms(query);
  const width = Math.max(160, Math.min(600, Math.floor(maxChars / 2)));
  const metadataLimit = Math.min(850, Math.floor(maxChars / 2));
  const paragraphs = text
    .split(/\n\s*\n/u)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);

  const chunks = [];
  let sectionWeight = 0;
  let bibliography = false;
  let offset = 0;
  for (const paragraph of paragraphs) {
    const headingMatch = HEADING_LINE_RE.exec(paragraph);
    if (headingMatch) {
      const heading = headingWeight(headingMatch[1]);
      sectionWeight = heading.weight;
      bibliography = heading.bibliography;
    }
    for (const chunk of chunkParagraph(paragraph, width)) {
      chunks.push({ index: chunks.length, chunk, weight: sectionWeight, offset, bibliographical: bibliography });
      offset += chunk.length + 2;
    }
  }

  const selected = [];
  let usedChars = 0;
  let metadataChars = 0;
  for (const entry of chunks) {
    if (selected.length >= MAX_EXCERPT_PASSAGES) break;
    if (entry.offset >= 15_000) break;
    if (entry.bibliographical) continue;
    if (metadataChars >= metadataLimit) break;
    if (!isMetadataChunk(entry.chunk)) continue;
    const nextChars = usedChars + entry.chunk.length + (selected.length ? 5 : 0);
    if (nextChars > maxChars || metadataChars + entry.chunk.length > metadataLimit) continue;
    selected.push(entry);
    usedChars = nextChars;
    metadataChars += entry.chunk.length;
  }

  const metadataIndexes = new Set(selected.map((entry) => entry.index));
  // References/Bibliography chunks are excluded outright: their -5 weight only matters when
  // they somehow reach the ranking, and a spare budget must never be spent on citation lists.
  const ranked = chunks
    .filter((entry) => !metadataIndexes.has(entry.index) && !entry.bibliographical)
    .map((entry) => ({ ...entry, score: passageScore(entry.chunk, terms) + entry.weight }))
    .sort((left, right) => right.score - left.score || left.index - right.index);

  for (const entry of ranked) {
    if (selected.length >= MAX_EXCERPT_PASSAGES) break;
    const nextChars = usedChars + entry.chunk.length + (selected.length ? 5 : 0);
    if (nextChars > maxChars) continue;
    selected.push(entry);
    usedChars = nextChars;
  }

  if (!selected.length) return text.slice(0, maxChars);
  const sorted = selected.slice().sort((left, right) => left.index - right.index);
  return sorted.map((entry) => entry.chunk).join('\n[…]\n').slice(0, maxChars);
}

// Same URL identity used by fusionOrchestrator.normalizeUrlKey so RRF keys, dedupe and
// provider provenance all agree on what "the same result" means.
export function normalizeUrlKey(value = '') {
  if (!value) return '';
  try {
    const url = new URL(value);
    url.hash = '';
    url.searchParams.sort();
    const pathname = url.pathname.replace(/\/+$/u, '') || '/';
    return `${url.hostname.toLowerCase()}${pathname}${url.search}`;
  } catch {
    return '';
  }
}

// Reciprocal-rank fusion: score[key] += 1 / (k + rank) over every provider's ordered list.
// rank is 1-based; keys normalize consistently with the evidence pipeline.
export function computeRrfScores(rankedLists = [], k = 60) {
  const scores = new Map();
  const lists = Array.isArray(rankedLists) ? rankedLists : [];
  const rankConstant = Number(k) > 0 ? Number(k) : 60;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    list.forEach((item, index) => {
      // normalizedUrl is already in normalizeUrlKey form; re-normalizing it would fail
      // (no protocol) and silently drop answers. Raw URLs go through normalizeUrlKey.
      const preNormalized = typeof item?.normalizedUrl === 'string' ? item.normalizedUrl.trim() : '';
      const key = preNormalized || normalizeUrlKey(item?.url || '');
      if (!key) return;
      scores.set(key, (scores.get(key) || 0) + 1 / (rankConstant + index + 1));
    });
  }
  return scores;
}

function itemDescription(item) {
  return String(item?.description || item?.summary || '').trim();
}

function itemContent(item) {
  return String(item?.content || item?.text || '').trim();
}

// True when description and content carry the same text (twin-paste bug); rendering
// both would double the prompt budget for zero information gain.
function isDuplicatedBody(description, content) {
  return Boolean(description && content && (description === content || content.startsWith(description)));
}

function describeSectionItem(item, index) {
  const title = String(item?.title || item?.url || `Evidence ${index + 1}`).trim() || `Evidence ${index + 1}`;
  const url = String(item?.url || '').trim();
  const providers = Array.isArray(item?.matchedProviders)
    ? item.matchedProviders.filter(Boolean).join(', ')
    : String(item?.provider || '').trim();
  const description = itemDescription(item);
  const content = itemContent(item);
  const duplicated = isDuplicatedBody(description, content);
  const rawBody = duplicated ? content : [description, content].filter(Boolean).join('\n');
  const score = Number(item?.score);
  const headParts = [`[${index + 1}] ${title}${Number.isFinite(score) ? ` (score ${score.toFixed(2)})` : ''}`];
  if (url) headParts.push(`URL: ${url}`);
  if (providers) headParts.push(`Providers: ${providers}`);
  return { head: headParts.join('\n'), description, content, duplicated, rawBody };
}

function renderSectionBody(descriptor, { query = '', budget = Infinity } = {}) {
  if (!descriptor.rawBody) return '';
  if (budget === Infinity) {
    const lines = [];
    if (descriptor.description && !descriptor.duplicated) lines.push(`Summary: ${descriptor.description}`);
    if (descriptor.content) lines.push(`Content excerpt: ${descriptor.content}`);
    return lines.join('\n');
  }
  const excerptLimit = Math.max(0, Math.floor(budget));
  if (excerptLimit <= 0) return '';
  const excerpt = relevantExcerpt(descriptor.rawBody, query, excerptLimit);
  if (!excerpt) return '';
  return descriptor.content ? `Content excerpt: ${excerpt}` : `Summary: ${excerpt}`;
}

// Allocate a hard character budget across a prompt header, AI advisory answers and the
// numbered evidence items. Items are never silently dropped: under budget pressure every
// item keeps its header and gets an evenly compressed, query-relevant body instead.
export function formatBudgetedSection({
  items = [],
  advisoryAnswers = [],
  headerText = '',
  maxChars = 18_000,
  query = ''
} = {}) {
  const header = String(headerText || '');
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : 18_000;
  const remaining = Math.max(0, cap - header.length);
  const headerUsed = Math.min(header.length, cap);

  const advisoryFull = (Array.isArray(advisoryAnswers) ? advisoryAnswers : [])
    .map((answer) => {
      const provider = String(answer?.provider || 'ai').trim() || 'ai';
      const content = String(answer?.content || answer?.text || '').trim();
      return content ? `[${provider}] ${content}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
  const advisoryCap = remaining >= 3000
    ? Math.min(advisoryFull.length, Math.max(1500, Math.floor(remaining * 0.25)))
    : Math.floor(remaining * 0.25);
  const advisoryText = advisoryFull.slice(0, Math.max(0, advisoryCap)).trim();
  const itemsBudget = Math.max(0, remaining - advisoryText.length);

  const list = (Array.isArray(items) ? items : []).filter(Boolean);
  const descriptors = list.map((item, index) => describeSectionItem(item, index));
  if (!descriptors.length) {
    return {
      itemsText: '',
      advisoryText,
      totalChars: headerUsed + advisoryText.length
    };
  }

  const verbatim = descriptors.map((descriptor) => {
    const body = renderSectionBody(descriptor);
    return body ? `${descriptor.head}\n${body}` : descriptor.head;
  }).join('\n\n');

  let itemsText = verbatim;
  if (verbatim.length > itemsBudget) {
    const perItem = Math.floor(itemsBudget / descriptors.length);
    itemsText = descriptors.map((descriptor) => {
      const budget = Math.max(60, perItem - descriptor.head.length - 12);
      const body = renderSectionBody(descriptor, { query, budget });
      return body ? `${descriptor.head}\n${body}` : descriptor.head;
    }).join('\n\n');
  }
  if (itemsText.length > itemsBudget) itemsText = itemsText.slice(0, itemsBudget);

  return {
    itemsText,
    advisoryText,
    totalChars: headerUsed + advisoryText.length + itemsText.length
  };
}
