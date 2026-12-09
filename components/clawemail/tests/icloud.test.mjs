// Track C · iCloud 单封适配契约测试。
//
// 约束（按派工单）：
//   - Node 22 自带 node:test / node:assert，Fastify inject 跑路由；零依赖、零 package 变更。
//   - 不联网：global fetch 全量替换成 fixture；IMAP 兜底要么未配置凭据（not_configured），
//     要么身份不一致（account_mismatch）——两条路径都不会建连接。
//   - 不用真实 Supabase / 真实 iCloud / 真实 SQLite 数据：DATABASE_PATH 指到临时目录。
//
// dotenv 必须在任何业务模块 import 之前关掉：src/server/config.ts:1 是 `import "dotenv/config"`，
// 所以先把 DOTENV_CONFIG_PATH 指向临时目录里的空文件，再动态 import 业务模块。
// （config.ts 归 app/config owner，本组不改；若 owner 后续加显式开关，这里可换成那个开关。）
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workDir = mkdtempSync(join(tmpdir(), "clawemail-icloud-"));
// dotenv/config 会读 DOTENV_CONFIG_PATH：指向测试自己建的“空文件” => 真实 .env 一定不会被加载。
const emptyEnvFile = join(workDir, "empty.env");
writeFileSync(emptyEnvFile, "");
process.env.CLAWEMAIL_DISABLE_DOTENV = "1"; // config.ts 的显式开关（app/config owner 提供）
process.env.DOTENV_CONFIG_PATH = emptyEnvFile; // 双保险：即使开关失效也只读空文件
process.env.DOTENV_CONFIG_QUIET = "true"; // 关掉 dotenv 17 的注入提示日志
process.env.DATABASE_PATH = join(workDir, "app.db");
process.env.NODE_ENV = "test";
// 清掉可能来自外部环境的真实凭据/源，保证“未配置”与“无网络”是可断言的
for (const key of [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_KEY",
  "ICLOUD_EMAIL",
  "ICLOUD_IMAP_EMAIL",
  "ICLOUD_APP_PASSWORD",
  "ICLOUD_IMAP_APP_PASSWORD",
  "SOCKS_PROXY",
  "ICLOUD_IMAP_SOCKS",
  "CF_TEMP_EMAIL_API_ENDPOINT",
  "CF_TEMP_EMAIL_BASE_URL",
  "CF_TEMP_EMAIL_ADMIN_PASSWORD",
  "CF_TEMP_EMAIL_DOMAIN"
]) {
  delete process.env[key];
}

const { buildApp } = await import("../src/server/app.ts");
const { icloudEngineBodyUsable, setIcloudBodyFetcherForTests } = await import("../src/server/cf-mail.ts");
const { addProvider, listProviders, removeProvider } = await import("../src/server/temp-providers.ts");
const { extReadSingle } = await import("../src/server/ext-egress.ts");
const { db } = await import("../src/server/db.ts");

const realFetch = globalThis.fetch;
let requests = [];

