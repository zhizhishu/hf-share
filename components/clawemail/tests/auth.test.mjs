// 服务面安全门契约：
//  1) 生产环境 ADMIN_PASSWORD 缺失/仍是内置默认 → 所有 /api/* 503 ADMIN_PASSWORD_UNCONFIGURED，
//     但进程、/health、/ext、静态页继续服务（交叉评审 T2-on-T1 F1 的联合裁决）。
//  2) 面板口令错误 10 次触发的自动封禁只封 /api/*；手动黑名单/手动封禁仍是全站。
//  3) 面板口令双通道（x-admin-password / ?token）保留，SSE 与附件直链不断。
import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import "./helpers/env.mjs";

// 生产语义：必须在 config.ts 被求值之前定型
process.env.NODE_ENV = "production";
delete process.env.ADMIN_PASSWORD;

const { buildApp, resolvePanelAdminAuth } = await import("../src/server/app.ts");
const { config, DEFAULT_ADMIN_PASSWORD, isAdminPasswordUnsafe } = await import("../src/server/config.ts");
const { resetDb } = await import("./helpers/db.mjs");
const dbModule = await import("../src/server/db.ts");
const extEgress = await import("../src/server/ext-egress.ts");
const ipGuard = await import("../src/server/ip-guard.ts");
const { resetMailClients, streamOf, stubClawTransport } = await import("./helpers/claw-fixture.mjs");

const PANEL_PASSWORD = "panel-fixture-password";
const CLAW_EMAIL = "panel-box@claw-fixture.test";
const ATTACHMENT_BYTES = Buffer.from("panel-attachment-fixture-bytes\n", "utf8");

const IP_A = "198.51.100.10";
const IP_B = "198.51.100.20";
const IP_C = "198.51.100.30";
const IP_D = "198.51.100.40";
const IP_E = "198.51.100.50";

// 抽样矩阵（完整注册表用 registeredRoutes 动态枚举）
const API_SURFACE = [
  { method: "GET", url: "/api/access" },
  { method: "GET", url: "/api/ext/config" },
  { method: "GET", url: "/api/mails" },
  { method: "GET", url: "/api/secrets" },
  { method: "GET", url: "/api/ai/config" },
  { method: "GET", url: "/api/mailboxes" },
  { method: "GET", url: "/api/listeners" },
  { method: "GET", url: "/api/events" },
  { method: "POST", url: "/api/send" },
  { method: "POST", url: "/api/ext/config" }
];

// 从 Fastify 路由树枚举实际注册的路由（tree 节点是分段显示的，这里按缩进重建完整路径）。
// 这样「所有 /api/*」不是抽样断言，而是跟注册表同步：以后新增路由自动被覆盖。
function registeredRoutes(app) {
  const lines = app.printRoutes({ commonPrefix: false }).split("\n").filter((line) => line.trim().length > 0);
  const out = [];
  const stack = [];
  for (const line of lines) {
    const indent = line.match(/^(?:[│ ]{4})*/)[0];
    const depth = indent.length / 4;
    const rest = line.slice(indent.length).replace(/^(?:├── |└── )/, "");
    const withMethods = rest.match(/^(.*?) \(([A-Z, ]+)\)$/);
    const label = (withMethods ? withMethods[1] : rest).trim();
    const methods = withMethods
      ? withMethods[2]
          .split(",")
          .map((value) => value.trim())
          .filter((value) => value !== "HEAD")
      : [];
    if (!label) continue;
    stack.length = depth;
    const parent = depth === 0 ? "" : stack[depth - 1] ?? "";
    const full = depth === 0 ? label : `${parent}${label}`;
    stack[depth] = full;
    if (methods.length > 0) out.push({ path: full, methods });
  }
  return out;
}

function concretePath(path) {
  return path.replace(/:\w+/g, "1");
}

function inject(app, { method = "GET", url, headers = {}, payload, remoteAddress }) {
  const options = { method, url, headers, payload };
  if (remoteAddress) options.remoteAddress = remoteAddress;
  return app.inject(options);
}

