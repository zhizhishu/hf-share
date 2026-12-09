// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
//   - preset arithmetic follows src/components/SnoozePopover.tsx:26-49 and the local-time
//     validation of src/components/CustomSnoozeDialog.tsx:16-44, but the second screen is
//     folded into this one panel (no extra dialog file, no desktop window management)
//   - changes: every preset is computed from the reader's *local* wall clock (20:00 tonight,
//     09:00 tomorrow, 10:00 the next future Saturday, 09:00 next Monday) and reported as one
//     UTC millisecond value — the same `patch.snoozedUntil` unit the panel contract uses, never
//     seconds or a date string; `null` clears the snooze
//   - a custom `datetime-local` value is rejected when it is empty, in the past, or a wall time
//     that does not exist because a DST jump swallowed it (JS would silently move it forward)
//   - one shared component for both the ordinary reader and the flow view; the trigger is
//     supplied by the caller, so each entry point keeps its own button shape
//   - strings stay local to this file so the shared i18n dictionary is not rewritten
// Upstream project: github.com/peng2132/WaftMail — src/components/SnoozePopover.tsx (Apache-2.0).

import { useCallback, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import { AlarmClock, CalendarClock, CalendarDays, Moon, Sunrise, Sun, X } from "lucide-react";

import { cn } from "../lib/cn";

export interface SnoozePopoverProps {
  lang: "zh" | "en";
  /** Current snooze instant (UTC ms) so the panel can offer "清除稍后". */
  current?: number | null;
  /** The trigger element (rendered through `Popover.Trigger asChild`). */
  trigger: ReactNode;
  /** Blocks the panel while a mail action is already in flight. */
  disabled?: boolean;
  /**
   * Receives a future UTC millisecond value, or `null` to clear. Return `false` only when the
   * submission itself failed: the panel then stays open with a neutral reason and keeps the
   * input. A cancelled or unavailable action is not a "server rejected this instant".
   */
  onPick: (until: number | null) => boolean | void | Promise<boolean | void>;
  align?: "start" | "center" | "end";
  side?: "top" | "bottom" | "left" | "right";
  className?: string;
}

const HOUR_MS = 60 * 60 * 1000;

const COPY = {
  zh: {
    title: "稍后处理",
    hint: "按你的本地时钟选择；到点后这封邮件会回到收件箱。",
    inAnHour: "1 小时后",
    tonight: "今晚 20:00",
    tomorrowEvening: "明晚 20:00",
    tomorrowMorning: "明早 09:00",
    weekend: "本周六 10:00",
    nextSaturday: "下周六 10:00",
    nextWeek: "下周一 09:00",
    custom: "自定义时间",
    customLabel: "本地日期与时间",
    timezone: "时区",
    confirm: "确认稍后",
    clear: "取消稍后",
    cancel: "关闭",
    empty: "请先选择一个日期和时间。",
    past: "不能选择已经过去的时间。",
    nonexistent: "这个本地时间不存在（夏令时切换跳过了它），请换一个。",
    rejected: "这次没有提交成功，请调整时间或稍后再试。",
    expired: "这个时间已经过去了，请重新选择。",
    busy: "正在提交…",
    shortcut: "数字键 1–5 可直接选择"
  },
  en: {
    title: "Snooze",
    hint: "Uses your local clock. The message returns to the inbox at that moment.",
    inAnHour: "In 1 hour",
    tonight: "Tonight 20:00",
    tomorrowEvening: "Tomorrow evening 20:00",
    tomorrowMorning: "Tomorrow 09:00",
    weekend: "This Saturday 10:00",
    nextSaturday: "Next Saturday 10:00",
    nextWeek: "Next Monday 09:00",
    custom: "Custom time",
    customLabel: "Local date and time",
    timezone: "Time zone",
    confirm: "Snooze until then",
    clear: "Clear snooze",
    cancel: "Close",
    empty: "Pick a date and time first.",
    past: "A time in the past cannot be chosen.",
    nonexistent: "That local time does not exist (a DST jump skipped it). Choose another.",
    rejected: "That submission did not go through. Adjust the time or try again.",
    expired: "That time has already passed. Pick another.",
    busy: "Submitting…",
    shortcut: "Keys 1–5 pick a preset"
  }
} as const;

/** A local wall-clock instant, built with the platform's own DST rules. */
function localAt(base: Date, dayOffset: number, hour: number, minute = 0): number {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, hour, minute, 0, 0).getTime();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** `Date` → the `YYYY-MM-DDTHH:mm` shape a `datetime-local` input expects (local wall time). */
function toLocalInputValue(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Parse a `datetime-local` value as *local* wall time and refuse anything the engine had to
 * correct (e.g. 02:30 on a spring-forward day, which `new Date` silently turns into 03:30).
 */
function parseLocalInput(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const date = new Date(year, month, day, hour, minute, 0, 0);
  if (
    !Number.isFinite(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.getTime();
}

/**
 * One snooze picker for the ordinary reader and the flow view.
 *
 * Presets are recomputed against the clock at the moment the panel opens (never cached across
 * days), and every choice leaves the panel as exactly one UTC millisecond value.
 */
export function SnoozePopover({
  lang,
  current = null,
  trigger,
  disabled = false,
  onPick,
  align = "start",
  side = "bottom",
  className
}: SnoozePopoverProps) {
  const copy = COPY[lang];
  const [open, setOpen] = useState(false);
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [customValue, setCustomValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const locale = lang === "zh" ? "zh-CN" : "en";
  const timeZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
    } catch {
      return "local";
    }
  }, []);

  const formatInstant = useCallback(
    (ms: number) =>
      new Intl.DateTimeFormat(locale, {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).format(new Date(ms)),
    [locale]
  );

  const presets = useMemo(() => {
    const now = new Date(openedAt);
    const tonightIsToday = localAt(now, 0, 20, 0) > openedAt;
    const tonight = tonightIsToday ? localAt(now, 0, 20, 0) : localAt(now, 1, 20, 0);
    const saturdayDelta = (6 - now.getDay() + 7) % 7;
    const saturdayIsToday = localAt(now, saturdayDelta, 10, 0) > openedAt;
    const saturday = saturdayIsToday
      ? localAt(now, saturdayDelta, 10, 0)
      : localAt(now, saturdayDelta + 7, 10, 0);
    const mondayDelta = ((1 - now.getDay() + 7) % 7) || 7;
    const monday = (() => {
      const first = localAt(now, mondayDelta, 9, 0);
      return first > openedAt ? first : localAt(now, mondayDelta + 7, 9, 0);
    })();
    return [
      { key: "hour", label: copy.inAnHour, until: openedAt + HOUR_MS, Icon: AlarmClock },
      // 20:00 已过时这一项落到明天，标签也必须说“明晚”，不能还用“今晚”。
      { key: "tonight", label: tonightIsToday ? copy.tonight : copy.tomorrowEvening, until: tonight, Icon: Moon },
      { key: "tomorrow", label: copy.tomorrowMorning, until: localAt(now, 1, 9, 0), Icon: Sunrise },
      // 周六 10:00 已过时整项跳到下一周，标签同步改成“下周六”。
      { key: "weekend", label: saturdayIsToday ? copy.weekend : copy.nextSaturday, until: saturday, Icon: Sun },
      { key: "week", label: copy.nextWeek, until: monday, Icon: CalendarDays }
    ] as const;
  }, [
    copy.inAnHour,
    copy.tonight,
    copy.tomorrowEvening,
    copy.tomorrowMorning,
    copy.weekend,
    copy.nextSaturday,
    copy.nextWeek,
    openedAt
  ]);

  const handleOpenChange = useCallback((next: boolean) => {
    if (next) {
      // Re-derive every preset from "now" so a panel left open across midnight is still honest.
      setOpenedAt(Date.now());
      setCustomValue("");
      setError(null);
    }
    setOpen(next);
  }, []);

  const submit = useCallback(
    async (until: number | null) => {
      if (busy) return false;
      // The panel may stay open for a while: a preset that has just gone by must not be sent.
      if (until !== null && until <= Date.now()) {
        setError(copy.expired);
        setOpenedAt(Date.now());
        return false;
      }
      setBusy(true);
      setError(null);
      try {
        const accepted = await onPick(until);
        if (accepted === false) {
          setError(copy.rejected);
          return false;
        }
        setOpen(false);
        return true;
      } catch {
        // The caller reports the concrete failure; the panel keeps its input for a retry.
        setError(copy.rejected);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, copy.expired, copy.rejected, onPick]
  );

  const submitCustom = useCallback(() => {
    const value = customValue.trim();
    if (!value) {
      setError(copy.empty);
      return;
    }
    const parsed = parseLocalInput(value);
    if (parsed === null) {
      setError(copy.nonexistent);
      return;
    }
    if (parsed <= Date.now()) {
      setError(copy.past);
      return;
    }
    void submit(parsed);
  }, [copy.empty, copy.nonexistent, copy.past, customValue, submit]);

  const onPanelKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      // Never steal a digit that is being typed into the custom field.
      if (tag === "input" || tag === "textarea" || target?.isContentEditable) return;
      const index = Number(event.key);
      if (!Number.isInteger(index) || index < 1 || index > presets.length) return;
      event.preventDefault();
      void submit(presets[index - 1].until);
    },
    [presets, submit]
  );

  const minValue = toLocalInputValue(Date.now() + 60 * 1000);
  const hasCurrent = typeof current === "number" && current > Date.now();

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger asChild disabled={disabled}>
        {trigger}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align={align}
          side={side}
          sideOffset={8}
          collisionPadding={12}
          data-ignore-keyboard
          aria-label={copy.title}
          onKeyDown={onPanelKeyDown}
          className={cn(
            "mail-popover-content z-[240] w-[290px] max-w-[calc(100vw-24px)] rounded-xl border border-[var(--mail-border-strong)] bg-[var(--mail-surface-elevated)] p-2 shadow-[var(--mail-modal-shadow)]",
            className
          )}
        >
          <div className="flex items-start justify-between gap-2 px-1.5 pb-1.5 pt-1">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--mail-ink)]">
                <CalendarClock className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                <span>{copy.title}</span>
              </div>
              <p className="mt-0.5 text-[10.5px] leading-snug text-[var(--mail-ink-3)] [overflow-wrap:anywhere]">
                {copy.hint}
              </p>
            </div>
            <button
              type="button"
              aria-label={copy.cancel}
              onClick={() => setOpen(false)}
              className="grid h-6 w-6 shrink-0 place-items-center rounded-md text-[var(--mail-ink-3)] transition-colors hover:bg-[var(--mail-wash)] hover:text-[var(--mail-ink)]"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <ul className="space-y-0.5">
            {presets.map((preset, index) => (
              <li key={preset.key}>
                <button
                  type="button"
                  disabled={busy}
                  aria-keyshortcuts={String(index + 1)}
                  onClick={() => void submit(preset.until)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--mail-wash)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--mail-accent)] disabled:opacity-50"
                >
                  <preset.Icon className="h-3.5 w-3.5 shrink-0 text-[var(--mail-ink-3)]" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--mail-ink)]">
                    {preset.label}
                  </span>
                  <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--mail-ink-3)]">
                    {formatInstant(preset.until)}
                  </span>
                </button>
              </li>
            ))}
          </ul>

          <div className="mt-1.5 border-t border-[var(--mail-border)] px-1.5 pt-2">
            <label
              htmlFor="snooze-custom-input"
              className="block text-[10.5px] font-medium uppercase tracking-[0.04em] text-[var(--mail-ink-3)]"
            >
              {copy.custom}
            </label>
            <div className="mt-1 flex items-center gap-1.5">
              <input
                id="snooze-custom-input"
                type="datetime-local"
                value={customValue}
                min={minValue}
                onChange={(event) => {
                  setCustomValue(event.target.value);
                  setError(null);
                }}
                aria-label={copy.customLabel}
                aria-invalid={error ? true : undefined}
                className="min-w-0 flex-1 rounded-lg border border-[var(--mail-border)] bg-[var(--mail-paper)] px-2 py-1 text-[11.5px] text-[var(--mail-ink)] outline-none focus-visible:border-[var(--mail-accent)] focus-visible:ring-2 focus-visible:ring-[var(--mail-accent-soft)]"
              />
              <button
                type="button"
                disabled={busy}
                onClick={submitCustom}
                className="shrink-0 rounded-lg bg-[var(--mail-accent)] px-2.5 py-1 text-[11.5px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {busy ? copy.busy : copy.confirm}
              </button>
            </div>
            <div className="mt-1 flex items-center justify-between gap-2 text-[10px] text-[var(--mail-ink-3)]">
              <span className="min-w-0 truncate">
                {copy.timezone} · {timeZone}
              </span>
              <span className="shrink-0">{copy.shortcut}</span>
            </div>
            {error ? (
              <p role="alert" className="mt-1 text-[10.5px] leading-snug text-[var(--mail-red)] [overflow-wrap:anywhere]">
                {error}
              </p>
            ) : null}
          </div>

          {hasCurrent ? (
            <div className="mt-1.5 border-t border-[var(--mail-border)] px-1.5 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit(null)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--mail-red)] transition-colors hover:bg-[var(--mail-wash)] disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{copy.clear}</span>
                <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--mail-ink-3)]">
                  {formatInstant(current)}
                </span>
              </button>
            </div>
          ) : null}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export default SnoozePopover;
