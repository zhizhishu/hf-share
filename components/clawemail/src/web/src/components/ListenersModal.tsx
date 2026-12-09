// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the centered modal shell follows src/components/ModalDialog.tsx:22-58 (Radix Dialog portal,
//     blurred backdrop, centered panel, sr-only Dialog.Title) with the panel recipe of
//     src/components/CommandPalette.tsx:520-536, re-pointed at ClawEmail's --mail-* tokens
//   - the status lamp / retry / lastError vocabulary follows src/components/Sidebar.tsx:80-101 and
//     the listener rows of src/components/SettingsModal.tsx (agent access pane)
//   - changes: ClawEmail has no listener drawer of its own any more, so this modal owns the whole
//     lifecycle view: GET /api/listeners only (api.ts fetchListeners). Status is never invented —
//     it comes from api.ts listenerStatus() over the raw server fields (status / connected / retry /
//     lastError), so a listener that is not connected is never painted green. The raw enum is kept
//     next to a localized gloss instead of being re-labelled: a truthful diagnosis beats tidier copy.
//     While the dialog is open it re-reads the snapshot every 5s (single in-flight request, so ticks
//     cannot overlap) and pauses while the tab is hidden.
//   - correction: the previous "reconnect" button claimed to restart listeners, which was false.
//     GET /api/mailboxes?sync=true only reaches listener-manager.startMailboxListener(), which returns
//     early for a listener that already exists and is not stopped (server/listener-manager.ts:162-167,
//     server/routes/mailboxes.ts:81-93). It therefore starts MISSING listeners and nothing else, so
//     the control is named that way and its tooltip says it does not restart running/failing ones.
//     A per-listener stop endpoint still does not exist (server/routes/events.ts:18-20 is read-only),
//     so the stop control stays disabled with the real reason and no invented endpoint is called.
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { LoaderCircle, Play, RefreshCw, Square, X } from "lucide-react";
import { cn } from "../lib/cn";
import { fetchListeners, fetchMailboxes, listenerStatus, type ListenerSnapshot } from "../api";
import { usePrefs } from "../i18n";
import { parseServerTime } from "../time";

export interface ListenersModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Snapshot cadence while the dialog is open. Purely a read of the existing endpoint. */
const POLL_MS = 5000;

/** What the lamp means, derived only from the fields the server actually sends. */
type Tone = "live" | "connecting" | "failed" | "idle";

function toneOf(item: ListenerSnapshot): Tone {
  const status = listenerStatus(item);
  const error = item.lastError || item.error || "";
  if (item.connected === true) return "live";
  if (status === "stopped" || status === "closed") return "idle";
  if (status === "error" || status === "retrying" || error) return "failed";
  if (status === "running" || status === "open" || status === "connected") return "connecting";
  return "idle";
}

const TONE_DOT: Record<Tone, string> = {
  live: "bg-[var(--mail-green)] animate-pulse",
  connecting: "bg-[var(--mail-amber)] animate-pulse",
  failed: "bg-[var(--mail-red)]",
  idle: "bg-[var(--mail-ink-3)]"
};

const TONE_TEXT: Record<Tone, string> = {
  live: "text-[var(--mail-green)]",
  connecting: "text-[var(--mail-amber)]",
  failed: "text-[var(--mail-red)]",
  idle: "text-[var(--mail-ink-3)]"
};

/** A readable gloss for the server's raw status enum; the enum itself is still printed next to it. */
function statusLabel(status: string, L: (zh: string, en: string) => string): string {
  switch (status) {
    case "connected": return L("已连接", "connected");
    case "running": return L("运行中", "running");
    case "open": return L("已连接", "open");
    case "retrying": return L("重试中", "retrying");
    case "error": return L("异常", "error");
    case "stopped": return L("已停止", "stopped");
    case "closed": return L("已关闭", "closed");
    default: return L("未知", "unknown");
  }
}

