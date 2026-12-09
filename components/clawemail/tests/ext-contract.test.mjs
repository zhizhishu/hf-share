// /ext 14 条业务路由 + /api/ext/config 2 条面板路由的契约金样本。
// 覆盖：canonical 字段/类型、address_id 稳定性、扩展 type、公开四字段 settings、
// 可选 x-custom-auth 的 new_address、site/admin/bearer 三门矩阵、附件真实字节。
// 上游全部打桩（fetch fixture + claw SDK transport），不出网。
import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";
import { installFetchFixture, jsonResponse } from "./helpers/fixture-fetch.mjs";
import { resetDb } from "./helpers/db.mjs";
import { buildApp, dbModule, extEgress, tempProviders } from "./helpers/app.mjs";
import { resetMailClients, streamOf, stubClawTransport } from "./helpers/claw-fixture.mjs";

const CF_DOMAIN = "fixture-mail.test";
const CF_ENDPOINT = "http://cf-fixture.invalid";
const CF_ADMIN_PASSWORD = "cf-admin-fixture-password";
const CLAW_EMAIL = "panel-box@claw-fixture.test";
const SITE_PASSWORD = "site-fixture-password";
const PANEL_PASSWORD = "panel-fixture-password";
const CLAW_BYTES = Buffer.from("claw-attachment-fixture-bytes\n", "utf8");
const CLAW_HEADER_RAW = "From: carol@fixture-sender.test\nSubject: Claw Fixture One";

// canonical cf parsed 上游 fixture（字段名按 dreamhunter2333/cloudflare_temp_email）
const CF_MAILS = [
  {
    id: 7,
    message_id: "<fixture-7@fixture-sender.test>",
    sender: "alice@fixture-sender.test",
    source: "alice@fixture-sender.test",
    subject: "Fixture One",
    text: "hello one",
    html: "<p>hello one</p>",
    address: `box@${CF_DOMAIN}`,
    created_at: "2024-01-02T03:04:05Z",
    attachments: [{ filename: "a.txt", mimeType: "text/plain", size: 5 }]
  },
  {
    id: 8,
    message_id: null,
    sender: "bob@fixture-sender.test",
    source: "bob@fixture-sender.test",
    subject: "Fixture Two",
    text: "",
    html: null,
    address: `box@${CF_DOMAIN}`,
    created_at: "2024-01-03T04:05:06Z",
    attachments: []
  }
];

const CLAW_SUMMARIES = [
  {
    id: "101",
    from: "carol@fixture-sender.test",
    subject: "Claw Fixture One",
    date: "2024-02-03T04:05:06Z",
    size: CLAW_BYTES.length,
    read: false
  }
];

const CLAW_MAILS = {
  "101": {
    id: "101",
    from: ["carol@fixture-sender.test"],
    to: [CLAW_EMAIL],
    cc: [],
    bcc: [],
    subject: "Claw Fixture One",
    date: "2024-02-03T04:05:06Z",
    headerRaw: CLAW_HEADER_RAW,
    text: { id: "1", contentType: "text/plain", content: "claw text one" },
    html: { id: "2", contentType: "text/html", content: "<p>claw html one</p>" },
    attachments: [{ id: "2", filename: "report.txt", contentType: "text/plain", contentLength: CLAW_BYTES.length }]
  }
};

let providerSeq = 0;

