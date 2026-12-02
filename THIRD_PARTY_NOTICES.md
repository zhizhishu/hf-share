# Third Party Notices

## lza6/Search-2api

- Source: https://github.com/lza6/Search-2api
- License: MIT
- Usage: FusionSearch includes a maintained, minimal Search-2api-compatible FastAPI service under `services/search2api` for all-in-one deployments. Secrets such as `SEARCH_SH_COOKIE` are runtime configuration only.

## SearXNG

- Source: https://github.com/searxng/searxng
- License: AGPL-3.0-or-later
- Usage: FusionSearch all-in-one Docker Compose and Hugging Face images run SearXNG/LibreSearch as the local search engine and enable `format=json` in `deploy/searxng/settings.yml`.

## konbakuyomu/smartsearch

- Source: https://github.com/konbakuyomu/smartsearch
- License: MIT (https://github.com/konbakuyomu/smartsearch/blob/main/LICENSE)
- Copyright: the smartsearch authors
- Usage: query term extraction, query-relevant passage excerpting, and link/bibliography filtering adapted into `components/fusionsearch-mcp/src/evidenceExcerpt.js` (originally `src/smart_search/evidence.py`). MIT permits reuse with this attribution notice; no upstream warranty is provided.

## yoloshii/gigaxity-deep-research

- Source: https://github.com/yoloshii/gigaxity-deep-research
- License: MIT (https://github.com/yoloshii/gigaxity-deep-research/blob/main/LICENSE)
- Copyright: the gigaxity-deep-research authors
- Usage: reciprocal-rank fusion (RRF), budgeted synthesis formatting, progress heartbeat reporting, and structured LLM degradation classification adapted into `components/fusionsearch-mcp/src/evidenceExcerpt.js`, `components/fusionsearch-mcp/src/progressReporter.js`, `components/fusionsearch-mcp/src/fusionClients.js`, and `components/fusionsearch-mcp/src/providerHealth.js` (originally `src/search/fusion.py`, `src/synthesis/source_formatting.py`, `src/progress.py`). MIT permits reuse with this attribution notice; no upstream warranty is provided.
