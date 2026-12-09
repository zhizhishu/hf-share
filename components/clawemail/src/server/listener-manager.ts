import type { MailDetail } from "@clawemail/node-sdk";
import { getMailClient, formatSdkError } from "./claw-mail";
import { listActiveMailboxes, saveMail, getMailById, type MailboxRow } from "./db";
import { hasClawMailConfig } from "./runtime-config";
import { sseHub } from "./sse";
import { notifyWebhook } from "./ext-egress";

// 监听器对外状态（/api/listeners）：只描述真实生命周期，不编造连接状态。
//   running = 监听器处于运行态（connected 字段单独如实反映 socket；首次连接/退避等待时 connected=false）
//   error   = 运行态但上一次连接/掉线失败（lastError 带真实原因）
//   stopped = 已显式停止（条目保留，便于面板看到“这封邮箱的监听被关了”）
export type ListenerStatus = "running" | "stopped" | "error";

type ListenerState = {
  email: string;
  stopped: boolean;
  connected: boolean;
  retry: number;
  timer?: NodeJS.Timeout;
  /** 当前这轮的客户端实例（stop 时只断开它，不重新创建）。 */
  client?: ListenerClientLike;
  /** 本次监听真实启动时刻（ISO）。 */
  startedAt: string;
  /** 最近一条到信真正落库并广播 SSE 的时刻（ISO）；没收到过就是 null，不预填。 */
  lastEventAt: string | null;
  /** 最近一次连接/掉线失败原因；连上后清空。 */
  lastError: string | null;
};

const listeners = new Map<string, ListenerState>();
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];

// ---------- 测试注入点（生产不读环境变量，默认就是真实 SDK 客户端）----------
export type ListenerClientLike = {
  ws: {
    onMessage(handler: (event: { mailId: string }) => void | Promise<void>): void;
    onDisconnect(handler: (reason: string) => void): void;
    connect(): Promise<void>;
    disconnect(): void;
  };
  mail: { read(input: { id: string; markRead: boolean }): Promise<MailDetail> };
};

type ListenerClientFactory = (email: string) => ListenerClientLike;

const defaultClientFactory: ListenerClientFactory = (email) =>
  getMailClient(email) as unknown as ListenerClientLike;

let clientFactory: ListenerClientFactory = defaultClientFactory;

/** 单元测试用：注入假 WS/读信实现；传 null 恢复真实 SDK。 */
export function setListenerClientFactory(factory: ListenerClientFactory | null): void {
  clientFactory = factory ?? defaultClientFactory;
}

function attachmentList(mail: MailDetail) {
  return (mail.attachments ?? []).map((attachment) => ({
    providerPartId: attachment.id,
    filename: attachment.filename ?? null,
    contentType: attachment.contentType ?? null,
    size: attachment.size ?? null
  }));
}

async function persistIncomingMail(client: ListenerClientLike, mailboxEmail: string, providerMailId: string): Promise<number> {
  const mail = await client.mail.read({ id: providerMailId, markRead: true });
  const row = saveMail({
    providerMailId,
    mailboxEmail,
    source: mail.from?.[0] ?? null,
    address: mail.to?.[0] ?? mailboxEmail,
    subject: mail.subject ?? null,
    text: mail.text?.content ?? null,
    html: mail.html?.content ?? null,
    rawJson: JSON.stringify(mail),
    headerRaw: mail.headerRaw ?? null,
    hasAttachments: (mail.attachments ?? []).length > 0,
    receivedAt: mail.date ?? null,
    attachments: attachmentList(mail)
  });
  return row.id;
}

