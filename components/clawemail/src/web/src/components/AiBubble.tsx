// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the anchored paper/frosted assistant panel reworks the anatomy of
//     src/components/AiReplyPopover.tsx:120-280 (frosted content plane, tone chips, quick-reply grid,
//     inline prompt field, "open settings" footer link, accent send glyph) onto ClawEmail's own
//     --mail-* tokens: modal-shadow / liquid-bg / liquid-border / liquid-shadow / glass / paper /
//     wash / accent / accent-soft / keycap-bg. No hardcoded warm-white or bright-blue value survives.
//   - the settings sub-form keeps the switch-row rhythm of src/components/SettingsRows.tsx:20-60
//     (title + description + control, all inside the same card)
//   - changes: ClawEmail's bubble is a full agent console, so ALL of its behaviour is preserved
//     unchanged: /api/ai/config + /api/ai/models + /api/ai/chat (dry-run plan) + /api/ai/exec
//     {planToken, planDigest, plan}, multi-conversation history in localStorage, tool traces,
//     undo stack, unknown-outcome handling and quick prompts. New: the plan ticket shows its real
//     expiry and a lapsed ticket can no longer be submitted (no token reuse, no client-guessed
//     plan), and the panel opens on the shared "claw:open-ai" window event.
//   - changes (review round 1): confirmation now requires a non-empty planToken AND planDigest and
//     posts `{planToken, planDigest}` only — the client plan is never sent, because the server
//     executes solely its own saved plan (server/routes/ai.ts:120-140). That round built this one
//     request locally on apiUrl()/getAdminPassword()/ApiError; round 2 below replaced it again.
//     Every hardcoded white label became a soft token fill (accent-soft + accent-text, and
//     color-mix red soft + red text for destructive/error surfaces).
//   - changes (E3 review round 2): the approval card goes through ../api's aiExec() again — no bare
//     fetch — and still submits the ticket only: the display plan is never sent (the first argument
//     is undefined, so JSON.stringify drops `plan` entirely; the server executes only its own
//     ticket plan). Plan tickets are now indexed per conversation in memory (switching chats keeps
//     A's ticket in A, deleting A drops it, a refresh loses it) and never touch localStorage. Tool
//     glyphs are lucide line icons instead of emoji, and message/pre/chip surfaces wrap with
//     `overflow-wrap: anywhere` + flex-wrap so a 390px panel never scrolls sideways.
//   - changes (E3 rework): tool args/results are treated as unknown input (object/array checks +
//     string coercion before any join/length), so a non-array `to` can no longer throw. The
//     "outcome unknown" banner and the undo stack carry their conversation id, so switching chats
//     never draws or executes A's hint/undo in B even for the frame before the switch effect runs.
//     Tickets stay in memory only; exec still posts {planToken, planDigest} and nothing else.
// ClawEmail ✦ assistant bubble.
import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import {
  Check,
  CheckCheck,
  Eraser,
  FolderPlus,
  Inbox,
  LoaderCircle,
  MailOpen,
  Mailbox,
  Plus,
  RefreshCw,
  Reply,
  Search,
  Send,
  SendHorizontal,
  Settings2,
  ShieldAlert,
  Sparkles,
  Trash2,
  TriangleAlert,
  Undo2,
  Wrench,
  X,
  type LucideIcon
} from "lucide-react";
import { cn } from "../lib/cn";
import { usePrefs } from "../i18n";
import {
  aiChat,
  aiExec,
  AI_CONFIG_CHANGED_EVENT,
  ApiError,
  markMails,
  fetchAiConfig,
  fetchAiModels,
  notifyAiConfigChanged,
  saveAiConfig,
  clearAiConfig,
  deleteMailbox,
  deleteCfAlias,
  type AiConfigStatus,
  type ToolTraceItem,
  type ToolPlanItem,
  type ToolUndo
} from "../api";

type DisplayMsg = { role: "user" | "assistant"; content: string; trace?: ToolTraceItem[] };

/**
 * Window events shared with the shell. "claw:open-ai" is the one this bubble listens to; the
 * settings jump uses the shell's existing CustomEvent convention (same mechanism as
 * AI_CONFIG_CHANGED_EVENT in api.ts:660-664) so App/SettingsModal can open the AI tab without
 * this component importing the shell or the settings store.
 */
const OPEN_AI_EVENT = "claw:open-ai";
const OPEN_SETTINGS_EVENT = "claw:open-settings";

// 每个工具：lucide 线性图标 + 是否危险(有副作用)；未知动作给中性工具图标，绝不用 emoji。
const TOOL_META: Record<string, { Icon: LucideIcon; danger: boolean }> = {
  list_mailboxes: { Icon: Mailbox, danger: false },
  list_inbox: { Icon: Inbox, danger: false },
  read_mail: { Icon: MailOpen, danger: false },
  search_mail: { Icon: Search, danger: false },
  send_mail: { Icon: Send, danger: true },
  reply_mail: { Icon: Reply, danger: true },
  mark_read: { Icon: CheckCheck, danger: false },
  create_mailbox: { Icon: FolderPlus, danger: true },
  create_edu_alias: { Icon: FolderPlus, danger: true }
};

/** 未知动作的中性图标。 */
const UNKNOWN_TOOL: { Icon: LucideIcon; danger: boolean } = { Icon: Wrench, danger: false };

function toolMeta(name: string): { Icon: LucideIcon; danger: boolean } {
  return TOOL_META[name] ?? UNKNOWN_TOOL;
}

const WRITE_TOOLS = new Set(["send_mail", "reply_mail", "create_mailbox", "create_edu_alias"]);
// 服务端 /api/ai/chat 目前限 40 条 messages；客户端先裁到 30 条，避免长对话直接 400。
const HISTORY_LIMIT = 30;

