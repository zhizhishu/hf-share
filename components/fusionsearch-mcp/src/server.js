import { createApp } from './app.js';
import { DEFAULT_API_MODEL, normalizeApiModelConfig, normalizeApiModelWebSearch } from './fusionClients.js';
import { configureLogger, logEvent } from './logger.js';
import { getRuntimeConfigPath, loadRuntimeConfig, saveRuntimeConfig } from './runtimeConfig.js';
import {
  supabaseEnabled,
  ensureBucket,
  restoreRuntimeConfig,
  backupRuntimeConfig,
  restoreMonitorHistory,
  supabaseStoreInfo
} from './supabaseStore.js';

const PORT = Number.parseInt(process.env.PORT ?? '1666', 10);
const runtimeConfigPath = getRuntimeConfigPath();
configureLogger({ logDir: process.env.LOG_DIR });

// On ephemeral hosts (HF Spaces) hydrate runtime.json from Supabase before the
// local config is read, so Admin edits survive a rebuild. No-op when unset.
if (supabaseEnabled()) {
  try {
    await ensureBucket();
    const restored = await restoreRuntimeConfig(runtimeConfigPath);
    logEvent(
      'info',
      'supabase',
      restored ? 'Runtime config restored from Supabase' : 'No Supabase snapshot yet, starting fresh',
      {}
    );
  } catch (error) {
    logEvent('warn', 'supabase', 'Runtime config restore skipped', {
      error: String(error?.message || error)
    });
  }
}

const runtimeConfig = normalizeApiModelConfig(await loadRuntimeConfig(runtimeConfigPath));
// Blank Compose substitutions must not shadow a legacy name or a saved runtime value.
const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim())?.trim();
const initialAdminToken = process.env.ADMIN_TOKEN ?? runtimeConfig.adminToken ?? '';
const initialMcpAuthToken = process.env.MCP_AUTH_TOKEN ?? runtimeConfig.mcpAuthToken ?? '';
const envFlag = (name, fallback = false) => {
  if (process.env[name] === undefined) return fallback;
  return ['true', '1', 'yes', 'on'].includes(process.env[name].toLowerCase());
};
// Optional positive integer env override; undefined lets runtime.json (or the built-in
// default inside resolveFusionConfig) win instead of coercing empty strings to 0.
const parseOptionalPositiveInt = (value) => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};
const resolveTavilyProvider = () => {
  if (process.env.TAVILY_PROVIDER || process.env.TAVILY_MODE) {
    return process.env.TAVILY_PROVIDER ?? process.env.TAVILY_MODE;
  }
  if (process.env.TAVILY_MCP_URL || process.env.TAVILY_MCP_TOKEN || process.env.TAVILY_HIKARI_TOKEN) {
    return 'mcp';
  }
  return runtimeConfig.tavilyProvider;
};