/** 只按 pathname+method 匹配的假上游；任何未登记的请求都会抛错，从而证明“没有偷偷联网”。 */
function stubUpstream(handlers) {
  requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = String(init.method ?? "GET").toUpperCase();
    const req = {
      url: url.toString(),
      origin: url.origin,
      pathname: url.pathname,
      search: url.search,
      params: url.searchParams,
      method,
      headers: init.headers ?? {},
      body: init.body
    };
    requests.push(req);
    const handler = handlers.find((h) => h.method === method && h.pathname === url.pathname);
    if (!handler) throw new Error(`unexpected upstream fetch ${method} ${url.toString()}`);
    return handler.respond(req);
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

/** 只伪造“从 IMAP 取正文并解析”这一层边界；账户解析/身份校验/兜底判定仍跑真实代码。 */
function stubBodyFetcher(bodiesByUid, status = "ok") {
  const calls = [];
  setIcloudBodyFetcherForTests(async (uids, options) => {
    calls.push({ uids: [...uids], expectedEmail: options?.expectedEmail ?? null });
    return { bodies: new Map(bodiesByUid), status, failed: new Map() };
  });
  return calls;
}

function accountsFixture(accounts) {
  return { method: "GET", pathname: "/api/accounts", respond: () => json({ success: true, data: accounts }) };
}

function detailFixture(accountId, data) {
  return {
    method: "GET",
    pathname: "/api/inbox/42",
    respond: (req) => {
      assert.equal(req.params.get("account_id"), accountId, "单封端点必须带显式 account_id");
      return json({ success: true, data });
    }
  };
}

function accountNotFoundResponse() {
  return {
    method: "GET",
    pathname: "/api/inbox/42",
    respond: () => json({ success: false, code: "ACCOUNT_NOT_FOUND", message: "账号不存在" }, 404)
  };
}

const PROVIDER_PASSWORD = "gate-pass-test";
const NON_LOOPBACK_ENDPOINT = "http://icloud:8081";

let providerSeq = 0;
function makeIcloudProvider(opts = {}) {
  providerSeq += 1;
  return addProvider({
    name: `icloud-test-${providerSeq}`,
    type: "icloud",
    endpoint: opts.endpoint ?? NON_LOOPBACK_ENDPOINT,
    domain: opts.domain ?? "icloud.example",
    password: PROVIDER_PASSWORD,
    ...(opts.accountId ? { accountId: opts.accountId } : {})
  });
}

// 用生产同一套装配（app.ts 的 buildApp：路由 + 全局钩子 + 错误信封），只关静态资源与副作用。
const ADMIN_PASSWORD = "panel-test-password";
const AUTH_HEADERS = { "x-admin-password": ADMIN_PASSWORD };

let app;
beforeEach(async () => {
  app = await buildApp({
    logger: false,
    serveStatic: false,
    hydrate: false,
    startListeners: false,
    adminPassword: ADMIN_PASSWORD
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  setIcloudBodyFetcherForTests(null);
  for (const provider of listProviders()) removeProvider(provider.id);
  delete process.env.ICLOUD_EMAIL;
  delete process.env.ICLOUD_APP_PASSWORD;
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
    /* Windows 上 sqlite 句柄可能延迟释放；临时目录留在系统 temp 不影响隔离性 */
  }
});

test("unit: 引擎 body 可用性判定（multipart/空/未解析 MIME 都不算正文成功）", () => {
  assert.equal(icloudEngineBodyUsable("hello", "text/plain; charset=utf-8"), true);
  assert.equal(icloudEngineBodyUsable("  hello  ", ""), true);
  assert.equal(icloudEngineBodyUsable("", "text/plain"), false);
  assert.equal(icloudEngineBodyUsable("   \n\t ", "text/plain"), false);
  assert.equal(icloudEngineBodyUsable("anything", "multipart/alternative; boundary=X"), false);
  const rawMime = [
    "--BOUNDARY",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "hello from multipart",
    "--BOUNDARY--"
  ].join("\n");
  assert.equal(icloudEngineBodyUsable(rawMime, "text/plain"), false, "非空 MIME 边界文本不算正文成功");
  // 普通纯文本里的签名分隔线不能被误判成 MIME
  assert.equal(icloudEngineBodyUsable("thanks\n-- \nJohn", "text/plain"), true);
});

test("显式 accountId：走 GET /api/inbox/:id?account_id=... 并且只用引擎机器 Basic 认证", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_explicit" });
  const fallbackCalls = stubBodyFetcher([]); // 引擎正文可用时不允许碰兜底
  stubUpstream([
    // 显式配置时不应该去猜 /api/accounts
    detailFixture("acc_explicit", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "验证码",
      date: "2026-01-02T03:04:05Z",
      preview: "hello",
      body: "hello world",
      content_type: "text/plain; charset=utf-8"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.uid, 42);
  assert.equal(body.subject, "验证码");
  assert.equal(body.from, "sender@example.com");
  assert.equal(body.to, "alias@icloud.example");
  assert.equal(body.date, "2026-01-02T03:04:05Z");
  assert.equal(body.bodyText, "hello world");
  assert.equal(body.bodyHtml, null, "引擎无 html 字段，不能把 body 冒充 html");
  assert.equal(body.bodySource, "engine");
  assert.equal(body.bodyFallbackStatus, undefined, "引擎正文可用时不该有兜底状态");
  assert.equal(body.accountId, "acc_explicit");
  assert.equal(body.accountSelection, "explicit");
  assert.equal(body.recipientHint, "alias@icloud.example");

  assert.equal(requests.length, 1, "只允许一次单封请求");
  const req = requests[0];
  assert.equal(req.method, "GET");
  assert.equal(req.origin, NON_LOOPBACK_ENDPOINT);
  assert.equal(req.pathname, "/api/inbox/42");
  assert.equal(req.params.get("account_id"), "acc_explicit");
  const expectedAuth = `Basic ${Buffer.from(`claw:${PROVIDER_PASSWORD}`).toString("base64")}`;
  assert.equal(req.headers.Authorization, expectedAuth, "必须走引擎机器门 Basic claw:<password>");
  assert.equal(req.headers["x-admin-auth"], undefined);
  assert.equal(fallbackCalls.length, 0, "引擎正文可用时不应触发 IMAP 兜底");
});

test("旧配置缺 accountId 且引擎只有一个账号：兼容映射为 legacy-single（不取错号）", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([
    accountsFixture([{ id: "acc_only", icloud_email: "owner@icloud.example", status: "active", has_app_password: true }]),
    detailFixture("acc_only", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "s",
      date: "2026-01-02T03:04:05Z",
      preview: "p",
      body: "body text",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.accountId, "acc_only");
  assert.equal(body.accountSelection, "legacy-single", "旧配置自动映射必须如实标注，便于面板提示保存");
  assert.equal(body.bodySource, "engine");
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.pathname}`),
    ["GET /api/accounts", "GET /api/inbox/42"]
  );
});

test("旧配置缺 accountId 且引擎多账号：400 明确歧义，绝不取第一个", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([
    accountsFixture([
      { id: "acc_a", icloud_email: "a@icloud.example", status: "active", has_app_password: true },
      { id: "acc_b", icloud_email: "b@icloud.example", status: "active", has_cookies: true }
    ])
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 400, res.body);
  const body = res.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "ENGINE_ACCOUNT_AMBIGUOUS");
  assert.match(body.message, /2 个可用账号/);
  assert.match(body.message, /accountId/);
  // 不泄漏账号身份、不偷偷落到第一个账号
  assert.equal(res.body.includes("a@icloud.example"), false);
  assert.equal(requests.some((r) => r.pathname.startsWith("/api/inbox/")), false, "歧义时不应读任何账号的邮件");
});

test("单个可用账号 + pending/error 账号：只按可用账号映射，不被陈旧账号打成歧义", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([
    accountsFixture([
      // 引擎 /api/accounts 会带出 pending(等待配置或验证凭据) / error(凭据验证失败) 账号
      { id: "acc_stale_pending", status: "pending" },
      { id: "acc_ok", icloud_email: "owner@icloud.example", status: "active", has_app_password: true },
      { id: "acc_stale_error", status: "error" }
    ]),
    detailFixture("acc_ok", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "s",
      date: "2026-01-02T03:04:05Z",
      preview: "p",
      body: "body text",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.accountId, "acc_ok", "只能映射唯一可用账号");
  assert.equal(body.accountSelection, "legacy-single");
  assert.equal(body.bodySource, "engine");
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.pathname}`),
    ["GET /api/accounts", "GET /api/inbox/42"]
  );
});

test("全部 pending/error：零可用账号时明确报错，且不读任何账号的邮件", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([
    accountsFixture([
      { id: "acc_pending", status: "pending" },
      { id: "acc_error", status: "error", has_app_password: true }
    ])
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 500, res.body);
  assert.match(res.json().error, /未配置可用的 iCloud 账号/);
  assert.equal(requests.some((r) => r.pathname.startsWith("/api/inbox")), false, "零可用账号时不应读任何账号");
});

test("active 但没有任何可用凭据（无 App 密码/Cookie/收件箱）：不算可用账号", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([accountsFixture([{ id: "acc_bare", status: "active", icloud_email: "owner@icloud.example" }])]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 500, res.body);
  assert.match(res.json().error, /未配置可用的 iCloud 账号/);
  assert.equal(requests.some((r) => r.pathname.startsWith("/api/inbox")), false);
});

