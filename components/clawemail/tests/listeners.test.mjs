// Track C · /api/listeners 真实生命周期字段契约测试。
//
// 约束（按派工单）：
//   - Node 22 node:test + Fastify inject；零依赖、零 package 变更。
//   - 不联网：注入假 WS 客户端（listener-manager 的测试注入点），不连 Claw / 不跑真实 IMAP。
//   - SSE 事件时间必须来自真实到信处理（落库 + 广播），不接受编造时间戳。
//   - 隔离临时 SQLite；dotenv 在任何业务 import 之前被指向“空 env 文件”。
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workDir = mkdtempSync(join(tmpdir(), "clawemail-listeners-"));
const emptyEnvFile = join(workDir, "empty.env");
writeFileSync(emptyEnvFile, "");
process.env.CLAWEMAIL_DISABLE_DOTENV = "1"; // config.ts 的显式开关（app/config owner 提供）
process.env.DOTENV_CONFIG_PATH = emptyEnvFile; // 双保险
process.env.DOTENV_CONFIG_QUIET = "true";
process.env.DATABASE_PATH = join(workDir, "app.db");
process.env.NODE_ENV = "test";
process.env.CLAW_API_KEY = "test-claw-api-key"; // 让 hasClawMailConfig() 为真（假值，不联网）
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_KEY;

const { buildApp } = await import("../src/server/app.ts");
const { sseHub } = await import("../src/server/sse.ts");
const {
  setListenerClientFactory,
  startMailboxListener,
  stopMailboxListener,
  stopAllMailboxListeners,
  resetListenerStateForTests,
  listenerSnapshot
} = await import("../src/server/listener-manager.ts");
const { db, setSetting, deleteSettings } = await import("../src/server/db.ts");

const MAILBOX = "box@example.com";
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 假客户端：记录 ws 回调、读信调用，connect 可配置成失败。 */
class FakeClient {
  constructor(email, opts = {}) {
    this.email = email;
    this.opts = opts;
    this.messageHandler = null;
    this.disconnectHandler = null;
    this.disconnectCalls = 0;
    this.reads = [];
    this.ws = {
      onMessage: (handler) => {
        this.messageHandler = handler;
      },
      onDisconnect: (handler) => {
        this.disconnectHandler = handler;
      },
      connect: async () => {
        if (this.opts.connectError) throw new Error(this.opts.connectError);
      },
      disconnect: () => {
        this.disconnectCalls += 1;
      }
    };
    this.mail = {
      read: async ({ id, markRead }) => {
        this.reads.push({ id, markRead });
        return {
          id,
          from: ["sender@example.com"],
          to: [this.email],
          subject: `subject ${id}`,
          date: "2026-01-02T03:04:05Z",
          text: { content: `text ${id}` },
          html: { content: `<p>html ${id}</p>` },
          attachments: [{ id: `${id}:1`, filename: "a.txt", contentType: "text/plain", size: 3 }]
        };
      }
    };
  }
}

const ADMIN_PASSWORD = "panel-test-password";
const AUTH_HEADERS = { "x-admin-password": ADMIN_PASSWORD };

let created = [];
let app;

function useClients(opts = {}) {
  created = [];
  setListenerClientFactory((email) => {
    const client = new FakeClient(email, opts);
    created.push(client);
    return client;
  });
}

beforeEach(async () => {
  // 生产同一套装配（含 /api/listeners 与全局错误信封），关静态资源、不起真实监听器。
  app = await buildApp({
    logger: false,
    serveStatic: false,
    hydrate: false,
    startListeners: false,
    adminPassword: ADMIN_PASSWORD
  });
  useClients();
});

afterEach(async () => {
  stopAllMailboxListeners();
  resetListenerStateForTests();
  setListenerClientFactory(null);
  await app.close();
});

after(() => {
  try {
    db.close();
  } catch {
    /* ignore */
  }
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响隔离性 */
  }
});