function cfUpstreamRoutes(state) {
  return [
    {
      method: "POST",
      match: `${CF_ENDPOINT}/admin/new_address`,
      respond: ({ headers, body }) => {
        if (headers["x-admin-auth"] !== CF_ADMIN_PASSWORD) return jsonResponse({ error: "bad admin auth" }, 401);
        const payload = JSON.parse(String(body ?? "{}"));
        state.mints.push(payload);
        const local = String(payload.name ?? "");
        return jsonResponse({ jwt: `fixture-jwt-${local}`, address: `${local}@${CF_DOMAIN}`, address_id: 900100 + local.length });
      }
    },
    {
      method: "GET",
      match: (url) => url.match(/^http:\/\/cf-fixture\.invalid\/api\/parsed_mails\?limit=(\d+)$/),
      respond: ({ headers, match }) => {
        if (!/^Bearer fixture-jwt-/.test(headers.authorization ?? "")) return jsonResponse({ error: "bad address jwt" }, 401);
        state.parsedLimits.push(Number(match[1]));
        return jsonResponse({ results: CF_MAILS, count: CF_MAILS.length });
      }
    },
    {
      method: "POST",
      match: `${CF_ENDPOINT}/admin/send_mail`,
      respond: ({ headers, body }) => {
        if (headers["x-admin-auth"] !== CF_ADMIN_PASSWORD) return jsonResponse({ error: "bad admin auth" }, 401);
        state.sent.push(JSON.parse(String(body ?? "{}")));
        return jsonResponse({ status: "ok" });
      }
    },
    {
      method: "GET",
      match: (url) => url.match(/^http:\/\/cf-fixture\.invalid\/admin\/address\?limit=(\d+)&offset=(\d+)$/),
      respond: ({ headers, match }) => {
        if (headers["x-admin-auth"] !== CF_ADMIN_PASSWORD) return jsonResponse({ error: "bad admin auth" }, 401);
        if (match[2] !== "0") return jsonResponse({ results: [], count: 1 });
        return jsonResponse({
          results: [{ name: "box", address: `box@${CF_DOMAIN}`, created_at: "2024-01-01T00:00:00Z" }],
          count: 1
        });
      }
    }
  ];
}

async function setupWorld({ sitePassword = SITE_PASSWORD } = {}) {
  resetDb();
  resetMailClients();

  const mailbox = dbModule.upsertMailbox({ id: "mb-claw-fixture", email: CLAW_EMAIL, prefix: "panel-box", status: "active" });
  assert.equal(mailbox.email, CLAW_EMAIL);

  const provider = tempProviders.addProvider({
    name: `cf-fixture-${++providerSeq}`,
    type: "cf",
    endpoint: CF_ENDPOINT,
    domain: CF_DOMAIN,
    password: CF_ADMIN_PASSWORD
  });

  extEgress.setExtSitePassword(sitePassword);
  const adminToken = extEgress.getExtAdminToken();

  const state = { mints: [], sent: [], clawSent: [], parsedLimits: [] };
  const upstream = installFetchFixture(cfUpstreamRoutes(state));

  stubClawTransport(CLAW_EMAIL, {
    listMessages: async () => CLAW_SUMMARIES,
    readMessage: async ({ id }) => {
      const mail = CLAW_MAILS[id];
      if (!mail) throw new Error(`fixture has no claw mail ${id}`);
      return mail;
    },
    getAttachmentStream: async (id, part) => {
      if (id !== "101" || part !== "2") throw new Error(`fixture has no attachment ${id}/${part}`);
      return { stream: streamOf(CLAW_BYTES), contentType: "text/plain", filename: "report.txt", size: CLAW_BYTES.length };
    },
    sendMessage: async (message) => {
      state.clawSent.push(message);
      return { status: "sent" };
    }
  });

  const app = await buildApp({
    logger: false,
    serveStatic: false,
    hydrate: false,
    startListeners: false,
    adminPassword: PANEL_PASSWORD
  });
  await app.ready();

  const tempPayload = { a: `box@${CF_DOMAIN}`, b: "temp", p: provider.id, l: "box" };
  const clawPayload = { a: CLAW_EMAIL, b: "claw" };

  return {
    app,
    provider,
    adminToken,
    upstream,
    state,
    tempPayload,
    clawPayload,
    tempJwt: extEgress.signAddrToken(tempPayload),
    clawJwt: extEgress.signAddrToken(clawPayload),
    close: async () => {
      upstream.restore();
      await app.close();
      resetMailClients();
    }
  };
}

const siteHeaders = () => ({ "x-custom-auth": SITE_PASSWORD });
const adminHeaders = (world) => ({ "x-custom-auth": SITE_PASSWORD, "x-admin-auth": world.adminToken });
const bearerHeaders = (jwt) => ({ "x-custom-auth": SITE_PASSWORD, authorization: `Bearer ${jwt}` });
const jsonHeaders = (extra = {}) => ({ "content-type": "application/json", ...extra });

let world;
beforeEach(async () => {
  world = await setupWorld();
});
afterEach(async () => {
  await world?.close();
  world = null;
});