/** 模型的 args 是外部数据：先判对象/数组，缺字段给空字符串，绝不在 .join/.length 上抛。 */
function argsOf(t: ToolTraceItem | ToolPlanItem): Record<string, unknown> {
  const raw: unknown = t.args;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function listText(value: unknown): string {
  return Array.isArray(value) ? value.map(text).filter(Boolean).join(", ") : text(value);
}

function listLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function describeTool(t: ToolTraceItem | ToolPlanItem, zh: boolean): string {
  const a = argsOf(t);
  const mb = text(a.mailbox) || text(a.from);
  switch (t.name) {
    case "list_mailboxes": return zh ? "列出全部邮箱" : "List mailboxes";
    case "list_inbox": return zh ? `列收件箱 · ${mb}` : `Inbox · ${mb}`;
    case "read_mail": return zh ? `读信 #${text(a.id)} · ${mb}` : `Read #${text(a.id)} · ${mb}`;
    case "search_mail": return zh ? `搜「${text(a.query)}」· ${mb}` : `Search "${text(a.query)}" · ${mb}`;
    case "send_mail": return zh ? `发信 → ${listText(a.to)}` : `Send → ${listText(a.to)}`;
    case "reply_mail": return zh ? `回复 #${text(a.id)} · ${mb}` : `Reply #${text(a.id)} · ${mb}`;
    case "mark_read": return zh ? `标已读 · ${listLength(a.ids)} 封` : `Mark read · ${listLength(a.ids)}`;
    case "create_mailbox":
    case "create_edu_alias": return zh ? `新建邮箱 ${text(a.prefix) || text(a.local)}` : `New mailbox ${text(a.prefix) || text(a.local)}`;
    default: return t.name;
  }
}

function resultSummary(t: ToolTraceItem, zh: boolean): string {
  if (!t.ok) {
    const raw: unknown = t.result;
    const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const err = r.error ?? r.message;
    return err !== undefined && err !== null && String(err) ? String(err) : zh ? "失败" : "failed";
  }
  const raw: unknown = t.result;
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (Array.isArray(r.items)) return zh ? `${r.items.length} 条` : `${r.items.length} items`;
  if (Array.isArray(r.mailboxes)) return zh ? `${r.mailboxes.length} 个邮箱` : `${r.mailboxes.length} mailboxes`;
  if (r.status === "sent") return zh ? "已发送" : "sent";
  if (r.status === "replied") return zh ? "已回复" : "replied";
  if (r.status === "created") return text(r.address) || (zh ? "已创建" : "created");
  return zh ? "完成" : "done";
}

/**
 * POST /api/ai/exec through the one shared client (no bare fetch in this component).
 * 授权仍然只靠服务端票据：第一个参数（展示用 plan）传 undefined，JSON.stringify 直接把该键省掉，
 * 线上请求体只有 {planToken, planDigest}；服务端只执行自己保存的规范化计划，客户端不提交任何动作。
 * aiExec 的首参目前是必填的 ToolPlanItem[]（api.ts 归 E2），所以这里显式断言这一次：不是伪造计划，
 * 而是让序列化结果真的没有 plan 字段。等 api.ts 把首参放宽为可选后即可去掉这个断言。
 */
async function execPlanTicket(planToken: string, planDigest: string) {
  return aiExec(undefined as unknown as ToolPlanItem[], planToken, planDigest);
}

/** Small chrome button of the panel header. */
function HeaderButton({
  label,
  onClick,
  disabled,
  active,
  children
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex h-6 w-6 items-center justify-center rounded-md transition-colors disabled:opacity-35",
        active
          ? "bg-[var(--mail-wash-strong)] text-[var(--mail-ink)]"
          : "text-[var(--mail-ink-2)] hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
      )}
    >
      {children}
    </button>
  );
}

