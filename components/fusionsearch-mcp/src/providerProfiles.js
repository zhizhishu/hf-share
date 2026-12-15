// 渠道画像（Provider Profiles）—— SmartSearch v2 契约 §2。
// 用直白人话写清每个源是干什么的、擅长什么、不擅长什么、是否按量计费，
// 并用 fields 把渠道映射到 keyStatus / runtime config 的字段 ID，让新版 Admin UI
// 一张卡片就能直管单个渠道的全部配置与密钥。
// role 取值：'search'（索引检索）| 'ai_answer'（AI 问答）| 'fetch'（正文抓取）| 'synthesis'（汇总合成）。
// fields 说明：
//   urlKey     → 该渠道的服务地址在 keyStatus / config 里的字段 ID（无独立行时用 config 字段名）
//   modelKey   → 模型字段 ID（无模型概念的渠道为 null）
//   secretKeys → 该渠道所有密钥/凭据行的 keyStatus ID 或配置 ID（全部只脱敏展示，绝不回显明文）

export const PROVIDER_PROFILES = Object.freeze([
  Object.freeze({
    id: 'libresearch',
    name: 'LibreSearch',
    role: 'search',
    typeZh: '自建元搜索',
    typeEn: 'Self-hosted Meta Search',
    billed: false,
    goodForZh: '通用网页搜索的主力选手：免费不限量，第一轮先靠它拿回一批候选链接',
    notGoodForZh: '抓网页正文（它只给标题和摘要，正文要靠 Firecrawl / Tavily）',
    goodForEn: 'Primary general web search: free and unlimited, first stop for candidate links',
    notGoodForEn: 'Fetching full page content (it only returns titles and snippets)',
    fields: Object.freeze({
      urlKey: 'libresearchEndpoint',
      modelKey: null,
      secretKeys: Object.freeze([])
    })
  }),
  Object.freeze({
    id: 'search2api',
    name: 'Search-2api',
    role: 'ai_answer',
    typeZh: 'AI 对话检索',
    typeEn: 'AI Chat Search',
    billed: false,
    goodForZh: '中文口语化问题：用对话方式替你把搜索结果嚼碎成直接答案',
    notGoodForZh: '稳定性要求高的一手核验（依赖 Cookie，失效就要重配；结论需交叉核对）',
    goodForEn: 'Conversational answers for plain-language questions, digested from live search results',
    notGoodForEn: 'High-stakes verification on its own (cookie-based, can expire; cross-check required)',
    fields: Object.freeze({
      // searchShChatEndpoint 没有独立 keyStatus 行，直接用 runtime config 字段名。
      urlKey: 'searchShChatEndpoint',
      modelKey: null,
      secretKeys: Object.freeze(['search2apiBearer', 'search2apiCookie'])
    })
  }),
  Object.freeze({
    id: 'apimodel',
    name: 'API Model',
    role: 'synthesis',
    typeZh: 'AI 联网与汇总大脑',
    typeEn: 'AI Search & Synthesis',
    billed: false,
    goodForZh: '通过 Responses web_search 原生联网检索，交叉核对多源证据并汇总成中文结论',
    notGoodForZh: '代替专用抓取工具批量下载网页正文',
    goodForEn: 'Native Responses web_search and cross-checked synthesis of multi-source evidence',
    notGoodForEn: 'Standalone raw web crawling',
    fields: Object.freeze({
      urlKey: 'apiModelUrl',
      modelKey: 'apiModel',
      secretKeys: Object.freeze(['apiModelKey'])
    })
  }),
  Object.freeze({
    id: 'tavily',
    name: 'Tavily',
    role: 'search',
    typeZh: '搜索与网页抽取',
    typeEn: 'Search & Page Extraction',
    billed: true,
    goodForZh: '英文/技术类检索和抓正文：结果干净自带摘要，按次付费但质量稳定',
    notGoodForZh: '无节制批量调用（按量计费，额度烧完就断）',
    goodForEn: 'Clean English/technical search plus page extraction with ready-made snippets',
    notGoodForEn: 'Unthrottled bulk usage (pay-per-call, quota burns fast)',
    fields: Object.freeze({
      urlKey: 'tavilyApiUrl',
      modelKey: null,
      secretKeys: Object.freeze(['tavilyApiKey', 'tavilyMcpToken'])
    })
  }),
  Object.freeze({
    id: 'firecrawl',
    name: 'Firecrawl',
    role: 'fetch',
    typeZh: '网页抓取兜底',
    typeEn: 'Fallback Web Scraper',
    billed: true,
    goodForZh: '抓正文兜底：反爬强、动态渲染的页面也能拿回干净 Markdown',
    notGoodForZh: '当搜索引擎用（它是抓取器不是检索器，且按量计费）',
    goodForEn: 'Last-mile page fetching: renders JS-heavy or anti-bot pages into clean Markdown',
    notGoodForEn: 'Acting as a search engine (it is a fetcher, not an index, and is billed per call)',
    fields: Object.freeze({
      urlKey: 'firecrawlApiUrl',
      modelKey: null,
      secretKeys: Object.freeze(['firecrawlApiKey'])
    })
  }),
  Object.freeze({
    id: 'perplexity',
    name: 'Perplexity',
    role: 'ai_answer',
    typeZh: 'AI 问答检索',
    typeEn: 'AI Answer Engine',
    billed: false,
    goodForZh: '事实类问题一句话拿结论：直接产出带引用来源的 AI 答案',
    notGoodForZh: '长时间不维护 Cookie（登录态会过期要提鲜；深度研究模式慢且容易撞超时）',
    goodForEn: 'One-shot factual answers with citations straight from the AI answer engine',
    notGoodForEn: 'Neglected cookie maintenance (login state expires; deep mode is slow and often times out)',
    fields: Object.freeze({
      urlKey: 'perplexityApiUrl',
      modelKey: 'perplexityModel',
      // perplexityTokenConfig = PERPLEXITY_TOKEN_CONFIG 账号 Cookie 池（env-only）；
      // perplexityApiKey = 池子前面的访问 Key（runtime config 字段）。
      secretKeys: Object.freeze(['perplexityTokenConfig', 'perplexityApiKey'])
    })
  }),
  Object.freeze({
    id: 'serper',
    name: 'Serper',
    role: 'search',
    typeZh: 'Google 搜索',
    typeEn: 'Google Search',
    billed: true,
    goodForZh: '正经 Google 结果：官网、新闻排名靠前，英文关键词检索质量最高',
    notGoodForZh: '自动探针或批量乱用（按次计费，免费 2500 次烧完即断）',
    goodForEn: 'Real Google SERP: official sites and news rank high, best English keyword quality',
    notGoodForEn: 'Automated probing or bulk abuse (pay-per-call, the free 2500 credits burn out)',
    fields: Object.freeze({
      urlKey: 'serperApiUrl',
      modelKey: null,
      secretKeys: Object.freeze(['serperApiKey'])
    })
  }),
  Object.freeze({
    id: 'exa',
    name: 'Exa',
    role: 'search',
    typeZh: '语义检索',
    typeEn: 'Semantic Search',
    billed: true,
    goodForZh: '语义检索：按意思找相近页面，补齐关键词检索漏掉的同义资料',
    notGoodForZh: '中文冷门覆盖（英文语料更强；按量计费每次约 $0.007）',
    goodForEn: 'Semantic/neural search: finds pages closest in meaning, filling keyword-search blind spots',
    notGoodForEn: 'Niche Chinese coverage (stronger on English corpus; billed per query)',
    fields: Object.freeze({
      urlKey: 'exaApiUrl',
      modelKey: null,
      secretKeys: Object.freeze(['exaApiKey'])
    })
  })
]);

const PROFILE_INDEX = new Map(PROVIDER_PROFILES.map((profile) => [profile.id, profile]));

// 返回单个渠道画像；未知 id 返回 null（调用方自行决定降级展示）。
export function getProviderProfile(id) {
  if (id === 'grok' || id === 'apimodel_search') return PROFILE_INDEX.get('apimodel');
  return PROFILE_INDEX.get(String(id || '')) || null;
}

// 返回全部 8 个渠道画像（UI 展示顺序固定，与监控服务顺序一致）。
export function getAllProviderProfiles() {
  return PROVIDER_PROFILES;
}
