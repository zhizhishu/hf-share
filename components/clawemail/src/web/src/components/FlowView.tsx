// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - the geometry follows src/components/FlowView.tsx:356-380 (read-only): a 52px progress
//     header, a 1.5px hairline under it, and a 740px reading column. The upstream Tauri drag
//     region, its second message snapshot and its global shortcuts are deliberately not ported:
//     the shell owns the ordered key snapshot and every shortcut.
//   - changes: the flow is a *navigation* layer over the ordinary reader. The current message is
//     loaded through the caller's `openMail(key)` (never the whole mailbox), and the paper is the
//     exact same exported `ReaderContent` the ordinary reader draws - there is no second HTML
//     template, no second sandbox and no weaker frame.
//   - archive / snooze / trash only advance after `onAction` reports `applied`. Cancelled or
//     failed actions, and starring, never skip a message. One action at a time (in-flight lock),
//     so a double click cannot remove two messages.
//   - the tray confirmation and the "archive after reply" rule belong to the shell's single
//     `onAction`; this file never confirms, never archives twice and never invents a state row.
//   - a message that only exists as a list summary is shown as "仅留摘要" with the real row facts,
//     not as an empty body; a failed detail load keeps the reader on that message.
//   - strings stay local to this file so the shared i18n dictionary is not rewritten.
// Upstream project: github.com/peng2132/WaftMail — src/components/FlowView.tsx (Apache-2.0).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlarmClock, Archive, ArrowLeft, CircleCheck, Mail, RefreshCw, Reply, Star, Trash2 } from "lucide-react";

import { cn } from "../lib/cn";
import { isEditableTarget } from "../lib/keyboard";
// 冻结契约直接来自 E2 的 store/types.ts：本文件的 FlowViewProps 与 `ComponentType<FlowViewProps>`
// 逐字一致，不存在第二份列/详情模型。
import { MAX_ASSIST_TEXT } from "../../../shared/mail-contracts";
import type {
  FlowViewProps,
  MailActionIntent,
  MailActionResult,
  MailDetailData,
  MailListRow
} from "../store/types";
import { bodyTextOf, buildReaderReplyTarget, ReaderContent, useSecurityReview } from "./ThreadDetail";
import { SnoozePopover } from "./SnoozePopover";

export type { FlowViewProps };

const COPY = {
  zh: {
    title: "逐封处理",
    progress: "第 {0} / {1} 封",
    exit: "返回收件箱",
    archive: "归档",
    snooze: "稍后",
    reply: "回复",
    star: "星标",
    unstar: "取消星标",
    trash: "移至废纸篓",
    actionFailed: "这一步没有成功，邮件仍留在这里，可以稍后重试。",
    loadFailed: "这封邮件的正文没有加载成功。",
    retry: "重试加载",
    summaryOnly: "仅留摘要：这个来源只返回了主题与摘要，没有可读正文。",
    summaryFrom: "发件人",
    doneTitle: "本批待处理已完成",
    doneBody: "这一批 {0} 封已处理完。新到的邮件不会插进这一批。",
    emptyTitle: "这一批没有待处理邮件",
    emptyBody: "回到收件箱后重新选择一批即可。",
    busy: "处理中…",
    hint: "归档、稍后、移入废纸篓在服务端确认后才会进入下一封。",
    noBody: "（没有可读正文）"
  },
  en: {
    title: "Process one by one",
    progress: "{0} / {1}",
    exit: "Back to inbox",
    archive: "Archive",
    snooze: "Snooze",
    reply: "Reply",
    star: "Star",
    unstar: "Unstar",
    trash: "Move to trash",
    actionFailed: "That step did not succeed. The message is still here; you can retry.",
    loadFailed: "This message body did not load.",
    retry: "Retry",
    summaryOnly: "Summary only: this source returned a subject and preview, not a readable body.",
    summaryFrom: "From",
    doneTitle: "This batch is done",
    doneBody: "All {0} messages in this batch were processed. New mail does not join this batch.",
    emptyTitle: "Nothing left in this batch",
    emptyBody: "Pick a new batch from the inbox whenever you like.",
    busy: "Working…",
    hint: "Archive, snooze and trash move on only after the server confirms.",
    noBody: "(no readable body)"
  }
} as const;

type BusyKind = Extract<MailActionIntent["type"], "archive" | "snooze" | "trash" | "star">;