async function connect(state: ListenerState): Promise<void> {
  if (state.stopped) return;

  let attempt: ListenerClientLike | undefined;
  try {
    const client = clientFactory(state.email);
    attempt = client;
    state.client = client;
    client.ws.onMessage(async ({ mailId }) => {
      if (state.client !== client || state.stopped) return; // 旧客户端的延迟回调不干扰新一轮
      try {
        const localMailId = await persistIncomingMail(client, state.email, mailId);
        // 只有真的落库 + 真的广播出去，才记录 lastEventAt（不预填、不猜测）
        const at = new Date().toISOString();
        sseHub.broadcast("mail", {
          mailboxEmail: state.email,
          id: localMailId,
          providerMailId: mailId,
          at
        });
        state.lastEventAt = at;
        // 出口 webhook：到信回调外部 URL（给别的项目当后端免轮询；未配则跳过）
        const saved = getMailById(localMailId);
        void notifyWebhook({ mailbox: state.email, id: localMailId, from: saved?.source ?? null, subject: saved?.subject ?? null });
      } catch (error) {
        console.error(`[listener:${state.email}] failed to persist mail`, formatSdkError(error));
      }
    });

    client.ws.onDisconnect((reason) => {
      if (state.client !== client) return; // 旧客户端的掉线事件不算到新一轮头上
      if (state.stopped) return;
      state.connected = false;
      state.lastError = `disconnected: ${reason}`;
      console.warn(`[listener:${state.email}] disconnected: ${reason}`);
      scheduleReconnect(state);
    });

    await client.ws.connect();
    if (state.stopped || state.client !== client) {
      // 连接期间被 stop/restart：不能倒写状态，也不能把这条已建立的连接/订阅泄漏在那里
      try {
        client.ws.disconnect();
      } catch {
        // ignore disconnect errors
      }
      return;
    }
    state.connected = true;
    state.retry = 0;
    state.lastError = null;
    console.log(`[listener:${state.email}] connected`);
  } catch (error) {
    // 失败的那一轮客户端要关掉，别把半开 socket / 订阅留在那里
    try {
      attempt?.ws.disconnect();
    } catch {
      // ignore disconnect errors
    }
    // 旧一轮的失败不能污染新一轮的状态（连接期间可能已 stop/restart）
    if (attempt && state.client !== attempt) return;
    state.connected = false;
    state.lastError = formatSdkError(error);
    console.error(`[listener:${state.email}] connect failed`, formatSdkError(error));
    scheduleReconnect(state);
  }
}

function scheduleReconnect(state: ListenerState): void {
  if (state.stopped || state.timer) return;
  const delay = BACKOFF_MS[Math.min(state.retry, BACKOFF_MS.length - 1)];
  state.retry += 1;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    void connect(state);
  }, delay);
}

export function startMailboxListener(mailbox: Pick<MailboxRow, "email" | "status">): void {
  if (!hasClawMailConfig()) return;
  const email = mailbox.email.trim().toLowerCase();
  if (mailbox.status !== "active") return;
  const existing = listeners.get(email);
  if (existing && !existing.stopped) return;

  const state: ListenerState = {
    email,
    stopped: false,
    connected: false,
    retry: 0,
    startedAt: new Date().toISOString(),
    // lastEventAt 只描述“本次监听启动以来”的真实到信；不跨重启继承，也不预填
    lastEventAt: null,
    lastError: null
  };
  listeners.set(email, state);
  void connect(state);
}

/** 单元测试用：清空所有监听状态（含停止墓碑）并断开现有客户端；生产不走这个入口。 */
export function resetListenerStateForTests(): void {
  for (const state of listeners.values()) {
    if (state.timer) clearTimeout(state.timer);
    state.stopped = true;
    try {
      state.client?.ws.disconnect();
    } catch {
      // ignore disconnect errors
    }
    state.client = undefined;
  }
  listeners.clear();
}

export function stopMailboxListener(email: string): void {
  const normalized = email.trim().toLowerCase();
  const state = listeners.get(normalized);
  if (!state || state.stopped) return;
  state.stopped = true;
  state.connected = false;
  if (state.timer) clearTimeout(state.timer);
  state.timer = undefined;
  try {
    state.client?.ws.disconnect();
  } catch {
    // ignore disconnect errors
  }
  state.client = undefined;
  // 条目保留为 stopped 墓碑：面板能看到“已停止”，而不是从列表里凭空消失（旧实现直接 delete）
}

export function startAllMailboxListeners(): void {
  for (const mailbox of listActiveMailboxes()) {
    startMailboxListener(mailbox);
  }
}

export function stopAllMailboxListeners(): void {
  for (const listener of Array.from(listeners.values())) {
    stopMailboxListener(listener.email);
  }
}

export function listenerSnapshot() {
  return Array.from(listeners.values()).map((listener) => ({
    // 旧字段保持不变（面板/出口按 email 对账）
    email: listener.email,
    connected: listener.connected,
    retry: listener.retry,
    // 新增真实生命周期字段
    status: listenerStatus(listener),
    startedAt: listener.startedAt,
    lastEventAt: listener.lastEventAt,
    lastError: listener.lastError
  }));
}

/** 状态只由真实状态位推导：停止 > 已连接 > 有错误 > 运行中（连接中/退避等待）。 */
function listenerStatus(state: ListenerState): ListenerStatus {
  if (state.stopped) return "stopped";
  if (state.connected) return "running";
  if (state.lastError) return "error";
  return "running";
}