describe("/ext 14 条业务路由：canonical 金样本", () => {
  test("GET /ext/open_api/settings → 公开四字段发现端点（无任何门）", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/open_api/settings" });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["content-type"]), /^application\/json/);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["domains", "enableSendMail", "needAuth", "prefix"]);
    assert.deepEqual(body.domains, ["claw-fixture.test", CF_DOMAIN]);
    assert.equal(body.prefix, "");
    assert.equal(typeof body.needAuth, "boolean");
    assert.equal(body.needAuth, true);
    assert.equal(body.enableSendMail, true);
  });

  test("GET /ext/api/mails → canonical raw 列表 {results,count}", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/mails", headers: bearerHeaders(world.tempJwt) });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["count", "results"]);
    assert.equal(body.count, 2);
    assert.deepEqual(body.results, [
      {
        id: 7,
        message_id: "<fixture-7@fixture-sender.test>",
        source: "alice@fixture-sender.test",
        address: `box@${CF_DOMAIN}`,
        raw: "<p>hello one</p>",
        created_at: "2024-01-02T03:04:05Z"
      },
      {
        id: 8,
        message_id: null,
        source: "bob@fixture-sender.test",
        address: `box@${CF_DOMAIN}`,
        raw: "",
        created_at: "2024-01-03T04:05:06Z"
      }
    ]);
    assert.deepEqual(Object.keys(body.results[0]).sort(), ["address", "created_at", "id", "message_id", "raw", "source"]);
  });

  test("GET /ext/api/parsed_mails → canonical parsed 列表（含 attachments 元数据）", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/parsed_mails", headers: bearerHeaders(world.tempJwt) });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["count", "results"]);
    assert.equal(body.count, 2);
    assert.deepEqual(body.results[0], {
      id: 7,
      message_id: "<fixture-7@fixture-sender.test>",
      source: "alice@fixture-sender.test",
      address: `box@${CF_DOMAIN}`,
      sender: "alice@fixture-sender.test",
      subject: "Fixture One",
      text: "hello one",
      html: "<p>hello one</p>",
      created_at: "2024-01-02T03:04:05Z",
      attachments: [{ filename: "a.txt", mimeType: "text/plain", size: 5 }]
    });
    assert.deepEqual(Object.keys(body.results[0]).sort(), [
      "address",
      "attachments",
      "created_at",
      "html",
      "id",
      "message_id",
      "sender",
      "source",
      "subject",
      "text"
    ]);
    assert.deepEqual(body.results[1].attachments, []);
    assert.equal(body.results[1].html, null);
    assert.equal(body.results[1].text, "");
  });

  test("GET /ext/api/mail/:mail_id → raw 单封 + 附件元数据（temp）", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/mail/7", headers: bearerHeaders(world.tempJwt) });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    // 现状：单封路由的 id 是路径参数（字符串），列表里是上游数值 id —— 冻结该行为
    assert.deepEqual(body, {
      id: "7",
      message_id: "<fixture-7@fixture-sender.test>",
      source: "alice@fixture-sender.test",
      address: `box@${CF_DOMAIN}`,
      raw: "<p>hello one</p>",
      created_at: "2024-01-02T03:04:05Z",
      attachments: [{ filename: "a.txt", mimeType: "text/plain", size: 5 }]
    });
  });

  test("GET /ext/api/parsed_mail/:mail_id → parsed 单封（temp）", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/parsed_mail/7", headers: bearerHeaders(world.tempJwt) });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      id: "7",
      message_id: "<fixture-7@fixture-sender.test>",
      source: "alice@fixture-sender.test",
      address: `box@${CF_DOMAIN}`,
      sender: "alice@fixture-sender.test",
      subject: "Fixture One",
      text: "hello one",
      html: "<p>hello one</p>",
      created_at: "2024-01-02T03:04:05Z",
      attachments: [{ filename: "a.txt", mimeType: "text/plain", size: 5 }]
    });
  });

  test("GET /ext/api/mail/:mail_id（claw）→ raw 由 headerRaw+正文拼装，attachments 带 part id", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/mail/101", headers: bearerHeaders(world.clawJwt) });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      id: "101",
      message_id: null,
      source: "carol@fixture-sender.test",
      address: CLAW_EMAIL,
      raw: `${CLAW_HEADER_RAW}\n\nclaw text one`,
      created_at: "2024-02-03T04:05:06Z",
      attachments: [{ id: "2", filename: "report.txt", mimeType: "text/plain", size: CLAW_BYTES.length }]
    });
  });

  test("GET /ext/api/mail/:mail_id/attachment/:part_id（claw）→ 真实字节 + 下载头", async () => {
    const res = await world.app.inject({
      method: "GET",
      url: "/ext/api/mail/101/attachment/2",
      headers: bearerHeaders(world.clawJwt)
    });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["content-type"]), /^text\/plain/);
    assert.equal(res.headers["content-disposition"], 'attachment; filename="report.txt"');
    assert.ok(Buffer.isBuffer(res.rawPayload));
    assert.equal(res.rawPayload.length, CLAW_BYTES.length);
    assert.equal(res.rawPayload.toString("utf8"), CLAW_BYTES.toString("utf8"));
  });

  test("POST /ext/api/send_mail（temp）→ {status:'ok'}，上游收到 canonical 字段", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/api/send_mail",
      headers: jsonHeaders(bearerHeaders(world.tempJwt)),
      payload: { to_mail: "dest@example.test", subject: "Hello", content: "Body", is_html: true }
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: "ok" });
    assert.equal(world.state.sent.length, 1);
    assert.deepEqual(world.state.sent[0], {
      from_mail: `box@${CF_DOMAIN}`,
      to_mail: "dest@example.test",
      subject: "Hello",
      content: "Body",
      is_html: true
    });
  });

  test("POST /ext/api/send_mail（claw）→ {status:'ok'}，走 claw 传输层", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/api/send_mail",
      headers: jsonHeaders(bearerHeaders(world.clawJwt)),
      payload: { to: "dest@example.test", subject: "Claw hello", content: "Claw body" }
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: "ok" });
    assert.equal(world.state.clawSent.length, 1);
    assert.deepEqual(world.state.clawSent[0].to, ["dest@example.test"]);
    assert.equal(world.state.clawSent[0].subject, "Claw hello");
  });

  test("GET /ext/api/settings → {address, send_balance:0}", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/api/settings", headers: bearerHeaders(world.tempJwt) });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { address: `box@${CF_DOMAIN}`, send_balance: 0 });
    assert.equal(typeof res.json().send_balance, "number");
  });

  test("GET /ext/admin/show_password → {address,jwt,address_id}，jwt 可被 verifyAddrToken 解出", async () => {
    const address = `box@${CF_DOMAIN}`;
    const res = await world.app.inject({
      method: "GET",
      url: `/ext/admin/show_password?address=${encodeURIComponent(address)}`,
      headers: adminHeaders(world)
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["address", "address_id", "jwt"]);
    assert.equal(body.address, address);
    assert.equal(body.address_id, extEgress.hashAddressId(address));
    assert.deepEqual(extEgress.verifyAddrToken(body.jwt), { a: address, b: "temp", p: world.provider.id, l: "box" });
  });

  test("GET /ext/admin/mails → ?parsed=true 走 parsed，缺省走 raw（address 必填）", async () => {
    const address = `box@${CF_DOMAIN}`;
    const raw = await world.app.inject({
      method: "GET",
      url: `/ext/admin/mails?address=${encodeURIComponent(address)}`,
      headers: adminHeaders(world)
    });
    assert.equal(raw.statusCode, 200);
    assert.deepEqual(Object.keys(raw.json().results[0]).sort(), ["address", "created_at", "id", "message_id", "raw", "source"]);

    const parsed = await world.app.inject({
      method: "GET",
      url: `/ext/admin/mails?address=${encodeURIComponent(address)}&parsed=true`,
      headers: adminHeaders(world)
    });
    assert.equal(parsed.statusCode, 200);
    assert.deepEqual(parsed.json().results.map((m) => m.id), [7, 8]);
    assert.deepEqual(Object.keys(parsed.json().results[0]).sort(), [
      "address",
      "attachments",
      "created_at",
      "html",
      "id",
      "message_id",
      "sender",
      "source",
      "subject",
      "text"
    ]);

    const missing = await world.app.inject({ method: "GET", url: "/ext/admin/mails", headers: adminHeaders(world) });
    assert.equal(missing.statusCode, 400);
    assert.deepEqual(missing.json(), { error: "address query required" });
  });

  test("POST /ext/admin/send_mail → {status:'ok'}，from 必须受管地址", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/admin/send_mail",
      headers: jsonHeaders(adminHeaders(world)),
      payload: { from_mail: `box@${CF_DOMAIN}`, to_mail: "dest@example.test", subject: "Admin hello", content: "Admin body" }
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: "ok" });
    assert.equal(world.state.sent.at(-1).from_mail, `box@${CF_DOMAIN}`);

    const foreign = await world.app.inject({
      method: "POST",
      url: "/ext/admin/send_mail",
      headers: jsonHeaders(adminHeaders(world)),
      payload: { from_mail: "not-managed@unknown-domain.test", to_mail: "dest@example.test" }
    });
    assert.equal(foreign.statusCode, 400);
    assert.match(foreign.json().error, /未知发件域名/);
  });

  test("GET /ext/admin/address → results 带扩展 type（claw / temp:<providerId>）", async () => {
    const res = await world.app.inject({ method: "GET", url: "/ext/admin/address", headers: adminHeaders(world) });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["count", "results"]);
    assert.equal(body.count, 2);
    assert.deepEqual(body.results[0], {
      name: "panel-box",
      address: CLAW_EMAIL,
      created_at: body.results[0].created_at,
      type: "claw"
    });
    assert.equal(typeof body.results[0].created_at, "string");
    assert.deepEqual(body.results[1], {
      name: "box",
      address: `box@${CF_DOMAIN}`,
      created_at: "2024-01-01T00:00:00Z",
      type: `temp:${world.provider.id}`
    });
  });

  test("POST /ext/api/new_address → {jwt,address,password,address_id}（仅 siteGate）", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/api/new_address",
      headers: jsonHeaders(siteHeaders()),
      payload: { name: "newbox", domain: CF_DOMAIN }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["address", "address_id", "jwt", "password"]);
    assert.equal(body.password, null);
    assert.equal(body.address, `newbox@${CF_DOMAIN}`);
    assert.equal(body.address_id, extEgress.hashAddressId(body.address));
    assert.deepEqual(extEgress.verifyAddrToken(body.jwt), {
      a: body.address,
      b: "temp",
      p: world.provider.id,
      l: "newbox"
    });
    assert.deepEqual(world.state.mints[0], { name: "newbox", domain: CF_DOMAIN, enablePrefix: false });
  });

  test("POST /ext/admin/new_address → 与 api 版同形，但需 siteGate + x-admin-auth", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/admin/new_address",
      headers: jsonHeaders(adminHeaders(world)),
      payload: { name: "adminbox", domain: CF_DOMAIN }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), ["address", "address_id", "jwt", "password"]);
    assert.equal(body.password, null);
    assert.equal(body.address, `adminbox@${CF_DOMAIN}`);
    assert.equal(body.address_id, extEgress.hashAddressId(body.address));
  });

  test("POST /ext/api/new_address → 未知域名 400", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/ext/api/new_address",
      headers: jsonHeaders(siteHeaders()),
      payload: { name: "nope", domain: "unknown-domain.test" }
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /unknown domain/);
  });
});