function formatStamp(value?: string | null): string {
  if (!value) return "—";
  const date = parseServerTime(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function ListenersModal({ open, onOpenChange }: ListenersModalProps): JSX.Element {
  const { lang } = usePrefs();
  const L = (zh: string, en: string) => (lang === "zh" ? zh : en);

  const [items, setItems] = useState<ListenerSnapshot[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // One request at a time: the 5s poll, a manual read and "start missing" all pass this gate, so a
  // slow round-trip can never overlap the next tick and no two reads race each other.
  const inFlight = useRef(false);

  const refresh = useCallback(async (mode: "manual" | "poll") => {
    if (inFlight.current) return;
    // A hidden tab needs no tick; the first tick after it becomes visible catches up.
    if (mode === "poll" && typeof document !== "undefined" && document.visibilityState === "hidden") return;
    inFlight.current = true;
    if (mode === "manual") {
      setBusy(true);
      setError("");
    }
    try {
      setItems(await fetchListeners());
    } catch (err) {
      // A failed poll keeps the last known rows and stays silent (it retries in 5s). A manual read
      // must say what broke instead of pretending the snapshot is fresh.
      if (mode === "manual") setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      if (mode === "manual") setBusy(false);
    }
  }, []);

  // Read on open, then keep the panel live while it is open. No new endpoint: this is the same
  // GET /api/listeners, and the in-flight gate above makes the ticks non-overlapping.
  useEffect(() => {
    if (!open) return;
    void refresh("manual");
    const timer = window.setInterval(() => void refresh("poll"), POLL_MS);
    return () => window.clearInterval(timer);
  }, [open, refresh]);

  /**
   * GET /api/mailboxes?sync=true asks the server to walk the dashboard mailboxes and call
   * startMailboxListener() for each one (server/routes/mailboxes.ts:81-93). That function returns
   * early when a listener already exists and is not stopped (server/listener-manager.ts:162-167),
   * so this only ever STARTS MISSING listeners — it does not restart a listener that is already
   * running or one that is stuck in error/backoff. The label and tooltip say exactly that.
   */
  async function startMissing() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      await fetchMailboxes(true);
      setItems(await fetchListeners());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const live = items.filter((item) => toneOf(item) === "live").length;
  const failed = items.filter((item) => toneOf(item) === "failed").length;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          data-ignore-keyboard
          className="fixed inset-0 z-[220] backdrop-blur-sm"
          style={{ background: "color-mix(in srgb, var(--mail-ink) 26%, transparent)" }}
        />
        <Dialog.Content
          aria-describedby={undefined}
          data-ignore-keyboard
          className="fixed left-1/2 top-1/2 z-[221] flex max-h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-[460px] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-[var(--mail-border-strong)] bg-[var(--mail-modal-bg)] shadow-[var(--mail-modal-shadow)] outline-none"
        >
          <header className="flex items-start justify-between gap-3 px-4 pt-4">
            <div className="min-w-0">
              <Dialog.Title className="flex items-baseline gap-1 text-[15px] font-semibold leading-none text-[var(--mail-ink)]">
                {L("监听器", "Listeners")}
                <span className="text-[var(--mail-accent)]">.</span>
              </Dialog.Title>
              <p className="mt-1.5 text-[11.5px] leading-snug text-[var(--mail-ink-2)]">
                {L(
                  "每个被管理的邮箱对应一条长连接监听器，状态取自服务端真实字段。",
                  "One long-lived listener per managed mailbox; every field below comes from the server."
                )}
              </p>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={L("关闭", "close")}
                className="press-scale -mr-1 -mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
              >
                <X className="h-4 w-4" />
              </button>
            </Dialog.Close>
          </header>

          {/* Summary line: counts only, no "all good" claim when something is down. */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pt-3 text-[11px] text-[var(--mail-ink-3)]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--mail-green)]" />
              {live} {L("已连接", "connected")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--mail-red)]" />
              {failed} {L("异常", "failed")}
            </span>
            <span>
              {items.length} {L("总数", "total")}
            </span>
            {busy ? (
              <span className="inline-flex items-center gap-1.5 text-[var(--mail-ink-2)]">
                <LoaderCircle className="h-3 w-3 animate-spin" />
                {L("读取中…", "reading…")}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5" title={L("对话框打开时每 5 秒自动刷新", "auto-refreshes every 5s while this dialog is open")}>
                <RefreshCw className="h-2.5 w-2.5" />
                {L("自动 5s", "auto 5s")}
              </span>
            )}
          </div>

          <div className="mail-scroll mt-2 min-h-0 flex-1 overflow-y-auto px-4 pb-1">
            {error ? (
              <p
                role="alert"
                className="mb-2 rounded-xl px-3 py-2 text-[11.5px] text-[var(--mail-red)]"
                style={{ background: "color-mix(in srgb, var(--mail-red) 12%, transparent)" }}
              >
                {error}
              </p>
            ) : null}

            {items.length === 0 ? (
              <p role="status" className="py-8 text-center text-[12px] leading-relaxed text-[var(--mail-ink-3)]">
                {busy
                  ? L("扫描中…", "scanning…")
                  : L(
                      "暂无监听器：绑定 Claw 后，服务端会为每个有效邮箱自动建立监听。",
                      "No listeners yet — once Claw is bound the server opens one per active mailbox."
                    )}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {items.map((item) => {
                  const tone = toneOf(item);
                  const status = listenerStatus(item);
                  const retry = item.retry ?? 0;
                  const detail = item.lastError || item.error || "";
                  return (
                    <li
                      key={item.email}
                      className="rounded-xl border border-[var(--mail-border)] bg-[var(--mail-surface)] px-3 py-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="select-text truncate text-[12.5px] font-medium text-[var(--mail-ink)]">
                          {item.email}
                        </span>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--mail-wash)] px-2 py-0.5 text-[10.5px] font-medium",
                            TONE_TEXT[tone]
                          )}
                          title={`${L("服务端原始状态", "raw server status")}: ${status}`}
                        >
                          <span className={cn("h-1.5 w-1.5 rounded-full", TONE_DOT[tone])} aria-hidden="true" />
                          {statusLabel(status, L)}
                          {retry > 0 ? ` · ${retry}` : ""}
                          <span className="font-mono text-[9.5px] font-normal opacity-70">{status}</span>
                        </span>
                      </div>
                      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px] leading-snug">
                        <dt className="text-[var(--mail-ink-3)]">{L("启动", "started")}</dt>
                        <dd className="truncate text-[var(--mail-ink-2)]" title={formatStamp(item.startedAt)}>
                          {formatStamp(item.startedAt)}
                        </dd>
                        <dt className="text-[var(--mail-ink-3)]">{L("最近事件", "last event")}</dt>
                        <dd className="truncate text-[var(--mail-ink-2)]" title={formatStamp(item.lastEventAt)}>
                          {formatStamp(item.lastEventAt)}
                        </dd>
                        {detail ? (
                          <>
                            <dt className="text-[var(--mail-ink-3)]">{L("错误", "error")}</dt>
                            <dd className="select-text break-words text-[var(--mail-red)]">{detail}</dd>
                          </>
                        ) : null}
                      </dl>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <footer className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--mail-border)] px-3 py-2.5">
            <button
              type="button"
              onClick={() => void refresh("manual")}
              disabled={busy}
              className="press-scale inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--mail-wash)] px-2.5 text-[11.5px] font-medium text-[var(--mail-ink)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-45"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", busy && "animate-spin")} />
              {L("刷新", "refresh")}
            </button>
            <button
              type="button"
              onClick={() => void startMissing()}
              disabled={busy}
              title={L(
                "为服务端尚未建立监听的邮箱新建监听；已经在运行或已报错退避的监听器不会被重启",
                "Starts listeners for mailboxes the server is not tracking yet; listeners that are already running or backing off after an error are NOT restarted"
              )}
              className="press-scale inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--mail-accent-soft)] px-2.5 text-[11.5px] font-medium text-[var(--mail-accent-text)] transition-colors hover:bg-[var(--mail-wash-strong)] disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5" />
              {L("启动缺失监听器", "Start missing listeners")}
            </button>
            {/* No per-listener stop endpoint exists (server/routes/events.ts exposes GET /api/listeners
                only), so this control stays disabled and says so instead of firing nothing. */}
            <button
              type="button"
              disabled
              title={L(
                "服务端没有单条监听的停止接口，无法从这里停止",
                "The server exposes no per-listener stop endpoint, so it cannot be stopped here"
              )}
              aria-disabled="true"
              className="inline-flex h-7 cursor-not-allowed items-center gap-1.5 rounded-lg px-2.5 text-[11.5px] font-medium text-[var(--mail-ink-3)] opacity-45"
            >
              <Square className="h-3.5 w-3.5" />
              {L("停止", "stop")}
            </button>
            <span className="ml-auto text-[10.5px] text-[var(--mail-ink-3)]">
              {L("停止需服务端接口", "stop needs a server endpoint")}
            </span>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