test("监听生命周期：running -> 到信(lastEventAt=SSE 事件时间) -> stopped，旧字段保持不变", async () => {
  const beforeStart = Date.now();
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  const afterStart = Date.now();

  let snap = listenerSnapshot();
  assert.equal(snap.length, 1);
  // 旧字段必须还在（面板/出口按 email/connected/retry 对账）
  assert.deepEqual(Object.keys(snap[0]).sort(), [
    "connected",
    "email",
    "lastError",
    "lastEventAt",
    "retry",
    "startedAt",
    "status"
  ]);
  assert.equal(snap[0].email, MAILBOX);
  assert.equal(snap[0].connected, true);
  assert.equal(snap[0].retry, 0);
  assert.equal(snap[0].status, "running");
  assert.equal(snap[0].lastError, null);
  // startedAt 必须是真实启动时刻，且未收到信前 lastEventAt 必须为 null（不预填）
  assert.equal(snap[0].lastEventAt, null);
  const startedMs = Date.parse(snap[0].startedAt);
  assert.ok(Number.isFinite(startedMs));
  assert.ok(startedMs >= beforeStart && startedMs <= afterStart, "startedAt 必须落在真实启动窗口内");

  // 重复 start 不得再建一个监听/客户端（幂等）
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  assert.equal(created.length, 1, "运行中的监听器不能被重复启动");

  // 抓 SSE：假客户端推两条到信（第二条要能推进 lastEventAt）
  const chunks = [];
  const removeSse = sseHub.add({ write: (chunk) => chunks.push(String(chunk)) });
  assert.equal(created.length, 1);
  await created[0].messageHandler({ mailId: "m-1" });
  await tick();

  const raw = chunks.join("");
  assert.match(raw, /event: mail/);
  const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
  assert.ok(dataLine, "必须真的广播了 SSE mail 事件");
  const payload = JSON.parse(dataLine.slice("data: ".length));
  assert.equal(payload.mailboxEmail, MAILBOX);
  assert.equal(payload.providerMailId, "m-1");
  assert.ok(Number.isInteger(payload.id) && payload.id > 0, "落库后才有事件 id");
  assert.ok(Number.isFinite(Date.parse(payload.at)), "SSE 事件时间必须是真实 ISO 时间");

  snap = listenerSnapshot();
  assert.equal(snap[0].status, "running");
  assert.equal(snap[0].lastEventAt, payload.at, "/api/listeners 的 lastEventAt 必须就是那次 SSE 事件时间");
  assert.ok(Date.parse(snap[0].lastEventAt) >= startedMs);
  // 到信被真实读入库：markRead 透传 true，附件元数据落库
  assert.deepEqual(created[0].reads, [{ id: "m-1", markRead: true }]);

  // 第二封：lastEventAt 必须前进（不冻结在第一次）
  const firstEventAt = snap[0].lastEventAt;
  await new Promise((resolve) => setTimeout(resolve, 3));
  await created[0].messageHandler({ mailId: "m-2" });
  await tick();
  removeSse();
  snap = listenerSnapshot();
  assert.ok(Date.parse(snap[0].lastEventAt) > Date.parse(firstEventAt), "第二条到信必须推进 lastEventAt");
  const lastEventAtAfterTwoEvents = snap[0].lastEventAt;
  assert.equal(created[0].reads.length, 2, "每条 mailId 只读一次");
  assert.equal((chunks.join("").match(/event: mail/g) ?? []).length, 2, "两条到信 = 两个 SSE 事件");

  stopMailboxListener(MAILBOX);
  assert.equal(created[0].disconnectCalls, 1);
  snap = listenerSnapshot();
  assert.equal(snap.length, 1, "停止后保留墓碑，面板能看到 stopped 而不是凭空消失");
  assert.equal(snap[0].status, "stopped");
  assert.equal(snap[0].connected, false);
  assert.equal(snap[0].lastEventAt, lastEventAtAfterTwoEvents, "已发生的事实不能被抹掉");
});

test("连接失败：status=error + 真实 lastError；stop 后转 stopped", async () => {
  useClients({ connectError: "boom-test-failure" });
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  await tick();

  let snap = listenerSnapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].status, "error");
  assert.equal(snap[0].connected, false);
  assert.match(snap[0].lastError, /boom-test-failure/);
  assert.equal(snap[0].lastEventAt, null);
  assert.ok(Number.isFinite(Date.parse(snap[0].startedAt)));

  stopMailboxListener(MAILBOX);
  snap = listenerSnapshot();
  assert.equal(snap[0].status, "stopped");
  assert.equal(snap[0].connected, false);
});

test("GET /api/listeners：既有 {items} 信封 + 每个条目同时带旧字段与新生命周期字段", async () => {
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();

  let res = await app.inject({ method: "GET", url: "/api/listeners", headers: AUTH_HEADERS });
  assert.equal(res.statusCode, 200, res.body);
  let body = res.json();
  assert.ok(Array.isArray(body.items));
  assert.equal(body.items.length, 1);
  assert.deepEqual(Object.keys(body.items[0]).sort(), [
    "connected",
    "email",
    "lastError",
    "lastEventAt",
    "retry",
    "startedAt",
    "status"
  ]);
  assert.equal(body.items[0].status, "running");
  assert.equal(body.items[0].lastEventAt, null);

  stopMailboxListener(MAILBOX);
  res = await app.inject({ method: "GET", url: "/api/listeners", headers: AUTH_HEADERS });
  body = res.json();
  assert.equal(body.items[0].status, "stopped");
  assert.equal(body.items[0].connected, false);
});