describe("/api/ext/config（面板 2 条，受 ADMIN_PASSWORD 门）", () => {
  test("GET /api/ext/config → 出口管理视图", async () => {
    const res = await world.app.inject({
      method: "GET",
      url: "/api/ext/config",
      headers: { "x-admin-password": PANEL_PASSWORD }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(Object.keys(body).sort(), [
      "adminToken",
      "domains",
      "pathPrefix",
      "sendLimit",
      "sitePassword",
      "webhookUrl"
    ]);
    assert.equal(body.pathPrefix, "/ext");
    assert.equal(body.adminToken, world.adminToken);
    assert.equal(body.sitePassword, SITE_PASSWORD);
    assert.equal(body.sendLimit, 200);
    assert.equal(body.webhookUrl, "");
    assert.deepEqual(body.domains, ["claw-fixture.test", CF_DOMAIN]);
  });

  test("POST /api/ext/config → 更新 sendLimit 并回显；缺面板口令 401", async () => {
    const res = await world.app.inject({
      method: "POST",
      url: "/api/ext/config",
      headers: jsonHeaders({ "x-admin-password": PANEL_PASSWORD }),
      payload: { sendLimit: 5 }
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().sendLimit, 5);

    const denied = await world.app.inject({
      method: "POST",
      url: "/api/ext/config",
      headers: jsonHeaders({}),
      payload: { sendLimit: 9 }
    });
    assert.equal(denied.statusCode, 401);
    assert.deepEqual(denied.json(), { error: "unauthorized" });
  });
});

describe("/ext 三门矩阵：siteGate / adminGate / 每址 Bearer 互不替代", () => {
  const MATRIX = [
    { name: "open_api/settings", method: "GET", url: "/ext/open_api/settings", gate: "public" },
    { name: "api/new_address", method: "POST", url: "/ext/api/new_address", gate: "site", payload: { name: "anonbox", domain: CF_DOMAIN } },
    { name: "admin/new_address", method: "POST", url: "/ext/admin/new_address", gate: "admin", payload: { name: "adminbox2", domain: CF_DOMAIN } },
    { name: "api/mails", method: "GET", url: "/ext/api/mails", gate: "bearer" },
    { name: "api/parsed_mails", method: "GET", url: "/ext/api/parsed_mails", gate: "bearer" },
    { name: "api/mail/:id", method: "GET", url: "/ext/api/mail/7", gate: "bearer" },
    { name: "api/parsed_mail/:id", method: "GET", url: "/ext/api/parsed_mail/7", gate: "bearer" },
    { name: "api/mail/:id/attachment/:part", method: "GET", url: "/ext/api/mail/101/attachment/2", gate: "bearer", jwt: "claw" },
    { name: "api/send_mail", method: "POST", url: "/ext/api/send_mail", gate: "bearer", payload: { to_mail: "dest@example.test", subject: "x", content: "y" } },
    { name: "api/settings", method: "GET", url: "/ext/api/settings", gate: "bearer" },
    { name: "admin/show_password", method: "GET", url: `/ext/admin/show_password?address=${encodeURIComponent(`box@${CF_DOMAIN}`)}`, gate: "admin" },
    { name: "admin/mails", method: "GET", url: `/ext/admin/mails?address=${encodeURIComponent(`box@${CF_DOMAIN}`)}`, gate: "admin" },
    { name: "admin/send_mail", method: "POST", url: "/ext/admin/send_mail", gate: "admin", payload: { from_mail: `box@${CF_DOMAIN}`, to_mail: "dest@example.test" } },
    { name: "admin/address", method: "GET", url: "/ext/admin/address", gate: "admin" }
  ];

  for (const route of MATRIX) {
    test(`${route.method} ${route.name}（${route.gate}）`, async () => {
      const jwt = route.jwt === "claw" ? world.clawJwt : world.tempJwt;
      const send = (headers) =>
        world.app.inject({
          method: route.method,
          url: route.url,
          headers: route.method === "POST" ? jsonHeaders(headers) : headers,
          payload: route.payload
        });

      const noAuth = await send({});
      if (route.gate === "public") {
        assert.equal(noAuth.statusCode, 200, "公开发现端点必须无门");
      } else {
        assert.equal(noAuth.statusCode, 401, "无任何门必须 401");
        assert.ok(noAuth.json().error, "401 必须带 error 信封");
      }

      // 面板 ADMIN_PASSWORD 不能替代出口的任何门
      const panelOnly = await send({ "x-admin-password": PANEL_PASSWORD });
      if (route.gate === "public") {
        assert.equal(panelOnly.statusCode, 200);
      } else {
        assert.equal(panelOnly.statusCode, 401, "面板口令不得打开 /ext");
      }

      // 站点口令错 → 401（公开端点除外）
      const wrongSite = await send({ "x-custom-auth": "wrong-site-password" });
      if (route.gate === "public") {
        assert.equal(wrongSite.statusCode, 200);
      } else {
        assert.equal(wrongSite.statusCode, 401);
        assert.equal(wrongSite.json().error, "site password required (x-custom-auth)");
      }

      // 只给正确的站点口令
      const siteOnly = await send(siteHeaders());
      if (route.gate === "public" || route.gate === "site") {
        assert.equal(siteOnly.statusCode, 200);
      } else if (route.gate === "admin") {
        assert.equal(siteOnly.statusCode, 401);
        assert.equal(siteOnly.json().error, "admin auth required (x-admin-auth)");
      } else {
        assert.equal(siteOnly.statusCode, 401);
        assert.equal(siteOnly.json().error, "invalid address jwt (Authorization: Bearer)");
      }

      // 正交：admin 令牌不能当 bearer；bearer 不能当 admin
      const bearerAsAdmin = await send(bearerHeaders(jwt));
      const adminAsBearer = await send(adminHeaders(world));
      if (route.gate === "admin") {
        assert.equal(bearerAsAdmin.statusCode, 401, "Bearer 不能替代 x-admin-auth");
        assert.equal(adminAsBearer.statusCode, 200, "siteGate + x-admin-auth 应放行");
      } else if (route.gate === "bearer") {
        assert.equal(adminAsBearer.statusCode, 401, "x-admin-auth 不能替代每址 Bearer");
        assert.equal(bearerAsAdmin.statusCode, 200, "siteGate + Bearer 应放行");
      } else if (route.gate === "site") {
        assert.equal(bearerAsAdmin.statusCode, 200, "siteGate 是唯一门，Bearer 头不影响");
        assert.equal(adminAsBearer.statusCode, 200, "siteGate 是唯一门，admin 头不影响");
      } else {
        assert.equal(bearerAsAdmin.statusCode, 200);
        assert.equal(adminAsBearer.statusCode, 200);
      }

      // 错误 bearer → 401，且不泄露任何口令
      if (route.gate === "bearer") {
        const badJwt = await send({ "x-custom-auth": SITE_PASSWORD, authorization: "Bearer not-a-jwt" });
        assert.equal(badJwt.statusCode, 401);
        assert.equal(badJwt.json().error, "invalid address jwt (Authorization: Bearer)");
      }
    });
  }

  test("附件与读信不能跨址：别的地址的 Bearer 拿不到 claw 附件", async () => {
    const res = await world.app.inject({
      method: "GET",
      url: "/ext/api/mail/101/attachment/2",
      headers: bearerHeaders(world.tempJwt)
    });
    // temp payload 不会被当成 claw 附件下载：要么 502（临时源不支持），绝不返回字节
    assert.notEqual(res.statusCode, 200);
    assert.ok(!res.rawPayload.includes(CLAW_BYTES));
  });
});

describe("x-custom-auth 的「可选」语义（站点口令未配置时）", () => {
  test("needAuth=false，new_address 匿名可用，admin/bearer 仍各自必需", async () => {
    extEgress.setExtSitePassword("");

    const publicSettings = await world.app.inject({ method: "GET", url: "/ext/open_api/settings" });
    assert.equal(publicSettings.statusCode, 200);
    assert.equal(publicSettings.json().needAuth, false);

    const anonymousCreate = await world.app.inject({
      method: "POST",
      url: "/ext/api/new_address",
      headers: jsonHeaders({}),
      payload: { name: "anonbox", domain: CF_DOMAIN }
    });
    assert.equal(anonymousCreate.statusCode, 200, "站点口令未配置时 new_address 匿名可用（冻结现有行为）");
    assert.equal(anonymousCreate.json().address, `anonbox@${CF_DOMAIN}`);

    const bearerNoSite = await world.app.inject({
      method: "GET",
      url: "/ext/api/settings",
      headers: { authorization: `Bearer ${world.tempJwt}` }
    });
    assert.equal(bearerNoSite.statusCode, 200);
    assert.deepEqual(bearerNoSite.json(), { address: `box@${CF_DOMAIN}`, send_balance: 0 });

    const adminNoToken = await world.app.inject({ method: "GET", url: "/ext/admin/address" });
    assert.equal(adminNoToken.statusCode, 401);
    const adminWithToken = await world.app.inject({
      method: "GET",
      url: "/ext/admin/address",
      headers: { "x-admin-auth": world.adminToken }
    });
    assert.equal(adminWithToken.statusCode, 200);
  });
});
