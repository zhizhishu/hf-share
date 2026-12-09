import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * 子路径基址规范化：
 * - ""            → "/"        （独立部署，直接吃 :3100 根路径）
 * - "/clawemail"  → "/clawemail/"
 * - "clawemail/"  → "/clawemail/"
 * - "/"           → "/"
 * 只影响构建产物里的资源前缀；服务端不感知前缀。
 */
export function normalizeBase(raw: string | undefined): string {
  const value = (raw ?? "").trim();
  if (!value || value === "/") return "/";
  const withLead = value.startsWith("/") ? value : `/${value}`;
  return `${withLead.replace(/\/+$/, "")}/`;
}

// 体积预算哨兵：把 dist/web 的 gzip 大小写进构建 stdout，方便与基线对比
// （不依赖外部脚本；只在 Vite 插件里用 node:zlib 内存压缩，不落盘额外文件）。
function gzipBudgetReport(): Plugin {
  let outDir = "";
  return {
    name: "clawemail:gzip-budget-report",
    apply: "build",
    enforce: "post",
    configResolved(resolved) {
      // build.outDir 是相对 root 的配置值，必须自行解析成绝对路径（否则会静默跳过报告）。
      outDir = resolved.build.outDir.startsWith("/")
        ? resolved.build.outDir
        : `${resolved.root}/${resolved.build.outDir}`.replace(/[\\/]+/g, "/");
    },
    async closeBundle() {
      try {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const zlib = await import("node:zlib");
        if (!outDir || !fs.existsSync(outDir)) {
          console.warn(`[gzip] outDir not found: ${outDir || "(unresolved)"}`);
          return;
        }
        const walk = (dir: string): string[] =>
          fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
            const full = path.join(dir, entry.name);
            return entry.isDirectory() ? walk(full) : [full];
          });
        let js = 0;
        let jsGz = 0;
        let css = 0;
        let cssGz = 0;
        for (const file of walk(outDir)) {
          const buf = fs.readFileSync(file);
          const gz = zlib.gzipSync(buf, { level: 9 }).length;
          if (file.endsWith(".js")) { js += buf.length; jsGz += gz; }
          if (file.endsWith(".css")) { css += buf.length; cssGz += gz; }
        }
        console.log(`[gzip] JS raw=${js} gzip=${jsGz} | CSS raw=${css} gzip=${cssGz} | JS+CSS gzip=${jsGz + cssGz}`);
      } catch (error) {
        console.warn("[gzip] report skipped:", error instanceof Error ? error.message : String(error));
      }
    }
  };
}

export default defineConfig({
  root: "src/web",
  // Static-asset base. "/" for standalone; when mounted behind FusionSearch, set
  // VITE_API_BASE (e.g. "/clawemail") at build time so index.html references
  // /clawemail/assets/... instead of /assets/....
  base: normalizeBase(process.env.VITE_API_BASE),
  plugins: [
    react(),
    // Tailwind 4 只提供编译能力（主题变量 + utilities）；全局 preflight 必须由各
    // CSS 入口显式决定，禁止在这里隐式注入 —— 现有 styles.css/壳样式不能被重置。
    tailwindcss(),
    gzipBudgetReport()
  ],
  build: {
    outDir: "../../dist/web",
    emptyOutDir: true
  },
  server: {
    port: 5173,
    // 合体部署里 MAIL 实际监听 3100；独立开发用 3000。可用 MAIL_PORT 覆盖。
    proxy: {
      "/api": `http://localhost:${process.env.MAIL_PORT || 3000}`,
      "/health": `http://localhost:${process.env.MAIL_PORT || 3000}`
    }
  }
});
