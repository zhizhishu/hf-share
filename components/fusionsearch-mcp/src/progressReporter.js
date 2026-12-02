// MCP progress reporting for long Grok synthesis calls.
//
// MIT-adapted from yoloshii/gigaxity-deep-research (src/progress.py):
// best-effort progress ticks + heartbeat around slow LLM synthesis so MCP clients keep the
// request alive instead of hitting their own idle timeout.
// See THIRD_PARTY_NOTICES.md for attribution.

export const noopProgressReporter = Object.freeze({
  enabled: false,
  tick: async () => {},
  withHeartbeat: async (fn) => fn()
});

function positiveMs(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Serialized, best-effort progress reporter. Any send error or timeout disables the
// reporter instead of crashing (or stalling) the surrounding research call.
export function createProgressReporter({
  send,
  toolName = '',
  sendTimeoutMs = 10_000,
  heartbeatIntervalMs = 15_000
} = {}) {
  if (typeof send !== 'function') return noopProgressReporter;

  const timeoutMs = positiveMs(sendTimeoutMs, 10_000);
  const intervalMs = positiveMs(heartbeatIntervalMs, 15_000);
  let progress = 0;
  let disabled = false;
  let heartbeatActive = false;
  let queue = Promise.resolve();

  const raceSend = (value, message) => new Promise((resolve) => {
    let timer = null;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      disabled = true;
      settle();
    }, timeoutMs);
    timer.unref?.();
    let result;
    try {
      result = send(value, message);
    } catch {
      disabled = true;
      settle();
      return;
    }
    Promise.resolve(result).then(settle, () => {
      disabled = true;
      settle();
    });
  });

  const enqueue = (message, { heartbeat = false } = {}) => {
    const text = String(message ?? '');
    const run = async () => {
      if (disabled) return;
      // Heartbeats queued behind a slow send must not fire after withHeartbeat returned.
      if (heartbeat && !heartbeatActive) return;
      progress += 1;
      await raceSend(progress, toolName ? `[${toolName}] ${text}` : text);
    };
    queue = queue.then(run, run).catch(() => {});
    return queue;
  };

  const tick = (message = '') => enqueue(message);

  const withHeartbeat = async (fn, message = 'Grok 汇总思考/生成中') => {
    if (typeof fn !== 'function') return undefined;
    heartbeatActive = true;
    const timer = setInterval(() => {
      if (!heartbeatActive) return;
      void enqueue(message, { heartbeat: true });
    }, intervalMs);
    timer.unref?.();
    try {
      return await fn();
    } finally {
      // Stop heartbeat ticks before this promise settles so none can fire afterwards.
      heartbeatActive = false;
      clearInterval(timer);
    }
  };

  return Object.freeze({
    enabled: true,
    tick,
    withHeartbeat,
    get progress() {
      return progress;
    },
    get disabled() {
      return disabled;
    }
  });
}

export function createMcpProgressReporter(extra, toolName = '', options = {}) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || token === null || typeof extra?.sendNotification !== 'function') {
    return noopProgressReporter;
  }
  return createProgressReporter({
    ...(options || {}),
    toolName,
    send: (progress, message) => extra.sendNotification({
      method: 'notifications/progress',
      params: { progressToken: token, progress, message }
    })
  });
}
