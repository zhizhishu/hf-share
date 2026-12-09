// IP 访问控制：登录失败 N 次自动封禁该 IP、手动黑名单、白名单(永不封/永不挡)。
// 状态存 app_settings（随 Supabase 持久化，重启不丢）。
//
// 封禁作用域（重要）：
//   - 手动黑名单 ip.blacklist / 手动封禁(scope=global)  → 全站封禁（含 /ext、静态页）——保持旧语义
//   - 面板口令连续输错触发的自动封禁(scope=panel)      → **只封 /api/***，不连带切断 /ext 外部出口
//   - 历史数据里没有 scope 字段的封禁条目：reason 严格命中旧自动封禁文案 → panel（见 effectiveBanScope），
//     其它（手动封禁/未知）→ global（不因为升级放宽已生效的封禁）
import { getSetting, setSetting } from "./db";

export const FAIL_LIMIT = 10;

export type BanScope = "global" | "panel";

export type BanEntry = { ip: string; at: number; reason: string; scope?: BanScope };

function readList(key: string): string[] {
  try { const v = getSetting(key); return v ? (JSON.parse(v) as string[]) : []; } catch { return []; }
}
function writeList(key: string, list: string[]): void {
  setSetting(key, JSON.stringify(Array.from(new Set(list.filter(Boolean)))));
}
function readBanned(): BanEntry[] {
  try { const v = getSetting("ip.banned"); return v ? (JSON.parse(v) as BanEntry[]) : []; } catch { return []; }
}
function writeBanned(list: BanEntry[]): void { setSetting("ip.banned", JSON.stringify(list)); }
function readFails(): Record<string, number> {
  try { const v = getSetting("ip.fails"); return v ? (JSON.parse(v) as Record<string, number>) : {}; } catch { return {}; }
}
function writeFails(m: Record<string, number>): void { setSetting("ip.fails", JSON.stringify(m)); }

// 取真实客户端 IP：用 Fastify 按 trustProxy(只信 1 跳反代)解析后的 req.ip，
// 不再手撸 x-forwarded-for 最左段——最左段最靠近客户端、最易伪造，会被用来绕过封禁/栽赃。
// req.ip 在 trustProxy:1 下只采信"最近一跳可信反代"添加的那一段，伪造头无效。
export function getClientIp(req: any): string {
  return req.ip || "unknown";
}

export function isWhitelisted(ip: string): boolean { return readList("ip.whitelist").includes(ip); }

// 历史（无 scope 字段）自动封禁的唯一识别依据：recordFail 当时生成的固定文案。
// 只做窄规则匹配；手动封禁文案是「手动封禁」，其它历史原因一律按 global 处理（不猜）。
const LEGACY_AUTO_BAN_REASON = /^登录失败 \d+ 次自动封禁$/;

// 封禁条目的生效作用域：
//   - 显式 scope 优先
//   - 无 scope 的历史条目：reason 严格命中旧自动封禁文案 → panel（避免升级后把历史自动封禁变成 /ext 永久封锁）
//   - 其它无 scope（手动/未知）→ global（保持旧全站语义）
export function effectiveBanScope(entry: BanEntry): BanScope {
  if (entry.scope === "global" || entry.scope === "panel") return entry.scope;
  return typeof entry.reason === "string" && LEGACY_AUTO_BAN_REASON.test(entry.reason) ? "panel" : "global";
}

// 全站封禁：只认手动黑名单 + 手动/全局封禁。自动封禁(panel)不在此列。
export function isGloballyBlocked(ip: string): boolean {
  if (isWhitelisted(ip)) return false;
  if (readList("ip.blacklist").includes(ip)) return true;
  return readBanned().some((b) => b.ip === ip && effectiveBanScope(b) === "global");
}

// 面板封禁：手动黑名单/全局封禁 + 面板自动封禁。只应在 /api/* 路径上使用。
export function isPanelBlocked(ip: string): boolean {
  if (isWhitelisted(ip)) return false;
  if (readList("ip.blacklist").includes(ip)) return true;
  return readBanned().some((b) => b.ip === ip);
}

// 兼容旧调用：旧的 isBlocked 等价于「至少面板被封」（最严的那个并集）。
export function isBlocked(ip: string): boolean { return isPanelBlocked(ip); }

export function recordFail(ip: string): number {
  if (isWhitelisted(ip)) return 0;
  const m = readFails();
  m[ip] = (m[ip] || 0) + 1;
  writeFails(m);
  // 面板登录失败触发的自动封禁只封 /api/*（scope=panel），不升级为 /ext 的共享拒绝策略
  if (m[ip] >= FAIL_LIMIT) banIp(ip, `登录失败 ${m[ip]} 次自动封禁`, "panel");
  return m[ip];
}
export function clearFails(ip: string): void {
  const m = readFails();
  if (m[ip] !== undefined) { delete m[ip]; writeFails(m); }
}
export function banIp(ip: string, reason: string, scope: BanScope = "global"): void {
  const list = readBanned();
  const idx = list.findIndex((b) => b.ip === ip);
  if (idx === -1) {
    list.push({ ip, at: Date.now(), reason, scope });
    writeBanned(list);
    return;
  }
  // 已存在：只允许升级 panel → global，绝不 downgrade global → panel。
  // 升级时保留原 at（封禁发生时间），采用本次手动操作的 reason（例如「手动封禁」）。
  const current = list[idx];
  if (scope === "global" && effectiveBanScope(current) !== "global") {
    list[idx] = { ip, at: current.at, reason, scope: "global" };
    writeBanned(list);
  }
}
export function unbanIp(ip: string): void {
  writeBanned(readBanned().filter((b) => b.ip !== ip));
  clearFails(ip);
}
export function addWhitelist(ip: string): void { writeList("ip.whitelist", [...readList("ip.whitelist"), ip]); unbanIp(ip); }
export function delWhitelist(ip: string): void { writeList("ip.whitelist", readList("ip.whitelist").filter((x) => x !== ip)); }
export function addBlacklist(ip: string): void { writeList("ip.blacklist", [...readList("ip.blacklist"), ip]); }
export function delBlacklist(ip: string): void { writeList("ip.blacklist", readList("ip.blacklist").filter((x) => x !== ip)); }

export function accessState() {
  return {
    failLimit: FAIL_LIMIT,
    whitelist: readList("ip.whitelist"),
    blacklist: readList("ip.blacklist"),
    banned: readBanned(),
    fails: readFails()
  };
}