test("停止后重新启动：不重复建条目，startedAt 前进，lastEventAt 不跨重启伪造", async () => {
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  await created[0].messageHandler({ mailId: "m-9" });
  await tick();
  const first = listenerSnapshot()[0];
  assert.ok(first.lastEventAt);
  const firstStarted = Date.parse(first.startedAt);

  stopMailboxListener(MAILBOX);
  await new Promise((resolve) => setTimeout(resolve, 5));
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();

  const snap = listenerSnapshot();
  assert.equal(snap.length, 1, "同一邮箱只能有一个监听条目");
  assert.equal(snap[0].status, "running");
  assert.equal(snap[0].connected, true);
  assert.ok(Date.parse(snap[0].startedAt) > firstStarted, "重启后的 startedAt 必须晚于上一次启动");
  assert.equal(snap[0].lastEventAt, null, "新一次启动未收到信之前不能沿用上一轮的时间");
});

test("掉线后重连成功：status 回到 running、lastError 清空、retry 归零", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  assert.equal(listenerSnapshot()[0].status, "running");

  created[0].disconnectHandler("socket closed by test");
  let snap = listenerSnapshot();
  assert.equal(snap[0].status, "error");
  assert.equal(snap[0].connected, false);
  assert.match(snap[0].lastError, /disconnected: socket closed by test/);
  assert.equal(snap[0].retry, 1, "退避计数如实增长");

  t.mock.timers.tick(1000); // BACKOFF_MS[0]
  await tick();
  await tick();

  assert.equal(created.length, 2, "退避后必须重新建连");
  snap = listenerSnapshot();
  assert.equal(snap[0].status, "running");
  assert.equal(snap[0].connected, true);
  assert.equal(snap[0].lastError, null, "恢复后不得继续报旧的失败原因");
  assert.equal(snap[0].retry, 0, "恢复后退避计数归零");
});

test("重连复用同一个 SDK 客户端实例：一条到信只落库/广播一次", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 真实 getMailClient 按 email 缓存同一个 MailClient；这里让工厂也返回同一实例
  let instance;
  setListenerClientFactory((email) => (instance ??= new FakeClient(email)));
  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  const client = instance;

  client.disconnectHandler("drop then reconnect");
  t.mock.timers.tick(1000);
  await tick();
  await tick();
  assert.equal(instance, client, "工厂必须复用同一实例（模拟 SDK 缓存）");
  assert.equal(listenerSnapshot()[0].status, "running");

  const chunks = [];
  const removeSse = sseHub.add({ write: (chunk) => chunks.push(String(chunk)) });
  await client.messageHandler({ mailId: "m-dup" });
  await tick();
  removeSse();

  // SDK 的 ws.onMessage 是赋值而非追加（@clawemail/node-sdk WsResource.onMessage），
  // 重连重复注册只会替换 handler；若将来变成追加，这里会因为重复事件而红。
  assert.equal((chunks.join("").match(/event: mail/g) ?? []).length, 1, "一条到信只能广播一次");
  assert.deepEqual(client.reads, [{ id: "m-dup", markRead: true }], "一条到信只能落库一次");
});

test("连接期间被 stop：不倒写 running，并关掉迟到的连接（不泄漏）", async () => {
  let releaseConnect;
  const pendingConnect = new Promise((resolve) => {
    releaseConnect = resolve;
  });
  created = [];
  setListenerClientFactory((email) => {
    const client = new FakeClient(email);
    client.ws.connect = () => pendingConnect; // 挂起的连接
    created.push(client);
    return client;
  });

  startMailboxListener({ email: MAILBOX, status: "active" });
  await tick();
  assert.equal(created.length, 1);
  assert.equal(listenerSnapshot()[0].connected, false, "连接未完成前不能声称已连接");

  stopMailboxListener(MAILBOX);
  assert.equal(created[0].disconnectCalls, 1, "stop 时先断开当前客户端");

  releaseConnect(); // 连接这时才建立
  await tick();
  await tick();

  const snap = listenerSnapshot();
  assert.equal(snap[0].status, "stopped");
  assert.equal(snap[0].connected, false, "stop 后迟到的连接成功不能把状态改回 running");
  assert.equal(snap[0].lastError, null, "stop 不应产生虚假错误");
  assert.ok(created[0].disconnectCalls >= 2, "迟到的连接必须被关闭，不能泄漏");
});

test("未配置 Claw 凭据时不虚构监听条目（hasClawMailConfig 依旧拦在入口）", async () => {
  // runtime-config 优先读 DB 的 claw.apiKey（"" 会覆盖 config 里 import 时捕获的 env 值）
  setSetting("claw.apiKey", "");
  try {
    startMailboxListener({ email: "other@example.com", status: "active" });
    await tick();
    assert.equal(created.length, 0, "没配置凭据就不该建客户端");
    assert.equal(listenerSnapshot().filter((item) => item.email === "other@example.com").length, 0);
  } finally {
    deleteSettings(["claw.apiKey"]);
  }
});