export function FlowView({
  keys,
  resolveItem,
  openMail,
  getState,
  onAction,
  onReply,
  onExit,
  lang,
  theme
}: FlowViewProps) {
  const copy = COPY[lang];
  const [index, setIndex] = useState(0);
  // The load result is tagged with the key it belongs to: a slow answer for message A can never
  // be painted while message B is on screen, and the reply target follows the same object.
  const [load, setLoad] = useState<{ key: string; detail: MailDetailData | null; failed: boolean } | null>(null);
  const [busy, setBusy] = useState<BusyKind | null>(null);
  const lockRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const total = keys.length;
  const key = index < total ? keys[index] : null;
  const row = useMemo<MailListRow | null>(
    () => (key ? resolveItem(key) : null),
    [key, resolveItem]
  );
  const state = key ? getState(key) : undefined;
  const starred = state?.starred === true;

  const loadMatches = key !== null && load?.key === key;
  const detail = loadMatches ? load.detail : null;
  const loading = key !== null && !loadMatches;
  const loadError = loadMatches && load.failed ? copy.loadFailed : null;

  // The snapshot may shrink while the flow is open; never point past its end. Reaching the end
  // (`index === total`) is the finished state and must stay there.
  useEffect(() => {
    if (index > total) setIndex(Math.max(0, total));
  }, [index, total]);

  // The shell may pass an inline loader; keep it in a ref so the fetch only depends on the key.
  const openMailRef = useRef(openMail);
  openMailRef.current = openMail;

  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    const forKey = key;
    openMailRef
      .current(forKey)
      .then((value) => {
        if (cancelled) return;
        setLoad(value ? { key: forKey, detail: value, failed: false } : { key: forKey, detail: null, failed: true });
      })
      .catch(() => {
        if (!cancelled) setLoad({ key: forKey, detail: null, failed: true });
      });
    return () => {
      cancelled = true;
    };
  }, [key, reloadToken]);

  const advance = useCallback(() => setIndex((value) => value + 1), []);

  // Every action belongs to one message *and* one generation. A late ACK for a message the flow
  // has already left neither moves the cursor nor releases the newer message's lock.
  const keyRef = useRef<string | null>(key);
  keyRef.current = key;
  const actionGenRef = useRef(0);

  useEffect(() => {
    actionGenRef.current += 1;
    lockRef.current = false;
    setBusy(null);
    setActionError(null);
  }, [key]);

  /** One in-flight action. Only `applied` on archive/snooze/trash moves the cursor. */
  const run = useCallback(
    async (intent: MailActionIntent, advances: boolean): Promise<MailActionResult | "unavailable"> => {
      const actKey = key;
      if (!actKey) return "unavailable";
      if (lockRef.current) return "unavailable";
      lockRef.current = true;
      const generation = ++actionGenRef.current;
      setBusy(intent.type as BusyKind);
      setActionError(null);
      const live = () => generation === actionGenRef.current && keyRef.current === actKey;
      try {
        const result = await onAction(actKey, intent);
        if (!live()) return result;
        if (result === "applied") {
          // `snooze: null` clears an existing snooze — it is not a new postponement, so it
          // must not advance the flow either.
          const snoozeCleared = intent.type === "snooze" && intent.until === null;
          if (advances && !snoozeCleared) advance();
        } else if (result === "failed") {
          setActionError(copy.actionFailed);
        }
        return result;
      } catch {
        if (!live()) return "failed";
        setActionError(copy.actionFailed);
        return "failed";
      } finally {
        if (generation === actionGenRef.current) {
          lockRef.current = false;
          setBusy(null);
        }
      }
    },
    [advance, copy.actionFailed, key, onAction]
  );

  const replyTarget = useMemo(() => buildReaderReplyTarget(detail, key), [detail, key]);

  const progress = total > 0 ? Math.min(1, (Math.min(index, total - 1) + 1) / total) : 0;
  const done = total === 0 || index >= total;
  const locked = busy !== null;

  // Flow owns its keys while it is mounted (the shell deliberately returns early in flow mode),
  // so E / R / S live here: archive, reply, star. Typing and any `data-ignore-keyboard` layer
  // (snooze panel, raw dialog) keeps its own keystrokes; Escape stays with the shell.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      if (done || !key || locked) return;
      const pressed = event.key.toLowerCase();
      if (pressed === "e") {
        event.preventDefault();
        void run({ type: "archive" }, true);
      } else if (pressed === "r") {
        if (!replyTarget) return;
        event.preventDefault();
        onReply(replyTarget);
      } else if (pressed === "s") {
        event.preventDefault();
        void run({ type: "star", value: !starred }, false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [done, key, locked, onReply, replyTarget, run, starred]);
  const bodyText = useMemo(() => bodyTextOf(detail), [detail]);
  const assistSource = useMemo(
    () => [detail?.subject ?? "", bodyText].join("\n\n").trim().slice(0, MAX_ASSIST_TEXT),
    [bodyText, detail]
  );
  const contentToken = useMemo(
    () =>
      [
        key ?? "",
        detail?.mailKey ?? "",
        String(detail?.id ?? ""),
        detail?.subject ?? "",
        bodyText.length,
        (detail?.html ?? "").length
      ].join("|"),
    [bodyText, detail, key]
  );
  // The very same shared hook the ordinary reader uses — no second AI implementation.
  const securityReview = useSecurityReview(contentToken, assistSource, lang);
  const assistComplete = `${detail?.subject ?? ""}\n\n${bodyText}`.trim().length <= MAX_ASSIST_TEXT;


  return (
    <section
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--mail-paper)]"
      aria-label={copy.title}
    >
      {/* 52px progress header + the 1.5px hairline from the reference layout. */}
      <header className="shrink-0 bg-[var(--mail-paper)]">
        <div className="mx-auto flex h-[52px] w-full max-w-[740px] items-center gap-2 px-6">
          <button
            type="button"
            onClick={onExit}
            aria-label={copy.exit}
            title={copy.exit}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <div className="min-w-0 flex-1">
            <div className="text-[12.5px] font-semibold text-[var(--mail-ink)]">{copy.title}</div>
            <div className="text-[10.5px] tabular-nums text-[var(--mail-ink-3)]">
              {done
                ? copy.progress.replace("{0}", String(total)).replace("{1}", String(total))
                : copy.progress.replace("{0}", String(index + 1)).replace("{1}", String(total))}
            </div>
          </div>
          <button
            type="button"
            onClick={onExit}
            className="shrink-0 rounded-full border border-[var(--mail-border)] bg-[var(--mail-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
          >
            {copy.exit}
          </button>
        </div>
        <div className="mx-auto w-full max-w-[740px] px-6">
          <div
            className="h-[1.5px] w-full overflow-hidden bg-[var(--mail-wash-strong)]"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={done ? total : index + 1}
            aria-label={copy.progress.replace("{0}", String(done ? total : index + 1)).replace("{1}", String(total))}
          >
            <div
              className="h-full bg-[var(--mail-accent)] transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"
              style={{ width: `${Math.round(progress * 1000) / 10}%` }}
            />
          </div>
        </div>
      </header>

      <div className="mail-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {done ? (
          <div className="mx-auto flex w-full max-w-[740px] flex-col items-center gap-3 px-7 py-20 text-center">
            <div className="grid h-12 w-12 place-items-center rounded-2xl bg-[var(--mail-wash)] text-[var(--mail-ink-3)]">
              {total === 0 ? (
                <Mail className="h-5 w-5" aria-hidden="true" />
              ) : (
                <CircleCheck className="h-5 w-5 text-[var(--mail-green)]" aria-hidden="true" />
              )}
            </div>
            <div className="text-[14px] font-semibold text-[var(--mail-ink)]">
              {total === 0 ? copy.emptyTitle : copy.doneTitle}
            </div>
            <p className="max-w-[42ch] text-[11.5px] leading-relaxed text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
              {total === 0 ? copy.emptyBody : copy.doneBody.replace("{0}", String(total))}
            </p>
            <button
              type="button"
              onClick={onExit}
              className="mt-1 rounded-full bg-[var(--mail-accent)] px-3.5 py-1.5 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
            >
              {copy.exit}
            </button>
          </div>
        ) : loadError && !detail ? (
          <div className="mx-auto w-full max-w-[740px] px-7 py-12">
            <div className="rounded-xl border border-[var(--mail-border)] bg-[var(--mail-surface)] px-4 py-3">
              <p className="text-[12px] font-medium text-[var(--mail-ink)]">{copy.loadFailed}</p>
              {row ? (
                <div className="mt-2 space-y-1 text-[11.5px] leading-relaxed text-[var(--mail-ink-2)]">
                  <p className="font-semibold text-[var(--mail-ink)] [overflow-wrap:anywhere]">
                    {row.subject || copy.noBody}
                  </p>
                  <p className="font-mono text-[10.5px] text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
                    {copy.summaryFrom} · {row.senderName || row.senderEmail || row.senderRaw || "—"}
                  </p>
                  {row.preview ? <p className="[overflow-wrap:anywhere]">{row.preview}</p> : null}
                  <p className="text-[10.5px] text-[var(--mail-ink-3)]">{copy.summaryOnly}</p>
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => setReloadToken((value) => value + 1)}
                className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-[var(--mail-border)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--mail-ink-2)] transition-colors hover:bg-[var(--mail-wash)]"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {copy.retry}
              </button>
            </div>
          </div>
        ) : (
          <ReaderContent
            key={key ?? "flow"}
            detail={detail}
            mailKey={key}
            lang={lang}
            theme={theme}
            variant="flow"
            loading={loading}
            securityReview={
              securityReview.result
                ? { ...securityReview.result, truncated: securityReview.result.truncated || !assistComplete }
                : null
            }
            securityReviewBusy={securityReview.busy}
            securityReviewError={securityReview.error}
            onSecurityReview={assistSource ? () => void securityReview.review() : undefined}
            onMoveToSpam={key ? () => void run({ type: "spam" }, false) : undefined}
            actionBusy={locked}
          />
        )}
      </div>

      <footer className="shrink-0 bg-[var(--mail-paper)] px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2">
        <div className="mx-auto flex w-full max-w-[740px] flex-col items-center gap-1.5">
          {actionError ? (
            <p role="alert" className="text-[11px] text-[var(--mail-red)] [overflow-wrap:anywhere]">
              {actionError}
            </p>
          ) : null}
          <div className="mail-flow-actions mail-liquid-pill h-9 gap-0.5 px-1">
            <button
              type="button"
              disabled={locked || !key}
              aria-label={copy.archive}
              title={copy.archive}
              onClick={() => void run({ type: "archive" }, true)}
              className="mail-liquid-seg inline-flex w-10 items-center justify-center gap-1 p-0 disabled:opacity-45"
            >
              <Archive className="h-[15px] w-[15px]" aria-hidden="true" />
            </button>
            <SnoozePopover
              lang={lang}
              current={state?.snoozedUntil ?? null}
              disabled={locked || !key}
              side="top"
              align="center"
              trigger={
                <button
                  type="button"
                  disabled={locked || !key}
                  aria-label={copy.snooze}
                  title={copy.snooze}
                  className="mail-liquid-seg inline-flex w-10 items-center justify-center p-0 disabled:opacity-45"
                >
                  <AlarmClock className="h-[15px] w-[15px]" aria-hidden="true" />
                </button>
              }
              onPick={async (until) => {
                const result = await run({ type: "snooze", until }, until !== null);
                // Only a real failure keeps the panel open with its input; a cancelled or
                // unavailable submission is not a "server rejected this time".
                return result !== "failed";
              }}
            />
            <span className="mail-liquid-divider" />
            <button
              type="button"
              disabled={!replyTarget || locked}
              aria-label={copy.reply}
              title={copy.reply}
              onClick={() => replyTarget && onReply(replyTarget)}
              className="mail-liquid-seg inline-flex w-10 items-center justify-center p-0 disabled:opacity-45"
            >
              <Reply className="h-[15px] w-[15px]" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={locked || !key}
              aria-label={starred ? copy.unstar : copy.star}
              aria-pressed={starred}
              title={starred ? copy.unstar : copy.star}
              onClick={() => void run({ type: "star", value: !starred }, false)}
              className={cn(
                "mail-liquid-seg inline-flex w-10 items-center justify-center p-0 disabled:opacity-45",
                starred && "text-[var(--mail-amber)]"
              )}
            >
              <Star className={cn("h-[15px] w-[15px]", starred && "fill-current")} aria-hidden="true" />
            </button>
            <span className="mail-liquid-divider" />
            <button
              type="button"
              disabled={locked || !key}
              aria-label={copy.trash}
              title={copy.trash}
              onClick={() => void run({ type: "trash" }, true)}
              className="mail-liquid-seg inline-flex w-10 items-center justify-center p-0 text-[var(--mail-red)] disabled:opacity-45"
            >
              <Trash2 className="h-[15px] w-[15px]" aria-hidden="true" />
            </button>
          </div>
          <p className="text-[10px] text-[var(--mail-ink-3)]" aria-live="polite">
            {locked ? copy.busy : copy.hint}
          </p>
        </div>
      </footer>
    </section>
  );
}

export default FlowView;