test("引擎零账号：明确报错且不读邮件", async () => {
  const provider = makeIcloudProvider();
  stubUpstream([accountsFixture([])]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 500, res.body);
  assert.match(res.json().error, /未配置 iCloud 账号/);
  assert.deepEqual(requests.map((r) => r.pathname), ["/api/accounts"]);
});

test("显式 accountId 指向 error 账号：面板不做可用性过滤，交引擎校验并透传真实错误", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_filtered_by_engine" });
  stubUpstream([accountNotFoundResponse()]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 404, res.body);
  assert.equal(res.json().code, "ENGINE_ACCOUNT_NOT_FOUND");
  // 显式选择不拉 /api/accounts 做本地过滤，请求直接带显式 id 打到引擎
  assert.deepEqual(requests.map((r) => `${r.method} ${r.pathname}`), ["GET /api/inbox/42"]);
  assert.equal(requests[0].params.get("account_id"), "acc_filtered_by_engine");
});

test("multipart 正文不可用：触发 IMAP 兜底；未配置直连凭据时如实报 not_configured 且不谎称正文", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_mp" });
  const rawMime = [
    "--BOUNDARY",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "hello from multipart",
    "--BOUNDARY",
    "Content-Type: text/html",
    "",
    "<p>hello</p>",
    "--BOUNDARY--"
  ].join("\r\n");
  stubUpstream([
    accountsFixture([{ id: "acc_mp", icloud_email: "owner@icloud.example", status: "active" }]),
    detailFixture("acc_mp", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "multipart",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: rawMime,
      content_type: "multipart/alternative; boundary=BOUNDARY"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodyText, null, "未解析的 MIME 原文不能当正文返回");
  assert.equal(body.bodyHtml, null);
  assert.equal(body.bodySource, undefined, "没拿到正文就不标来源");
  assert.equal(body.bodyFallbackStatus, "not_configured");
  assert.equal(body.preview, "", "兜底失败时不重算 preview");
});

test("multipart 兜底成功：bodySource=imap、解析出的 text/html 落位、preview 用真正文重算", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_imap_ok" });
  const rawMime = [
    "--B",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "code 123456",
    "--B",
    "Content-Type: text/html; charset=utf-8",
    "",
    "<p>code <b>123456</b></p>",
    "--B--"
  ].join("\r\n");
  const calls = stubBodyFetcher(new Map([[42, { text: "code 123456", html: "<p>code <b>123456</b></p>" }]]), "ok");
  stubUpstream([
    accountsFixture([{ id: "acc_imap_ok", status: "active", has_app_password: true, icloud_email: "owner@icloud.example" }]),
    detailFixture("acc_imap_ok", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "multipart",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: rawMime,
      content_type: "multipart/alternative; boundary=B"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodySource, "imap");
  assert.equal(body.bodyFallbackStatus, "ok");
  assert.equal(body.bodyText, "code 123456");
  assert.equal(body.bodyHtml, "<p>code <b>123456</b></p>");
  assert.match(body.preview, /123456/, "preview 必须用真正文重算，而不是 MIME 垃圾");
  assert.equal(body.preview.includes("--B"), false);
  assert.deepEqual(calls, [{ uids: [42], expectedEmail: "owner@icloud.example" }], "必须按精确 UID + 引擎账户身份取正文");
});

test("空正文兜底成功（只有纯文本）：bodySource=imap、bodyHtml 为 null、UID/expectedEmail 精确", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_imap_text" });
  const calls = stubBodyFetcher(new Map([[42, { text: "plain body only", html: null }]]), "ok");
  stubUpstream([
    accountsFixture([{ id: "acc_imap_text", status: "active", has_app_password: true, icloud_email: "owner@icloud.example" }]),
    detailFixture("acc_imap_text", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "empty",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: "   ",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodySource, "imap");
  assert.equal(body.bodyFallbackStatus, "ok");
  assert.equal(body.bodyText, "plain body only");
  assert.equal(body.bodyHtml, null);
  assert.deepEqual(calls, [{ uids: [42], expectedEmail: "owner@icloud.example" }]);
});

test("空正文兜底：引擎账号身份不可用 => identity_unavailable，拒绝跨号猜测", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_no_identity" });
  stubUpstream([
    // 账号存在但没有 icloud_email：无法确认面板 IMAP 凭据属于谁
    accountsFixture([{ id: "acc_no_identity", status: "active" }]),
    detailFixture("acc_no_identity", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "empty",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: "",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodyText, null);
  assert.equal(body.bodySource, undefined);
  assert.equal(body.bodyFallbackStatus, "identity_unavailable");
});

test("空正文兜底：面板 IMAP 身份与 provider 账号不一致 => account_mismatch，不串号", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_owner" });
  process.env.ICLOUD_EMAIL = "panel-other@icloud.example";
  process.env.ICLOUD_APP_PASSWORD = "fake-app-password-for-tests";
  stubUpstream([
    accountsFixture([{ id: "acc_owner", icloud_email: "owner@icloud.example", status: "active" }]),
    detailFixture("acc_owner", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "empty",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: "",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodyText, null);
  assert.equal(body.bodySource, undefined);
  // icloud-imap 在身份不一致时直接返回 account_mismatch，不会建立任何 IMAP 连接（无网络）
  assert.equal(body.bodyFallbackStatus, "account_mismatch");
});

test("mailbox-backed 账号：引擎收件身份是外部收件箱，面板凭据读不到同一 UID => fail closed", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_mailbox" });
  const calls = stubBodyFetcher([]); // 任何调用都会留下记录
  stubUpstream([
    accountsFixture([
      {
        id: "acc_mailbox",
        status: "active",
        has_app_password: true,
        icloud_email: "owner@icloud.example",
        // 引擎 MailClient 优先用外部收件箱（manager.go:636-639），UID 属于另一个信箱
        mailbox: { provider: "custom", email: "box@external.test", imap_host: "imap.external.test", imap_port: 993 }
      }
    ]),
    detailFixture("acc_mailbox", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "multipart",
      date: "2026-01-02T03:04:05Z",
      preview: "",
      body: "",
      content_type: "multipart/alternative; boundary=B"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.bodyText, null);
  assert.equal(body.bodySource, undefined);
  assert.equal(body.bodyFallbackStatus, "identity_unavailable", "外部收件箱身份不匹配面板凭据时必须拒绝兜底");
  assert.equal(calls.length, 0, "不得拿同号 UID 去 iCloud IMAP 猜正文");
});

test("管理员配置的非回环 endpoint（http://icloud:8081）照原样可用，不被强制改写为回环", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_bridge", endpoint: "http://icloud:8081" });
  stubUpstream([
    detailFixture("acc_bridge", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "bridge",
      date: "2026-01-02T03:04:05Z",
      preview: "p",
      body: "ok",
      content_type: "text/plain"
    })
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  assert.equal(requests[0].origin, "http://icloud:8081", "拆容器联调用服务名 endpoint 必须保留");
});

test("引擎 4xx 错误信封原样透传（404 ACCOUNT_NOT_FOUND -> ENGINE_ACCOUNT_NOT_FOUND）", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_missing" });
  stubUpstream([accountNotFoundResponse()]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/message?alias=alias@icloud.example&uid=42&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 404, res.body);
  const body = res.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "ENGINE_ACCOUNT_NOT_FOUND");
  assert.equal(body.message, "账号不存在");
});

test("既有错误信封不变：provider 未配置 / 参数非法", async () => {
  stubUpstream([]);
  const missing = await app.inject({
    method: "GET",
    url: "/api/cf/message?alias=alias@icloud.example&uid=42&provider=nope",
    headers: AUTH_HEADERS
  });
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json(), { error: "temp-mail provider is not configured" });

  const invalid = await app.inject({ method: "GET", url: "/api/cf/message?uid=42", headers: AUTH_HEADERS });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.json().error, "invalid input");
  assert.ok(Array.isArray(invalid.json().details));
});

test("收件箱列表旧字段不变，仍只带 account_id/alias/limit=50", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_list" });
  stubUpstream([
    {
      method: "GET",
      pathname: "/api/inbox",
      respond: () =>
        json({
          success: true,
          data: {
            messages: [
              {
                id: "7",
                from: "sender@example.com",
                to: "alias@icloud.example",
                subject: "S",
                date: "2026-01-01T00:00:00Z",
                preview: "p"
              }
            ]
          }
        })
    }
  ]);

  const res = await app.inject({
    method: "GET",
    url: `/api/cf/inbox?alias=alias@icloud.example&provider=${provider.id}`,
    headers: AUTH_HEADERS
  });

  assert.equal(res.statusCode, 200, res.body);
  const items = res.json().items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    uid: 7,
    subject: "S",
    from: "sender@example.com",
    to: "alias@icloud.example",
    date: "2026-01-01T00:00:00Z",
    preview: "p",
    bodyHtml: null,
    messageId: "7"
  });
  assert.equal(requests[0].params.get("account_id"), "acc_list");
  assert.equal(requests[0].params.get("alias"), "alias@icloud.example");
  assert.equal(requests[0].params.get("limit"), "50");
});

