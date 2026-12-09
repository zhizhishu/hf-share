// 子进程探针：在「真实 config 导入路径」上验证 ADMIN_PASSWORD 环境变量为空/缺失时的行为。
// 父进程（tests/auth.test.mjs）用 node --import tsx 启动本文件，参数 mode=empty|missing。
// 本文件必须在 import config.ts 之前定型环境，所以全部用动态 import。
const mode = process.argv[2] === "missing" ? "missing" : "empty";
if (mode === "missing") delete process.env.ADMIN_PASSWORD;
else process.env.ADMIN_PASSWORD = "";

await import("./env.mjs"); // 关闭 dotenv 文件读取 + 临时 SQLite + 清 Supabase/AI

const { buildApp } = await import("../../src/server/app.ts");
const { config, DEFAULT_ADMIN_PASSWORD, isAdminPasswordUnsafe } = await import("../../src/server/config.ts");

const app = await buildApp({ logger: false, serveStatic: false, hydrate: false, startListeners: false });
try {
  const api = await app.inject({ method: "GET", url: "/api/access" });
  const health = await app.inject({ method: "GET", url: "/health" });
  const ext = await app.inject({ method: "GET", url: "/ext/open_api/settings" });
  const apiBody = api.json();
  console.log(
    "PROBE " +
      JSON.stringify({
        mode,
        adminPasswordEmpty: config.ADMIN_PASSWORD === "",
        adminPasswordIsBuiltInDefault: config.ADMIN_PASSWORD === DEFAULT_ADMIN_PASSWORD,
        unsafe: isAdminPasswordUnsafe(config.ADMIN_PASSWORD),
        apiStatus: api.statusCode,
        apiCode: apiBody.code ?? null,
        healthStatus: health.statusCode,
        extStatus: ext.statusCode,
        extFields: Object.keys(ext.json()).sort()
      })
  );
} finally {
  await app.close();
}