let apps = [];
async function makeApp(options = {}) {
  const app = await buildApp({ logger: false, serveStatic: false, hydrate: false, startListeners: false, ...options });
  apps.push(app);
  return app;
}

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// 在子进程里走「真实 config 导入路径」（dotenv 关闭，ADMIN_PASSWORD 由环境变量提供），
// 验证空值/缺失不会在 import 期炸掉进程，而是进入 503 分支。
function runConfigProbe(mode) {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    CLAWEMAIL_DISABLE_DOTENV: "1",
    DOTENV_CONFIG_PATH: fileURLToPath(new URL("./dotenv-disabled.env", import.meta.url))
  };
  if (mode === "missing") delete env.ADMIN_PASSWORD;
  else env.ADMIN_PASSWORD = "";
  const stdout = execFileSync(process.execPath, ["--import", "tsx", "tests/helpers/env-empty-probe.mjs", mode], {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    timeout: 120000
  });
  const line = stdout.split("\n").find((value) => value.startsWith("PROBE "));
  assert.ok(line, `probe 未输出结果；stdout=${stdout.slice(0, 800)}`);
  return JSON.parse(line.slice("PROBE ".length));
}

beforeEach(() => {
  resetDb();
  resetMailClients();
});
afterEach(async () => {
  for (const app of apps) await app.close();
  apps = [];
  resetMailClients();
});

