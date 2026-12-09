// 生产入口（esbuild bundle 入口，见 package.json 的 build 脚本）：
// 组装完整应用（路由 + 全局钩子 + 静态资源 + Supabase 灌回 + 子邮箱监听器）并监听端口。
// 测试请直接 import ./app.ts 的 buildApp/createApp，不要 import 本文件（会启动监听器/listen）。
import { buildApp } from "./app";
import { config } from "./config";

const app = await buildApp({ hydrate: true, startListeners: true });

await app.listen({ host: "0.0.0.0", port: config.PORT });