const { app, monitoring } = createApp({
  ...runtimeConfig,
  searchEndpoint: process.env.SEARCH_ENDPOINT ?? runtimeConfig.searchEndpoint,
  serverName: process.env.SERVER_NAME ?? runtimeConfig.serverName,
  serverVersion: process.env.SERVER_VERSION ?? runtimeConfig.serverVersion,
  searchShChatEndpoint: process.env.SEARCH_SH_CHAT_ENDPOINT ?? runtimeConfig.searchShChatEndpoint,
  searchShApiKey: process.env.SEARCH_SH_API_KEY ?? runtimeConfig.searchShApiKey,
  apiModelUrl: firstText(process.env.API_MODEL_URL, process.env.GROK_API_URL, runtimeConfig.apiModelUrl),
  apiModelKey: firstText(process.env.API_MODEL_KEY, process.env.GROK_API_KEY, runtimeConfig.apiModelKey),
  apiModel: firstText(process.env.API_MODEL, process.env.APIMODEL, process.env.GROK_MODEL, runtimeConfig.apiModel) ?? DEFAULT_API_MODEL,
  apiModelWebSearch: normalizeApiModelWebSearch(firstText(process.env.API_MODEL_WEB_SEARCH, runtimeConfig.apiModelWebSearch)),
  apiModelReasoningEffort: firstText(process.env.API_MODEL_REASONING_EFFORT, process.env.GROK_REASONING_EFFORT, runtimeConfig.apiModelReasoningEffort),
  apiModelTotalTimeoutMs: parseOptionalPositiveInt(process.env.API_MODEL_SUMMARY_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(process.env.GROK_SUMMARY_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(runtimeConfig.apiModelTotalTimeoutMs),
  apiModelIdleTimeoutMs: parseOptionalPositiveInt(process.env.API_MODEL_IDLE_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(process.env.GROK_IDLE_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(runtimeConfig.apiModelIdleTimeoutMs),
  apiModelTtfbTimeoutMs: parseOptionalPositiveInt(process.env.API_MODEL_TTFB_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(process.env.GROK_TTFB_TIMEOUT_MS)
    ?? parseOptionalPositiveInt(runtimeConfig.apiModelTtfbTimeoutMs),
  apiModelFallbackUrl: firstText(process.env.API_MODEL_FALLBACK_URL, process.env.GROK_FALLBACK_API_URL, runtimeConfig.apiModelFallbackUrl),
  apiModelFallbackKey: firstText(process.env.API_MODEL_FALLBACK_KEY, process.env.GROK_FALLBACK_API_KEY, runtimeConfig.apiModelFallbackKey),
  apiModelFallbackModel: firstText(process.env.API_MODEL_FALLBACK_MODEL, process.env.GROK_FALLBACK_MODEL, runtimeConfig.apiModelFallbackModel),
  apiModelSystemPrompt: firstText(process.env.API_MODEL_SYSTEM_PROMPT, process.env.GROK_SYSTEM_PROMPT, runtimeConfig.apiModelSystemPrompt),
  perplexityApiUrl: process.env.PERPLEXITY_API_URL ?? runtimeConfig.perplexityApiUrl,
  perplexityApiKey: process.env.PERPLEXITY_API_KEY ?? runtimeConfig.perplexityApiKey,
  perplexityModel: process.env.PERPLEXITY_MODEL ?? runtimeConfig.perplexityModel ?? 'perplexity-search',
  tavilyEnabled:
    process.env.TAVILY_ENABLED !== undefined
      ? ['true', '1', 'yes'].includes(process.env.TAVILY_ENABLED.toLowerCase())
      : runtimeConfig.tavilyEnabled,
  tavilyProvider: resolveTavilyProvider(),
  tavilyApiUrl: process.env.TAVILY_API_URL ?? runtimeConfig.tavilyApiUrl,
  tavilyApiKey: process.env.TAVILY_API_KEY ?? runtimeConfig.tavilyApiKey,
  tavilyMcpUrl: process.env.TAVILY_MCP_URL ?? runtimeConfig.tavilyMcpUrl,
  tavilyMcpToken: process.env.TAVILY_MCP_TOKEN ?? process.env.TAVILY_HIKARI_TOKEN ?? runtimeConfig.tavilyMcpToken,
  tavilyMcpSearchTool: process.env.TAVILY_MCP_SEARCH_TOOL ?? runtimeConfig.tavilyMcpSearchTool,
  tavilyMcpExtractTool: process.env.TAVILY_MCP_EXTRACT_TOOL ?? runtimeConfig.tavilyMcpExtractTool,
  tavilyMcpMapTool: process.env.TAVILY_MCP_MAP_TOOL ?? runtimeConfig.tavilyMcpMapTool,
  firecrawlApiUrl: process.env.FIRECRAWL_API_URL ?? runtimeConfig.firecrawlApiUrl,
  firecrawlApiKey: process.env.FIRECRAWL_API_KEY ?? runtimeConfig.firecrawlApiKey,
  serperEnabled:
    process.env.SERPER_ENABLED !== undefined
      ? ['true', '1', 'yes'].includes(process.env.SERPER_ENABLED.toLowerCase())
      : runtimeConfig.serperEnabled,
  serperApiUrl: process.env.SERPER_API_URL ?? runtimeConfig.serperApiUrl,
  serperApiKey: process.env.SERPER_API_KEY ?? runtimeConfig.serperApiKey,
  exaEnabled:
    process.env.EXA_ENABLED !== undefined
      ? ['true', '1', 'yes'].includes(process.env.EXA_ENABLED.toLowerCase())
      : runtimeConfig.exaEnabled,
  exaApiUrl: process.env.EXA_API_URL ?? runtimeConfig.exaApiUrl,
  exaApiKey: process.env.EXA_API_KEY ?? runtimeConfig.exaApiKey,
  hfEndpoint: process.env.HF_ENDPOINT ?? runtimeConfig.hfEndpoint,
  hfSpaceId: process.env.HF_SPACE_ID ?? process.env.SPACE_ID ?? runtimeConfig.hfSpaceId,
  logDir: process.env.LOG_DIR ?? runtimeConfig.logDir,
  adminAuthEnabled: envFlag('ADMIN_AUTH_ENABLED', runtimeConfig.adminAuthEnabled ?? Boolean(initialAdminToken)),
  adminToken: initialAdminToken,
  sessionSecret: process.env.SESSION_SECRET ?? runtimeConfig.sessionSecret ?? '',
  siteGatePassword: process.env.SITE_GATE_PASSWORD ?? runtimeConfig.siteGatePassword ?? '',
  mcpAuthToken: initialMcpAuthToken,
  runtimeConfigPath,
  saveRuntimeConfig: async (nextConfig) => {
    await saveRuntimeConfig(nextConfig, runtimeConfigPath);
    if (supabaseEnabled()) {
      // Mirror the save to Supabase without blocking the Admin response.
      backupRuntimeConfig(runtimeConfigPath).catch((error) =>
        logEvent('warn', 'supabase', 'Runtime config backup failed', {
          error: String(error?.message || error)
        })
      );
    }
  }
});

// Restore monitor history from Supabase before accepting traffic so the 24-h grid
// is populated immediately after a restart, not just after the first auto-probe.
if (supabaseEnabled()) {
  try {
    const hist = await restoreMonitorHistory();
    if (hist) {
      monitoring.importHistory(hist);
      logEvent('info', 'supabase', 'Monitor history restored from Supabase', {});
    }
  } catch (error) {
    logEvent('warn', 'supabase', 'Monitor history restore failed', {
      error: String(error?.message || error)
    });
  }
}

app.listen(PORT, () => {
  console.log(`MCP search server listening on port ${PORT}`);
  logEvent('info', 'server', 'FusionSearch server started', {
    port: PORT,
    runtimeConfigPath
  });
  if (supabaseEnabled()) {
    const everyMs = Number.parseInt(process.env.SUPABASE_BACKUP_INTERVAL_MS ?? '300000', 10);
    if (Number.isFinite(everyMs) && everyMs > 0) {
      const timer = setInterval(() => {
        backupRuntimeConfig(runtimeConfigPath).catch((error) =>
          logEvent('warn', 'supabase', 'Periodic backup failed', {
            error: String(error?.message || error)
          })
        );
      }, everyMs);
      timer.unref?.();
    }
    logEvent('info', 'supabase', 'Supabase persistence enabled', {
      bucket: supabaseStoreInfo.bucket,
      object: supabaseStoreInfo.object,
      intervalMs: everyMs
    });
  }
});