describe("生产环境面板口令未配置（缺失/内置默认）→ /api/* 503，其余继续", () => {
  test("内置默认口令：/api/* 503 ADMIN_PASSWORD_UNCONFIGURED（抽样面）", async () => {
    assert.equal(config.NODE_ENV, "production");
    assert.equal(isAdminPasswordUnsafe(DEFAULT_ADMIN_PASSWORD), true);
    const auth = resolvePanelAdminAuth({});
    assert.equal(auth.enforced, true, "生产默认应强制");
    assert.equal(auth.unconfigured, true);

    const app = await makeApp();
    for (const route of API_SURFACE) {
      const res = await inject(app, { ...route, headers: { "content-type": "application/json" } });
      assert.equal(res.statusCode, 503, `${route.method} ${route.url} 必须 503`);
      assert.equal(res.json().code, "ADMIN_PASSWORD_UNCONFIGURED");
      assert.equal(res.json().error, "ADMIN_PASSWORD_UNCONFIGURED");
    }

    // 就算带上「正确」的默认口令也不能放行（口令本身不安全）
    const withDefaultPassword = await inject(app, {
      url: "/api/access",
      headers: { "x-admin-password": config.ADMIN_PASSWORD }
    });
    assert.equal(withDefaultPassword.statusCode, 503);
  });

  test("注册表全量：每一条 /api/* 的每个方法都返回 503（不只抽样）", async () => {
    const app = await makeApp();
    const routes = registeredRoutes(app).filter((route) => route.path.startsWith("/api/"));
    assert.ok(routes.length >= 40, `应枚举到 40+ 条 /api 路由，实际 ${routes.length}`);
    let checked = 0;
    for (const route of routes) {
      for (const method of route.methods) {
        const res = await inject(app, {
          method,
          url: concretePath(route.path),
          headers: { "content-type": "application/json" }
        });
        assert.equal(res.statusCode, 503, `${method} ${route.path} 必须 503`);
        assert.equal(res.json().code, "ADMIN_PASSWORD_UNCONFIGURED", `${method} ${route.path} 错误码`);
        checked += 1;
      }
    }
    assert.ok(checked >= 45, `共验证 ${checked} 个 /api 路由+方法组合`);
  });

  test("503 状态不记账：不会因为持续请求触发自动封禁", async () => {
    const app = await makeApp();
    for (let i = 0; i < 12; i += 1) {
      const res = await inject(app, { url: "/api/access", headers: { "x-admin-password": "whatever" }, remoteAddress: IP_A });
      assert.equal(res.statusCode, 503);
    }
    const state = ipGuard.accessState();
    assert.deepEqual(state.fails, {});
    assert.deepEqual(state.banned, []);
  });

  test("空口令（等同于未注入）同样 503", async () => {
    const app = await makeApp({ adminPassword: "" });
    const res = await inject(app, { url: "/api/access" });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "ADMIN_PASSWORD_UNCONFIGURED");
  });

  test("真实环境变量路径：ADMIN_PASSWORD 为空/缺失时进程不崩，/api/* 503，/health 与 /ext 存活", () => {
    const empty = runConfigProbe("empty");
    assert.equal(empty.mode, "empty");
    assert.equal(empty.adminPasswordEmpty, true, "空字符串应原样进入 config，而不是 zod 报错退出");
    assert.equal(empty.unsafe, true);
    assert.equal(empty.apiStatus, 503);
    assert.equal(empty.apiCode, "ADMIN_PASSWORD_UNCONFIGURED");
    assert.equal(empty.healthStatus, 200);
    assert.equal(empty.extStatus, 200);
    assert.deepEqual(empty.extFields, ["domains", "enableSendMail", "needAuth", "prefix"]);

    const missing = runConfigProbe("missing");
    assert.equal(missing.mode, "missing");
    assert.equal(missing.adminPasswordEmpty, false);
    assert.equal(missing.adminPasswordIsBuiltInDefault, true, "未注入时应落到内置默认值（字面值不转录）");
    assert.equal(missing.unsafe, true);
    assert.equal(missing.apiStatus, 503);
    assert.equal(missing.apiCode, "ADMIN_PASSWORD_UNCONFIGURED");
    assert.equal(missing.healthStatus, 200);
    assert.equal(missing.extStatus, 200);
  });

  test("未配置口令 + 已封禁/黑名单 IP：/api/* 仍 503（不被 403 抢先），/ext 手动全局封禁不变", async () => {
    const configured = await makeApp({ adminPassword: PANEL_PASSWORD });
    for (let i = 0; i < 10; i += 1) {
      await inject(configured, { url: "/api/access", headers: { "x-admin-password": "wrong-password" }, remoteAddress: IP_A });
    }
    const manual = await inject(configured, {
      method: "POST",
      url: "/api/access",
      headers: { "content-type": "application/json", "x-admin-password": PANEL_PASSWORD },
      payload: { action: "ban", ip: IP_C },
      remoteAddress: IP_B
    });
    assert.equal(manual.statusCode, 200);

    // 同一个库、未配置面板口令的新进程视图
    const unconfigured = await makeApp();
    for (const [ip, label] of [
      [IP_A, "面板自动封禁"],
      [IP_C, "手动全局封禁"]
    ]) {
      const api = await inject(unconfigured, { url: "/api/access", remoteAddress: ip });
      assert.equal(api.statusCode, 503, `${label} IP 的 /api/* 必须仍是 503`);
      assert.equal(api.json().code, "ADMIN_PASSWORD_UNCONFIGURED");
      assert.equal((await inject(unconfigured, { url: "/health", remoteAddress: ip })).statusCode, 200);
    }

    assert.equal(
      (await inject(unconfigured, { url: "/ext/open_api/settings", remoteAddress: IP_A })).statusCode,
      200,
      "面板自动封禁仍不得切断 /ext"
    );
    assert.equal(
      (await inject(unconfigured, { url: "/ext/open_api/settings", remoteAddress: IP_C })).statusCode,
      403,
      "手动全局封禁对 /ext 仍然生效（不变）"
    );
  });

  test("未配置口令时 14 条 /ext 路由全部存活（401/200，绝不 503）", async () => {
    extEgress.setExtSitePassword("site-fixture-password");
    const app = await makeApp();
    const routes = registeredRoutes(app).filter((route) => route.path.startsWith("/ext/"));
    assert.equal(routes.length, 14, `应枚举到 14 条 /ext 路由，实际 ${routes.length}`);
    for (const route of routes) {
      for (const method of route.methods) {
        const res = await inject(app, {
          method,
          url: concretePath(route.path),
          // 不带 content-type/body：只验证门（siteGate）先把住，不触发 JSON body 解析
          headers: {}
        });
        assert.notEqual(res.statusCode, 503, `${method} ${route.path} 不得因面板口令未配置而 503`);
        if (route.path === "/ext/open_api/settings") {
          assert.equal(res.statusCode, 200, `${method} ${route.path} 是公开发现端点`);
        } else {
          assert.equal(res.statusCode, 401, `${method} ${route.path} 应停在出口自己的门（siteGate）`);
        }
      }
    }
  });

  test("/health、/ext（公开 + Bearer + admin）、静态页都不受影响", async () => {
    const app = await makeApp();
    const health = await inject(app, { url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });

    const extPublic = await inject(app, { url: "/ext/open_api/settings" });
    assert.equal(extPublic.statusCode, 200);
    assert.deepEqual(Object.keys(extPublic.json()).sort(), ["domains", "enableSendMail", "needAuth", "prefix"]);

    const extBearer = await inject(app, {
      url: "/ext/api/settings",
      headers: { authorization: `Bearer ${extEgress.signAddrToken({ a: "box@fixture-mail.test", b: "temp", p: "p" })}` }
    });
    assert.equal(extBearer.statusCode, 200);
    assert.deepEqual(extBearer.json(), { address: "box@fixture-mail.test", send_balance: 0 });

    const extAdminToken = extEgress.getExtAdminToken();
    const extAdmin = await inject(app, { url: "/ext/admin/address", headers: { "x-admin-auth": extAdminToken } });
    assert.equal(extAdmin.statusCode, 200);
    assert.deepEqual(extAdmin.json(), { results: [], count: 0 });

    // 静态页（SPA 壳）仍可加载：面板只在 /api/* 上 fail-closed
    const staticApp = await makeApp({ serveStatic: true, webRoot: fileURLToPath(new URL("../src/web/", import.meta.url)) });
    const page = await inject(staticApp, { url: "/index.html" });
    assert.equal(page.statusCode, 200);
    assert.match(String(page.headers["content-type"]), /text\/html/);
  });

  test("非强制模式（测试/开发）保持旧行为：默认口令登录 200，错误 401", async () => {
    const auth = resolvePanelAdminAuth({ enforceAdminPasswordConfigured: false });
    assert.equal(auth.enforced, false);
    assert.equal(auth.unconfigured, false);

    const app = await makeApp({ enforceAdminPasswordConfigured: false });
    const ok = await inject(app, { url: "/api/access", headers: { "x-admin-password": config.ADMIN_PASSWORD } });
    assert.equal(ok.statusCode, 200);

    const bad = await inject(app, { url: "/api/access", headers: { "x-admin-password": "definitely-wrong" } });
    assert.equal(bad.statusCode, 401);
  });
});