test("/api/cf/status 暴露真实解析到的账号与选择方式（供面板提示保存）", async () => {
  const legacy = makeIcloudProvider();
  stubUpstream([
    accountsFixture([{ id: "acc_status", icloud_email: "owner@icloud.example", status: "active", has_app_password: true }])
  ]);
  const res = await app.inject({ method: "GET", url: `/api/cf/status?provider=${legacy.id}`, headers: AUTH_HEADERS });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.configured, true);
  assert.equal(body.status.accountId, "acc_status");
  assert.equal(body.status.accountSelection, "legacy-single");
});

test("冻结的 /ext 单封响应不新增字段（ext 映射逐字段显式投影）", async () => {
  const provider = makeIcloudProvider({ accountId: "acc_ext" });
  stubUpstream([
    detailFixture("acc_ext", {
      id: "42",
      from: "sender@example.com",
      to: "alias@icloud.example",
      subject: "ext",
      date: "2026-01-02T03:04:05Z",
      preview: "p",
      body: "hello world",
      content_type: "text/plain"
    })
  ]);

  const mail = await extReadSingle({ a: "alias@icloud.example", b: "temp", p: provider.id, l: "alias" }, "42");
  assert.deepEqual(Object.keys(mail).sort(), [
    "attachments",
    "created_at",
    "from_address",
    "html",
    "id",
    "message",
    "message_id",
    "raw",
    "subject",
    "to_address"
  ]);
  assert.equal(mail.message, "hello world");
  assert.equal("bodySource" in mail, false, "/ext 契约冻结：不得新增 bodySource");
  assert.equal("accountId" in mail, false);
  assert.equal("accountSelection" in mail, false);
});