export function AiBubble(): JSX.Element {
  const { lang } = usePrefs();
  const T = (zh: string, en: string) => (lang === "zh" ? zh : en);

  const [open, setOpen] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [config, setConfig] = useState<AiConfigStatus | null>(null);
  // 多对话（Notion 式：可新建、可切换、可删除），落 localStorage
  type Conv = { id: string; at: number; messages: DisplayMsg[] };
  const CONV_KEY = "clawemail:ai:convs";
  const loadConvs = (): { active: string; list: Conv[] } => {
    try {
      const raw = localStorage.getItem(CONV_KEY);
      if (raw) {
        const p = JSON.parse(raw) as { active?: string; list?: Conv[] };
        if (Array.isArray(p.list) && p.list.length > 0) return { active: p.active || p.list[0].id, list: p.list };
      }
    } catch { /* ignore */ }
    const id = String(Date.now());
    return { active: id, list: [{ id, at: Date.now(), messages: [] }] };
  };
  const convInit = loadConvs();
  const initialConv = convInit.list.find((c) => c.id === convInit.active) ?? convInit.list[0];
  const [convs, setConvs] = useState<Conv[]>(convInit.list);
  const [activeConv, setActiveConv] = useState<string>(convInit.active);
  // 初始 messages 必须就是当前会话的内容，否则首帧保存 effect 会用 [] 覆盖已存历史。
  const [messages, setMessages] = useState<DisplayMsg[]>(initialConv.messages);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  type PendingPlan = {
    plan: ToolPlanItem[];
    planToken?: string;
    planDigest?: string;
    planExpiresAt?: number;
    history: { role: "user" | "assistant"; content: string }[];
  };
  /**
   * 一次性票据只活在内存，并按 conversationId 索引：
   * 切会话只换索引（A 的票仍在 A），删除会话才清该会话的票，刷新页面即失效。
   * 绝不写进 localStorage 的会话历史。
   */
  const [pendingPlans, setPendingPlans] = useState<Record<string, PendingPlan>>({});
  const pendingPlan = pendingPlans[activeConv] ?? null;
  // 双击/连点只能提交一次：状态更新是异步的，用同步 ref 先锁住这张票。
  const confirmLockRef = useRef(false);
  // 异步回包只能写发起会话：切走后结果一律丢弃，不往别的会话里贴。
  const activeConvRef = useRef(activeConv);
  activeConvRef.current = activeConv;
  // 提交后结果未知（网络断/超时）：不自动重试、不谎报成功，只提示先核对。
  // 带会话归属：切走的同一帧里也不会把 A 的提示/撤销画到 B 上，更不会在 B 里执行。
  const [unknownWrite, setUnknownWrite] = useState<{ conv: string; reason: string; writes: string[] } | null>(null);
  const [undoState, setUndoState] = useState<{ conv: string; items: NonNullable<ToolUndo>[] }>({ conv: "", items: [] });
  const undoStack = undoState.conv === activeConv ? undoState.items : [];
  const pushUndo = (conv: string, undos: NonNullable<ToolUndo>[]) => {
    if (undos.length === 0) return;
    setUndoState((state) => ({ conv, items: [...(state.conv === conv ? state.items : []), ...undos] }));
  };

  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [savedFlash, setSavedFlash] = useState("");
  const [modelList, setModelList] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // 每次打开都重新读一次配置：设置页可能刚改过，不能靠“会话内只读一次”的缓存。
    if (open) void loadConfig();
    if (open) setTimeout(() => inputRef.current?.focus(), 120);
  }, [open]);

  // The shell opens the bubble with this window event (CommandPalette's AI entry, shortcuts).
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener(OPEN_AI_EVENT, show);
    return () => window.removeEventListener(OPEN_AI_EVENT, show);
  }, []);

  // 设置页保存/清除 AI 配置 → 气泡即时同步（不刷新页面也能用）。
  useEffect(() => {
    const refresh = () => {
      fetchAiConfig()
        .then((c) => {
          setConfig(c);
          setBaseUrl(c.baseUrl);
          setModel(c.model);
          if (c.configured) setError("");
        })
        .catch(() => { /* 保留旧状态，下一次打开再试 */ });
    };
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(AI_CONFIG_CHANGED_EVENT, refresh);
  }, []);

  useEffect(() => {
    listRef.current?.scrollTo({ top: 1e9, behavior: "smooth" });
  }, [messages, busy]);

  // 票据倒计时：只用于“显示真实过期时间 + 过期后禁用提交”，不伪造/不续期。
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!pendingPlan?.planExpiresAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [pendingPlan]);

  async function loadConfig() {
    try {
      const c = await fetchAiConfig();
      setConfig(c);
      setBaseUrl(c.baseUrl);
      setModel(c.model);
      // 配置好了就清掉旧的“未配置”提示，不把过期错误一直挂在面板上。
      if (c.configured) setError("");
      else setError(T("助手未配置：去「设置 → 助手」填 Base URL / 模型 / API Key", "Assistant not configured — set it in Settings → Assistant"));
    } catch {
      /* ignore */
    }
  }

  async function handleSaveConfig() {
    setError("");
    try {
      const c = await saveAiConfig({ baseUrl: baseUrl.trim(), model: model.trim(), apiKey: apiKey || undefined });
      setConfig(c);
      setApiKey("");
      setSavedFlash(T("已保存", "Saved"));
      setTimeout(() => setSavedFlash(""), 2000);
      if (c.configured) setShowSettings(false);
      notifyAiConfigChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleFetchModels() {
    if (!baseUrl.trim()) { setError(T("先填 Base URL", "Fill Base URL first")); return; }
    setModelsBusy(true);
    setError("");
    try {
      const list = await fetchAiModels(baseUrl.trim(), apiKey || undefined);
      setModelList(list);
      if (!model.trim() && list.length > 0) setModel(list[0]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelsBusy(false);
    }
  }

  async function handleClearConfig() {
    if (!confirm(T("清除 AI 配置？气泡会回到未配置状态。", "Clear AI config? The bubble returns to unconfigured."))) return;
    setError("");
    try {
      const c = await clearAiConfig();
      setConfig(c);
      setBaseUrl(c.baseUrl || "");
      setModel(c.model || "");
      setApiKey("");
      setModelList([]);
      notifyAiConfigChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function trimHistory(list: { role: "user" | "assistant"; content: string }[]) {
    return list.length > HISTORY_LIMIT ? list.slice(-HISTORY_LIMIT) : list;
  }

  async function sendPrompt(text: string) {
    const clean = text.trim();
    if (!clean || busy || !config?.configured) return;
    // 这次请求属于哪个会话：回包只写回它，切走后的迟到结果一律丢弃。
    const originConv = activeConvRef.current;
    setError("");
    setInput("");
    setUnknownWrite(null);
    const next: DisplayMsg[] = [...messages, { role: "user", content: clean }];
    setMessages(next);
    setBusy(true);
    try {
      // 先预演：危险动作返回计划等确认
      const hist = trimHistory(next.map((m) => ({ role: m.role, content: m.content })));
      const res = await aiChat(hist, true);
      if (res.plan && res.plan.length > 0) {
        // 票据只存在发起会话的索引里：切走后再回来能看到，别的会话看不到也确认不了。
        if (activeConvRef.current === originConv) {
          setPendingPlans((map) => ({
            ...map,
            [originConv]: {
              plan: res.plan ?? [],
              planToken: res.planToken,
              planDigest: res.planDigest,
              planExpiresAt: res.planExpiresAt,
              history: hist
            }
          }));
        }
        if (res.reply && activeConvRef.current === originConv) {
          setMessages([...next, { role: "assistant", content: res.reply, trace: res.toolTrace ?? [] }]);
        }
      } else {
        finalizeReply(next, res, originConv);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleSend() {
    await sendPrompt(input);
  }

  function finalizeReply(
    base: DisplayMsg[],
    res: { reply: string; toolTrace?: ToolTraceItem[] },
    originConv: string = activeConvRef.current
  ) {
    if (activeConvRef.current !== originConv) return;
    setMessages([...base, { role: "assistant", content: res.reply || T("（没有返回内容）", "(no content)"), trace: res.toolTrace ?? [] }]);
    const undos = (res.toolTrace ?? []).map((t) => t.undo).filter(Boolean) as NonNullable<ToolUndo>[];
    pushUndo(originConv, undos);
  }

  async function handleConfirm() {
    // 同步锁：双击/连点只会提交一次（状态更新赶不上两次点击）。
    if (confirmLockRef.current || !pendingPlan || busy) return;
    // 别的会话不能确认这张卡：票据属于当前会话才允许。
    const originConv = activeConvRef.current;
    if (pendingPlans[originConv] !== pendingPlan) return;
    // 票据过期就不可能被服务端接受：本地先拒绝，绝不复用旧票据、也不自行编造计划。
    if (pendingPlan.planExpiresAt && Date.now() >= pendingPlan.planExpiresAt) {
      setError(T("票据已过期：请重新提问，让服务端重新签发计划。", "Ticket expired — ask again so the server issues a fresh plan."));
      return;
    }
    // 票据一次性：无论成功/失败/未知都不留着重试（重放只会被服务端拒绝）。
    const { plan, planToken, planDigest } = pendingPlan;
    // 两个票据字段缺一不可：没有 planDigest 服务端无法校验摘要，客户端也绝不自行编造/补全。
    if (!planToken || !planDigest) {
      setError(T(
        "服务端没有返回完整的执行票据（planToken / planDigest），这次操作无法确认，请重新提问。",
        "The server returned an incomplete ticket (planToken / planDigest), so this cannot be confirmed. Please ask again."
      ));
      return;
    }
    const planNames = plan.map((p) => p.name);
    const writes = plan.filter((p) => WRITE_TOOLS.has(p.name)).map((p) => p.name);
    // 提交即锁：先摘掉该会话的票再 await，任何分支都不会再持有一张可重放的票据。
    confirmLockRef.current = true;
    setPendingPlans((map) => {
      const next = { ...map };
      delete next[originConv];
      return next;
    });
    setBusy(true);
    setError("");
    setUnknownWrite(null);
    // 异步结果只写发起会话：若用户已切走，就不往别的会话里贴。
    const appendToOrigin = (msg: DisplayMsg) => {
      if (activeConvRef.current !== originConv) return;
      setMessages((cur) => [...cur, msg]);
    };
    try {
      // 契约：只提交 {planToken, planDigest}。服务端只执行自己保存的规范化计划，客户端计划不参与执行。
      const res = await execPlanTicket(planToken, planDigest);
      const trace = res.toolTrace ?? [];
      const results = res.results ?? [];
      const unknown = results.filter((r) => r.status === "unknown");
      const failed = results.filter((r) => r.status === "failed");
      const failedWrites = failed.filter((r) => WRITE_TOOLS.has(r.name));
      if (res.status === "unknown" || unknown.length > 0) {
        // 写操作结果未知：不能显示“已执行”，也不重试。
        appendToOrigin({
          role: "assistant",
          content: T("执行结果未知——请不要当作已成功，也先别重复执行。", "Outcome unknown — do not treat as success and do not repeat it yet."),
          trace
        });
        setUnknownWrite({
          conv: originConv,
          reason: unknown.map((r) => `${r.name}: ${r.error || r.code || "unknown"}`).join("; ") || T("服务端返回 unknown", "server returned unknown"),
          writes: unknown.length > 0 ? unknown.map((r) => r.name) : (writes.length > 0 ? writes : planNames)
        });
        return;
      }
      const verdict = failed.length === 0
        ? T("已执行", "Done")
        : failedWrites.length > 0
          ? T("执行结束，但有写操作失败——不要当作已成功", "Finished, but some write actions failed — do not treat as success")
          : T("执行结束，部分步骤失败", "Finished with failed steps");
      appendToOrigin({ role: "assistant", content: verdict, trace });
      const undos = trace.map((t) => t.undo).filter(Boolean) as NonNullable<ToolUndo>[];
      pushUndo(originConv, undos);
      if (failed.length > 0) {
        setError(T(`${failed.length} 项失败：${failed.map((r) => `${r.name}${r.error ? "（" + r.error + "）" : ""}`).join("；")}`,
          `${failed.length} failed: ${failed.map((r) => `${r.name}${r.error ? " (" + r.error + ")" : ""}`).join("; ")}`));
      }
    } catch (e) {
      // 区分“被服务端拒绝（肯定没执行）”与“网络/5xx 中断（结果未知）”。
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        appendToOrigin({
          role: "assistant",
          content: T("未执行：服务端拒绝了这次确认（票据过期/已用过/参数不符）。请重新提问再确认。",
            "Not executed: the server rejected this confirmation (ticket expired/used/mismatched). Ask again and re-confirm."),
          trace: []
        });
        setError(`${e.message}${e.code ? ` [${e.code}]` : ""}`);
        return;
      }
      // 网络/超时/5xx：服务端可能已执行，也可能没执行。不重试、不谎报。
      setUnknownWrite({
        conv: originConv,
        reason: e instanceof Error ? e.message : String(e),
        writes: writes.length > 0 ? writes : planNames
      });
    } finally {
      confirmLockRef.current = false;
      setBusy(false);
    }
  }

  async function handleUndo() {
    const top = undoStack[undoStack.length - 1];
    // 撤销只能作用于当前会话里的动作；别的会话的记录不在这里渲染也不在这里执行。
    if (!top || busy || undoState.conv !== activeConv) return;
    setBusy(true);
    setError("");
    try {
      if (top.tool === "delete_mailbox_claw") await deleteMailbox(top.args.id);
      else if (top.tool === "delete_alias_temp") await deleteCfAlias(top.args.local, top.args.provider);
      else if (top.tool === "mark_read") {
        await markMails(top.args.mailbox, top.args.ids ?? [], top.args.read); // 直连，不绕 LLM
      }
      setUndoState((state) => ({ conv: state.conv, items: state.items.slice(0, -1) }));
      setMessages((m) => [...m, { role: "assistant", content: T(`已撤销：${top.label_zh}`, `Undone: ${top.label_en}`) }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const quickAsks = [
    T("最近一封验证码邮件是什么？把验证码原样提取出来。", "What is the latest verification-code email? Extract the code verbatim."),
    T("汇总最近未读邮件：按邮箱分组，列发件人 + 主题 + 时间。", "Summarize recent unread mail: group by mailbox with sender, subject and time."),
    T("我今天有哪些新邮件？", "What new mail arrived today?")
  ];
  const suggestions = [
    T("我有哪些邮箱？", "What mailboxes do I have?"),
    T("看看主邮箱收件箱最新的信", "Latest mail in the main inbox"),
    T("搜一下含「验证码」的邮件", "Search mail for 'code'")
  ];

  // 当前 messages 真正属于哪个会话。只有 loadedConvRef === activeConv 时才允许回写；
  // 否则“切换会话”的同一提交里保存 effect 先于加载 effect 跑，会把旧消息写进新会话。
  const loadedConvRef = useRef<string>(initialConv.id);

  useEffect(() => {
    if (loadedConvRef.current !== activeConv) return; // 会话还没加载，禁止保存
    setConvs((cur) => {
      const next = cur.map((c) => (c.id === activeConv ? { ...c, messages, at: Date.now() } : c));
      try { localStorage.setItem(CONV_KEY, JSON.stringify({ active: activeConv, list: next })); } catch { /* ignore */ }
      return next;
    });
  }, [messages, activeConv]);

  useEffect(() => {
    if (loadedConvRef.current === activeConv) return; // 已经加载过（或就是初始会话）
    const target = convs.find((x) => x.id === activeConv);
    // 先标记再设消息：下一次提交的保存 effect 才会被认为“属于该会话”。
    loadedConvRef.current = activeConv;
    setMessages(target?.messages ?? []);
    // 票据按会话索引：切回来还在，这里不清；只丢掉“结果未知”横幅与上一会话的撤销栈。
    setUnknownWrite(null);
    // 撤销栈是会话内的动作历史；切走就丢弃，避免在另一个会话里撤销上一会话的 mark_read/删邮箱。
    setUndoState({ conv: "", items: [] });
  }, [activeConv, convs]);

  function newConv() {
    if (busy) return; // 正在等 LLM/执行票据时不切会话，避免异步回包落到错的会话
    const id = String(Date.now());
    setConvs((cur) => [{ id, at: Date.now(), messages: [] }, ...cur]);
    setActiveConv(id);
    setError("");
  }

  function deleteConv() {
    if (busy) return; // 同上：忙碌时不切会话
    if (convs.length <= 1) return;
    const removed = activeConv;
    const rest = convs.filter((c) => c.id !== removed);
    setConvs(rest);
    // 删掉会话才清它自己的票；其他会话的票原样保留。
    setPendingPlans((map) => {
      if (!(removed in map)) return map;
      const next = { ...map };
      delete next[removed];
      return next;
    });
    setActiveConv(rest[0].id);
  }

  const configured = Boolean(config?.configured);
  const planExpiresAt = pendingPlan?.planExpiresAt;
  const planExpired = Boolean(planExpiresAt && now >= planExpiresAt);
  const planSecondsLeft = planExpiresAt ? Math.max(0, Math.ceil((planExpiresAt - now) / 1000)) : 0;

  function openSettings() {
    // Shared shell convention (same window-CustomEvent mechanism as AI_CONFIG_CHANGED_EVENT in
    // api.ts): App/SettingsModal opens the AI page on the shell side. The event is cancelable so a
    // listener can mark it consumed; if nothing consumed the jump yet, the bubble keeps its own AI
    // configuration form in view instead of leaving the click inert.
    const jump = new CustomEvent(OPEN_SETTINGS_EVENT, { detail: { tab: "ai" }, cancelable: true });
    window.dispatchEvent(jump);
    if (!jump.defaultPrevented) setShowSettings(true);
  }

  const fieldClass =
    "mt-1 h-8 w-full rounded-lg border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2 text-[12px] text-[var(--mail-ink)] outline-none transition-colors placeholder:text-[var(--mail-ink-3)] focus:border-[var(--mail-accent)]";
  const labelClass = "block text-[11px] font-medium text-[var(--mail-ink-2)]";

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={T("AI 助手", "AI assistant")}
          title={T("AI 助手", "AI assistant")}
          data-ignore-keyboard
          className="press-scale fixed bottom-[calc(16px+env(safe-area-inset-bottom,0px))] right-[calc(16px+env(safe-area-inset-right,0px))] z-[190] flex h-12 w-12 items-center justify-center rounded-full border border-[var(--mail-liquid-border)] bg-[var(--mail-liquid-bg)] text-[var(--mail-accent)] shadow-[var(--mail-liquid-shadow)] backdrop-blur-xl transition-colors hover:bg-[var(--mail-liquid-hover)]"
        >
          <Sparkles className="h-5 w-5" strokeWidth={1.8} />
        </button>
      )}

      {open && (
        <section
          role="dialog"
          aria-label={T("邮箱助手", "Mail assistant")}
          data-ignore-keyboard
          className="fixed bottom-[calc(16px+env(safe-area-inset-bottom,0px))] right-[calc(16px+env(safe-area-inset-right,0px))] z-[191] flex max-h-[min(620px,calc(100dvh-32px))] w-[min(384px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border border-[var(--mail-border-strong)] bg-[var(--mail-glass)] shadow-[var(--mail-modal-shadow)] backdrop-blur-2xl"
        >
          <header className="flex shrink-0 items-center gap-2 border-b border-[var(--mail-border)] px-2.5 py-2">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--mail-accent-soft)] text-[var(--mail-accent)]">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <div className="min-w-0">
              <div className="truncate text-[12.5px] font-semibold leading-tight text-[var(--mail-ink)]">
                {T("邮箱助手", "Mail assistant")}
              </div>
              <div className="truncate text-[10.5px] leading-tight text-[var(--mail-ink-3)]">
                {configured ? (config?.model || "AI") : T("未配置", "not set up")}
              </div>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <select
                value={activeConv}
                onChange={(e) => { if (!busy) setActiveConv(e.target.value); }}
                disabled={busy}
                title={busy ? T("等当前请求结束再切换", "Wait for the current request") : T("切换对话", "Switch chat")}
                aria-label={T("切换对话", "Switch chat")}
                className="mr-0.5 h-6 max-w-[76px] truncate rounded-md bg-[var(--mail-wash)] px-1 text-[10.5px] text-[var(--mail-ink-2)] outline-none disabled:opacity-40"
              >
                {convs.map((c, i) => (
                  <option value={c.id} key={c.id}>
                    {c.messages.length > 0 ? `${T("对话", "Chat")} ${convs.length - i}` : `${T("新对话", "New")} ${convs.length - i}`}
                  </option>
                ))}
              </select>
              <HeaderButton label={T("新对话", "New chat")} onClick={newConv} disabled={busy}>
                <Plus className="h-3.5 w-3.5" />
              </HeaderButton>
              <HeaderButton label={T("删除当前对话", "Delete chat")} onClick={deleteConv} disabled={busy || convs.length <= 1}>
                <Trash2 className="h-3.5 w-3.5" />
              </HeaderButton>
              <HeaderButton label={T("设置", "Settings")} onClick={() => setShowSettings((s) => !s)} active={showSettings}>
                <Settings2 className="h-3.5 w-3.5" />
              </HeaderButton>
              {messages.length > 0 && (
                <HeaderButton label={T("清空", "Clear")} onClick={() => setMessages([])}>
                  <Eraser className="h-3.5 w-3.5" />
                </HeaderButton>
              )}
              <HeaderButton label={T("收起", "Close")} onClick={() => setOpen(false)}>
                <X className="h-4 w-4" />
              </HeaderButton>
            </div>
          </header>

          {showSettings ? (
            <div className="mail-scroll min-h-0 flex-1 space-y-2.5 overflow-y-auto bg-[var(--mail-paper)] px-3 py-3">
              <p className="text-[11.5px] leading-relaxed text-[var(--mail-ink-2)]">
                {T(
                  "填入任意 OpenAI 兼容端点（你自己的模型源），气泡就能用自然语言操作邮箱。",
                  "Point at any OpenAI-compatible endpoint to drive your mailboxes in natural language."
                )}
              </p>
              <label className={labelClass}>
                <span>Base URL</span>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.example.com/v1"
                  spellCheck={false}
                  className={fieldClass}
                />
              </label>
              <div className={labelClass}>
                <span className="flex items-center justify-between gap-2">
                  <span>{T("模型", "Model")}</span>
                  <button
                    type="button"
                    onClick={() => void handleFetchModels()}
                    disabled={modelsBusy || !baseUrl.trim()}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--mail-wash)] px-1.5 py-0.5 text-[10.5px] text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] disabled:opacity-40"
                  >
                    {modelsBusy ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" aria-hidden="true" />}
                    {T("获取模型", "fetch")}
                  </button>
                </span>
                <input
                  list="ai-bubble-models"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder={T("模型名", "model name")}
                  spellCheck={false}
                  className={fieldClass}
                />
                <datalist id="ai-bubble-models">{modelList.map((m) => <option key={m} value={m} />)}</datalist>
              </div>
              <label className={labelClass}>
                <span>
                  API Key {config?.hasKey ? T("（已存，留空不改）", "(saved, blank = keep)") : ""}
                </span>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="sk-…"
                  spellCheck={false}
                  autoComplete="new-password"
                  className={fieldClass}
                />
              </label>
              {config?.source && config.source !== "none" && (
                <p className="text-[11px] text-[var(--mail-ink-3)]">
                  {T("配置来源", "Config source")}: <code className="font-mono">{config.source}</code>
                </p>
              )}
              <button
                type="button"
                onClick={openSettings}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--mail-accent-text)] hover:underline"
              >
                <Settings2 className="h-3 w-3" />
                {T("在设置中打开 AI 助手", "Open AI settings")}
              </button>
              {error && (
                <div
                  role="alert"
                  className="rounded-lg px-2.5 py-1.5 text-[11.5px] leading-snug text-[var(--mail-red)]"
                  style={{ background: "color-mix(in srgb, var(--mail-red) 12%, transparent)" }}
                >
                  {error}
                </div>
              )}
              <div className="flex items-center justify-end gap-1.5 pt-0.5">
                {savedFlash && <span className="mr-auto text-[11px] text-[var(--mail-green)]">{savedFlash}</span>}
                <button
                  type="button"
                  onClick={() => void handleClearConfig()}
                  disabled={!config?.hasKey && !config?.baseUrl}
                  className="h-7 rounded-lg bg-[var(--mail-wash)] px-2.5 text-[11.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] disabled:opacity-40"
                >
                  {T("清除", "Clear")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveConfig()}
                  disabled={!baseUrl.trim()}
                  className="press-scale h-7 rounded-lg border border-[var(--mail-accent-soft)] bg-[var(--mail-accent-soft)] px-3 text-[11.5px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-40"
                >
                  {T("保存", "Save")}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div ref={listRef} className="mail-scroll min-h-0 flex-1 space-y-2 overflow-y-auto bg-[var(--mail-paper)] px-3 py-3">
                {messages.length === 0 && (
                  <div className="flex flex-col items-center px-2 py-6 text-center">
                    <span className="mb-2 flex h-9 w-9 items-center justify-center rounded-2xl bg-[var(--mail-accent-soft)] text-[var(--mail-accent)]">
                      <Sparkles className="h-4 w-4" />
                    </span>
                    {config && !config.configured ? (
                      <>
                        <p className="text-[12px] leading-relaxed text-[var(--mail-ink-2)]">
                          {T("还没配模型，气泡动不了。点下面填 API 地址 + 令牌：", "No model yet. Set the API URL + key first:")}
                        </p>
                        <button
                          type="button"
                          onClick={() => setShowSettings(true)}
                          className="press-scale mt-2.5 inline-flex items-center gap-1.5 rounded-xl border border-[var(--mail-accent-soft)] bg-[var(--mail-accent-soft)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)]"
                        >
                          <Settings2 className="h-3.5 w-3.5" />
                          {T("填写 API 地址 + 令牌", "Set API URL + key")}
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="text-[12px] leading-relaxed text-[var(--mail-ink-2)]">
                          {T("问我任何关于你邮箱的事，我会直接帮你读、搜、发。", "Ask anything about your mail — I can read, search and send for you.")}
                        </p>
                        <div className="mt-2.5 flex flex-wrap justify-center gap-1.5">
                          {suggestions.map((s) => (
                            <button
                              key={s}
                              type="button"
                              onClick={() => { setInput(s); inputRef.current?.focus(); }}
                              className="max-w-full break-words rounded-xl border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] px-2.5 py-1.5 text-left text-[11.5px] leading-snug text-[var(--mail-ink)] transition-colors hover:bg-[var(--mail-wash-strong)] [overflow-wrap:anywhere]"
                            >
                              {s}
                            </button>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {messages.map((m, i) => (
                  <div key={i} className={cn("flex min-w-0 flex-col gap-1.5", m.role === "user" ? "items-end" : "items-start")}>
                    <div
                      className={cn(
                        "mail-selectable min-w-0 max-w-[92%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-[12.5px] leading-relaxed text-[var(--mail-ink)] [overflow-wrap:anywhere]",
                        m.role === "user"
                          ? "bg-[var(--mail-accent-soft)]"
                          : "border border-[var(--mail-border)] bg-[var(--mail-wash)]"
                      )}
                    >
                      {m.content}
                    </div>
                    {m.trace && m.trace.length > 0 && (
                      <div className="flex w-full min-w-0 flex-col gap-1">
                        {m.trace.map((t, j) => {
                          const meta = toolMeta(t.name);
                          const ToolIcon = meta.Icon;
                          return (
                            <div
                              key={j}
                              className="flex min-w-0 items-start gap-2 rounded-xl border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-1.5"
                            >
                              <span
                                aria-hidden="true"
                                className="mt-1 h-3.5 w-[2px] shrink-0 rounded-full"
                                style={{ background: t.ok ? "var(--mail-green)" : "var(--mail-red)" }}
                              />
                              <ToolIcon
                                aria-hidden="true"
                                strokeWidth={1.8}
                                className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", t.ok ? "text-[var(--mail-ink-3)]" : "text-[var(--mail-red)]")}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="mail-selectable break-words text-[11.5px] leading-snug text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                                  {describeTool(t, lang === "zh")}
                                </div>
                                <div className="break-words text-[10.5px] leading-snug text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
                                  {resultSummary(t, lang === "zh")}
                                </div>
                              </div>
                              {t.ok ? (
                                <Check
                                  aria-hidden="true"
                                  strokeWidth={2}
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--mail-green)]"
                                />
                              ) : (
                                <TriangleAlert
                                  aria-hidden="true"
                                  strokeWidth={2}
                                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--mail-red)]"
                                />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}

                {pendingPlan && (
                  <div className="rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-wash)] p-2.5">
                    <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--mail-ink)]">
                      <ShieldAlert className="h-3.5 w-3.5 text-[var(--mail-amber)]" />
                      {T("确认执行以下操作？", "Confirm these actions?")}
                    </div>
                    <div className="mt-1.5 flex min-w-0 flex-col gap-1">
                      {pendingPlan.plan.map((p, i) => {
                        const meta = toolMeta(p.name);
                        const ToolIcon = meta.Icon;
                        return (
                          <div key={i} className="flex min-w-0 items-start gap-2 rounded-lg bg-[var(--mail-surface)] px-2 py-1.5">
                            <span
                              aria-hidden="true"
                              className="mt-1 h-3.5 w-[2px] shrink-0 rounded-full"
                              style={{ background: meta.danger ? "var(--mail-amber)" : "var(--mail-green)" }}
                            />
                            <ToolIcon
                              aria-hidden="true"
                              strokeWidth={1.8}
                              className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", meta.danger ? "text-[var(--mail-amber)]" : "text-[var(--mail-ink-3)]")}
                            />
                            <span className="mail-selectable min-w-0 break-words text-[11.5px] leading-snug text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                              {describeTool(p, lang === "zh")}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    {pendingPlan.plan[0]?.args?.body && (
                      <pre className="mail-selectable mail-scroll mt-1.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--mail-surface)] p-2 font-mono text-[10.5px] leading-snug text-[var(--mail-ink-2)] [overflow-wrap:anywhere]">
                        {String(pendingPlan.plan[0].args.body).slice(0, 600)}
                      </pre>
                    )}
                    {pendingPlan.plan.some((p) => p.name === "send_mail" || p.name === "reply_mail") && (
                      <p className="mt-1.5 flex items-start gap-1.5 text-[10.5px] leading-snug text-[var(--mail-red)]">
                        <TriangleAlert aria-hidden="true" strokeWidth={2} className="mt-[1px] h-3 w-3 shrink-0" />
                        <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                          {T("邮件发出后不可撤销；结果未知时不会自动重试。", "Sending cannot be undone; unknown outcomes are never auto-retried.")}
                        </span>
                      </p>
                    )}
                    {pendingPlan.planToken && (
                      <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10.5px] text-[var(--mail-ink-3)]">
                        <span className="rounded bg-[var(--mail-wash-strong)] px-1 py-[1px] font-mono">
                          {T("一次性票据", "one-time ticket")}
                        </span>
                        {pendingPlan.planExpiresAt ? (
                          <>
                            <span>
                              {T("有效至", "valid until")} {new Date(pendingPlan.planExpiresAt).toLocaleTimeString()}
                            </span>
                            <span className={planExpired ? "font-semibold text-[var(--mail-red)]" : "text-[var(--mail-amber)]"}>
                              {planExpired ? T("已过期", "expired") : `${planSecondsLeft}s`}
                            </span>
                          </>
                        ) : null}
                      </p>
                    )}
                    {(!pendingPlan.planToken || !pendingPlan.planDigest) && (
                      <p className="mt-1.5 text-[10.5px] leading-snug text-[var(--mail-red)]">
                        {T(
                          "服务端未返回完整票据（planToken / planDigest），无法确认执行。",
                          "The server returned an incomplete ticket (planToken / planDigest); it cannot be confirmed."
                        )}
                      </p>
                    )}
                    <div className="mt-2 flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPendingPlans((map) => {
                          const next = { ...map };
                          delete next[activeConv];
                          return next;
                        })}
                        disabled={busy}
                        className="h-7 rounded-lg bg-[var(--mail-surface)] px-2.5 text-[11.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:text-[var(--mail-ink)] disabled:opacity-40"
                      >
                        {T("取消", "Cancel")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleConfirm()}
                        disabled={busy || planExpired || !pendingPlan.planToken || !pendingPlan.planDigest}
                        className="press-scale inline-flex h-7 items-center gap-1.5 rounded-lg px-3 text-[11.5px] font-semibold text-[var(--mail-red)] disabled:opacity-40"
                        style={{ background: "color-mix(in srgb, var(--mail-red) 14%, transparent)" }}
                      >
                        {busy ? <LoaderCircle className="h-3 w-3 animate-spin" /> : null}
                        {T("确认执行", "Confirm")}
                      </button>
                    </div>
                  </div>
                )}

                {unknownWrite && unknownWrite.conv === activeConv && (
                  <div
                    role="alert"
                    className="rounded-xl border border-[var(--mail-red)] p-2.5"
                    style={{ background: "color-mix(in srgb, var(--mail-red) 10%, transparent)" }}
                  >
                    <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--mail-red)]">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      {T("提交结果未知", "Outcome unknown")}
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[var(--mail-ink-2)]">
                      {T(
                        "请求在返回前中断，服务端可能已执行（也可能没有）。请先到对应邮箱核对，再决定下一步；此面板不会自动重试，也不会谎报成功。",
                        "The request broke before a response. The server may or may not have executed it. Check the mailbox first; this panel never retries automatically and never claims success."
                      )}
                    </p>
                    <p className="mail-selectable mt-1 min-w-0 break-words text-[10.5px] text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
                      <code className="font-mono">{unknownWrite.writes.join(" · ")}</code> — {unknownWrite.reason}
                    </p>
                    <button
                      type="button"
                      onClick={() => setUnknownWrite(null)}
                      className="mt-1.5 h-7 rounded-lg bg-[var(--mail-surface)] px-2.5 text-[11.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:text-[var(--mail-ink)]"
                    >
                      {T("我已核对，关闭提示", "Checked — dismiss")}
                    </button>
                  </div>
                )}

                {busy && (
                  <div className="flex">
                    <div className="flex items-center gap-1 rounded-2xl border border-[var(--mail-border)] bg-[var(--mail-wash)] px-3 py-2">
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--mail-ink-3)]" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--mail-ink-3)] [animation-delay:150ms]" />
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--mail-ink-3)] [animation-delay:300ms]" />
                    </div>
                  </div>
                )}

                {error && !busy && (
                  <div
                    role="alert"
                    className="rounded-lg px-2.5 py-1.5 text-[11.5px] leading-snug text-[var(--mail-red)]"
                    style={{ background: "color-mix(in srgb, var(--mail-red) 12%, transparent)" }}
                  >
                    {error}
                  </div>
                )}
              </div>

              {undoStack.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleUndo()}
                  disabled={busy}
                  className="flex shrink-0 items-center gap-1.5 border-t border-[var(--mail-border)] px-3 py-1.5 text-[11px] text-[var(--mail-ink-2)] transition-colors hover:text-[var(--mail-accent-text)] disabled:opacity-40"
                >
                  <Undo2 className="h-3 w-3" />
                  <span className="truncate">
                    {T(`撤销上一步：${undoStack[undoStack.length - 1].label_zh}`, `Undo: ${undoStack[undoStack.length - 1].label_en}`)}
                  </span>
                </button>
              )}

              {configured && (
                <div aria-label={T("快捷提问", "quick asks")} className="flex shrink-0 flex-wrap gap-1.5 px-3 pb-1 pt-2">
                  {quickAsks.map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void sendPrompt(q)}
                      disabled={busy}
                      className="max-w-full break-words rounded-xl border border-[var(--mail-border-subtle)] bg-[var(--mail-wash)] px-2 py-1 text-left text-[11px] leading-snug text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash-strong)] hover:text-[var(--mail-ink)] disabled:opacity-40 [overflow-wrap:anywhere]"
                    >
                      {q}
                    </button>
                  ))}
                </div>
              )}

              <div className="shrink-0 px-3 pb-3 pt-1.5">
                <div className="flex items-end gap-1.5 rounded-xl border border-[var(--mail-border)] bg-[var(--mail-paper)] px-2 py-1.5 focus-within:border-[var(--mail-accent)]">
                  <textarea
                    ref={inputRef}
                    value={input}
                    rows={1}
                    placeholder={configured ? T("发消息…", "Message…") : T("先去设置里配置模型端点", "Configure a model endpoint first")}
                    disabled={!configured || busy}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    className="mail-scroll max-h-24 flex-1 resize-none bg-transparent text-[12.5px] leading-relaxed text-[var(--mail-ink)] outline-none placeholder:text-[var(--mail-ink-3)] disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => void handleSend()}
                    disabled={!configured || busy || !input.trim()}
                    aria-label={T("发送", "Send")}
                    className="press-scale flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--mail-accent-soft)] bg-[var(--mail-accent-soft)] text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-40"
                  >
                    <SendHorizontal className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      )}
    </>
  );
}