describe("生产环境口令已配置：401/200 与双通道", () => {
  let app;
  beforeEach(async () => {
    app = await makeApp({ adminPassword: PANEL_PASSWORD });
  });

  test("注册表全量：每一条 /api/* 的每个方法在未登录时都是 401（不是 503）", async () => {
    const routes = registeredRoutes(app).filter((route) => route.path.startsWith("/api/"));
    assert.ok(routes.length >= 40, `应枚举到 40+ 条 /api 路由，实际 ${routes.length}`);
    for (const route of routes) {
      for (const method of route.methods) {
        const res = await inject(app, {
          method,
          url: concretePath(route.path),
          headers: { "content-type": "application/json" }
        });
        assert.equal(res.statusCode, 401, `${method} ${route.path} 必须 401`);
        assert.deepEqual(res.json(), { error: "unauthorized" }, `${method} ${route.path} 错误信封`);
      }
    }
  });

  test("无口令/错口令 401，正确 header 200，?token= 200", async () => {
    const none = await inject(app, { url: "/api/access" });
    assert.equal(none.statusCode, 401);
    assert.deepEqual(none.json(), { error: "unauthorized" });

    const wrong = await inject(app, { url: "/api/access", headers: { "x-admin-password": "wrong-password" } });
    assert.equal(wrong.statusCode, 401);

    const header = await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD } });
    assert.equal(header.statusCode, 200);
    assert.equal(header.json().currentIp, "127.0.0.1");

    const query = await inject(app, { url: `/api/access?token=${encodeURIComponent(PANEL_PASSWORD)}` });
    assert.equal(query.statusCode, 200, "?token= 是 SSE/附件的历史通道，必须继续可用");

    const extConfig = await inject(app, { url: `/api/ext/config?token=${encodeURIComponent(PANEL_PASSWORD)}` });
    assert.equal(extConfig.statusCode, 200);
    assert.equal(extConfig.json().pathPrefix, "/ext");
  });

  test("10 次错口令自动封禁：只封 /api/*，同 IP 的 /ext 仍可用，另一个客户端完全不受影响", async () => {
    for (let i = 1; i <= 10; i += 1) {
      const res = await inject(app, {
        url: "/api/access",
        headers: { "x-admin-password": "wrong-password" },
        remoteAddress: IP_A
      });
      assert.equal(res.statusCode, 401, `第 ${i} 次错口令应是 401`);
    }

    // A 自己的面板被限流（不是「正确口令应 200」）
    const blockedA = await inject(app, {
      url: "/api/access",
      headers: { "x-admin-password": PANEL_PASSWORD },
      remoteAddress: IP_A
    });
    assert.equal(blockedA.statusCode, 403);
    assert.deepEqual(blockedA.json(), { error: "forbidden", ip: IP_A });

    // 但 A 的健康检查与 /ext 出口不被连带切断
    assert.equal((await inject(app, { url: "/health", remoteAddress: IP_A })).statusCode, 200);
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_A })).statusCode, 200);
    const extA = await inject(app, {
      url: "/ext/api/settings",
      headers: { authorization: `Bearer ${extEgress.signAddrToken({ a: "box@fixture-mail.test", b: "temp", p: "p" })}` },
      remoteAddress: IP_A
    });
    assert.equal(extA.statusCode, 200, "面板自动封禁不得升级为 /ext 的共享拒绝策略");

    // B 不受影响
    const b = await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_B });
    assert.equal(b.statusCode, 200);
    const bWrong = await inject(app, { url: "/api/access", headers: { "x-admin-password": "wrong-password" }, remoteAddress: IP_B });
    assert.equal(bWrong.statusCode, 401);
    const bOk = await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_B });
    assert.equal(bOk.statusCode, 200, "B 的一次错口令 + 正确口令应清零失败计数");

    // 封禁记录带 scope=panel
    const state = ipGuard.accessState();
    const banA = state.banned.find((entry) => entry.ip === IP_A);
    assert.ok(banA, "A 应被自动封禁");
    assert.equal(banA.scope, "panel");
    assert.equal(state.fails[IP_A] ?? 0, 10);
    assert.equal(state.fails[IP_B], undefined);
  });

  test("手动黑名单 / 手动封禁仍是全站生效（含 /ext）", async () => {
    const asB = (payload) =>
      inject(app, {
        method: "POST",
        url: "/api/access",
        headers: { "content-type": "application/json", "x-admin-password": PANEL_PASSWORD },
        payload,
        remoteAddress: IP_B
      });

    assert.equal((await asB({ action: "blacklist-add", ip: IP_C })).statusCode, 200);
    const cExt = await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_C });
    assert.equal(cExt.statusCode, 403, "手动黑名单必须仍然全站生效");
    assert.deepEqual(cExt.json(), { error: "forbidden", ip: IP_C });
    assert.equal(
      (await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_C })).statusCode,
      403
    );

    assert.equal((await asB({ action: "ban", ip: IP_D })).statusCode, 200);
    assert.equal(
      (await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_D })).statusCode,
      403,
      "手动 ban（scope=global）仍是全站封禁"
    );

    assert.equal((await asB({ action: "blacklist-del", ip: IP_C })).statusCode, 200);
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_C })).statusCode, 200);
    assert.equal((await asB({ action: "unban", ip: IP_D })).statusCode, 200);
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_D })).statusCode, 200);
  });

  test("手动全局封禁把已存在的 panel 自动封禁升级为 global（保留 at，采用手动 reason）", async () => {
    for (let i = 0; i < 10; i += 1) {
      await inject(app, { url: "/api/access", headers: { "x-admin-password": "wrong-password" }, remoteAddress: IP_A });
    }
    const before = ipGuard.accessState().banned.find((entry) => entry.ip === IP_A);
    assert.ok(before, "A 应已自动封禁");
    assert.equal(before.scope, "panel");
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_A })).statusCode, 200);

    const manual = await inject(app, {
      method: "POST",
      url: "/api/access",
      headers: { "content-type": "application/json", "x-admin-password": PANEL_PASSWORD },
      payload: { action: "ban", ip: IP_A },
      remoteAddress: IP_B
    });
    assert.equal(manual.statusCode, 200);

    const after = ipGuard.accessState().banned.find((entry) => entry.ip === IP_A);
    assert.equal(after.scope, "global", "手动 ban 必须升级已存在的 panel 封禁，不能静默无效");
    assert.equal(after.reason, "手动封禁", "升级时采用手动操作的原因");
    assert.equal(after.at, before.at, "升级不应改写封禁时间");
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_A })).statusCode, 403);
    assert.equal(
      (await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_A })).statusCode,
      403
    );
  });

  test("全局封禁不会被后续自动封禁降级为 panel", async () => {
    const manual = await inject(app, {
      method: "POST",
      url: "/api/access",
      headers: { "content-type": "application/json", "x-admin-password": PANEL_PASSWORD },
      payload: { action: "ban", ip: IP_D },
      remoteAddress: IP_B
    });
    assert.equal(manual.statusCode, 200);

    // 真实 HTTP 会被 403 提前挡住，这里直接打失败计数器模拟“并发/边界下又触发一次自动封禁”
    for (let i = 0; i < ipGuard.FAIL_LIMIT; i += 1) ipGuard.recordFail(IP_D);

    const entry = ipGuard.accessState().banned.find((item) => item.ip === IP_D);
    assert.equal(entry.scope, "global", "绝不能 downgrade global → panel");
    assert.equal(entry.reason, "手动封禁");
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_D })).statusCode, 403);
  });

  test("历史无 scope 封禁：仅旧自动封禁文案识别为 panel，手动/未知原因保持 global", async () => {
    const legacyAutoReason = "登录失败 10 次自动封禁";
    const LEGACY_AUTO = "198.51.100.61";
    const LEGACY_MANUAL = "198.51.100.62";
    const LEGACY_UNKNOWN = "198.51.100.63";
    dbModule.setSetting(
      "ip.banned",
      JSON.stringify([
        { ip: LEGACY_AUTO, at: 1700000000000, reason: legacyAutoReason },
        { ip: LEGACY_MANUAL, at: 1700000000001, reason: "手动封禁" },
        { ip: LEGACY_UNKNOWN, at: 1700000000002, reason: "old unknown reason" }
      ])
    );

    // 纯函数口径
    assert.equal(ipGuard.effectiveBanScope({ ip: "x", at: 0, reason: legacyAutoReason }), "panel");
    assert.equal(ipGuard.effectiveBanScope({ ip: "x", at: 0, reason: "手动封禁" }), "global");
    assert.equal(ipGuard.effectiveBanScope({ ip: "x", at: 0, reason: "old unknown reason" }), "global");
    assert.equal(ipGuard.effectiveBanScope({ ip: "x", at: 0, reason: legacyAutoReason, scope: "global" }), "global");
    assert.equal(ipGuard.effectiveBanScope({ ip: "x", at: 0, reason: "看似相似但不是原文案", scope: undefined }), "global");

    // 路由层口径
    assert.equal((await inject(app, { url: "/api/access", remoteAddress: LEGACY_AUTO })).statusCode, 403);
    assert.equal(
      (await inject(app, { url: "/ext/open_api/settings", remoteAddress: LEGACY_AUTO })).statusCode,
      200,
      "历史自动封禁不得升级为 /ext 永久封锁"
    );
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: LEGACY_MANUAL })).statusCode, 403);
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: LEGACY_UNKNOWN })).statusCode, 403);
  });

  test("白名单豁免：错 12 次也不会被封，且不被任何封禁挡", async () => {
    const asB = (payload) =>
      inject(app, {
        method: "POST",
        url: "/api/access",
        headers: { "content-type": "application/json", "x-admin-password": PANEL_PASSWORD },
        payload,
        remoteAddress: IP_B
      });
    assert.equal((await asB({ action: "whitelist-add", ip: IP_E })).statusCode, 200);

    for (let i = 0; i < 12; i += 1) {
      const res = await inject(app, { url: "/api/access", headers: { "x-admin-password": "wrong-password" }, remoteAddress: IP_E });
      assert.equal(res.statusCode, 401);
    }
    assert.equal(
      (await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_E })).statusCode,
      200
    );
    assert.equal((await inject(app, { url: "/ext/open_api/settings", remoteAddress: IP_E })).statusCode, 200);
  });

  test("SSE：?token= 通道保留（首帧可读），缺 token 401", async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;

    const denied = await fetch(`${base}/api/events`);
    assert.equal(denied.status, 401);
    await denied.text();

    const controller = new AbortController();
    try {
      const res = await fetch(`${base}/api/events?token=${encodeURIComponent(PANEL_PASSWORD)}`, { signal: controller.signal });
      assert.equal(res.status, 200);
      assert.match(String(res.headers.get("content-type")), /text\/event-stream/);
      const reader = res.body.getReader();
      const first = await reader.read();
      assert.equal(Buffer.from(first.value).toString("utf8"), ": connected\n\n");
    } finally {
      controller.abort();
    }
  });

  test("附件直链：?token= 通道保留，返回真实字节；缺 token 401", async () => {
    dbModule.upsertMailbox({ id: "mb-auth-claw", email: CLAW_EMAIL, prefix: "panel-box", status: "active" });
    const saved = dbModule.saveMail({
      providerMailId: "101",
      mailboxEmail: CLAW_EMAIL,
      subject: "with attachment",
      text: "body",
      rawJson: "{}",
      hasAttachments: true,
      attachments: [{ providerPartId: "2", filename: "report.txt", contentType: "text/plain", size: ATTACHMENT_BYTES.length }]
    });

    stubClawTransport(CLAW_EMAIL, {
      listMessages: async () => [{ id: "101" }],
      readMessage: async () => ({ id: "101", from: [], to: [CLAW_EMAIL], subject: "s", date: "d" }),
      getAttachmentStream: async () => ({
        stream: streamOf(ATTACHMENT_BYTES),
        contentType: "text/plain",
        filename: "report.txt",
        size: ATTACHMENT_BYTES.length
      }),
      sendMessage: async () => ({ status: "sent" })
    });

    const denied = await inject(app, { url: `/api/mails/${saved.id}/attachments/2` });
    assert.equal(denied.statusCode, 401);

    const ok = await inject(app, { url: `/api/mails/${saved.id}/attachments/2?token=${encodeURIComponent(PANEL_PASSWORD)}` });
    assert.equal(ok.statusCode, 200);
    assert.match(String(ok.headers["content-type"]), /^text\/plain/);
    assert.equal(ok.rawPayload.toString("utf8"), ATTACHMENT_BYTES.toString("utf8"));
    assert.equal(ok.rawPayload.length, ATTACHMENT_BYTES.length);
  });

  test("失败计数按 IP 隔离，成功登录清零", async () => {
    for (let i = 0; i < 3; i += 1) {
      await inject(app, { url: "/api/access", headers: { "x-admin-password": "wrong-password" }, remoteAddress: IP_A });
    }
    assert.equal(ipGuard.accessState().fails[IP_A], 3);
    await inject(app, { url: "/api/access", headers: { "x-admin-password": PANEL_PASSWORD }, remoteAddress: IP_A });
    assert.equal(ipGuard.accessState().fails[IP_A], undefined);
    assert.deepEqual(ipGuard.accessState().banned, []);
  });
});
